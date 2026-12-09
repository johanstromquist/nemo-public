import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import type { ChildProcess } from "node:child_process";
import { PassThrough } from "node:stream";
import test from "node:test";
import { ClaudeRuntime } from "../provider/claude.js";
import type { SpawnSpec } from "../process.js";
import type { TurnOptions } from "../types.js";

for (const scenario of [
  { name: "fresh turn", conversationId: null, resumeArgs: [] as string[] },
  { name: "resumed turn", conversationId: "conversation id with spaces", resumeArgs: ["--resume", "conversation id with spaces"] },
]) {
  test(`Claude ${scenario.name} streams input after installing listeners and preserves launch arguments`, async () => {
    const fake = createFakeClaude("success");
    let launch: SpawnSpec | undefined;
    const runtime = new ClaudeRuntime({
      findExecutable: async () => "/test path/claude",
      spawn: spec => { launch = spec; return fake.child as unknown as ChildProcess; },
    });
    const options = turnOptions(scenario.conversationId);
    let reportedModel = "";
    const turn = runtime.runTurn(options, undefined, undefined, model => { reportedModel = model; });
    const result = await turn;

    assert.equal(fake.listenersInstalledAtEof, true);
    assert.equal(launch?.executable, "/test path/claude");
    assert.equal(launch?.cwd, options.workspace);
    assert.deepEqual(launch?.args, [
      "--print", "--input-format", "stream-json", "--replay-user-messages", "--output-format", "stream-json", "--verbose", "--include-partial-messages",
      "--strict-mcp-config", "--mcp-config", options.mcpConfigPath,
      "--settings", options.hookConfigPath, "--disallowedTools", "Agent,Task,SendMessage,TeamCreate,TeamDelete", "--dangerously-skip-permissions",
      ...scenario.resumeArgs,
    ]);
    assert.equal(result.conversationId, "session-1");
    assert.equal(result.reportedModel, "claude-sonnet-4-5");
    assert.equal(reportedModel, "claude-sonnet-4-5");
    assert.equal(result.text, "READY");
    assert.deepEqual(result.usage, { input: 2, output: 1, cacheRead: 0, cacheWrite: 0 });
  });
}

test("Claude runtime catches an immediate process error after closing stdin", async () => {
  const fake = createFakeClaude("error");
  const runtime = new ClaudeRuntime({ findExecutable: async () => "/test/claude", spawn: () => fake.child as unknown as ChildProcess });
  await assert.rejects(runtime.runTurn(turnOptions(null)), /synthetic spawn error/);
  assert.equal(fake.listenersInstalledAtEof, true);
  assert.equal(runtime.hasLiveSession("agent-1"), false);
});

test("Claude forwards effort and restarts an idle session with the same conversation id when it changes", async () => {
  const launches: SpawnSpec[] = [];
  const fakes = [createFakeClaude("success"), createFakeClaude("success")];
  let spawnIndex = 0;
  const runtime = new ClaudeRuntime({ findExecutable: async () => "/test/claude", spawn: spec => {
    launches.push(spec);
    return fakes[spawnIndex++]!.child as unknown as ChildProcess;
  } });
  try {
    await runtime.runTurn(turnOptions(null));
    await runtime.runTurn({ ...turnOptions("session-1"), effort: "high" });
    assert.equal(launches.length, 2);
    assert.deepEqual(launches[1]?.args.slice(-5), ["--effort", "high", "--dangerously-skip-permissions", "--resume", "session-1"]);
  } finally { await runtime.close(); }
});

test("Claude never restarts a busy session for a new effort; the change applies from the next message sent while it is idle", async () => {
  const launches: SpawnSpec[] = [];
  const fakes = [createFakeClaude("two-inputs"), createFakeClaude("success")];
  let spawnIndex = 0;
  const runtime = new ClaudeRuntime({ findExecutable: async () => "/test/claude", spawn: spec => {
    launches.push(spec);
    return fakes[spawnIndex++]!.child as unknown as ChildProcess;
  } });
  const effortOf = (spec: SpawnSpec | undefined) => { const index = spec?.args.indexOf("--effort") ?? -1; return index < 0 ? null : spec!.args[index + 1]; };
  try {
    // The first message starts a session at "low" and is still running when a second one arrives with a higher effort.
    const first = await runtime.submitMessage("agent-1", "first message", undefined, "message-1", [], { ...turnOptions(null), effort: "low" });
    const second = await runtime.submitMessage("agent-1", "second message", undefined, "message-2", [], { ...turnOptions("session-1"), effort: "high" });
    assert.equal(launches.length, 1, "a busy session is not restarted, so the message in flight is not interrupted");
    assert.equal(effortOf(launches[0]), "low");
    // Both messages are acknowledged and completed by the same session, once each.
    const [firstResult, secondResult] = await Promise.all([first.completion, second.completion]);
    assert.equal(firstResult, secondResult);
    assert.deepEqual(firstResult.clientMessageIds, ["message-1", "message-2"]);
    // The next message sent while the session is idle restarts it with the new effort and the same conversation.
    await runtime.submitMessage("agent-1", "third message", undefined, "message-3", [], { ...turnOptions("session-1"), effort: "high" });
    assert.equal(launches.length, 2);
    assert.equal(effortOf(launches[1]), "high");
    assert.deepEqual(launches[1]?.args.slice(-2), ["--resume", "session-1"]);
  } finally { await runtime.close(); }
});

test("Claude runtime reports a nonzero exit and captured stderr after closing stdin", async () => {
  const fake = createFakeClaude("nonzero");
  const runtime = new ClaudeRuntime({ findExecutable: async () => "/test/claude", spawn: () => fake.child as unknown as ChildProcess });
  await assert.rejects(runtime.runTurn(turnOptions(null)), error => {
    assert.match((error as Error).message, /Claude turn failed \(17\)/);
    assert.match((error as Error).message, /synthetic provider failure; api_key=\[redacted\]/);
    assert.match((error as Error).message, /stdout: plain-text failure: OPENAI_API_KEY=\[redacted\]/);
    assert.match((error as Error).message, /\[redacted\]/);
    assert.doesNotMatch((error as Error).message, /not-a-real-secret|sk-ant-abcdefghijklmnopqrstu|OPENAI_API_KEY='v'/);
    return true;
  });
  assert.equal(fake.listenersInstalledAtEof, true);
  assert.equal(runtime.hasLiveSession("agent-1"), false);
});

test("Claude is_error result fails even when the child exits successfully", async () => {
  const fake = createFakeClaude("is-error-zero");
  const runtime = new ClaudeRuntime({ findExecutable: async () => "/test/claude", spawn: () => fake.child as unknown as ChildProcess });
  await assert.rejects(runtime.runTurn(turnOptions(null)), error => {
    assert.match((error as Error).message, /Claude result indicated error \(is_error=true\)/);
    assert.match((error as Error).message, /provider refused token=\[redacted\]/);
    assert.doesNotMatch((error as Error).message, /token=short-value/);
    return true;
  });
});

test("Claude expired OAuth result gives login guidance without provider credentials", async () => {
  const fake = createFakeClaude("expired-oauth");
  const runtime = new ClaudeRuntime({ findExecutable: async () => "/test/claude", spawn: () => fake.child as unknown as ChildProcess });
  await assert.rejects(runtime.runTurn(turnOptions(null)), error => {
    assert.equal((error as Error).message, "Claude login expired: run claude /login");
    assert.doesNotMatch((error as Error).message, /synthetic-secret|credential-value/);
    return true;
  });
});

test("Claude combined failure diagnostics stay within 4 KiB", async () => {
  const fake = createFakeClaude("large");
  const runtime = new ClaudeRuntime({ findExecutable: async () => "/test/claude", spawn: () => fake.child as unknown as ChildProcess });
  await assert.rejects(runtime.runTurn(turnOptions(null)), error => {
    const message = (error as Error).message;
    const details = message.split("Claude provider diagnostics: ")[1] ?? "";
    assert.ok(Buffer.byteLength(details, "utf8") <= 4096);
    assert.match(message, /Claude turn failed \(17\)/);
    return true;
  });
});

test("Claude missing resumable session errors retain combined provider diagnostics", async () => {
  const fake = createFakeClaude("missing-session");
  const runtime = new ClaudeRuntime({ findExecutable: async () => "/test/claude", spawn: () => fake.child as unknown as ChildProcess });
  await assert.rejects(runtime.runTurn(turnOptions(null)), error => {
    const message = (error as Error).message;
    assert.match(message, /Claude completed without reporting a resumable session ID/);
    assert.match(message, /provider supplied warning/);
    assert.match(message, /provider omitted session token=\[redacted\]/);
    assert.doesNotMatch(message, /missing-session-secret/);
    return true;
  });
});

// Claude Code emits no stream message until it receives a user message, so a fake session whose next()
// never settles models the real process; listModels() must still answer from supportedModels().
function fakeModelSession(supportedModels: () => Promise<unknown>): { session: unknown; closed: () => boolean } {
  let closed = false;
  return {
    session: { next: () => new Promise(() => {}), supportedModels, close: () => { closed = true; } },
    closed: () => closed,
  };
}

test("Claude listModels returns the harness catalog without waiting for a first stream message", { timeout: 5000 }, async () => {
  const fake = fakeModelSession(async () => [
    { value: "default", displayName: "Default (recommended)", resolvedModel: "claude-opus-5-5" },
    { value: "sonnet", displayName: "Sonnet" },
  ]);
  let executable = "";
  const runtime = new ClaudeRuntime({
    findExecutable: async () => "/test/claude",
    spawn: () => { throw new Error("listModels must not spawn a turn"); },
    query: ((params: { options?: { pathToClaudeCodeExecutable?: string } }) => { executable = String(params.options?.pathToClaudeCodeExecutable); return fake.session; }) as never,
  });
  assert.deepEqual(await runtime.listModels(), {
    models: [{ value: "sonnet", displayName: "Sonnet" }],
    defaultModel: "claude-opus-5-5",
  });
  assert.equal(executable, "/test/claude");
  assert.equal(fake.closed(), true);
});

test("Claude listModels fails with a clear error when the harness never reports models", { timeout: 5000 }, async () => {
  const fake = fakeModelSession(() => new Promise(() => {}));
  const runtime = new ClaudeRuntime({
    findExecutable: async () => "/test/claude",
    spawn: () => { throw new Error("listModels must not spawn a turn"); },
    query: (() => fake.session) as never,
    modelListTimeoutMs: 20,
  });
  await assert.rejects(runtime.listModels(), /did not report its available models/);
  assert.equal(fake.closed(), true);
});

test("Claude native stream acknowledges and completes two user inputs once each", async () => {
  const fake = createFakeClaude("two-inputs");
  const runtime = new ClaudeRuntime({ findExecutable: async () => "/test/claude", spawn: () => fake.child as unknown as ChildProcess });
  await runtime.openSession(turnOptions(null));
  const [first, second] = await Promise.all([
    runtime.submitMessage("agent-1", "first native input"),
    runtime.submitMessage("agent-1", "second native input"),
  ]);
  assert.notEqual(first.clientMessageId, second.clientMessageId);
  const [firstResult, secondResult] = await Promise.all([first.completion, second.completion]);
  assert.equal(firstResult, secondResult);
  assert.equal(firstResult.text, "combined reply");
  assert.deepEqual(firstResult.clientMessageIds, [first.clientMessageId, second.clientMessageId]);
  await runtime.close();
});

test("Claude native submission preserves an explicitly assigned Nemo message id", async () => {
  const fake = createFakeClaude("success");
  const runtime = new ClaudeRuntime({ findExecutable: async () => "/test/claude", spawn: () => fake.child as unknown as ChildProcess });
  await runtime.openSession(turnOptions(null));
  const submission = await runtime.submitMessage("agent-1", "marked input", undefined, "delivery-message-01");
  assert.equal(submission.clientMessageId, "delivery-message-01");
  assert.equal((await submission.completion).clientMessageIds?.[0], "delivery-message-01");
  await runtime.close();
});

test("Claude tool results settle only the turn correlated to each tool-use id", async () => {
  const fake = createFakeClaude("concurrent-tools");
  const runtime = new ClaudeRuntime({ findExecutable: async () => "/test/claude", spawn: () => fake.child as unknown as ChildProcess });
  await runtime.openSession(turnOptions(null));
  const firstUpdates: import("../types.js").ToolCallUpdate[] = [];
  const secondUpdates: import("../types.js").ToolCallUpdate[] = [];
  const [first, second] = await Promise.all([
    runtime.submitMessage("agent-1", "first native input", update => firstUpdates.push(update)),
    runtime.submitMessage("agent-1", "second native input", update => secondUpdates.push(update)),
  ]);
  await Promise.all([first.completion, second.completion]);
  assert.deepEqual(firstUpdates.map(update => [update.callId, update.status]), [["tool-first", "running"], ["tool-first", "done"]]);
  assert.deepEqual(secondUpdates.map(update => [update.callId, update.status]), [["tool-second", "running"], ["tool-second", "failed"]]);
  await runtime.close();
});

test("Claude shell events use the shared command label and preserve the tool result", async () => {
  const fake = createFakeClaude("shell-tool");
  const runtime = new ClaudeRuntime({ findExecutable: async () => "/test/claude", spawn: () => fake.child as unknown as ChildProcess });
  const updates: import("../types.js").ToolCallUpdate[] = [];
  await runtime.runTurn(turnOptions(null), undefined, update => updates.push(update));
  assert.deepEqual(updates.map(update => [update.name, update.arguments, update.result, update.status]), [
    ["Run command", { command: "printf ok", details: { providerTool: "Bash", providerArguments: { command: "printf ok" } } }, null, "running"],
    ["", null, "ok", "done"],
  ]);
  await runtime.close();
});

test("Claude terminal failure releases tool-use ownership for its completed turn", async () => {
  const fake = createFakeClaude("tool-after-failed-result");
  const runtime = new ClaudeRuntime({ findExecutable: async () => "/test/claude", spawn: () => fake.child as unknown as ChildProcess });
  const updates: import("../types.js").ToolCallUpdate[] = [];
  await assert.rejects(runtime.runTurn(turnOptions(null), undefined, update => updates.push(update)), /is_error=true/);
  assert.deepEqual(updates.map(update => [update.callId, update.status]), [["tool-failed", "running"]]);
  await runtime.close();
});

test("Claude process failure releases tool-use ownership for pending turns", async () => {
  const fake = createFakeClaude("tool-after-close");
  const runtime = new ClaudeRuntime({ findExecutable: async () => "/test/claude", spawn: () => fake.child as unknown as ChildProcess });
  const updates: import("../types.js").ToolCallUpdate[] = [];
  await assert.rejects(runtime.runTurn(turnOptions(null), undefined, update => updates.push(update)), /Claude turn failed \(17\)/);
  assert.deepEqual(updates.map(update => [update.callId, update.status]), [["tool-pending", "running"]]);
  await runtime.close();
});

interface FakeChild extends EventEmitter {
  stdin: PassThrough;
  stdout: PassThrough;
  stderr: PassThrough;
  exitCode: number | null;
  signalCode: null;
  kill(): boolean;
}

function createFakeClaude(outcome: "success" | "error" | "nonzero" | "is-error-zero" | "expired-oauth" | "large" | "missing-session" | "two-inputs" | "concurrent-tools" | "tool-after-failed-result" | "tool-after-close" | "shell-tool"): {
  child: FakeChild;
  inputEnded: boolean;
  listenersInstalledAtEof: boolean;
} {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  let fakeChild: FakeChild;
  let inputEnded = false;
  let listenersInstalledAtEof = false;
  const stdin = new PassThrough();
  const received: Array<{ uuid: string; message: Record<string, unknown> }> = [];
  let buffer = "";
  let initialized = false;
  const writeEvent = (value: Record<string, unknown>) => stdout.write(`${JSON.stringify(value)}\n`);
  const respond = (input: { uuid: string; message: Record<string, unknown> }, text = "READY") => {
    writeEvent({ type: "assistant", session_id: "session-1", user_message_uuid: input.uuid, user_message_uuids: [input.uuid], message: { content: [{ type: "text", text }] } });
    writeEvent({ type: "result", uuid: `turn-${input.uuid}`, session_id: "session-1", user_message_uuid: input.uuid, user_message_uuids: [input.uuid], result: text, usage: { input_tokens: 2, output_tokens: 1 } });
  };
  stdin.on("data", (chunk: Buffer) => {
    buffer += chunk.toString("utf8");
    const lines = buffer.split(/\r?\n/); buffer = lines.pop() ?? "";
    for (const line of lines) {
      if (!line) continue;
      listenersInstalledAtEof = fakeChild.listenerCount("error") > 0 && fakeChild.listenerCount("close") > 0
        && stdout.listenerCount("data") > 0 && stderr.listenerCount("data") > 0;
      if (outcome === "error") { fakeChild.emit("error", new Error("synthetic spawn error")); continue; }
      if (!initialized) {
        initialized = true;
        writeEvent({ type: "system", subtype: "init", ...(outcome === "missing-session" ? {} : { session_id: "session-1" }), model: "claude-sonnet-4-5" });
      }
      let input: { uuid: string; message: Record<string, unknown> };
      try { input = JSON.parse(line) as typeof input; } catch { continue; }
      received.push(input);
      writeEvent({ type: "user", uuid: input.uuid, session_id: "session-1", message: input.message });
      if (outcome === "two-inputs") {
        if (received.length === 2) {
          const firstId = received[0]!.uuid; const secondId = received[1]!.uuid;
          const ids = [firstId, secondId];
          writeEvent({ type: "assistant", session_id: "session-1", user_message_uuid: secondId, user_message_uuids: ids, message: { content: [{ type: "text", text: "combined reply" }] } });
          writeEvent({ type: "result", uuid: "turn-combined", session_id: "session-1", user_message_uuid: secondId, user_message_uuids: ids,
            result: "combined reply", usage: { input_tokens: 2, output_tokens: 1 } });
        }
      } else if (outcome === "concurrent-tools") {
        if (received.length === 2) {
          const firstId = received[0]!.uuid; const secondId = received[1]!.uuid;
          writeEvent({ type: "assistant", user_message_uuids: [firstId], message: { content: [{ type: "tool_use", id: "tool-first", name: "List files", input: { path: "/one" } }] } });
          writeEvent({ type: "assistant", user_message_uuids: [secondId], message: { content: [{ type: "tool_use", id: "tool-second", name: "Read file", input: { path: "/two" } }] } });
          // Claude's tool-result user messages carry tool_use_id, but are not
          // correlated to Nemo's submitted user-message UUIDs.
          writeEvent({ type: "user", uuid: "tool-result-first", message: { content: [{ type: "tool_result", tool_use_id: "tool-first", content: [{ type: "text", text: "listed" }] }] } });
          writeEvent({ type: "user", uuid: "tool-result-second", message: { content: [{ type: "tool_result", tool_use_id: "tool-second", content: "read failed", is_error: true }] } });
          writeEvent({ type: "result", uuid: "turn-combined-tools", user_message_uuids: [firstId, secondId], session_id: "session-1", result: "done" });
        }
      } else if (outcome === "tool-after-failed-result") {
        writeEvent({ type: "assistant", user_message_uuid: input.uuid, user_message_uuids: [input.uuid], message: { content: [{ type: "tool_use", id: "tool-failed", name: "List files", input: {} }] } });
        writeEvent({ type: "result", uuid: "turn-tool-failed", user_message_uuid: input.uuid, user_message_uuids: [input.uuid], session_id: "session-1", is_error: true, result: "synthetic failure" });
        writeEvent({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "tool-failed", content: [{ type: "text", text: "late result" }] }] } });
      } else if (outcome === "tool-after-close") {
        writeEvent({ type: "assistant", user_message_uuid: input.uuid, user_message_uuids: [input.uuid], message: { content: [{ type: "tool_use", id: "tool-pending", name: "List files", input: {} }] } });
        setImmediate(() => {
          fakeChild.exitCode = 17;
          fakeChild.emit("close", 17, null);
          writeEvent({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "tool-pending", content: [{ type: "text", text: "late result" }] }] } });
        });
      } else if (outcome === "shell-tool") {
        writeEvent({ type: "assistant", user_message_uuid: input.uuid, user_message_uuids: [input.uuid], message: { content: [{ type: "tool_use", id: "shell-call", name: "Bash", input: { command: "printf ok" } }] } });
        writeEvent({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "shell-call", content: [{ type: "text", text: "ok" }] }] } });
        writeEvent({ type: "result", uuid: "turn-shell", user_message_uuid: input.uuid, user_message_uuids: [input.uuid], session_id: "session-1", result: "ok" });
      } else if (outcome === "nonzero") {
        stdout.write("plain-text failure: OPENAI_API_KEY='v'\n");
        stderr.write("synthetic provider failure; api_key=not-a-real-secret sk-ant-abcdefghijklmnopqrstu");
        setImmediate(() => { fakeChild.exitCode = 17; fakeChild.emit("close", 17, null); });
      } else if (outcome === "is-error-zero") {
        writeEvent({ type: "result", uuid: "turn-error", user_message_uuid: input.uuid, user_message_uuids: [input.uuid], session_id: "session-1", is_error: true, result: "provider refused token=short-value" });
      } else if (outcome === "expired-oauth") {
        stderr.write("credential-value=synthetic-secret");
        writeEvent({ type: "result", uuid: "turn-expired", user_message_uuid: input.uuid, user_message_uuids: [input.uuid], session_id: "session-1", is_error: true, result: "Failed to authenticate: OAuth session expired and could not be refreshed" });
      } else if (outcome === "large") {
        stdout.write(`plain ${"x".repeat(5000)}\n`); stderr.write(`stderr ${"y".repeat(5000)}`);
        setImmediate(() => { fakeChild.exitCode = 17; fakeChild.emit("close", 17, null); });
      } else if (outcome === "missing-session") {
        stderr.write("provider supplied warning\n");
        writeEvent({ type: "result", uuid: "turn-missing-session", user_message_uuid: input.uuid, user_message_uuids: [input.uuid], result: "provider omitted session token=missing-session-secret" });
      } else respond(input);
    }
  });
  stdin.on("end", () => { inputEnded = true; });
  fakeChild = Object.assign(new EventEmitter(), { stdin, stdout, stderr, exitCode: null, signalCode: null,
    kill: () => { if (!fakeChild.exitCode) fakeChild.exitCode = 0; setImmediate(() => fakeChild.emit("close", fakeChild.exitCode ?? 0, null)); return true; } }) as FakeChild;
  return {
    child: fakeChild,
    get inputEnded() { return inputEnded; },
    get listenersInstalledAtEof() { return listenersInstalledAtEof; },
  };
}

function turnOptions(conversationId: string | null): TurnOptions {
  return {
    agentId: "agent-1",
    workspace: "/test workspace with spaces",
    prompt: "exact final prompt with spaces",
    conversationId,
    permissionProfile: "command",
    mcpConfigPath: "/test/mcp config.json",
    hookConfigPath: "/test/settings.json",
    mcpServerPath: "/test/mcp-entry.js",
    guardHookPath: "/test/guard-hook.js",
    ipcEndpoint: "/test/ipc.sock",
    agentToken: "synthetic-token",
    privateConfigRoot: "/test/private",
    guardEvidencePath: "/test/guard-evidence.jsonl",
    codexGuardStatePath: "/test/codex-guard-setups.json",
  };
}
