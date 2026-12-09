import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { NemoRunner } from "../runner.js";
import type { Provider, RuntimeAdapter, TurnOptions, TurnResult } from "../types.js";

const emptyConfig = { mcpConfigPath: "", hookConfigPath: "", mcpServerPath: "", guardHookPath: "", ipcEndpoint: "", agentToken: "",
  privateConfigRoot: "", guardEvidencePath: "", codexGuardStatePath: "" };

test("a message sent while a seat is busy is delivered unchanged and acknowledged, and a new effort reaches the runtime without interrupting it", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "nemo-effort-busy-"));
  const workspace = path.join(root, "workspace");
  await mkdir(workspace);
  const runtime = new FakeRuntime();
  const runner = new NemoRunner({ dataDirectory: path.join(root, "data"), runtimes: { claude: runtime }, prepareRuntimeConfig: async () => emptyConfig });
  try {
    runner.store.updateBuiltinRole({ key: "default-worker", claudeModel: "claude-effort", codexModel: "", instructions: "", defaultProvider: "claude" });
    runner.store.createAgent({ id: "worker", name: "worker", provider: "claude", role: "worker", teamId: null, workspace, providerConversationId: null,
      permissionProfile: "command", assignedRole: "default-worker", model: "claude-effort" });
    runner.store.updateAgentPreferences("worker", { effort: "low" });
    await runner.start();
    runtime.holdCompletions = true;
    const first = await runner.talkToAgent("worker", "First task");
    assert.equal(first.text, "First task");
    // A seat's first message is preceded by Nemo's own startup check, so find each submission by its text.
    const submitted = (text: string) => runtime.submissions.find(item => item.text.endsWith(text));
    await waitFor(() => submitted("First task") !== undefined);
    assert.equal(runner.store.getAgent("worker")?.status, "working", "the seat is busy with the first message");
    assert.equal(submitted("First task")?.effort, "low");

    // The effort changes while the seat is busy. The new message is accepted now with exactly the text sent, and the seat records the new level.
    await runner.updateAgentPreferences("worker", { effort: "high" });
    const second = await runner.talkToAgent("worker", "Second task");
    assert.equal(second.text, "Second task");
    await waitFor(() => submitted("Second task") !== undefined);
    assert.ok(runtime.submissions.filter(item => /(First|Second) task$/.test(item.text)).every(item => !/effort/i.test(item.text)), "no effort text is injected into a delivered message");
    assert.deepEqual([runner.store.getAgent("worker")?.effort, runner.store.getAgent("worker")?.effortOverride], ["high", true]);
    // The runner hands the runtime the new level with the next message and never stops the live session itself. Whether that session restarts
    // is the runtime's decision, made only while it is idle (see the Claude runtime test).
    assert.equal(submitted("Second task")?.effort, "high");
    assert.equal(submitted("First task")?.effort, "low", "the message already in flight was not rewritten");
    assert.equal(runtime.stops, 0, "the busy session was not stopped for the new effort");
    runtime.releaseAll();
  } finally { await runner.close(); await rm(root, { recursive: true, force: true }); }
});

class FakeRuntime implements RuntimeAdapter {
  readonly provider: Provider = "claude";
  holdCompletions = false;
  stops = 0;
  readonly submissions: Array<{ agentId: string; text: string; effort: string | null | undefined }> = [];
  private launches = 0;
  private readonly sessions = new Map<string, TurnOptions>();
  private readonly held: Array<() => void> = [];
  releaseAll(): void { for (const release of this.held.splice(0)) release(); }
  private result(options: TurnOptions): TurnResult {
    return { turnId: `turn-${this.launches}`, conversationId: options.conversationId ?? `conversation-${options.agentId}`,
      text: "READY", usage: null, plan: { available: false, reason: "offline test", status: null, utilizationPercent: null, updatedAt: null, windows: [] },
      guardEvidence: { evaluations: 0, denials: 0, failures: 0 }, exitCode: 0 };
  }
  async listModels() {
    return { defaultModel: "claude-effort", models: [{ value: "claude-effort", displayName: "Claude Effort", supportedEffortLevels: ["low", "medium", "high"] }] };
  }
  async runTurn(options: TurnOptions): Promise<TurnResult> { this.launches++; this.sessions.set(options.agentId, options); return this.result(options); }
  async openSession(options: TurnOptions): Promise<"idle"> { this.launches++; this.sessions.set(options.agentId, options); return "idle"; }
  async submitMessage(agentId: string, text: string, _onToolCall?: unknown, clientMessageId?: string, _attachments?: unknown, options?: TurnOptions) {
    const turn = { ...(options ?? this.sessions.get(agentId)!), prompt: text };
    this.launches++;
    this.submissions.push({ agentId, text, effort: turn.effort });
    const completion = this.holdCompletions ? new Promise<TurnResult>(resolve => { this.held.push(() => resolve(this.result(turn))); }) : Promise.resolve(this.result(turn));
    return { clientMessageId: clientMessageId ?? `message-${this.launches}`, nativeSessionId: `conversation-${agentId}`, completion };
  }
  async readHistoryPage() { return { items: [], nextCursor: null }; }
  async stop(agentId: string): Promise<void> { this.stops++; this.sessions.delete(agentId); }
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
