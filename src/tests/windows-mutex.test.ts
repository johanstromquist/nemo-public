import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { sharedWindowsGuardShimMutexKey } from "../provider/windows-mutex.js";

test("shared Windows guard mutex key follows the global shim rather than workspace state", () => {
  const key = sharedWindowsGuardShimMutexKey("C:\\Users\\builder\\AppData\\Local");
  assert.equal(key, "C:\\Users\\builder\\AppData\\Local\\Nemo\\bin\\nemo-guard.cmd");
  assert.equal(key.includes("codex-guard-setups.json"), false);
});

test("Windows guard state mutex serializes independent processes", { skip: process.platform !== "win32" }, async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "nemo-guard-mutex-"));
  const key = path.join(root, "codex-guard-setups.json");
  const moduleUrl = new URL("../provider/windows-mutex.js", import.meta.url).href;
  const source = `import { withWindowsNamedMutex } from ${JSON.stringify(moduleUrl)};
const [key, label, holdMs] = process.argv.slice(1);
await withWindowsNamedMutex(key, async () => {
  process.stdout.write(label + ":enter\\n");
  await new Promise(resolve => setTimeout(resolve, Number(holdMs)));
  process.stdout.write(label + ":leave\\n");
});`;
  const lines: string[] = [];
  const waiters = new Map<string, () => void>();
  const children: ReturnType<typeof spawn>[] = [];
  const startChild = (label: string, holdMs: number) => {
    const child = spawn(process.execPath, ["--input-type=module", "-e", source, key, label, String(holdMs)], { stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
    children.push(child);
    child.stdout.setEncoding("utf8");
    let pending = "";
    child.stdout.on("data", (chunk: string) => {
      pending += chunk;
      const split = pending.split(/\r?\n/);
      pending = split.pop() ?? "";
      for (const line of split) {
        if (!line) continue;
        lines.push(line);
        waiters.get(line)?.();
      }
    });
    return child;
  };
  const waitForLine = (line: string): Promise<void> => {
    if (lines.includes(line)) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { waiters.delete(line); reject(new Error(`Timed out waiting for ${line}`)); }, 15_000);
      waiters.set(line, () => { clearTimeout(timer); resolve(); });
    });
  };
  try {
    const first = startChild("first", 250);
    await waitForLine("first:enter");
    const second = startChild("second", 0);
    await Promise.all([waitForChild(first), waitForChild(second)]);
    assert.deepEqual(lines, ["first:enter", "first:leave", "second:enter", "second:leave"]);
  } finally {
    for (const child of children) if (child.exitCode === null && child.signalCode === null) child.kill();
    await Promise.all(children.map(child => child.exitCode !== null || child.signalCode !== null
      ? Promise.resolve()
      : new Promise<void>(resolve => {
        const timer = setTimeout(() => resolve(), 3000);
        timer.unref();
        child.once("exit", () => { clearTimeout(timer); resolve(); });
      })));
    await rm(root, { recursive: true, force: true });
  }
});

test("cancelling a mutex waiter reaps its PowerShell helper", { skip: process.platform !== "win32" }, async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "nemo-guard-mutex-cancel-"));
  const key = path.join(root, "shared", "nemo-guard.cmd");
  const moduleUrl = new URL("../provider/windows-mutex.js", import.meta.url).href;
  const holderSource = `import { withWindowsNamedMutex } from ${JSON.stringify(moduleUrl)};
await withWindowsNamedMutex(process.argv[1], async () => {
  process.stdout.write("held\\n");
  await new Promise(resolve => setTimeout(resolve, 1200));
});`;
  const waiterSource = `import { withWindowsNamedMutex } from ${JSON.stringify(moduleUrl)};
const controller = new AbortController();
setTimeout(() => controller.abort(), 150);
try { await withWindowsNamedMutex(process.argv[1], async () => { process.stdout.write("unexpected\\n"); }, controller.signal); process.exitCode = 2; }
catch { process.stdout.write("cancelled\\n"); }`;
  const holder = spawn(process.execPath, ["--input-type=module", "-e", holderSource, key], { stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
  const holderLines: string[] = [];
  holder.stdout.setEncoding("utf8");
  const holderAcquired = new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Timed out waiting for mutex holder")), 5000);
    holder.stdout.on("data", (chunk: string) => {
      holderLines.push(chunk);
      if (holderLines.join("").includes("held")) { clearTimeout(timer); resolve(); }
    });
  });
  let waiter: ReturnType<typeof spawn> | undefined;
  let waiterOutput = "";
  try {
    await holderAcquired;
    waiter = spawn(process.execPath, ["--input-type=module", "-e", waiterSource, key], { stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
    if (!waiter.stdout) throw new Error("Expected waiter stdout pipe");
    waiter.stdout.setEncoding("utf8");
    waiter.stdout.on("data", (chunk: string) => { waiterOutput += chunk; });
    await Promise.all([waitForChild(holder), waitForChild(waiter)]);
    assert.match(holderLines.join(""), /held/);
    assert.match(waiterOutput, /cancelled/);
    assert.doesNotMatch(waiterOutput, /unexpected/);
  } finally {
    for (const child of [holder, waiter]) if (child && child.exitCode === null && child.signalCode === null) child.kill();
    await rm(root, { recursive: true, force: true });
  }
});

function waitForChild(child: ReturnType<typeof spawn>): Promise<void> {
  return new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", code => code === 0 ? resolve() : reject(new Error(`mutex fixture exited ${String(code)}`)));
  });
}
