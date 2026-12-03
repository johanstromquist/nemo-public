import { lstat, readdir, realpath, rm, rmdir, stat } from "node:fs/promises";
import { closeSync, fstatSync, lstatSync, mkdirSync, openSync, readSync, readFileSync, readdirSync as fsReaddirSync, rmSync, rmdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { GuardLaunchCaptureDiagnostic, GuardLaunchTurnDiagnostics } from "../types.js";
import { appDataDirectory } from "../paths.js";
import { safeDiagnostic } from "./safe-diagnostic.js";

export interface CodexGuardLaunchPaths {
  captureRoot: string;
  sanitizedLog: string;
}

export type CodexGuardLaunchCapture = GuardLaunchCaptureDiagnostic;
export type CodexGuardLaunchTurnDiagnostics = GuardLaunchTurnDiagnostics;

export function codexGuardLaunchPathsForRuntime(runtimeRoot: string, processId: number, runtimeId: string): CodexGuardLaunchPaths {
  if (!Number.isSafeInteger(processId) || processId < 1 || !/^[a-f0-9-]{36}$/i.test(runtimeId)) {
    throw new Error("Codex guard launch runtime identity is invalid.");
  }
  const captureRoot = path.join(runtimeRoot, `lc-${processId}-${runtimeId}`);
  return { captureRoot, sanitizedLog: path.join(captureRoot, "guard-launch.log") };
}

export function rootNemoHookStatus(event: unknown, threadId: string, turnId: string): GuardLaunchTurnDiagnostics["hookStatuses"][number] | null {
  const message = asRecord(event);
  if (message.method !== "hook/completed") return null;
  const params = asRecord(message.params);
  const run = asRecord(params.run);
  if (params.threadId !== threadId || params.turnId !== turnId
      || run.source !== "nemo-codex-pre-tool-use" || run.eventName !== "PreToolUse") return null;
  return run.status === "completed" || run.status === "failed" ? run.status : "unknown";
}

const captureLimitBytes = 2048;

/** Resolve a private launch root that no other Nemo process can consume or clean. */
export async function codexGuardLaunchPaths(privateConfigRoot: string, agentId: string, runtimeId: string): Promise<CodexGuardLaunchPaths | undefined> {
  if (process.platform !== "win32") return undefined;
  try {
    const suppliedRoot = path.win32.resolve(privateConfigRoot);
    const info = await lstat(suppliedRoot);
    if (!info.isDirectory() || info.isSymbolicLink()) return undefined;
    const [root, expected] = await Promise.all([
      realpath(suppliedRoot),
      realpath(path.win32.join(process.env.NEMO_DATA_DIR || appDataDirectory(), "runtime", agentId)),
    ]);
    if (windowsPathKey(root) !== windowsPathKey(expected)) return undefined;
    if (!(await stat(root)).isDirectory() || !/^[a-f0-9-]{36}$/i.test(runtimeId)) return undefined;
    await clearStaleCodexGuardLaunchRoots(root, process.pid);
    const runtimePaths = codexGuardLaunchPathsForRuntime(root, process.pid, runtimeId);
    const captureRoot = runtimePaths.captureRoot;
    // cmd.exe expands environment values inside double quotes; avoid percent
    // expansion and quote/control injection by declining capture for such roots.
    if (!path.win32.isAbsolute(captureRoot) || /[%"\r\n]/.test(captureRoot)) return undefined;
    try {
      const captureRootInfo = await lstat(captureRoot);
      if (!captureRootInfo.isDirectory() || captureRootInfo.isSymbolicLink()) return undefined;
    } catch (error) { if (!isMissing(error)) return undefined; }
    const sanitizedLog = runtimePaths.sanitizedLog;
    try {
      const logInfo = await lstat(sanitizedLog);
      if (!logInfo.isFile() || logInfo.isSymbolicLink()) return undefined;
    } catch (error) { if (!isMissing(error)) return undefined; }
    return { captureRoot, sanitizedLog };
  } catch {
    return undefined;
  }
}

export async function clearCodexGuardLaunchCapture(paths: CodexGuardLaunchPaths | undefined): Promise<void> {
  if (!paths) return;
  await removeCaptureDirectories(paths);
}

export async function clearCodexGuardLaunchArtifacts(paths: CodexGuardLaunchPaths | undefined): Promise<void> {
  if (!paths) return;
  await clearCodexGuardLaunchCapture(paths);
  await rm(paths.sanitizedLog, { force: true });
  await rmdir(paths.captureRoot).catch(error => { if (!isMissing(error) && !isDirectoryNotEmpty(error)) throw error; });
}

/** Consume unique per-invocation captures after the root turn ends; hook statuses are separate because Codex exposes no capture-path/run-id join. */
export function consumeCodexGuardLaunchCaptures(
  paths: CodexGuardLaunchPaths,
  hookStatuses: GuardLaunchTurnDiagnostics["hookStatuses"],
): GuardLaunchTurnDiagnostics {
  try {
    const { availability, captures } = readCaptureDirectories(paths);
    const diagnostic: GuardLaunchTurnDiagnostics = { hookStatuses, captureAvailability: availability, captures };
    mkdirSync(paths.captureRoot, { recursive: true, mode: 0o700 });
    writeFileSync(paths.sanitizedLog, `${JSON.stringify(diagnostic)}\n`, { encoding: "utf8", mode: 0o600 });
    return diagnostic;
  } catch {
    // Diagnostics must never change the provider turn's result. Best-effort
    // removal prevents raw stderr from lingering after a failed read/write.
    try {
      for (const entry of fsReaddirSync(paths.captureRoot)) {
        if (/^capture-[A-Za-z0-9-]{1,80}$/.test(entry)) rmSync(path.join(paths.captureRoot, entry), { recursive: true, force: true });
      }
      rmdirSync(paths.captureRoot);
    } catch { /* retain only when cleanup itself is unavailable */ }
    return { hookStatuses, captureAvailability: "unavailable", captures: [] };
  }
}

function readCaptureDirectories(paths: CodexGuardLaunchPaths): { availability: "available" | "missing"; captures: CodexGuardLaunchCapture[] } {
  const results: CodexGuardLaunchCapture[] = [];
  let entries: string[];
  try { entries = fsReaddirSync(paths.captureRoot); }
  catch (error) { if (isMissing(error)) return { availability: "missing", captures: results }; throw error; }
  for (const entry of entries.filter(value => /^capture-[A-Za-z0-9-]{1,80}$/.test(value)).sort()) {
    const directory = path.join(paths.captureRoot, entry);
    try {
      const info = lstatSync(directory);
      if (!info.isDirectory() || info.isSymbolicLink()) continue;
      const capturePath = path.join(directory, "stderr");
      const statusPath = path.join(directory, "exit");
      let captureStatus: CodexGuardLaunchCapture["captureStatus"] = "missing";
      let stderr: string | undefined;
      try {
        const handle = openSync(capturePath, "r");
        try {
          const fileInfo = fstatSync(handle);
          const length = Math.min(fileInfo.size, captureLimitBytes);
          if (length === 0) captureStatus = "empty";
          else {
            const buffer = Buffer.alloc(length);
            const bytesRead = readSync(handle, buffer, 0, length, 0);
            stderr = safeDiagnostic(buffer.subarray(0, bytesRead).toString("utf8"), captureLimitBytes);
            captureStatus = stderr ? "captured" : "empty";
          }
        } finally { closeSync(handle); }
      } catch (error) { if (!isMissing(error)) throw error; }
      let exitCode: number | null = null;
      try {
        const value = readFileSync(statusPath, "utf8").trim();
        if (/^\d{1,10}$/.test(value)) {
          const parsed = Number(value);
          if (Number.isInteger(parsed) && parsed >= 0 && parsed <= 0xffff_ffff) exitCode = parsed;
        }
      } catch (error) { if (!isMissing(error)) throw error; }
      results.push({ captureStatus, exitCode, ...(stderr ? { stderr } : {}) });
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  }
  try { rmdirSync(paths.captureRoot); } catch { /* retain a root while another invocation is still creating a capture */ }
  return { availability: "available", captures: results };
}

async function clearStaleCodexGuardLaunchRoots(runtimeRoot: string, currentPid: number): Promise<void> {
  const entries = await readdir(runtimeRoot);
  for (const entry of entries) {
    const match = /^lc-(\d+)-[a-f0-9-]{36}$/i.exec(entry);
    if (!match) continue;
    const ownerPid = Number(match[1]);
    if (!Number.isSafeInteger(ownerPid) || ownerPid === currentPid || isProcessAlive(ownerPid)) continue;
    const staleRoot = path.join(runtimeRoot, entry);
    try {
      const info = await lstat(staleRoot);
      if (info.isDirectory() && !info.isSymbolicLink()) await rm(staleRoot, { recursive: true, force: true });
    } catch (error) { if (!isMissing(error)) throw error; }
  }
}

function isProcessAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code !== "ESRCH"; }
}

function removeCaptureDirectories(paths: CodexGuardLaunchPaths): Promise<void> {
  return readdir(paths.captureRoot).then(async entries => {
    await Promise.all(entries.filter(value => /^capture-[A-Za-z0-9-]{1,80}$/.test(value))
      .map(value => rm(path.join(paths.captureRoot, value), { recursive: true, force: true })));
    await rmdir(paths.captureRoot).catch(error => { if (!isMissing(error) && !isDirectoryNotEmpty(error)) throw error; });
  }).catch(error => { if (!isMissing(error)) throw error; });
}

function isDirectoryNotEmpty(error: unknown): boolean {
  return !!error && typeof error === "object" && "code" in error && (error.code === "ENOTEMPTY" || error.code === "EEXIST");
}

function isMissing(error: unknown): boolean {
  return !!error && typeof error === "object" && "code" in error && error.code === "ENOENT";
}

function windowsPathKey(value: string): string { return value.replaceAll("/", "\\").replace(/\\+$/, "").toLowerCase(); }

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null ? value as Record<string, unknown> : {};
}
