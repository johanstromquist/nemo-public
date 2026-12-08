import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { callLocalService } from "../ipc.js";
import { NemoRunner } from "../runner.js";
import type { NativeHistoryItem, Provider, ProviderModelCatalog, RuntimeAdapter, TurnOptions, TurnResult } from "../types.js";

const plan: TurnResult["plan"] = { available: false, reason: "test", status: null, utilizationPercent: null, updatedAt: null, windows: [] };

test("runtime switch previews read-only, preserves identity/history, and does not replay old inputs", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "nemo-runtime-switch-"));
  const claude = new SwitchRuntime("claude");
  const codex = new SwitchRuntime("codex");
  const runner = makeRunner(root, claude, codex);
  try {
    await runner.start();
    runner.store.updateBuiltinRole({ key: "team-lead", claudeModel: "claude-lead", codexModel: "codex-lead", instructions: "", defaultProvider: "claude" });
    const { master, lead } = createTeam(runner, root, "claude", "claude-thread");
    const delivery = { id: "old-delivery", senderId: master.id, recipientId: lead.id };
    claude.histories.set("claude-thread", [
      historyItem("claude-thread", "prior-user", "user", "prior user work"),
      historyItem("claude-thread", "claude-reply", "assistant", "Claude history"),
      historyItem("claude-thread", "old-delivery-native", "user", "Message from Control: delivered before switch", undefined, delivery),
    ]);
    runner.store.recordNativeMessageLocator({ messageId: delivery.id, senderId: master.id, recipientId: lead.id, sessionId: "claude-thread",
      createdAt: "2026-12-02T00:00:00.000Z" });
    claude.live.add(lead.id);
    const token = runner.ipc.registerAgent(master.id);
    const before = runner.store.getAgent(lead.id)!;
    const preview = await callLocalService(runner.endpoint, token, master.id, "change_runtime", { agentId: lead.id, to: "codex" }) as Record<string, unknown>;
    assert.equal(preview.dry_run, true);
    assert.equal(preview.safety_verdict, "would pass");
    assert.equal(runner.store.getAgent(lead.id)?.provider, "claude");
    assert.equal(claude.stopCalls, 0);
    assert.equal(codex.submissions.length, 0);

    assert.equal(preview.model, "codex-lead");
    let signalStop!: () => void;
    let releaseStop!: () => void;
    const stopping = new Promise<void>(resolve => { signalStop = resolve; });
    claude.beforeStop = async () => { signalStop(); await new Promise<void>(resolve => { releaseStop = resolve; }); };
    const switchRequest = runner.changeAgentRuntime(lead.id, "codex", false, "codex-selected");
    await stopping;
    await assert.rejects(runner.talkToAgent(lead.id, "racing input"), /changing runtime state/);
    releaseStop();
    const switched = await switchRequest as Record<string, unknown>;
    const after = runner.store.getAgent(lead.id)!;
    assert.equal(switched.ok, true);
    assert.equal(after.id, before.id);
    assert.equal(after.role, before.role);
    assert.equal(after.teamId, before.teamId);
    assert.equal(after.parentId, before.parentId);
    assert.equal(after.provider, "codex");
    assert.equal(after.providerConversationId, "codex-thread-1");
    assert.equal(after.model, "codex-selected");
    assert.equal(after.modelOverride, true);
    assert.equal(codex.openOptions[0]?.model, "codex-selected");
    assert.deepEqual(runner.store.nativeSessionsFor(lead.id).map(session => [session.provider, session.sessionId]), [
      ["claude", "claude-thread"], ["codex", "codex-thread-1"],
    ]);
    assert.equal(codex.submissions.length, 1);
    assert.match(codex.submissions[0]!.prompt, /startup check/);
    assert.equal(codex.submissions.some(item => item.prompt.includes("prior user work")), false);

    const page = await runner.conversationHistoryPage(lead.id);
    assert.deepEqual(page.items.filter(item => item.kind === "entry").map(item => item.entry.text), ["prior user work", "Claude history"]);
    assert.deepEqual(claude.historyReads, ["claude-thread"]);
    assert.deepEqual(codex.historyReads, ["codex-thread-1"]);
    const sentHistory = await callLocalService(runner.endpoint, token, master.id, "list_messages") as { messages: Array<{ text: string }> };
    assert.deepEqual(sentHistory.messages.map(message => message.text), ["delivered before switch"]);
    assert.ok(claude.historyReads.includes("claude-thread"), "an old delivery is decoded by its saved Claude session provider");
  } finally { await runner.close(); await rm(root, { recursive: true, force: true }); }
});

test("runtime switch refuses active turns before stopping the source", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "nemo-runtime-switch-busy-"));
  const claude = new SwitchRuntime("claude");
  const codex = new SwitchRuntime("codex");
  const runner = makeRunner(root, claude, codex);
  try {
    await runner.start();
    const { master, lead } = createTeam(runner, root, "claude", "claude-thread");
    claude.live.add(lead.id);
    runner.store.updateAgent(lead.id, { status: "working" });
    const token = runner.ipc.registerAgent(master.id);
    await assert.rejects(callLocalService(runner.endpoint, token, master.id, "change_runtime",
      { agentId: lead.id, to: "codex", dry_run: false }), /must be idle/);
    assert.equal(claude.stopCalls, 0);
    assert.equal(runner.store.getAgent(lead.id)?.provider, "claude");
  } finally { await runner.close(); await rm(root, { recursive: true, force: true }); }
});

test("runtime switch dry-run and live validation refuse Codex workspaces outside the configured root before stopping the source", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "nemo-runtime-switch-workspace-"));
  const data = path.join(root, "data");
  const nemoWorkspace = path.join(root, "nemo-workspace");
  const outsideWorkspace = path.join(root, "outside-workspace");
  await mkdir(nemoWorkspace);
  await mkdir(outsideWorkspace);
  const claude = new SwitchRuntime("claude");
  const codex = new SwitchRuntime("codex");
  const runner = makeRunner(data, claude, codex);
  try {
    await runner.start();
    const master = runner.store.createAgent({ id: "master", name: "Control", provider: "claude", role: "master", teamId: null, workspace: nemoWorkspace, providerConversationId: "master-thread", permissionProfile: "command" });
    const team = runner.store.createTeam("team", "Team");
    const lead = runner.store.createTeamLead({ id: "lead", name: "Lead", provider: "claude", role: "lead", teamId: team.id, workspace: outsideWorkspace, providerConversationId: "claude-thread", permissionProfile: "command" });
    claude.live.add(lead.id);
    const token = runner.ipc.registerAgent(master.id);

    const preview = await callLocalService(runner.endpoint, token, master.id, "change_runtime",
      { agentId: lead.id, to: "codex" }) as Record<string, unknown>;
    assert.match(String(preview.safety_verdict), /would refuse: Codex guard setup refused workspace outside Nemo's workspace/);
    await assert.rejects(callLocalService(runner.endpoint, token, master.id, "change_runtime",
      { agentId: lead.id, to: "codex", dry_run: false }), /Codex guard setup refused workspace outside Nemo's workspace/);
    assert.equal(claude.stopCalls, 0);
    assert.equal(claude.live.has(lead.id), true);
    assert.equal(codex.openOptions.length, 0);
    assert.equal(runner.store.getAgent(lead.id)?.provider, "claude");
  } finally { await runner.close(); await rm(root, { recursive: true, force: true }); }
});

test("runtime switch rolls back after target startup failure and reports failed source recovery", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "nemo-runtime-switch-rollback-"));
  const claude = new SwitchRuntime("claude");
  const codex = new SwitchRuntime("codex");
  codex.failOpen = true;
  codex.openFailureMessage = "Codex target startup failed api_key=synthetic-codex-secret";
  const runner = makeRunner(root, claude, codex);
  try {
    await runner.start();
    const { master, lead } = createTeam(runner, root, "claude", "claude-thread");
    claude.live.add(lead.id);
    const token = runner.ipc.registerAgent(master.id);
    await assert.rejects(callLocalService(runner.endpoint, token, master.id, "change_runtime",
      { agentId: lead.id, to: "codex", dry_run: false }), error => {
      assert.match((error as Error).message, /original claude session was restored/);
      assert.match((error as Error).message, /Codex target startup failed api_key=\[redacted\]/);
      assert.doesNotMatch((error as Error).message, /synthetic-codex-secret/);
      return true;
    });
    assert.equal(runner.store.getAgent(lead.id)?.provider, "claude");
    assert.equal(runner.store.getAgent(lead.id)?.providerConversationId, "claude-thread");
    assert.deepEqual(runner.store.nativeSessionsFor(lead.id).map(session => [session.provider, session.sessionId]), [["claude", "claude-thread"]]);
    assert.equal(claude.live.has(lead.id), true);
    assert.equal(claude.submissions.length, 0, "restoring the saved source session does not replay prior messages");

    codex.failOpen = true;
    claude.failOpen = true;
    claude.openFailureMessage = "Claude source recovery failed api_key=synthetic-claude-secret";
    await assert.rejects(callLocalService(runner.endpoint, token, master.id, "change_runtime",
      { agentId: lead.id, to: "codex", dry_run: false }), error => {
      const message = (error as Error).message;
      assert.match(message, /Codex target startup failed api_key=\[redacted\]/);
      assert.match(message, /original claude session could not be restored: Claude source recovery failed api_key=\[redacted\]/);
      assert.doesNotMatch(message, /synthetic-(?:codex|claude)-secret/);
      return true;
    });
    assert.equal(runner.store.getAgent(lead.id)?.provider, "claude");
    assert.equal(claude.live.has(lead.id), false);

    claude.beforeStop = async () => { runner.store.updateAgent(lead.id, { status: "working" }); };
    await assert.rejects(callLocalService(runner.endpoint, token, master.id, "change_runtime",
      { agentId: lead.id, to: "codex", dry_run: false }), error => {
      const message = (error as Error).message;
      assert.match(message, /failed before target start: The agent became active or its turn state became unresolved before the runtime switch/);
      assert.match(message, /original claude session could not be restored: Claude source recovery failed api_key=\[redacted\]/);
      assert.doesNotMatch(message, /synthetic-claude-secret/);
      return true;
    });
  } finally { await runner.close(); await rm(root, { recursive: true, force: true }); }
});

function catalogWithLevels(levels: string[] | undefined): () => Promise<ProviderModelCatalog> {
  return async () => ({ defaultModel: "target-model", models: [{ value: "target-model", displayName: "Target", ...(levels ? { supportedEffortLevels: levels } : {}) }] });
}

test("runtime switch carries a user-set effort to the nearest level the target model supports", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "nemo-runtime-switch-effort-"));
  const claude = new SwitchRuntime("claude");
  const codex = new SwitchRuntime("codex");
  codex.listModels = catalogWithLevels(["low", "medium", "high", "xhigh"]);
  const runner = makeRunner(root, claude, codex);
  try {
    await runner.start();
    const { master, lead } = createTeam(runner, root, "claude", "claude-thread");
    runner.store.updateAgentPreferences(lead.id, { effort: "max" });
    claude.live.add(lead.id);
    const switched = await runner.changeAgentRuntime(lead.id, "codex", false) as Record<string, unknown>;
    const after = runner.store.getAgent(lead.id)!;
    assert.equal(after.provider, "codex");
    assert.equal(after.effortOverride, true, "the user's choice stays an override");
    assert.equal(after.effort, "xhigh", "max is not offered by the target, so the nearest supported level is used");
    assert.equal(codex.openOptions[0]?.effort, "xhigh", "the target session starts at the mapped level");
    assert.deepEqual(switched.effortChange, { mode: "user", previous: "max", applied: "xhigh" });
    assert.ok(master);
  } finally { await runner.close(); await rm(root, { recursive: true, force: true }); }
});

test("runtime switch leaves a role-driven effort following the role and drops an override the target cannot express", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "nemo-runtime-switch-effort-role-"));
  const claude = new SwitchRuntime("claude");
  const codex = new SwitchRuntime("codex");
  codex.listModels = catalogWithLevels(undefined);
  const runner = makeRunner(root, claude, codex);
  try {
    await runner.start();
    runner.store.updateBuiltinRole({ key: "team-lead", claudeModel: "claude-lead", codexModel: "codex-lead", claudeEffort: "high", codexEffort: "low", instructions: "", defaultProvider: "claude" });
    const { lead } = createTeam(runner, root, "claude", "claude-thread");
    claude.live.add(lead.id);
    const roleDriven = await runner.changeAgentRuntime(lead.id, "codex", false) as Record<string, unknown>;
    assert.equal(runner.store.getAgent(lead.id)?.effortOverride, false);
    assert.equal(codex.openOptions[0]?.effort, "low", "without an override the target uses the role's effort for its own harness");
    assert.deepEqual(roleDriven.effortChange, { mode: "role", previous: null, applied: null });

    runner.store.updateAgentPreferences(lead.id, { effort: "high" });
    codex.live.add(lead.id);
    await runner.changeAgentRuntime(lead.id, "claude", false);
    runner.store.updateAgentPreferences(lead.id, { effort: "high" });
    claude.live.add(lead.id);
    const dropped = await runner.changeAgentRuntime(lead.id, "codex", false) as Record<string, unknown>;
    assert.equal(runner.store.getAgent(lead.id)?.effortOverride, false, "a model that lists no levels cannot hold the override");
    assert.deepEqual(dropped.effortChange, { mode: "user", previous: "high", applied: null });
  } finally { await runner.close(); await rm(root, { recursive: true, force: true }); }
});

test("runtime switch keeps an Auto seat on Auto, maps its level to the target model and clamps it to the cap", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "nemo-runtime-switch-auto-"));
  const claude = new SwitchRuntime("claude");
  const codex = new SwitchRuntime("codex");
  codex.listModels = catalogWithLevels(["low", "medium", "high", "xhigh"]);
  const runner = makeRunner(root, claude, codex);
  try {
    await runner.start();
    const { lead } = createTeam(runner, root, "claude", "claude-thread");
    runner.store.updateAgentPreferences(lead.id, { effort: "auto" });
    runner.store.setAgentAutoEffort(lead.id, "max");
    claude.live.add(lead.id);
    const switched = await runner.changeAgentRuntime(lead.id, "codex", false) as Record<string, unknown>;
    const after = runner.store.getAgent(lead.id)!;
    assert.deepEqual([after.provider, after.effort, after.effortOverride, after.autoEffort], ["codex", "auto", true, "xhigh"], "still Auto; max maps to the nearest level the target offers");
    assert.equal(codex.openOptions[0]?.effort, "xhigh", "the harness gets the mapped level, never the Auto marker");
    assert.deepEqual(switched.effortChange, { mode: "auto", previous: "max", applied: "xhigh", cap: null });

    // With a cap, the mapped level is clamped on the way in.
    runner.store.setGlobalEffortCap("high");
    codex.live.add(lead.id);
    runner.store.setAgentAutoEffort(lead.id, "xhigh");
    claude.listModels = catalogWithLevels(["low", "medium", "high", "max"]);
    const back = await runner.changeAgentRuntime(lead.id, "claude", false) as Record<string, unknown>;
    assert.deepEqual([runner.store.getAgent(lead.id)?.effort, runner.store.getAgent(lead.id)?.autoEffort], ["auto", "high"]);
    assert.deepEqual(back.effortChange, { mode: "auto", previous: "xhigh", applied: "high", cap: "high" });
  } finally { await runner.close(); await rm(root, { recursive: true, force: true }); }
});

test("a seat inheriting Auto from its role follows the role's setting for the target harness", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "nemo-runtime-switch-auto-role-"));
  const claude = new SwitchRuntime("claude");
  const codex = new SwitchRuntime("codex");
  codex.listModels = catalogWithLevels(["low", "medium", "high"]);
  const runner = makeRunner(root, claude, codex);
  try {
    await runner.start();
    runner.store.updateBuiltinRole({ key: "team-lead", claudeModel: "claude-lead", codexModel: "target-model", claudeEffort: "auto", codexEffort: "auto", instructions: "", defaultProvider: "claude" });
    const { lead } = createTeam(runner, root, "claude", "claude-thread");
    runner.store.setAgentAutoEffort(lead.id, "medium");
    claude.live.add(lead.id);
    const switched = await runner.changeAgentRuntime(lead.id, "codex", false) as Record<string, unknown>;
    const stillAuto = runner.store.getAgent(lead.id)!;
    assert.deepEqual([stillAuto.effortOverride, stillAuto.autoEffort], [false, "medium"], "the role is Auto on both harnesses, so the seat stays Auto at the mapped level");
    assert.deepEqual(switched.effortChange, { mode: "auto", previous: "medium", applied: "medium", cap: null });

    // Where the role's effort for the target harness is fixed, Auto ends with the switch.
    runner.store.updateBuiltinRole({ key: "team-lead", claudeModel: "claude-lead", codexModel: "target-model", claudeEffort: "auto", codexEffort: "low", instructions: "", defaultProvider: "claude" });
    codex.live.add(lead.id);
    await runner.changeAgentRuntime(lead.id, "claude", false);
    runner.store.setAgentAutoEffort(lead.id, "high");
    claude.live.add(lead.id);
    const ended = await runner.changeAgentRuntime(lead.id, "codex", false) as Record<string, unknown>;
    assert.deepEqual([runner.store.getAgent(lead.id)?.effort, runner.store.getAgent(lead.id)?.autoEffort], [null, null], "the seat follows the role, whose Codex effort is fixed");
    assert.deepEqual(ended.effortChange, { mode: "role", previous: "high", applied: null });
  } finally { await runner.close(); await rm(root, { recursive: true, force: true }); }
});

test("a failed runtime switch restores an Auto seat's mode and level", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "nemo-runtime-switch-auto-rollback-"));
  const claude = new SwitchRuntime("claude");
  const codex = new SwitchRuntime("codex");
  codex.listModels = catalogWithLevels(["low", "medium"]);
  codex.failOpen = true;
  const runner = makeRunner(root, claude, codex);
  try {
    await runner.start();
    const { lead } = createTeam(runner, root, "claude", "claude-thread");
    runner.store.updateAgentPreferences(lead.id, { effort: "auto" });
    runner.store.setAgentAutoEffort(lead.id, "max");
    claude.live.add(lead.id);
    await assert.rejects(runner.changeAgentRuntime(lead.id, "codex", false), /original claude session was restored/);
    const restored = runner.store.getAgent(lead.id)!;
    assert.deepEqual([restored.provider, restored.effort, restored.effortOverride, restored.autoEffort], ["claude", "auto", true, "max"]);
  } finally { await runner.close(); await rm(root, { recursive: true, force: true }); }
});

test("a failed runtime switch restores the seat's user-set effort", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "nemo-runtime-switch-effort-rollback-"));
  const claude = new SwitchRuntime("claude");
  const codex = new SwitchRuntime("codex");
  codex.listModels = catalogWithLevels(["low", "medium"]);
  codex.failOpen = true;
  const runner = makeRunner(root, claude, codex);
  try {
    await runner.start();
    const { lead } = createTeam(runner, root, "claude", "claude-thread");
    runner.store.updateAgentPreferences(lead.id, { effort: "max" });
    claude.live.add(lead.id);
    await assert.rejects(runner.changeAgentRuntime(lead.id, "codex", false), /original claude session was restored/);
    const restored = runner.store.getAgent(lead.id)!;
    assert.equal(restored.provider, "claude");
    assert.equal(restored.effortOverride, true);
    assert.equal(restored.effort, "max", "the rollback must not keep the level mapped for the failed target");
  } finally { await runner.close(); await rm(root, { recursive: true, force: true }); }
});

test("runtime switch IPC preserves control authorization and explicit self-switch opt-in", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "nemo-runtime-switch-auth-"));
  const claude = new SwitchRuntime("claude");
  const codex = new SwitchRuntime("codex");
  const runner = makeRunner(root, claude, codex);
  try {
    await runner.start();
    const { master, lead } = createTeam(runner, root, "claude", "claude-thread");
    const masterToken = runner.ipc.registerAgent(master.id);
    const leadToken = runner.ipc.registerAgent(lead.id);
    await assert.rejects(callLocalService(runner.endpoint, leadToken, lead.id, "change_runtime",
      { agentId: lead.id, to: "codex" }), /allow_self_switch=true/);
    await assert.rejects(callLocalService(runner.endpoint, leadToken, lead.id, "change_runtime",
      { agentId: master.id, to: "codex" }), /not permitted/);
    runner.store.updateAgent(lead.id, { permissionProfile: "read-only" });
    await assert.rejects(callLocalService(runner.endpoint, leadToken, lead.id, "change_runtime",
      { agentId: lead.id, to: "codex", allow_self_switch: true }), /read-only/);
    runner.store.updateAgent(lead.id, { permissionProfile: "command" });
    const selfPreview = await callLocalService(runner.endpoint, leadToken, lead.id, "change_runtime",
      { agentId: lead.id, to: "codex", allow_self_switch: true }) as Record<string, unknown>;
    assert.equal(selfPreview.safety_verdict, "would pass");
    assert.equal(runner.store.getAgent(lead.id)?.provider, "claude");
    await assert.rejects(callLocalService(runner.endpoint, masterToken, master.id, "change_runtime",
      { agentId: lead.id, to: "claude", dry_run: "false" }), /dry_run must be a boolean/);
    runner.store.updateAgentPreferences(lead.id, { model: "explicit-pin" });
    const pinned = await callLocalService(runner.endpoint, masterToken, master.id, "change_runtime",
      { agentId: lead.id, to: "codex" }) as Record<string, unknown>;
    assert.equal(pinned.model, "explicit-pin");
    assert.equal(pinned.modelOverride, true);
  } finally { await runner.close(); await rm(root, { recursive: true, force: true }); }
});

function makeRunner(root: string, claude: SwitchRuntime, codex: SwitchRuntime): NemoRunner {
  return new NemoRunner({ dataDirectory: root, runtimes: { claude, codex }, prepareRuntimeConfig: async () => ({ mcpConfigPath: "mcp", hookConfigPath: "hooks",
    mcpServerPath: "server", guardHookPath: "guard", ipcEndpoint: "endpoint", agentToken: "token", privateConfigRoot: "private",
    guardEvidencePath: "evidence", codexGuardStatePath: "state" }) });
}

function createTeam(runner: NemoRunner, workspace: string, provider: Provider, sessionId: string) {
  const master = runner.store.createAgent({ id: "master", name: "Control", provider: "claude", role: "master", teamId: null, workspace, providerConversationId: "master-thread", permissionProfile: "command" });
  const team = runner.store.createTeam("team", "Team");
  const lead = runner.store.createTeamLead({ id: "lead", name: "Lead", provider, role: "lead", teamId: team.id, workspace, providerConversationId: sessionId, permissionProfile: "command" });
  return { master, lead };
}

class SwitchRuntime implements RuntimeAdapter {
  readonly historyReads: string[] = [];
  readonly submissions: Array<{ agentId: string; prompt: string }> = [];
  readonly openOptions: TurnOptions[] = [];
  readonly histories = new Map<string, NativeHistoryItem[]>();
  readonly live = new Set<string>();
  stopCalls = 0;
  failOpen = false;
  openFailureMessage?: string;
  beforeStop?: () => Promise<void>;
  /** Model catalog for effort mapping; a runtime without one reports discovery as unavailable. */
  listModels?: () => Promise<ProviderModelCatalog>;

  constructor(readonly provider: Provider) {}
  async runTurn(): Promise<TurnResult> { throw new Error("unexpected direct turn"); }
  async openSession(options: TurnOptions): Promise<"idle"> {
    if (this.failOpen) throw new Error(this.openFailureMessage ?? `${this.provider} startup failure`);
    this.live.add(options.agentId);
    this.openOptions.push(options);
    return "idle";
  }
  async submitMessage(agentId: string, prompt: string, _onToolCall?: (tool: import("../types.js").ToolCallUpdate) => void, clientMessageId?: string) {
    this.live.add(agentId);
    this.submissions.push({ agentId, prompt });
    const nativeSessionId = `${this.provider}-thread-1`;
    this.histories.set(nativeSessionId, [historyItem(nativeSessionId, `${nativeSessionId}-input`, "user", prompt, clientMessageId)]);
    return { clientMessageId: `client-${this.submissions.length}`, nativeSessionId,
      completion: Promise.resolve({ turnId: `turn-${this.submissions.length}`, conversationId: nativeSessionId, text: "READY", usage: null, plan,
        guardEvidence: { evaluations: 0, denials: 0, failures: 0 }, exitCode: 0 }) };
  }
  async stop(agentId: string): Promise<void> { this.stopCalls++; await this.beforeStop?.(); this.live.delete(agentId); }
  hasLiveSession(agentId: string): boolean { return this.live.has(agentId); }
  async readHistoryPage(sessionId: string): Promise<{ items: NativeHistoryItem[]; nextCursor: string | null }> {
    this.historyReads.push(sessionId);
    return { items: this.histories.get(sessionId) ?? [historyItem(sessionId, `${sessionId}-item`, "assistant", `${this.provider} history`)], nextCursor: null };
  }
  async close(): Promise<void> { this.live.clear(); }
}

function historyItem(sessionId: string, id: string, role: NativeHistoryItem["role"], text: string, clientMessageId?: string,
  delivery?: NativeHistoryItem["delivery"]): NativeHistoryItem {
  return { id, sessionId, role, kind: "message", text, createdAtMs: 1, toolCall: null,
    ...(clientMessageId ? { clientMessageId } : {}), ...(delivery ? { delivery } : {}) };
}
