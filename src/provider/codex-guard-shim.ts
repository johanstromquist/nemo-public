import { createHash } from "node:crypto";
import { mkdir, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import path from "node:path";

export interface CodexGuardShimDefinition {
  command: string;
  path: string;
  directory: string;
  content: string;
  sha256: string;
  nodePath: string;
  scriptPath: string;
  scriptSha256: string;
}

export interface CodexGuardShimInspection {
  state: "missing" | "matching" | "changed" | "conflict";
  currentSha256?: string;
  currentBytes?: Buffer;
  nemoOwned?: boolean;
  ownershipReceiptMatches?: boolean;
  ownershipReceiptBytes?: Buffer;
}

export interface CodexGuardShimAdapter {
  describe(guardHookPath: string): Promise<CodexGuardShimDefinition>;
  inspect(definition: CodexGuardShimDefinition, knownNemoOwned: boolean): Promise<CodexGuardShimInspection>;
  install(definition: CodexGuardShimDefinition, inspection: CodexGuardShimInspection): Promise<{ created: boolean; ownershipReceiptChanged?: boolean }>;
  restore(definition: CodexGuardShimDefinition, inspection: CodexGuardShimInspection): Promise<void>;
  verify(definition: CodexGuardShimDefinition): Promise<boolean>;
  remove(definition: CodexGuardShimDefinition): Promise<"removed" | "not_owned" | "changed">;
}

const commandHazards = /[\s&|<>^()%!"\r\n]/;
const cmdQuotedHazards = /[%"\r\n]/;
export const windowsCodexGuardShimOwnershipReceiptName = "nemo-guard-shim-owner.json";
const shimOwnershipReceiptFormat = "nemo-codex-guard-shim-owner-v1";

interface ShimOwnershipReceipt { format: string; sha256: string; }

async function readOwnershipReceipt(definition: CodexGuardShimDefinition): Promise<{ bytes?: Buffer; sha256?: string }> {
  let bytes: Buffer;
  try { bytes = await readFile(path.join(definition.directory, windowsCodexGuardShimOwnershipReceiptName)); }
  catch (error) {
    if (isMissing(error)) return {};
    throw error;
  }
  let parsed: unknown;
  try { parsed = JSON.parse(bytes.toString("utf8")) as unknown; }
  catch { throw new Error("Nemo's shared guard shim ownership receipt is invalid; refusing to change the shim."); }
  if (typeof parsed !== "object" || parsed === null
    || (parsed as ShimOwnershipReceipt).format !== shimOwnershipReceiptFormat
    || typeof (parsed as ShimOwnershipReceipt).sha256 !== "string"
    || !/^[a-f0-9]{64}$/.test((parsed as ShimOwnershipReceipt).sha256)) {
    throw new Error("Nemo's shared guard shim ownership receipt is invalid; refusing to change the shim.");
  }
  return { bytes, sha256: (parsed as ShimOwnershipReceipt).sha256 };
}

function ownershipReceiptContent(sha256: string): string {
  return `${JSON.stringify({ format: shimOwnershipReceiptFormat, sha256 })}\n`;
}

/** Recognize the exact pre-receipt generator output so an upgrade can adopt it safely. */
function isLegacyNemoShim(bytes: Buffer): boolean {
  const content = bytes.toString("utf8");
  const launchLine = content.split(/\r?\n/).find(line => line.startsWith('"') && line.includes(" --definition-sha256 ")
    && line.includes("NEMO_GUARD_LAUNCH_CAPTURE_DIRECTORY"));
  if (!launchLine) return false;
  const match = /^"([^"]+)" "([^"]+)" --definition-sha256 ([a-f0-9]{64}) 2>/.exec(launchLine);
  if (!match) return false;
  try { return createWindowsCodexGuardShimContent(match[1]!, match[2]!, match[3]!) === content; }
  catch { return false; }
}

async function writeOwnershipReceipt(definition: CodexGuardShimDefinition): Promise<void> {
  const receiptPath = path.join(definition.directory, windowsCodexGuardShimOwnershipReceiptName);
  const temporary = `${receiptPath}.${process.pid}.tmp`;
  await writeFile(temporary, ownershipReceiptContent(definition.sha256), { encoding: "utf8", flag: "wx", mode: 0o600 });
  try { await rename(temporary, receiptPath); }
  catch (error) { await rm(temporary, { force: true }).catch(() => {}); throw error; }
}

async function restoreOwnershipReceipt(definition: CodexGuardShimDefinition, inspection: CodexGuardShimInspection): Promise<void> {
  const receiptPath = path.join(definition.directory, windowsCodexGuardShimOwnershipReceiptName);
  const current = await readOwnershipReceipt(definition).catch((): { bytes?: Buffer; sha256?: string } => ({}));
  if (current.sha256 !== definition.sha256) return;
  if (!inspection.ownershipReceiptBytes) {
    await rm(receiptPath).catch(error => { if (!isMissing(error)) throw error; });
    return;
  }
  const temporary = `${receiptPath}.${process.pid}.restore`;
  await writeFile(temporary, inspection.ownershipReceiptBytes, { flag: "wx", mode: 0o600 });
  try { await rename(temporary, receiptPath); }
  catch (error) { await rm(temporary, { force: true }).catch(() => {}); throw error; }
}

export const windowsCodexGuardShim: CodexGuardShimAdapter = {
  async describe(guardHookPath) {
    if (process.platform !== "win32") throw new Error("The shared Codex guard shim is Windows-only.");
    if (process.versions.node !== "22.23.5") throw new Error("Nemo's Windows guard shim requires pinned Node 22.23.5.");
    const localAppData = process.env.LOCALAPPDATA;
    if (!localAppData || !path.win32.isAbsolute(localAppData)) throw new Error("Windows LOCALAPPDATA is unavailable or not absolute.");
    const systemRoot = process.env.SystemRoot || process.env.WINDIR;
    if (!systemRoot || !path.win32.isAbsolute(systemRoot)) throw new Error("Windows SystemRoot is unavailable or not absolute.");

    const [canonicalLocalAppData, nodePath, scriptPath] = await Promise.all([
      realpath(localAppData), realpath(process.execPath), realpath(guardHookPath),
    ]);
    const commandRoot = commandHazards.test(canonicalLocalAppData)
      ? await resolveWindowsShortPath(canonicalLocalAppData, systemRoot)
      : canonicalLocalAppData;
    const resolvedCommandRoot = await realpath(commandRoot);
    if (windowsPathKey(resolvedCommandRoot) !== windowsPathKey(canonicalLocalAppData)) {
      throw new Error("Windows LOCALAPPDATA short-path alias did not resolve to the same directory.");
    }

    const directory = path.win32.join(canonicalLocalAppData, "Nemo", "bin");
    const filePath = path.win32.join(directory, "nemo-guard.cmd");
    const commandPath = path.win32.join(commandRoot, "Nemo", "bin", "nemo-guard.cmd");
    if (commandHazards.test(commandPath) || !path.win32.isAbsolute(commandPath)) {
      throw new Error("Nemo's shared guard shim has no safe absolute command path without spaces; enable 8.3 names or change LOCALAPPDATA.");
    }
    const scriptHash = createHash("sha256").update(await readFile(scriptPath)).digest("hex");
    const content = createWindowsCodexGuardShimContent(nodePath, scriptPath, scriptHash);
    return { command: commandPath, path: filePath, directory, content, sha256: createHash("sha256").update(content).digest("hex"), nodePath, scriptPath, scriptSha256: scriptHash };
  },

  async inspect(definition, knownNemoOwned) {
    const ownership = await readOwnershipReceipt(definition);
    try {
      const current = await readFile(definition.path);
      const currentSha256 = createHash("sha256").update(current).digest("hex");
      const ownershipReceiptMatches = ownership.sha256 === currentSha256;
      const exactLegacyShim = isLegacyNemoShim(current);
      const nemoOwned = ownership.sha256 !== undefined
        ? ownershipReceiptMatches || exactLegacyShim
        : knownNemoOwned || currentSha256 === definition.sha256 || exactLegacyShim;
      return {
        state: currentSha256 === definition.sha256 ? "matching" : nemoOwned ? "changed" : "conflict",
        currentSha256, currentBytes: current, nemoOwned, ownershipReceiptMatches,
        ...(ownership.bytes ? { ownershipReceiptBytes: ownership.bytes } : {}),
      };
    } catch (error) {
      if (isMissing(error)) return { state: "missing", nemoOwned: knownNemoOwned || ownership.sha256 !== undefined,
        ownershipReceiptMatches: false, ...(ownership.bytes ? { ownershipReceiptBytes: ownership.bytes } : {}) };
      throw error;
    }
  },

  async install(definition, inspection) {
    await mkdir(definition.directory, { recursive: true });
    let created = false;
    let ownershipReceiptChanged = false;
    if (inspection.state === "missing") {
      try {
        await writeFile(definition.path, definition.content, { encoding: "utf8", flag: "wx", mode: 0o600 });
        created = true;
      } catch (error) {
        if (!isExists(error)) throw error;
        const raced = await readFile(definition.path);
        if (createHash("sha256").update(raced).digest("hex") !== definition.sha256) {
          throw new Error("The shared Nemo guard shim changed during setup; refusing to replace an unreviewed file.");
        }
      }
    } else if (inspection.state === "changed") {
      const current = await readFile(definition.path);
      if (!inspection.currentSha256 || createHash("sha256").update(current).digest("hex") !== inspection.currentSha256) {
        throw new Error("The shared Nemo guard shim changed while automatic setup was in progress; retry setup.");
      }
      const temporary = `${definition.path}.${process.pid}.tmp`;
      await writeFile(temporary, definition.content, { encoding: "utf8", flag: "wx", mode: 0o600 });
      try { await rename(temporary, definition.path); }
      catch (renameError) { await rm(temporary, { force: true }).catch(() => {}); throw renameError; }
    } else if (inspection.state === "conflict") {
      throw new Error("A non-Nemo file already exists at the shared guard shim path; refusing to overwrite it.");
    }
    if (!await this.verify(definition)) {
      await this.restore(definition, inspection).catch(() => {});
      throw new Error("The installed Nemo guard shim failed its exact SHA-256 check.");
    }
    if (!inspection.ownershipReceiptMatches) {
      try {
        await writeOwnershipReceipt(definition);
        ownershipReceiptChanged = true;
      } catch (error) {
        await this.restore(definition, inspection).catch(() => {});
        throw error;
      }
    }
    return { created, ownershipReceiptChanged };
  },

  async verify(definition) {
    try {
      const current = await readFile(definition.path);
      return createHash("sha256").update(current).digest("hex") === definition.sha256;
    } catch { return false; }
  },

  async restore(definition, inspection) {
    if (inspection.state !== "matching") {
      if (!await this.verify(definition)) return;
      if (inspection.state === "missing") {
        await rm(definition.path);
      } else {
        if (!inspection.currentBytes) throw new Error("Prior Nemo guard shim bytes were not retained for rollback.");
        const temporary = `${definition.path}.${process.pid}.restore`;
        await writeFile(temporary, inspection.currentBytes, { flag: "wx", mode: 0o600 });
        try { await rename(temporary, definition.path); }
        catch (error) { await rm(temporary, { force: true }).catch(() => {}); throw error; }
      }
    }
    await restoreOwnershipReceipt(definition, inspection);
  },

  async remove(definition) {
    const receiptPath = path.join(definition.directory, windowsCodexGuardShimOwnershipReceiptName);
    try {
      const current = await readFile(definition.path);
      if (createHash("sha256").update(current).digest("hex") !== definition.sha256) return "changed";
      await rm(definition.path);
      const ownership = await readOwnershipReceipt(definition).catch((): { bytes?: Buffer; sha256?: string } => ({}));
      if (ownership.sha256 === definition.sha256) await rm(receiptPath);
      return "removed";
    } catch (error) {
      if (isMissing(error)) return "not_owned";
      throw error;
    }
  },
};

export function createWindowsCodexGuardShimContent(nodePath: string, scriptPath: string, scriptHash: string): string {
  for (const filePath of [nodePath, scriptPath]) {
    if (!path.win32.isAbsolute(filePath) || cmdQuotedHazards.test(filePath)) {
      throw new Error("A guard shim path cannot be safely quoted by cmd.exe.");
    }
  }
  if (!/^[a-f0-9]{64}$/.test(scriptHash)) throw new Error("The Codex guard script hash is invalid.");
  const q = (value: string): string => `"${value}"`;
  return [
    "@echo off",
    "setlocal DisableDelayedExpansion",
    "if not defined NEMO_GUARD_LAUNCH_CAPTURE_PATH goto direct_launch",
    "set /a NEMO_GUARD_LAUNCH_CAPTURE_ATTEMPTS=0",
    ":choose_capture_directory",
    "set /a NEMO_GUARD_LAUNCH_CAPTURE_ATTEMPTS+=1",
    "set \"NEMO_GUARD_LAUNCH_CAPTURE_DIRECTORY=%NEMO_GUARD_LAUNCH_CAPTURE_PATH%\\capture-%RANDOM%-%RANDOM%-%NEMO_GUARD_LAUNCH_CAPTURE_ATTEMPTS%\"",
    "2>nul md \"%NEMO_GUARD_LAUNCH_CAPTURE_DIRECTORY%\"",
    "if errorlevel 1 if %NEMO_GUARD_LAUNCH_CAPTURE_ATTEMPTS% LSS 32 goto choose_capture_directory",
    "if errorlevel 1 goto direct_launch",
    `${q(nodePath)} ${q(scriptPath)} --definition-sha256 ${scriptHash} 2>"%NEMO_GUARD_LAUNCH_CAPTURE_DIRECTORY%\\stderr"`,
    "set \"NEMO_GUARD_LAUNCH_EXIT=%ERRORLEVEL%\"",
    ">\"%NEMO_GUARD_LAUNCH_CAPTURE_DIRECTORY%\\exit\" echo %NEMO_GUARD_LAUNCH_EXIT%",
    "type \"%NEMO_GUARD_LAUNCH_CAPTURE_DIRECTORY%\\stderr\" 1>&2",
    "exit /b %NEMO_GUARD_LAUNCH_EXIT%",
    ":direct_launch",
    `${q(nodePath)} ${q(scriptPath)} --definition-sha256 ${scriptHash}`,
    "exit /b %ERRORLEVEL%",
    "",
  ].join("\r\n");
}

export async function resolveWindowsShortPath(longPath: string, systemRoot: string): Promise<string> {
  const powershell = path.win32.join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const script = [
    "$null = Add-Type -TypeDefinition 'using System.Runtime.InteropServices; using System.Text; public static class NemoShortPathApi { [DllImport(\"kernel32.dll\", CharSet=CharSet.Unicode, SetLastError=true)] public static extern uint GetShortPathName(string longPath, StringBuilder shortPath, uint size); }'",
    "$p = [Console]::In.ReadLine()",
    "$b = New-Object System.Text.StringBuilder 32768",
    "$n = [NemoShortPathApi]::GetShortPathName($p, $b, [uint32]$b.Capacity)",
    "if ($n -eq 0 -or $n -ge $b.Capacity) { exit 3 }",
    "[Console]::Out.Write($b.ToString())",
  ].join("; ");
  const result = spawnSync(powershell, ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script], {
    input: longPath, encoding: "utf8", windowsHide: true, timeout: 10_000,
  });
  if (result.error || result.status !== 0) throw new Error("Windows could not resolve an 8.3 alias for LOCALAPPDATA.");
  const shortPath = result.stdout.trim();
  if (!path.win32.isAbsolute(shortPath) || commandHazards.test(shortPath)) {
    throw new Error("LOCALAPPDATA has no valid no-space 8.3 alias; enable 8.3 names or change LOCALAPPDATA.");
  }
  return shortPath;
}

function windowsPathKey(value: string): string { return value.replaceAll("/", "\\").replace(/\\+$/, "").toLowerCase(); }
function isMissing(error: unknown): boolean { return !!error && typeof error === "object" && "code" in error && error.code === "ENOENT"; }
function isExists(error: unknown): boolean { return !!error && typeof error === "object" && "code" in error && error.code === "EEXIST"; }
