import { spawn, type ChildProcess } from "node:child_process";

export interface SpawnSpec {
  executable: string;
  args: string[];
  cwd: string;
  env?: NodeJS.ProcessEnv;
}

/** Starts a provider child without shell interpolation. */
export function spawnOwned(spec: SpawnSpec): ChildProcess {
  return spawn(spec.executable, spec.args, {
    cwd: spec.cwd,
    env: spec.env ?? process.env,
    shell: false,
    windowsHide: true,
    detached: process.platform !== "win32",
    stdio: ["pipe", "pipe", "pipe"],
  });
}

/** Stops the owned process tree and fails if termination cannot be confirmed. */
export async function stopProcessTree(child: ChildProcess, timeoutMs = 2500): Promise<void> {
  const pid = child.pid;
  if (!pid) return;
  if (process.platform === "win32") {
    try {
      await runTaskkill(pid, timeoutMs);
    } catch (error) {
      if (isProcessAlive(pid)) throw error;
    }
    if (isProcessAlive(pid)) throw new Error(`Could not confirm exit for process ${pid}.`);
    if (!await waitForChildExit(child, timeoutMs)) throw new Error(`Could not confirm the child exit event for process ${pid}.`);
    return;
  }

  signalGroup(pid, "SIGTERM");
  if (await waitForGroupExit(pid, Math.min(timeoutMs, 1000))) {
    if (!await waitForChildExit(child, timeoutMs)) throw new Error(`Could not confirm the child exit event for process ${pid}.`);
    return;
  }
  signalGroup(pid, "SIGKILL");
  if (await waitForGroupExit(pid, timeoutMs)) {
    if (!await waitForChildExit(child, timeoutMs)) throw new Error(`Could not confirm the child exit event for process ${pid}.`);
    return;
  }
  throw new Error(`Could not confirm exit for process group ${pid}.`);
}

async function waitForChildExit(child: ChildProcess, timeoutMs: number): Promise<boolean> {
  if (child.exitCode !== null || child.signalCode !== null) return true;
  return await new Promise(resolve => {
    const timer = setTimeout(() => { child.off("exit", onExit); resolve(false); }, timeoutMs);
    const onExit = (): void => { clearTimeout(timer); resolve(true); };
    child.once("exit", onExit);
  });
}

async function waitForGroupExit(pid: number, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isGroupAlive(pid)) return true;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  return !isGroupAlive(pid);
}

function isGroupAlive(pid: number): boolean {
  try { process.kill(-pid, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code !== "ESRCH"; }
}

function signalGroup(pid: number, signal: NodeJS.Signals): void {
  try { process.kill(-pid, signal); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; }
}

function isProcessAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code !== "ESRCH"; }
}

async function runTaskkill(pid: number, timeoutMs: number): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const killer = spawn("taskkill.exe", ["/PID", String(pid), "/T", "/F"], { shell: false, windowsHide: true, stdio: "ignore" });
    const timeout = setTimeout(() => {
      killer.kill("SIGKILL");
      reject(new Error(`taskkill timed out for process ${pid}.`));
    }, timeoutMs);
    killer.once("error", error => { clearTimeout(timeout); reject(error); });
    killer.once("exit", code => {
      clearTimeout(timeout);
      code === 0 ? resolve() : reject(new Error(`taskkill exited ${code} for process ${pid}.`));
    });
  });
}
