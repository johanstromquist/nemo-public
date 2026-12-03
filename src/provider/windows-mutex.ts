import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import path from "node:path";
import { abortError, throwIfAborted } from "./abort.js";
import { stopProcessTree } from "../process.js";

const acquiredMarker = "NEMO_CODEX_GUARD_LOCK_ACQUIRED";

/** All workspaces share this shim, so its mutations require one cross-process lock key. */
export function sharedWindowsGuardShimMutexKey(localAppData: string | undefined = process.env.LOCALAPPDATA): string {
  if (!localAppData || !path.win32.isAbsolute(localAppData)) throw new Error("Windows LOCALAPPDATA is unavailable for Nemo guard serialization.");
  return path.win32.join(path.win32.resolve(localAppData), "Nemo", "bin", "nemo-guard.cmd");
}

/** Serialize Windows setup-state and shared-shim mutations across processes. */
export async function withWindowsNamedMutex<T>(key: string, action: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  if (process.platform !== "win32") return action();
  throwIfAborted(signal, "Nemo guard setup was cancelled.");
  const systemRoot = process.env.SystemRoot || process.env.WINDIR;
  if (!systemRoot || !path.win32.isAbsolute(systemRoot)) throw new Error("Windows SystemRoot is unavailable for Nemo guard setup serialization.");
  const canonicalKey = path.win32.resolve(key).replaceAll("/", "\\").replace(/\\+$/, "").toLowerCase();
  const mutexName = `Local\\NemoCodexGuard-${createHash("sha256").update(canonicalKey).digest("hex")}`;
  const script = [
    "$ErrorActionPreference = 'Stop'",
    `$mutex = [System.Threading.Mutex]::new($false, '${mutexName}')`,
    "try {",
    "  try { [void]$mutex.WaitOne() } catch [System.Threading.AbandonedMutexException] { }",
    `  [Console]::Out.WriteLine('${acquiredMarker}')`,
    "  [Console]::Out.Flush()",
    "  while ($null -ne [Console]::In.ReadLine()) { }",
    "} finally {",
    "  try { $mutex.ReleaseMutex() } catch { }",
    "  $mutex.Dispose()",
    "}",
  ].join("\n");
  const encodedScript = Buffer.from(script, "utf16le").toString("base64");
  const powershell = path.win32.join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const child = spawn(powershell, ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", encodedScript], {
    stdio: ["pipe", "pipe", "ignore"], windowsHide: true,
  });
  let output = "";
  let acquired = false;
  let resolveAcquired!: () => void;
  let rejectAcquired!: (error: Error) => void;
  const ready = new Promise<void>((resolve, reject) => { resolveAcquired = resolve; rejectAcquired = reject; });
  const readyTimeout = setTimeout(() => rejectAcquired(new Error("Nemo timed out waiting for the Windows guard setup mutex.")), 10_000);
  const abortReady = (): void => rejectAcquired(abortError(signal, "Nemo guard setup was cancelled."));
  signal?.addEventListener("abort", abortReady, { once: true });
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    output += chunk;
    if (!acquired && output.includes(acquiredMarker)) {
      acquired = true;
      clearTimeout(readyTimeout);
      signal?.removeEventListener("abort", abortReady);
      resolveAcquired();
    }
  });
  child.once("error", () => rejectAcquired(new Error("Nemo could not start the Windows guard setup mutex.")));
  child.stdin.on("error", () => { /* the exit handler reports a lost mutex */ });
  child.once("exit", code => {
    if (!acquired) rejectAcquired(new Error(`Nemo could not acquire the Windows guard setup mutex (exit ${String(code)}).`));
  });

  try { await ready; }
  catch (error) {
    clearTimeout(readyTimeout);
    signal?.removeEventListener("abort", abortReady);
    child.stdin.end();
    await stopProcessTree(child).catch(() => {});
    throw error;
  }
  if (child.exitCode !== null || child.signalCode !== null) {
    throw new Error("Nemo's Windows guard setup mutex exited before the protected operation began.");
  }
  let actionFailed = false;
  try { return await action(); }
  catch (error) { actionFailed = true; throw error; }
  finally {
    child.stdin.end();
    try { await waitForExit(child, 3000); }
    catch (error) {
      await stopProcessTree(child).catch(() => {});
      if (!actionFailed) throw error;
    }
  }
}

function waitForExit(child: ReturnType<typeof spawn>, timeoutMs: number): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { cleanup(); reject(new Error("Nemo timed out waiting for the Windows guard setup mutex to release.")); }, timeoutMs);
    const onExit = (code: number | null): void => { cleanup(); code === 0 ? resolve() : reject(new Error(`Nemo's Windows guard setup mutex exited with status ${String(code)}.`)); };
    const onError = (): void => { cleanup(); reject(new Error("Nemo's Windows guard setup mutex did not release cleanly.")); };
    const cleanup = (): void => { clearTimeout(timer); child.off("exit", onExit); child.off("error", onError); };
    child.once("exit", onExit);
    child.once("error", onError);
  });
}
