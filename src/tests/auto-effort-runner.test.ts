import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { NemoRunner } from "../runner.js";
import type { Provider, RuntimeAdapter, TurnOptions, TurnResult } from "../types.js";

const emptyConfig = { mcpConfigPath: "", hookConfigPath: "", mcpServerPath: "", guardHookPath: "", ipcEndpoint: "", agentToken: "",
  privateConfigRoot: "", guardEvidencePath: "", codexGuardStatePath: "" };

async function withRunner(body: (ctx: { runner: NemoRunner; workspace: string; launches: TurnOptions[]; runtime: FakeRuntime }) => Promise<void>): Promise<void> {
  const root = await mkdtemp(path.join(os.tmpdir(), "nemo-auto-effort-runner-"));
  const workspace = path.join(root, "workspace");
  await mkdir(workspace);
  const launches: TurnOptions[] = [];
  const runtime = createRuntime(launches);
  const runner = new NemoRunner({ dataDirectory: path.join(root, "data"), runtimes: { claude: runtime }, prepareRuntimeConfig: async () => emptyConfig });
  try {
    runner.store.updateBuiltinRole({ key: "default-worker", claudeModel: "claude-effort", codexModel: "", instructions: "", defaultProvider: "claude" });
    await body({ runner, workspace, launches, runtime });
  } finally { await runner.close(); await rm(root, { recursive: true, force: true }); }
}
const seat = (runner: NemoRunner, workspace: string, id: string, role: "master" | "worker" = "worker") => runner.store.createAgent({ id, name: id, provider: "claude", role,
  teamId: null, workspace, providerConversationId: null, permissionProfile: "command", ...(role === "worker" ? { assignedRole: "default-worker", model: "claude-effort" } : {}) });

test("Auto seats launch at their recorded level and receive effort guidance; delegators learn to size work only while Auto is in use", async () => {
  await withRunner(async ({ runner, workspace, launches }) => {
    seat(runner, workspace, "master", "master"); seat(runner, workspace, "auto-worker"); seat(runner, workspace, "pinned-worker");
    // With nothing on Auto, no seat's instructions mention it, so an installation that never uses Auto is unchanged.
    await runner.start();
    await runner.talkToAgent("master", "Start");
    await waitFor(() => launches.some(options => options.agentId === "master"));
    assert.doesNotMatch(launches.find(options => options.agentId === "master")!.roleInstruction!, /effort level automatically|set_effort/);
    await runner.close();
  });
  await withRunner(async ({ runner, workspace, launches }) => {
    seat(runner, workspace, "master", "master"); seat(runner, workspace, "auto-worker"); seat(runner, workspace, "pinned-worker");
    runner.store.updateAgentPreferences("auto-worker", { effort: "auto" });
    runner.store.setAgentAutoEffort("auto-worker", "low");
    runner.store.updateAgentPreferences("pinned-worker", { effort: "high" });
    await runner.start();
    for (const id of ["master", "auto-worker", "pinned-worker"]) if (!launches.some(options => options.agentId === id)) await runner.talkToAgent(id, "Start");
    await waitFor(() => ["master", "auto-worker", "pinned-worker"].every(id => launches.some(options => options.agentId === id)));
    const launch = (id: string) => launches.find(options => options.agentId === id)!;
    // The harness receives the recorded level, never the "auto" mode marker.
    assert.equal(launch("auto-worker").effort, "low");
    assert.equal(launch("pinned-worker").effort, "high");
    assert.match(launch("auto-worker").roleInstruction!, /Your effort level is on Auto\. Call set_effort/);
    assert.match(launch("auto-worker").roleInstruction!, /from the next turn that starts while you are idle/);
    assert.match(launch("auto-worker").roleInstruction!, /Supported levels: low, medium, high, or "default"\./);
    assert.doesNotMatch(launch("pinned-worker").roleInstruction!, /set_effort|effort level automatically/);
    assert.match(launch("master").roleInstruction!, /Some seats manage their effort level automatically/);
    assert.doesNotMatch(launch("master").roleInstruction!, /Your effort level is on Auto/);

    // A level recorded between turns (by set_effort or a supervisor) reaches the next turn.
    assert.equal(runner.store.setAgentAutoEffort("auto-worker", "high"), true);
    await runner.talkToAgent("auto-worker", "Harder task");
    await waitFor(() => launches.some(options => options.agentId === "auto-worker" && options.prompt.endsWith("Harder task")));
    assert.equal(launches.find(options => options.prompt.endsWith("Harder task"))?.effort, "high");
  });
});

test("the cap is enforced again at launch: a stored Auto level is clamped, a user-set level is left alone, and no cap changes nothing", async () => {
  await withRunner(async ({ runner, workspace, launches }) => {
    seat(runner, workspace, "master", "master"); seat(runner, workspace, "auto-worker"); seat(runner, workspace, "pinned-worker");
    runner.store.updateAgentPreferences("auto-worker", { effort: "auto" });
    runner.store.setAgentAutoEffort("auto-worker", "high");
    runner.store.updateAgentPreferences("pinned-worker", { effort: "high" });
    await runner.start();
    const launchOf = async (id: string, prompt: string): Promise<TurnOptions> => {
      await runner.talkToAgent(id, prompt);
      await waitFor(() => launches.some(options => options.agentId === id && options.prompt.endsWith(prompt)));
      return launches.find(options => options.agentId === id && options.prompt.endsWith(prompt))!;
    };
    assert.equal((await launchOf("auto-worker", "No cap")).effort, "high", "no cap is the default");

    // The cap is lowered after the level was stored (nothing requested it): launch clamps it and records the clamped level.
    runner.store.setGlobalEffortCap("low");
    assert.equal((await launchOf("auto-worker", "Capped")).effort, "low");
    assert.equal(runner.store.getAgent("auto-worker")?.autoEffort, "low");
    assert.equal((await launchOf("pinned-worker", "Pinned")).effort, "high", "a level the user set above the cap is flagged, not clamped");
    assert.equal(runner.store.getAgent("pinned-worker")?.effort, "high");

    // A role cap works the same way, and the stricter of the two applies.
    runner.store.setGlobalEffortCap(null);
    const role = runner.store.getRoleDefinition("default-worker")!;
    runner.store.updateBuiltinRole({ key: role.key, claudeModel: role.claudeModel, codexModel: role.codexModel, instructions: role.instructions, defaultProvider: "claude", effortCap: "medium" });
    runner.store.setAgentAutoEffort("auto-worker", "high");
    assert.equal((await launchOf("auto-worker", "Role capped")).effort, "medium");
  });
});

test("launch clamps supervisor-selected fixed effort after a cap is lowered but preserves a user-set override", async () => {
  await withRunner(async ({ runner, workspace, launches }) => {
    seat(runner, workspace, "master", "master");
    seat(runner, workspace, "supervisor-selected");
    seat(runner, workspace, "user-selected");
    runner.store.updateAgentPreferences("supervisor-selected", { effort: "high" }, "agent");
    runner.store.updateAgentPreferences("user-selected", { effort: "high" });
    assert.equal(runner.store.getAgent("supervisor-selected")?.effortAgentSelected, true);
    assert.equal(runner.store.getAgent("user-selected")?.effortAgentSelected, false);

    // Lower the cap after both fixed choices have been saved.
    runner.store.setGlobalEffortCap("medium");
    await runner.start();
    const launchOf = async (id: string, prompt: string): Promise<TurnOptions> => {
      await runner.talkToAgent(id, prompt);
      await waitFor(() => launches.some(options => options.agentId === id && options.prompt.endsWith(prompt)));
      return launches.find(options => options.agentId === id && options.prompt.endsWith(prompt))!;
    };

    assert.equal((await launchOf("supervisor-selected", "Supervisor choice after cap change")).effort, "medium");
    assert.equal(runner.store.getAgent("supervisor-selected")?.effort, "medium", "the effective capped level is saved for later turns");
    assert.equal((await launchOf("user-selected", "User choice after cap change")).effort, "high");
    assert.equal(runner.store.getAgent("user-selected")?.effort, "high");
  });
});

test("a model default above the cap is clamped for an Auto seat at launch", async () => {
  await withRunner(async ({ runner, workspace, launches, runtime }) => {
    runtime.defaultLevel = "high";
    seat(runner, workspace, "auto-worker");
    runner.store.updateAgentPreferences("auto-worker", { effort: "auto" });
    runner.store.setGlobalEffortCap("medium");
    await runner.start();
    await runner.talkToAgent("auto-worker", "Default level");
    await waitFor(() => launches.some(options => options.prompt.endsWith("Default level")));
    assert.equal(launches.find(options => options.prompt.endsWith("Default level"))?.effort, "medium");
  });
});

test("an in-flight message is delivered unchanged and acknowledged truthfully while a new effort waits for the next idle turn", async () => {
  await withRunner(async ({ runner, workspace, launches, runtime }) => {
    seat(runner, workspace, "auto-worker");
    runner.store.updateAgentPreferences("auto-worker", { effort: "auto" });
    runner.store.setAgentAutoEffort("auto-worker", "low");
    await runner.start();
    runtime.holdCompletions = true;
    const first = await runner.talkToAgent("auto-worker", "First task");
    assert.equal(first.text, "First task");
    // A seat's first message is preceded by Nemo's own startup check, so find each submission by its text.
    const submitted = (text: string) => runtime.submissions.find(item => item.text.endsWith(text));
    await waitFor(() => submitted("First task") !== undefined);
    assert.equal(runner.store.getAgent("auto-worker")?.status, "working", "the seat is busy with the first message");
    assert.equal(submitted("First task")?.effort, "low");

    // The effort changes while the seat is busy. The new message is accepted now, with exactly the text sent, and the store holds the new level.
    runner.store.setAgentAutoEffort("auto-worker", "high");
    const second = await runner.talkToAgent("auto-worker", "Second task");
    assert.equal(second.text, "Second task");
    await waitFor(() => submitted("Second task") !== undefined);
    assert.ok(runtime.submissions.filter(item => /(First|Second) task$/.test(item.text)).every(item => !/effort/i.test(item.text)), "no effort text is injected into a delivered message");
    assert.equal(runner.store.getAgent("auto-worker")?.autoEffort, "high");
    // The runtime, not the runner, decides when a live session restarts: it is handed the new level with the next message and applies it
    // from the next turn that starts while the seat is idle (see the Claude runtime test).
    assert.equal(submitted("Second task")?.effort, "high");
    assert.equal(submitted("First task")?.effort, "low", "the message already in flight was not rewritten");
    runtime.releaseAll();
  });
});

function createRuntime(launches: TurnOptions[]): FakeRuntime { return new FakeRuntime(launches); }

class FakeRuntime implements RuntimeAdapter {
  readonly provider: Provider = "claude";
  defaultLevel: string | undefined;
  holdCompletions = false;
  readonly submissions: Array<{ agentId: string; text: string; effort: string | null | undefined }> = [];
  private readonly sessions = new Map<string, TurnOptions>();
  private readonly held: Array<() => void> = [];
  constructor(private readonly launches: TurnOptions[]) {}
  releaseAll(): void { for (const release of this.held.splice(0)) release(); }
  private result(options: TurnOptions): TurnResult {
    return { turnId: `turn-${this.launches.length}`, conversationId: options.conversationId ?? `conversation-${options.agentId}`,
      text: "READY", usage: null, plan: { available: false, reason: "offline test", status: null, utilizationPercent: null, updatedAt: null, windows: [] },
      guardEvidence: { evaluations: 0, denials: 0, failures: 0 }, exitCode: 0 };
  }
  async listModels() {
    return { defaultModel: "claude-effort", models: [{ value: "claude-effort", displayName: "Claude Effort", supportedEffortLevels: ["low", "medium", "high"],
      ...(this.defaultLevel ? { defaultEffortLevel: this.defaultLevel } : {}) }] };
  }
  async runTurn(options: TurnOptions): Promise<TurnResult> { this.launches.push(options); this.sessions.set(options.agentId, options); return this.result(options); }
  async openSession(options: TurnOptions): Promise<"idle"> { this.launches.push(options); this.sessions.set(options.agentId, options); return "idle"; }
  async submitMessage(agentId: string, text: string, _onToolCall?: unknown, clientMessageId?: string, _attachments?: unknown, options?: TurnOptions) {
    const turn = { ...(options ?? this.sessions.get(agentId)!), prompt: text };
    this.launches.push(turn);
    this.submissions.push({ agentId, text, effort: turn.effort });
    const completion = this.holdCompletions ? new Promise<TurnResult>(resolve => { this.held.push(() => resolve(this.result(turn))); }) : Promise.resolve(this.result(turn));
    return { clientMessageId: clientMessageId ?? `message-${this.launches.length}`, nativeSessionId: `conversation-${agentId}`, completion };
  }
  async readHistoryPage() { return { items: [], nextCursor: null }; }
  async stop(agentId: string): Promise<void> { this.sessions.delete(agentId); }
  hasLiveSession(agentId: string): boolean { return this.sessions.has(agentId); }
  async close(): Promise<void> { this.sessions.clear(); this.releaseAll(); }
}

async function waitFor(predicate: () => boolean): Promise<void> {
  const deadline = Date.now() + 5000;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("Timed out waiting for seat launches.");
    await new Promise(resolve => setTimeout(resolve, 20));
  }
}
