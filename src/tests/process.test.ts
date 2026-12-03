import test from "node:test";
import assert from "node:assert/strict";
import { spawnOwned, stopProcessTree } from "../process.js";

test("stops and confirms the exit of an owned process tree", async () => {
  const code = "const {spawn}=require('node:child_process'); const child=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'}); process.stdout.write(String(child.pid)+'\\n'); setInterval(()=>{},1000);";
  const child = spawnOwned({ executable: process.execPath, args: ["-e", code], cwd: process.cwd() });
  let output = "";
  child.stdout?.setEncoding("utf8");
  child.stdout?.on("data", chunk => { output += chunk; });
  const deadline = Date.now() + 2000;
  while (!output.includes("\n") && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 20));
  const descendantPid = Number(output.trim());
  assert.ok(Number.isInteger(descendantPid) && descendantPid > 0);
  await stopProcessTree(child);
  assert.ok(child.exitCode !== null || child.signalCode !== null);
  await assert.rejects(async () => process.kill(descendantPid, 0), { code: "ESRCH" });
});
