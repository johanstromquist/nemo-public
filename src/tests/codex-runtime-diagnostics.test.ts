import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import { PassThrough } from "node:stream";
import { mkdtemp, realpath, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { CodexRuntime, parseCodexThreadStatus, resumeCodexThread } from "../provider/codex.js";
import { windowsCodexGuardShim } from "../provider/codex-guard-shim.js";
import { StderrTail } from "../provider/diagnostics.js";
import type { TurnOptions } from "../types.js";

test("Codex session restoration trusts the thread status returned by the harness", () => {
  assert.equal(parseCodexThreadStatus({ thread: { status: { type: "active" } } }), "working");
  assert.equal(parseCodexThreadStatus({ thread: { status: { type: "idle" } } }), "idle");
  assert.equal(parseCodexThreadStatus({ thread: { turns: [{ status: "inProgress" }] } }), "working");
  assert.equal(parseCodexThreadStatus({ thread: { turns: [{ status: "completed" }] } }), "idle");
  assert.equal(parseCodexThreadStatus({ thread: { status: { type: "notLoaded" } } }), null);
});

test("Codex forwards configured effort on the native turn start request", async t => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "nemo-codex-effort-"));
  const runtime = new CodexRuntime();
  const sessions = new Map<string, ReturnType<typeof fakeSession>>();
  (runtime as unknown as { getSession(options: TurnOptions): Promise<unknown> }).getSession = async options => {
    let session = sessions.get(options.agentId);
    if (!session) {
      session = fakeSession(false, false, (current, event) => runtimeInternals.handleNativeQueueEvent(current, event), "completed");
      sessions.set(options.agentId, session);
    }
    return session;
  };
  const runtimeInternals = runtime as unknown as {
    handleNativeQueueEvent(session: unknown, event: { method: string; params: unknown }): void;
  };
  try {
    const { hookPath, statePath } = await mockTrustedGuard(t, workspace);
    const options = { ...turnOptions(workspace, "agent-effort", hookPath, statePath), effort: "high" };
    await runtime.runTurn(options);
    assert.equal(sessions.get("agent-effort")?.requests.find(request => request.method === "turn/start")?.params.effort, "high");
  } finally {
    await Promise.all([...sessions.values()].map(session => session.stop()));
    await rm(workspace, { recursive: true, force: true });
  }
});

test("Codex replaces a missing rollout only for the specific missing-rollout error", async () => {
  const options = turnOptions("/tmp", "agent-a", "/tmp/guard", "/tmp/state");
  options.conversationId = "missing-thread";
  const calls: string[] = [];
  const opened = await resumeCodexThread(async (method, params) => {
    calls.push(method);
    if (method === "thread/resume") throw new Error("No rollout found for thread id missing-thread");
    assert.equal(params.threadId, undefined);
    return { thread: { id: "replacement-thread", status: { type: "idle" } } };
  }, options);
  assert.deepEqual(calls, ["thread/resume", "thread/start"]);
  assert.equal(opened.response.thread && (opened.response.thread as { id: string }).id, "replacement-thread");
  assert.deepEqual(opened.recovery && { previousSessionId: opened.recovery.previousSessionId, sessionId: opened.recovery.sessionId },
    { previousSessionId: "missing-thread", sessionId: "replacement-thread" });
  assert.ok(opened.recovery?.occurredAt);

  const unrelatedCalls: string[] = [];
  await assert.rejects(resumeCodexThread(async method => {
    unrelatedCalls.push(method);
    throw new Error("Codex app-server authentication failed");
  }, options), /authentication failed/);
  assert.deepEqual(unrelatedCalls, ["thread/resume"]);
});

test("Codex app-server uses the installation data directory even when the launcher sets CODEX_HOME", async () => {
  const dataDirectory = await mkdtemp(path.join(os.tmpdir(), "nemo-codex-home-"));
  const previousCodexHome = process.env.CODEX_HOME;
  process.env.CODEX_HOME = path.join(dataDirectory, "inherited-codex-home");
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  let spawnedEnv: NodeJS.ProcessEnv | undefined;
  const child = Object.assign(new EventEmitter(), {
    pid: undefined,
    stdout,
    stderr,
    stdin: { write(data: string, callback?: (error?: Error | null) => void) {
      const request = JSON.parse(data) as { id?: number };
      if (request.id !== undefined) setImmediate(() => stdout.write(`${JSON.stringify({ id: request.id, result: {} })}\n`));
      callback?.(null);
    } },
  });
  const runtime = new CodexRuntime({ findExecutable: async () => "/codex", spawn: spec => {
    spawnedEnv = spec.env;
    return child as never;
  } }, dataDirectory);
  try {
    const internals = runtime as unknown as { startAppServer(cwd: string): Promise<{ stop(): Promise<void> }> };
    const session = await internals.startAppServer(dataDirectory);
    assert.equal(spawnedEnv?.CODEX_HOME, path.join(dataDirectory, "codex-home"));
    assert.notEqual(spawnedEnv?.CODEX_HOME, process.env.CODEX_HOME);
    assert.equal((await stat(spawnedEnv!.CODEX_HOME!)).isDirectory(), true);
    await session.stop();
  } finally {
    stdout.destroy();
    stderr.destroy();
    if (previousCodexHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = previousCodexHome;
    await rm(dataDirectory, { recursive: true, force: true });
  }
});

test("Codex usage updates are correlated by turn id and use per-turn last totals", () => {
  const runtime = new CodexRuntime();
  const internals = runtime as unknown as {
    handleNativeQueueEvent(session: { threadId: string }, event: { method: string; params: unknown }): void;
    turnUsage: Map<string, { threadId: string; usage: { input: number; output: number; cacheRead: number; cacheWrite: number } }>;
    takeTurnUsage(threadId: string, turnId: string): { input: number; output: number; cacheRead: number; cacheWrite: number } | null;
    clearSessionTurnUsage(threadId: string): void;
  };
  const session = { threadId: "thread-1" };
  internals.handleNativeQueueEvent(session, { method: "thread/tokenUsage/updated", params: {
    threadId: "thread-1", turnId: "turn-second",
    tokenUsage: { last: { inputTokens: 7, outputTokens: 3, cachedInputTokens: 2, cacheWriteInputTokens: 1 },
      total: { inputTokens: 700, outputTokens: 300, cachedInputTokens: 200, cacheWriteInputTokens: 100 } },
  } });
  internals.handleNativeQueueEvent(session, { method: "thread/tokenUsage/updated", params: {
    threadId: "thread-1", turnId: "turn-first", tokenUsage: { last: { inputTokens: 4, outputTokens: 5 } },
  } });
  internals.handleNativeQueueEvent(session, { method: "thread/tokenUsage/updated", params: {
    threadId: "another-thread", turnId: "turn-second", tokenUsage: { last: { inputTokens: 999 } },
  } });
  internals.handleNativeQueueEvent({ threadId: "another-thread" }, { method: "thread/tokenUsage/updated", params: {
    threadId: "another-thread", turnId: "turn-second", tokenUsage: { last: { inputTokens: 9 } },
  } });
  assert.deepEqual(internals.turnUsage.get("thread-1\u0000turn-first"), { threadId: "thread-1", usage: { input: 4, output: 5, cacheRead: 0, cacheWrite: 0 } });
  assert.deepEqual(internals.turnUsage.get("thread-1\u0000turn-second"), { threadId: "thread-1", usage: { input: 7, output: 3, cacheRead: 2, cacheWrite: 1 } });
  assert.deepEqual(internals.turnUsage.get("another-thread\u0000turn-second")?.usage, { input: 9, output: 0, cacheRead: 0, cacheWrite: 0 });
  assert.equal(internals.takeTurnUsage("thread-1", "turn-first")?.input, 4);
  assert.equal(internals.turnUsage.has("thread-1\u0000turn-first"), false);
  internals.clearSessionTurnUsage("thread-1");
  assert.equal(internals.turnUsage.has("thread-1\u0000turn-second"), false);
  assert.equal(internals.turnUsage.has("another-thread\u0000turn-second"), true);
});

test("Codex failed turns release only the matching turn usage and ignore another thread's completion", () => {
  const runtime = new CodexRuntime();
  const internals = runtime as unknown as {
    handleNativeQueueEvent(session: unknown, event: { method: string; params: unknown }): void;
    turnUsage: Map<string, unknown>;
  };
  const failure: Error[] = [];
  const session = {
    threadId: "thread-a", nativeActiveId: "message-a", restoredStatus: "working", onStatusChange: (_status: string) => {},
    turnOptions: turnOptions("/tmp", "agent-a", "/tmp/guard", "/tmp/state"), guardLaunchPaths: undefined,
    nativeMessages: new Map([[
      "message-a", { turnId: "turn-a", output: "", resolve: () => {}, reject: (error: Error) => failure.push(error) },
    ]]),
  };
  internals.handleNativeQueueEvent(session, { method: "thread/tokenUsage/updated", params: {
    threadId: "thread-a", turnId: "turn-a", tokenUsage: { last: { inputTokens: 7 } },
  } });
  internals.handleNativeQueueEvent(session, { method: "turn/completed", params: {
    threadId: "thread-b", turn: { id: "turn-a", status: "failed" },
  } });
  assert.equal(session.restoredStatus, "working");
  assert.equal(session.nativeMessages.has("message-a"), true);
  assert.equal(internals.turnUsage.has("thread-a\u0000turn-a"), true);

  internals.handleNativeQueueEvent(session, { method: "turn/completed", params: {
    threadId: "thread-a", turn: { id: "turn-a", status: "failed", error: { message: "synthetic failure" } },
  } });
  assert.equal(session.restoredStatus, "idle");
  assert.equal(session.nativeMessages.has("message-a"), false);
  assert.equal(internals.turnUsage.has("thread-a\u0000turn-a"), false);
  assert.match(failure[0]?.message ?? "", /Codex turn failed: synthetic failure/);
});

test("Codex app-server exit rejects an acknowledged direct turn and returns the session to idle", async t => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "nemo-codex-exit-during-turn-"));
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const child = Object.assign(new EventEmitter(), { stdout, stderr, pid: undefined, stdin: {
    write(data: string, callback?: (error?: Error | null) => void) {
      const request = JSON.parse(data) as { id?: number; method?: string };
      if (request.id !== undefined) {
        const result = request.method === "turn/start" ? { turn: { id: "turn-crash" } } : {};
        setImmediate(() => {
          stdout.write(`${JSON.stringify({ id: request.id, result })}\n`);
          if (request.method === "turn/start") setImmediate(() => child.emit("exit", 1, null));
        });
      }
      callback?.(null);
    },
  } });
  const runtime = new CodexRuntime({ findExecutable: async () => "/codex", spawn: () => child as never }, workspace);
  const internals = runtime as unknown as {
    startAppServer(cwd: string): Promise<{
      threadId: string; restoredStatus: "idle" | "working" | null;
      onStatusChange?: (status: "idle" | "working") => void;
    }>;
    sessions: Map<string, unknown>;
  };
  try {
    const guard = await mockTrustedGuard(t, workspace);
    const session = await internals.startAppServer(workspace);
    session.threadId = "thread-crash";
    session.restoredStatus = "working";
    const statuses: string[] = [];
    session.onStatusChange = status => statuses.push(status);
    internals.sessions.set("agent-crash", session);

    await assert.rejects(runtime.runTurn(turnOptions(workspace, "agent-crash", guard.hookPath, guard.statePath)),
      /Codex app-server exited \(1\)/);
    assert.equal(session.restoredStatus, "idle");
    assert.deepEqual(statuses, ["idle"]);
    assert.equal(internals.sessions.has("agent-crash"), false, "a dead app-server is not reused for the next turn");
  } finally {
    stdout.destroy();
    stderr.destroy();
    await rm(workspace, { recursive: true, force: true });
  }
});

test("direct and queued Codex paths share tool field decoding but retain their event filters", async t => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "nemo-codex-tool-events-"));
  const runtime = new CodexRuntime();
  const sessions = new Map<string, ReturnType<typeof fakeSession>>();
  (runtime as unknown as { getSession(options: TurnOptions): Promise<unknown> }).getSession = async options => {
    let session = sessions.get(options.agentId);
    if (!session) { session = fakeSession(false, true); sessions.set(options.agentId, session); }
    return session;
  };
  const updates: import("../types.js").ToolCallUpdate[] = [];
  try {
    const guard = await mockTrustedGuard(t, workspace);
    await assert.rejects(runtime.runTurn(turnOptions(workspace, "direct-agent", guard.hookPath, guard.statePath), undefined,
      update => updates.push(update)), /Codex turn failed: synthetic failure/);

    const queuedUpdates: import("../types.js").ToolCallUpdate[] = [];
    const queuedSession = {
      threadId: "thread-queued", nativeActiveId: null, nativeMessages: new Map([[
        "message-queued", { turnId: null, output: "", resolve: () => {}, reject: () => {}, onToolCall: (update: import("../types.js").ToolCallUpdate) => queuedUpdates.push(update) },
      ]]),
      restoredStatus: "idle", onStatusChange: (_status: string) => {}, turnOptions: undefined, guardLaunchPaths: undefined,
    };
    const internals = runtime as unknown as { handleNativeQueueEvent(session: unknown, event: { method: string; params: unknown }): void };
    internals.handleNativeQueueEvent(queuedSession, { method: "item/started", params: { item: { type: "userMessage", clientId: "message-queued" } } });
    internals.handleNativeQueueEvent(queuedSession, { method: "item/started", params: { item: { id: "assistant-reply", type: "agentMessage" } } });
    internals.handleNativeQueueEvent(queuedSession, { method: "item/agentMessage/delta", params: { delta: "Assistant reply text." } });
    internals.handleNativeQueueEvent(queuedSession, { method: "item/completed", params: { item: { id: "assistant-reply", type: "agentMessage", text: "Assistant reply text." } } });
    internals.handleNativeQueueEvent(queuedSession, { method: "item/started", params: { item: { id: "shared-tool", type: "commandExecution", command: "printf ok", arguments: { command: "printf ok" } } } });
    internals.handleNativeQueueEvent(queuedSession, { method: "item/completed", params: { item: { id: "shared-tool", type: "commandExecution", command: "printf ok", arguments: { command: "printf ok" }, aggregatedOutput: "queued aggregate", output: "queued fallback", status: "completed" } } });
    internals.handleNativeQueueEvent(queuedSession, { method: "item/started", params: { item: { id: "queued-extra", type: "futureTool" } } });
    internals.handleNativeQueueEvent(queuedSession, { method: "item/started", params: { item: { type: "futureTool" } } });
    internals.handleNativeQueueEvent(queuedSession, { method: "item/started", params: { item: { id: "queued-output-fallback", type: "commandExecution", command: "printf fallback" } } });
    internals.handleNativeQueueEvent(queuedSession, { method: "item/completed", params: { item: { id: "queued-output-fallback", type: "commandExecution", command: "printf fallback", output: "fallback output", status: "completed" } } });
    internals.handleNativeQueueEvent(queuedSession, { method: "item/started", params: { item: { id: "queued-error-fallback", type: "commandExecution", command: "false" } } });
    internals.handleNativeQueueEvent(queuedSession, { method: "item/completed", params: { item: { id: "queued-error-fallback", type: "commandExecution", command: "false", error: "synthetic command error", status: "failed" } } });

    const sharedCommand = { name: "Run command", arguments: { command: "printf ok", details: { providerTool: "printf ok", providerEventType: "commandExecution", providerArguments: { command: "printf ok" } } } };
    assert.deepEqual(updates, [
      { callId: "shared-tool", ...sharedCommand, result: null, status: "running" },
      { callId: "shared-tool", ...sharedCommand, result: "direct aggregate", status: "done" },
    ]);
    assert.deepEqual(queuedUpdates.slice(0, 3), [
      { callId: "shared-tool", ...sharedCommand, result: null, status: "running" },
      { callId: "shared-tool", ...sharedCommand, result: "queued aggregate", status: "done" },
      { callId: "queued-extra", name: "futureTool", arguments: null, result: null, status: "running" },
    ]);
    assert.equal((queuedSession.nativeMessages.get("message-queued") as { output: string }).output, "Assistant reply text.");
    assert.equal(queuedUpdates.some(update => update.callId === "assistant-reply"), false, "assistant message lifecycle events stay chat text, not tool chips");
    assert.notEqual(queuedUpdates[3]?.callId, "", "queued events retain the native fallback ID for items without an ID");
    assert.equal(queuedUpdates[4]?.result, null);
    assert.equal(queuedUpdates[5]?.result, "fallback output");
    assert.equal(queuedUpdates[6]?.status, "running");
    assert.equal(queuedUpdates[7]?.result, "synthetic command error");
    assert.equal(queuedUpdates[7]?.status, "failed");
  } finally {
    await Promise.all([...sessions.values()].map(session => session.stop()));
    await rm(workspace, { recursive: true, force: true });
  }
});

test("Codex failures include only the current agent turn's bounded stderr", async t => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "nemo-codex-diagnostics-"));
  const runtime = new CodexRuntime();
  const runtimeInternals = runtime as unknown as {
    turnUsage: Map<string, unknown>;
    handleNativeQueueEvent(session: unknown, event: { method: string; params: unknown }): void;
  };
  const sessions = new Map<string, ReturnType<typeof fakeSession>>();
  (runtime as unknown as { getSession(options: TurnOptions): Promise<unknown> }).getSession = async options => {
    let session = sessions.get(options.agentId);
    if (!session) {
      session = fakeSession(options.agentId === "agent-a", false, (current, event) => runtimeInternals.handleNativeQueueEvent(current, event));
      sessions.set(options.agentId, session);
    }
    return session;
  };
  try {
    const { hookPath: guardHookPath, statePath } = await mockTrustedGuard(t, workspace);
    await assert.rejects(runtime.runTurn(turnOptions(workspace, "agent-a", guardHookPath, statePath)), error => {
      assert.match((error as Error).message, /Codex turn failed: synthetic failure/);
      assert.match((error as Error).message, /Provider stderr: codex child failure api_key=\[redacted\]/);
      assert.doesNotMatch((error as Error).message, /old-provider-secret/);
      return true;
    });
    await assert.rejects(runtime.runTurn(turnOptions(workspace, "agent-a", guardHookPath, statePath)), error => {
      assert.match((error as Error).message, /Codex turn failed: synthetic failure/);
      assert.doesNotMatch((error as Error).message, /Provider stderr:|old-provider-secret/);
      return true;
    });
    await assert.rejects(runtime.runTurn(turnOptions(workspace, "agent-b", guardHookPath, statePath)), error => {
      assert.match((error as Error).message, /Codex turn failed: synthetic failure/);
      assert.doesNotMatch((error as Error).message, /Provider stderr:|old-provider-secret/);
      return true;
    });
    assert.equal(runtimeInternals.turnUsage.size, 0, "usage from each failed direct turn is discarded");
  } finally {
    await Promise.all([...sessions.values()].map(session => session.stop()));
    await rm(workspace, { recursive: true, force: true });
  }
});

async function mockTrustedGuard(t: import("node:test").TestContext, workspace: string) {
  const hookPath = path.join(workspace, "guard-hook.js");
  const statePath = path.join(workspace, "codex-guard-state.json");
  const shimPath = path.join(workspace, "nemo-guard.cmd");
  const shimSha256 = "a".repeat(64);
  // Satisfy the runtime receipt check without installing a shared Windows shim.
  t.mock.method(windowsCodexGuardShim, "describe", async (scriptPath: string) => ({
    command: shimPath, path: shimPath, directory: workspace, content: "synthetic shim",
    sha256: shimSha256, nodePath: "synthetic node", scriptPath, scriptSha256: "b".repeat(64),
  }));
  t.mock.method(windowsCodexGuardShim, "verify", async () => true);
  await writeFile(hookPath, "// synthetic test hook\n");
  await writeFile(statePath, JSON.stringify({
    workspaces: { [await realpath(workspace)]: { shimPath, shimSha256, shimTrusted: true } },
  }));
  return { hookPath, statePath };
}

function fakeSession(includeDiagnostic: boolean, emitToolEvents = false,
  onNativeEvent?: (session: unknown, event: { method: string; params: unknown }) => void,
  completionStatus: "failed" | "completed" = "failed") {
  const stderr = new StderrTail();
  const pending = new Map<number, { resolve(value: unknown): void; reject(error: Error): void; timer?: NodeJS.Timeout }>();
  const requests: Array<{ method: string; params: Record<string, unknown> }> = [];
  let nextId = 0;
  let turn = 0;
  const session: {
    child: { stdin: { write(data: string, callback?: (error?: Error | null) => void): void } };
    stderr: StderrTail;
    pending: typeof pending;
    nextId: number;
    threadId: string;
    busy: boolean;
    nativeMessages: Map<string, unknown>;
    nativeActiveId: string | null;
    requests: typeof requests;
    onModel: ((model: string) => void) | undefined;
    onToolCall: ((update: import("../types.js").ToolCallUpdate) => void) | undefined;
    cancelTurn: ((error: Error) => void) | undefined;
    notify(message: { method?: string; params?: unknown }): void;
    stop(): Promise<void>;
  } = {
    child: { stdin: { write(data, callback) {
      const message = JSON.parse(data) as { id: number; method: string; params?: Record<string, unknown> };
      requests.push({ method: message.method, params: message.params ?? {} });
      if (message.method === "turn/start") {
        const id = ++turn;
        if (includeDiagnostic && id === 1) stderr.append("codex child failure api_key=old-provider-secret\n");
        pending.get(message.id)?.resolve({ turn: { id: `turn-${id}` } });
        setImmediate(() => {
          const usage = { method: "thread/tokenUsage/updated", params: { threadId: "thread-1", turnId: `turn-${id}`, tokenUsage: { last: { inputTokens: 2 } } } };
          onNativeEvent?.(session, usage);
          session.notify(usage);
          if (emitToolEvents) {
            for (const event of [
              { method: "item/started", params: { item: { id: "shared-tool", type: "commandExecution", command: "printf ok", arguments: { command: "printf ok" } } } },
              { method: "item/completed", params: { item: { id: "shared-tool", type: "commandExecution", command: "printf ok", arguments: { command: "printf ok" }, aggregatedOutput: "direct aggregate", output: "direct fallback", status: "completed" } } },
              { method: "item/started", params: { item: { id: "direct-extra", type: "futureTool" } } },
              { method: "item/started", params: { item: { type: "commandExecution" } } },
            ]) {
              onNativeEvent?.(session, event);
              session.notify(event);
            }
          }
          const completed = { method: "turn/completed", params: {
            threadId: "thread-1", turn: { id: `turn-${id}`, status: completionStatus, ...(completionStatus === "failed" ? { error: { message: "synthetic failure" } } : {}) },
          } };
          onNativeEvent?.(session, completed);
          session.notify(completed);
        });
      }
      callback?.(null);
    } } },
    stderr, pending, nextId, threadId: "thread-1", busy: false, cancelTurn: undefined, notify: () => {},
    nativeMessages: new Map(), nativeActiveId: null, onModel: undefined, onToolCall: undefined, stop: async () => {},
    requests,
  };
  return session;
}

function turnOptions(workspace: string, agentId: string, guardHookPath: string, codexGuardStatePath: string): TurnOptions {
  return {
    agentId, workspace, prompt: "fail", conversationId: null, permissionProfile: "command",
    mcpConfigPath: "mcp", hookConfigPath: "hooks", mcpServerPath: "server", guardHookPath,
    ipcEndpoint: "ipc", agentToken: "token", privateConfigRoot: "private", guardEvidencePath: "evidence",
    codexGuardStatePath,
  };
}
