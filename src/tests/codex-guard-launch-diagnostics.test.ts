import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { clearCodexGuardLaunchCapture, consumeCodexGuardLaunchCaptures, codexGuardLaunchPathsForRuntime, rootNemoHookStatus, type CodexGuardLaunchPaths } from "../provider/codex-guard-launch-diagnostics.js";

test("Codex launch diagnostics only attribute the exact root thread and turn", () => {
  const event = { method: "hook/completed", params: { threadId: "root-thread", turnId: "root-turn", run: {
    source: "nemo-codex-pre-tool-use", eventName: "PreToolUse", status: "failed",
  } } };
  assert.equal(rootNemoHookStatus(event, "root-thread", "root-turn"), "failed");
  assert.equal(rootNemoHookStatus(event, "other-thread", "root-turn"), null);
  assert.equal(rootNemoHookStatus(event, "root-thread", "other-turn"), null);
  assert.equal(rootNemoHookStatus({ ...event, method: "hook/started" }, "root-thread", "root-turn"), null);
  assert.equal(rootNemoHookStatus({ ...event, params: { ...event.params, run: { ...event.params.run, source: "other-hook" } } }, "root-thread", "root-turn"), null);
});

test("Codex launch diagnostics keep distinct hook statuses and collision-free bounded captures", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "nemo-codex-launch-diagnostic-"));
  const paths: CodexGuardLaunchPaths = {
    captureRoot: path.join(root, "guard-launch-captures"),
    sanitizedLog: path.join(root, "guard-launch.log"),
  };
  try {
    for (const [name, payload, status] of [
      ["capture-a-1", `Failure sk-ant-abcdefghijklmnop ${"x".repeat(3000)}TAIL_MARKER`, "1\r\n"],
      ["capture-b-2", 'Bearer short-token {"access_token":"tiny"}', "23\r\n"],
    ] as const) {
      const directory = path.join(paths.captureRoot, name);
      await mkdir(directory, { recursive: true });
      await writeFile(path.join(directory, "stderr"), payload);
      await writeFile(path.join(directory, "exit"), status);
    }
    const statuses = ["failed", "completed"] as const;
    const result = await consumeCodexGuardLaunchCaptures(paths, [...statuses]);
    assert.deepEqual(result.hookStatuses, statuses);
    assert.equal(result.captureAvailability, "available");
    assert.equal(result.captures.length, 2);
    const first = result.captures[0]!;
    const second = result.captures[1]!;
    assert.equal(first.captureStatus, "captured");
    assert.equal(first.exitCode, 1);
    assert.match(first.stderr ?? "", /\[redacted\]/);
    assert.ok((first.stderr ?? "").length <= 2048);
    assert.ok(!(first.stderr ?? "").includes("TAIL_MARKER"));
    assert.equal(second.exitCode, 23);
    assert.equal((second.stderr?.match(/\[redacted\]/g) ?? []).length, 2);
    assert.equal((second.stderr ?? "").includes("short-token"), false);
    assert.match(await readFile(paths.sanitizedLog, "utf8"), /\[redacted\]/);
    await assert.rejects(readFile(path.join(paths.captureRoot, "capture-a-1", "stderr")));
    await assert.rejects(readFile(path.join(paths.captureRoot, "capture-b-2", "exit")));
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("Codex launch capture reports missing separately from empty stderr", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "nemo-codex-launch-missing-"));
  const paths: CodexGuardLaunchPaths = {
    captureRoot: path.join(root, "guard-launch-captures"),
    sanitizedLog: path.join(root, "guard-launch.log"),
  };
  try {
    const result = await consumeCodexGuardLaunchCaptures(paths, ["unknown"]);
    assert.deepEqual(result, { hookStatuses: ["unknown"], captureAvailability: "missing", captures: [] });
    const empty = await consumeCodexGuardLaunchCaptures(paths, ["not_observed"]);
    assert.deepEqual(empty, { hookStatuses: ["not_observed"], captureAvailability: "available", captures: [] });
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("Codex launch diagnostics report unavailable without changing caller outcome and clean raw captures", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "nemo-codex-launch-unavailable-"));
  const paths: CodexGuardLaunchPaths = {
    captureRoot: path.join(root, "guard-launch-captures"),
    sanitizedLog: root,
  };
  try {
    const directory = path.join(paths.captureRoot, "capture-fault-1");
    await mkdir(directory, { recursive: true });
    await writeFile(path.join(directory, "stderr"), "synthetic stderr");
    await writeFile(path.join(directory, "exit"), "1\n");
    const result = consumeCodexGuardLaunchCaptures(paths, ["failed"]);
    assert.deepEqual(result, { hookStatuses: ["failed"], captureAvailability: "unavailable", captures: [] });
    await assert.rejects(readFile(path.join(directory, "stderr")));
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("separate Codex runtimes cannot consume or clean each other's launch captures", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "nemo-codex-launch-runtimes-"));
  const first = codexGuardLaunchPathsForRuntime(root, 101, "11111111-1111-4111-8111-111111111111");
  const second = codexGuardLaunchPathsForRuntime(root, 202, "22222222-2222-4222-8222-222222222222");
  try {
    const ownCapture = path.join(first.captureRoot, "capture-first-1");
    await mkdir(ownCapture, { recursive: true });
    await writeFile(path.join(ownCapture, "stderr"), "first runtime stderr");
    await writeFile(path.join(ownCapture, "exit"), "1\n");
    await clearCodexGuardLaunchCapture(second);
    assert.equal(await readFile(path.join(ownCapture, "stderr"), "utf8"), "first runtime stderr");
    const diagnostic = consumeCodexGuardLaunchCaptures(first, ["failed"]);
    assert.equal(diagnostic.captures[0]?.exitCode, 1);
    assert.equal(diagnostic.captures[0]?.stderr, "first runtime stderr");
    assert.match(await readFile(first.sanitizedLog, "utf8"), /first runtime stderr/);
  } finally { await rm(root, { recursive: true, force: true }); }
});
