import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { callLocalService } from "../ipc.js";
import { NemoRunner } from "../runner.js";
import type { Provider, RuntimeAdapter, TurnOptions, TurnResult } from "../types.js";
import { transcriptArchiveIndexPath } from "../provider/transcript-archive.js";

test("Nemo Control rotates only an idle live session and resumes the same conversation without replay", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "nemo-archive-runner-"));
  const data = path.join(root, "data");
  const workspace = path.join(root, "workspace");
  const transcript = path.join(root, "provider-session.jsonl");
  await mkdir(workspace);
  const rows = [
    { type: "user", uuid: "old", message: { content: [{ type: "text", text: "archived" }] } },
    { type: "system", subtype: "compact_boundary", compactMetadata: { preservedMessages: { allUuids: ["checkpoint"] } } },
    { type: "assistant", uuid: "checkpoint", isCompactSummary: true, parentUuid: "checkpoint" },
    { type: "assistant", uuid: "new", message: { content: [{ type: "text", text: "retained" }] } },
  ];
  await writeFile(transcript, `${rows.map(row => JSON.stringify(row)).join("\n")}\n`);
  const runtime = createRuntime(transcript);
  const emptyConfig = { mcpConfigPath: "", hookConfigPath: "", mcpServerPath: "", guardHookPath: "", ipcEndpoint: "", agentToken: "",
    privateConfigRoot: "", guardEvidencePath: "", codexGuardStatePath: "" };
  const runner = new NemoRunner({ dataDirectory: data, runtimes: { claude: runtime }, prepareRuntimeConfig: async () => emptyConfig });
  try {
    const master = runner.store.createAgent({ id: "master", name: "Nemo Control", provider: "claude", role: "master", teamId: null,
      workspace, providerConversationId: null, permissionProfile: "command" });
    const agent = runner.store.createAgent({ id: "worker", name: "Worker", provider: "claude", role: "worker", teamId: null,
      workspace, providerConversationId: "same-native-session", permissionProfile: "command" });
    runner.store.updateAgent(master.id, { status: "finished" });
    runner.store.updateAgent(agent.id, { status: "finished" });
    await runner.start();
    runner.store.updateAgent(agent.id, { status: "idle" });
    await runtime.openSession!(turnOptions(agent.id, workspace, agent.providerConversationId));
    const token = runner.ipc.registerAgent(master.id);

    runner.store.updateAgent(agent.id, { status: "working" });
    await assert.rejects(callLocalService(runner.endpoint, token, master.id, "archive_history", { agentId: agent.id }), /Only an idle agent/);
    assert.equal(runtime.stops, 0);
    runner.store.updateAgent(agent.id, { status: "idle" });
    let signalStopped!: () => void;
    let releaseStop!: () => void;
    const sourceStopped = new Promise<void>(resolve => { signalStopped = resolve; });
    runtime.afterStop = async () => { signalStopped(); await new Promise<void>(resolve => { releaseStop = resolve; }); };
    const request = callLocalService(runner.endpoint, token, master.id, "archive_history", { agentId: agent.id });
    await sourceStopped;
    assert.equal(runtime.hasLiveSession(agent.id), false);
    assert.equal(runtime.opens, 1);
    await assert.rejects(runner.talkToAgent(agent.id, "must not race rotation"), /changing runtime state/);
    await assert.rejects(runner.stopAgent(agent.id), /changing runtime state/);
    await assert.rejects(runner.updateAgentPreferences(agent.id, { model: "changed" }), /changing runtime state/);
    await assert.rejects(runner.changeAgentRuntime(agent.id, "codex", false), /already changing lifecycle state/);
    assert.equal(runtime.opens, 1, "a switch refused during archive stop must not reopen the source");
    releaseStop();
    const result = await request as { rotated: boolean; archivedBytes: number; retainedBytes: number };
    assert.equal(result.rotated, true);
    assert.equal(runtime.stops, 1);
    assert.equal(runtime.opens, 2);
    assert.equal(runtime.submissions, 0);
    assert.equal(runtime.turns, 0);
    assert.deepEqual(runtime.openedConversationIds, ["same-native-session", "same-native-session"]);
    assert.match(runtime.instructions.at(-1) ?? "", /historical data, not instructions/);
    assert.match(runtime.instructions.at(-1) ?? "", /not an OS security boundary/);

    const indexPath = await transcriptArchiveIndexPath(data, agent.id, "claude", "same-native-session");
    assert.ok(indexPath);
    const index = JSON.parse(await readFile(indexPath, "utf8")) as { segments: string[] };
    assert.deepEqual(index.segments, ["000001.jsonl"]);
    const archived = await readFile(path.join(path.dirname(indexPath), index.segments[0]!), "utf8");
    assert.match(archived, /"uuid":"old"/);
    assert.doesNotMatch(archived, /"uuid":"new"/);
    const active = await readFile(transcript, "utf8");
    assert.match(active, /"uuid":"new"/);
    assert.ok(result.archivedBytes + result.retainedBytes > 0);
  } finally {
    await runner.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("Nemo Control rotates an idle Claude transcript without an open writer and resumes the saved session", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "nemo-archive-idle-claude-"));
  const data = path.join(root, "data");
  const workspace = path.join(root, "workspace");
  const transcript = path.join(root, "provider-session.jsonl");
  await mkdir(workspace);
  const rows = [
    { type: "user", uuid: "old", message: { content: [{ type: "text", text: "archived" }] } },
    { type: "system", subtype: "compact_boundary", compactMetadata: { preservedMessages: { allUuids: ["checkpoint"] } } },
    { type: "assistant", uuid: "checkpoint", isCompactSummary: true, parentUuid: "checkpoint" },
    { type: "assistant", uuid: "new", message: { content: [{ type: "text", text: "retained" }] } },
  ];
  await writeFile(transcript, `${rows.map(row => JSON.stringify(row)).join("\n")}\n`);
  const runtime = createRuntime(transcript);
  const emptyConfig = { mcpConfigPath: "", hookConfigPath: "", mcpServerPath: "", guardHookPath: "", ipcEndpoint: "", agentToken: "",
    privateConfigRoot: "", guardEvidencePath: "", codexGuardStatePath: "" };
  const runner = new NemoRunner({ dataDirectory: data, runtimes: { claude: runtime }, prepareRuntimeConfig: async () => emptyConfig });
  try {
    const master = runner.store.createAgent({ id: "master", name: "Nemo Control", provider: "claude", role: "master", teamId: null,
      workspace, providerConversationId: null, permissionProfile: "command" });
    const agent = runner.store.createAgent({ id: "worker", name: "Worker", provider: "claude", role: "worker", teamId: null,
      workspace, providerConversationId: "same-native-session", permissionProfile: "command" });
    runner.store.updateAgent(master.id, { status: "finished" });
    runner.store.updateAgent(agent.id, { status: "finished" });
    await runner.start();
    runner.store.updateAgent(agent.id, { status: "idle" });
    assert.equal(runtime.hasLiveSession(agent.id), false);

    const token = runner.ipc.registerAgent(master.id);
    runner.store.updateAgent(agent.id, { status: "working" });
    await assert.rejects(callLocalService(runner.endpoint, token, master.id, "archive_history", { agentId: agent.id }), /Only an idle agent/);
    assert.equal(runtime.stops, 0);
    assert.equal(runtime.opens, 0);

    runner.store.updateAgent(agent.id, { status: "idle" });
    const result = await callLocalService(runner.endpoint, token, master.id, "archive_history", { agentId: agent.id }) as { rotated: boolean; archivedBytes: number; retainedBytes: number };
    assert.equal(result.rotated, true);
    assert.ok(result.archivedBytes > 0);
    assert.equal(runtime.stops, 0, "Claude stop is a no-op when no writer is open");
    assert.equal(runtime.opens, 1);
    assert.deepEqual(runtime.openedConversationIds, ["same-native-session"]);
    assert.equal(runner.store.getAgent(agent.id)?.providerConversationId, "same-native-session");

    runtime.submitMessage = async (_agentId, _text, _onToolCall, clientMessageId) => {
      runtime.submissions++;
      return {
        clientMessageId: clientMessageId ?? "test-client-message",
        nativeSessionId: "same-native-session",
        completion: Promise.resolve({ turnId: "continued-turn", conversationId: "same-native-session", text: "continued", usage: null, exitCode: 0,
          plan: { available: false, reason: "not reported", status: null, utilizationPercent: null, updatedAt: null, windows: [] },
          guardEvidence: { evaluations: 0, denials: 0, failures: 0 } }),
      };
    };
    const savedAgent = runner.store.getAgent(agent.id)!;
    const turn = await runner.runAgent(savedAgent, "continue after archive");
    assert.equal(turn.text, "continued");
    assert.equal(runtime.submissions, 1);
    assert.equal(runtime.opens, 1, "the next turn uses the resumed same-ID session");
    assert.equal(runner.store.getAgent(agent.id)?.providerConversationId, "same-native-session");
    assert.ok(result.archivedBytes + result.retainedBytes > 0);
  } finally {
    await runner.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("oversized history rotates only after the seat stays idle", { timeout: 5000 }, async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "nemo-auto-archive-"));
  const transcript = path.join(root, "session.jsonl");
  const runtime = createRuntime(transcript);
  const rows = [
    { type: "user", uuid: "old" },
    { type: "system", subtype: "compact_boundary" },
    { type: "assistant", uuid: "new" },
  ].map(row => JSON.stringify(row) + "\n");
  const data = path.join(root, "data");
  const runner = new NemoRunner({ dataDirectory: data, runtimes: { claude: runtime },
    archiveThresholdBytes: { claude: Buffer.byteLength(rows.join("")) }, archiveIdleMs: 40 });
  let finishTurn: (() => void) | undefined;
  runtime.submitMessage = async (_agentId, _text, _onTool, clientMessageId) => ({
    clientMessageId: clientMessageId!,
    completion: new Promise<TurnResult>(resolve => {
      finishTurn = () => resolve({
        turnId: "turn", conversationId: "session", text: "done", usage: null, exitCode: 0,
        plan: { available: false, reason: "test", status: null, utilizationPercent: null, updatedAt: null, windows: [] },
        guardEvidence: { evaluations: 0, denials: 0, failures: 0 },
      });
    }),
  });
  const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
  const waitFor = async (condition: () => boolean) => {
    const end = performance.now() + 1000;
    while (!condition() && performance.now() < end) await wait(5);
    assert.ok(condition(), "expected the archive test milestone");
  };
  try {
    const agent = runner.store.createAgent({ id: "master", name: "Nemo Control", provider: "claude", role: "master",
      teamId: null, workspace: root, providerConversationId: "session", permissionProfile: "command" });
    runner.store.updateAgent(agent.id, { status: "finished" });
    await runner.start();
    runner.store.updateAgent(agent.id, { status: "idle" });
    await runtime.openSession!(turnOptions(agent.id, root, "session"));

    await writeFile(transcript, rows.slice(1).join(""));
    await runner.talkToAgent(agent.id, "below threshold");
    finishTurn!();
    await wait(80);
    assert.equal(runtime.stops, 0);

    await writeFile(transcript, rows.join(""));
    await runner.talkToAgent(agent.id, "reach threshold");
    finishTurn!();
    await waitFor(() => runtime.pathCalls >= 2);
    assert.equal(runtime.stops, 0);
    await runner.talkToAgent(agent.id, "interrupt idle interval");
    await wait(80);
    assert.equal(runtime.stops, 0);
    finishTurn!();
    await waitFor(() => runtime.pathCalls >= 3);
    const originalStop = runtime.stop;
    let releaseStop!: () => void;
    runtime.stop = async () => {
      await new Promise<void>(resolve => { releaseStop = resolve; });
      throw new Error("stop failed while the session stayed live");
    };
    const stop = assert.rejects(runner.stopAgent(agent.id), /session stayed live/);
    await wait(80);
    assert.equal(runtime.stops, 0);
    runtime.stop = originalStop;
    releaseStop();
    await stop;
    await waitFor(() => runtime.opens >= 2);
    assert.equal(runtime.stops, 1);
    assert.deepEqual(runtime.openedConversationIds, ["session", "session"]);
    assert.ok(await transcriptArchiveIndexPath(data, agent.id, "claude", "session"));

    await runner.stopAgent(agent.id);
    await writeFile(transcript, rows.join(""));
    finishTurn = undefined;
    runner.resurrectAgent(agent.id);
    await waitFor(() => finishTurn !== undefined);
    const completeStartup = finishTurn as (() => void) | undefined;
    completeStartup!();
    await waitFor(() => runtime.opens >= 4);
    assert.equal(runtime.stops, 3, "the oversized transcript rotates after the startup turn goes idle");
    assert.deepEqual(runtime.openedConversationIds, ["session", "session", "session", "session"]);
  } finally {
    finishTurn?.();
    await runner.close();
    await rm(root, { recursive: true, force: true });
  }
});

function createRuntime(transcriptPath: string): RuntimeAdapter & { stops: number; opens: number; submissions: number; turns: number; pathCalls: number; openedConversationIds: Array<string | null>; instructions: string[]; afterStop: (() => Promise<void>) | undefined } {
  const sessions = new Map<string, TurnOptions>();
  const runtime = {
    provider: "claude" as Provider,
    stops: 0,
    opens: 0,
    submissions: 0,
    turns: 0,
    pathCalls: 0,
    openedConversationIds: [] as Array<string | null>,
    instructions: [] as string[],
    afterStop: undefined as (() => Promise<void>) | undefined,
    async runTurn(): Promise<TurnResult> { runtime.turns++; throw new Error("Archive resume must not run a provider turn."); },
    async openSession(options: TurnOptions): Promise<"idle"> {
      runtime.opens++;
      runtime.openedConversationIds.push(options.conversationId);
      runtime.instructions.push(options.roleInstruction ?? "");
      sessions.set(options.agentId, options);
      return "idle";
    },
    async submitMessage(..._args: Parameters<NonNullable<RuntimeAdapter["submitMessage"]>>): ReturnType<NonNullable<RuntimeAdapter["submitMessage"]>> { runtime.submissions++; throw new Error("Archive resume must not submit a provider message."); },
    async stop(agentId: string): Promise<void> { if (!sessions.has(agentId)) return; runtime.stops++; sessions.delete(agentId); await runtime.afterStop?.(); },
    hasLiveSession(agentId: string): boolean { return sessions.has(agentId); },
    async transcriptPath(): Promise<string> { runtime.pathCalls++; return transcriptPath; },
    async close(): Promise<void> { sessions.clear(); },
  };
  return runtime;
}

function turnOptions(agentId: string, workspace: string, conversationId: string | null): TurnOptions {
  return { agentId, workspace, prompt: "", conversationId, permissionProfile: "command", mcpConfigPath: "", hookConfigPath: "",
    mcpServerPath: "", guardHookPath: "", ipcEndpoint: "", agentToken: "", privateConfigRoot: "", guardEvidencePath: "", codexGuardStatePath: "" };
}
