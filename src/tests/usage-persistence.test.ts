import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { AgentStore } from "../store.js";
import { NemoRunner } from "../runner.js";
import type { ProviderPlanStatus, RuntimeAdapter, TokenUsage, TurnResult } from "../types.js";

const plan: ProviderPlanStatus = { available: true, reason: null, status: "warning", utilizationPercent: 72,
  updatedAt: "2026-12-01T10:00:00.000Z", windows: [{ label: "5h", usedPercent: 72, resetsAt: null, updatedAt: "2026-12-01T10:00:00.000Z", cap: null }] };
const unavailablePlan: ProviderPlanStatus = { available: false, reason: "not reported", status: null, utilizationPercent: null, updatedAt: null, windows: [] };

test("store usage is summed per provider, survives reopening, and ignores a repeated provider turn id", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "nemo-usage-store-"));
  const file = path.join(root, "nemo.sqlite");
  let store = new AgentStore(file);
  try {
    store.createAgent({ id: "a", name: "a", provider: "claude", role: "master", teamId: null, workspace: root, providerConversationId: null, permissionProfile: "command" });
    assert.deepEqual(store.getUsageTotals(), {});
    assert.equal(store.recordUsage("a", "claude", "turn-1", { input: 1, output: 2, cacheRead: 3, cacheWrite: 4 }), true);
    assert.equal(store.recordUsage("a", "claude", "turn-1", { input: 100, output: 100, cacheRead: 100, cacheWrite: 100 }), false, "a repeated turn id is not counted");
    assert.equal(store.recordUsage("a", "claude", "turn-2", { input: 10, output: 20, cacheRead: 30, cacheWrite: 40 }), true);
    store.close();
    store = new AgentStore(file);
    assert.deepEqual(store.getUsageTotals(), { claude: { input: 11, output: 22, cacheRead: 33, cacheWrite: 44 } });
  } finally { store.close(); await rm(root, { recursive: true, force: true }); }
});

test("store plans keep the latest saved status per provider and skip a corrupt row", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "nemo-plan-store-"));
  const store = new AgentStore(path.join(root, "nemo.sqlite"));
  try {
    store.savePlan("claude", { ...plan, utilizationPercent: 10 });
    store.savePlan("claude", plan);
    assert.deepEqual(store.getPlans(), { claude: plan });
    const raw = (store as unknown as { db: { prepare(sql: string): { run(...args: unknown[]): unknown } } }).db;
    raw.prepare("INSERT INTO provider_plans (provider, plan_json) VALUES (?, ?)").run("codex", "{not json");
    assert.deepEqual(store.getPlans(), { claude: plan });
  } finally { store.close(); await rm(root, { recursive: true, force: true }); }
});

test("runner usage totals and the last reported plan survive a restart and a repeated turn id counts once", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "nemo-usage-runner-"));
  const pending: Array<(result: TurnResult) => void> = [];
  let live = false;
  const runtime: RuntimeAdapter = {
    provider: "claude",
    async runTurn(): Promise<TurnResult> { throw new Error("unexpected provider turn"); },
    async openSession() { live = true; return "idle"; },
    async submitMessage() {
      let resolve!: (result: TurnResult) => void;
      const completion = new Promise<TurnResult>(res => { resolve = res; });
      pending.push(resolve);
      return { clientMessageId: `native-${pending.length}`, completion };
    },
    async stop() { live = false; }, hasLiveSession() { return live; }, async close() { live = false; },
  };
  const create = () => new NemoRunner({ dataDirectory: root, runtimes: { claude: runtime },
    prepareRuntimeConfig: async () => ({ mcpConfigPath: "mcp", hookConfigPath: "hooks", mcpServerPath: "server", guardHookPath: "guard",
      ipcEndpoint: "endpoint", agentToken: "token", privateConfigRoot: "private", guardEvidencePath: "evidence", codexGuardStatePath: "state" }) });
  const result = (turnId: string, usage: TokenUsage, turnPlan: ProviderPlanStatus): TurnResult => ({ turnId, conversationId: "thread", text: "ok", usage,
    plan: turnPlan, guardEvidence: { evaluations: 0, denials: 0, failures: 0 }, exitCode: 0 });
  const waitFor = async (condition: () => boolean) => { for (let i = 0; i < 200 && !condition(); i++) await new Promise(resolve => setTimeout(resolve, 10)); assert.ok(condition(), "condition was not met"); };
  let runner = create();
  try {
    await runner.start();
    assert.equal(runner.dashboardUsage.claude, null);
    const agent = runner.store.createAgent({ id: "seat", name: "Seat", provider: "claude", role: "master", teamId: null, workspace: root, providerConversationId: "thread", permissionProfile: "command" });
    await runner.talkToAgent(agent.id, "one");
    pending[0]!(result("turn-1", { input: 5, output: 6, cacheRead: 7, cacheWrite: 8 }, plan));
    await waitFor(() => runner.dashboardUsage.claude?.input === 5);
    await waitFor(() => runner.store.getAgent(agent.id)?.status === "idle");
    await runner.talkToAgent(agent.id, "two");
    pending[1]!(result("turn-1", { input: 5, output: 6, cacheRead: 7, cacheWrite: 8 }, unavailablePlan));
    await waitFor(() => runner.store.getAgent(agent.id)?.status === "idle");
    assert.deepEqual(runner.dashboardUsage.claude, { input: 5, output: 6, cacheRead: 7, cacheWrite: 8 }, "the repeated turn id is not added again");
    assert.deepEqual(runner.dashboardPlans.claude, unavailablePlan, "an unavailable report shows now but does not replace the saved plan");
    await runner.close();

    runner = create();
    assert.deepEqual(runner.dashboardUsage.claude, { input: 5, output: 6, cacheRead: 7, cacheWrite: 8 });
    assert.deepEqual(runner.dashboardPlans.claude, plan, "the last available plan is loaded at startup");
    assert.equal(runner.dashboardUsage.codex, null);
    // Starting a runner over an existing seat sends its startup turn first; complete it without usage.
    const started = runner.start();
    await waitFor(() => pending.length === 3);
    pending[2]!({ ...result("turn-startup", { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, plan), usage: null });
    await started;
    await waitFor(() => runner.store.getAgent("seat")?.status === "idle");
    await runner.talkToAgent("seat", "three");
    await waitFor(() => pending.length === 4);
    pending[3]!(result("turn-3", { input: 1, output: 1, cacheRead: 1, cacheWrite: 1 }, plan));
    await waitFor(() => runner.dashboardUsage.claude?.input === 6);
    assert.deepEqual(runner.dashboardUsage.claude, { input: 6, output: 7, cacheRead: 8, cacheWrite: 9 }, "new turns add to the restored totals");
  } finally { await runner.close(); await rm(root, { recursive: true, force: true }); }
});
