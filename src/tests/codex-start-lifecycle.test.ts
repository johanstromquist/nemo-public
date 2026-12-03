import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import test from "node:test";
import { stopProcessTree } from "../process.js";
import { cancelPendingStart, type PendingStart } from "../provider/codex-start-lifecycle.js";

test("cancelling a pending Codex start reaps its already-spawned child", async () => {
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
    stdio: "ignore", windowsHide: true, detached: process.platform !== "win32",
  });
  await new Promise<void>((resolve, reject) => {
    child.once("spawn", resolve);
    child.once("error", reject);
  });
  let stopped = false;
  const resource = { stop: async () => { stopped = true; await stopProcessTree(child, 1000); } };
  const controller = new AbortController();
  const promise = new Promise<typeof resource>((_resolve, reject) => {
    controller.signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
  });
  const start: PendingStart<typeof resource> = { controller, promise, resource };
  try {
    await cancelPendingStart(start);
    assert.equal(stopped, true);
    assert.ok(child.exitCode !== null || child.signalCode !== null);
  } finally {
    if (child.exitCode === null && child.signalCode === null) await stopProcessTree(child, 1000);
  }
});
