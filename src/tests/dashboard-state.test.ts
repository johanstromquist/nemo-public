import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import Database from "better-sqlite3";
import { countAgents, diffDashboardState, readDashboardState } from "../dashboard-state.js";
import { dashboardAgentDisplayName, permissionProfileLabel, providerPlanDisplay } from "../model-display.js";
import { AgentStore } from "../store.js";
import { resolveDisplayedModel, resolvePendingModel } from "../model-display.js";
import type { ProviderPlanStatus } from "../types.js";

test("counts agents from their current registry state", () => {
  assert.deepEqual(countAgents([]), { total: 0, working: 0, finished: 0, idle: 0 });
  assert.deepEqual(countAgents([{ status: "idle" }, { status: "working" }, { status: "finished" }, { status: "working" }]),
    { total: 4, working: 2, finished: 1, idle: 1 });
});

test("dashboard panel labels the master Nemo Control and preserves other agent names", () => {
  assert.equal(dashboardAgentDisplayName({ role: "master", name: "legacy-claude-master" }), "Nemo Control");
  assert.equal(dashboardAgentDisplayName({ role: "worker", name: "Illustrator" }), "Illustrator");
});

test("dashboard permission labels describe the effective profile", () => {
  assert.equal(permissionProfileLabel("command"), "Full access");
  assert.equal(permissionProfileLabel("read-only"), "Read-only");
});

test("usage plan rendering treats a null provider plan as unavailable", () => {
  assert.deepEqual(providerPlanDisplay(null), {
    available: false,
    statusLabel: "Unavailable",
    reason: "Plan status unavailable.",
    utilizationPercent: null,
    updatedAt: null,
    windows: [],
  });
});

test("displayed model prefers reported model, then role model, then provider default", () => {
  const names = { "claude-sonnet-5-5": "Sonnet 5.5", "gpt-6.2-sol": "GPT-6.2 Sol" };
  assert.equal(resolveDisplayedModel({ reportedModel: "claude-sonnet-5-5", model: "gpt-6.2-sol" }, "default", names), "Sonnet 5.5");
  assert.equal(resolveDisplayedModel({ reportedModel: null, model: "gpt-6.2-sol" }, "fallback", names), "GPT-6.2 Sol");
  assert.equal(resolveDisplayedModel({ reportedModel: null, model: null }, "claude-sonnet-5-5", names), "Sonnet 5.5");
});

test("pending model is shown separately from the model currently reported by a provider", () => {
  const agent = { reportedModel: "claude-sonnet-5-5", model: "claude-opus-5-5" };
  const names = { "claude-opus-5-5": "Opus 5.5" };
  assert.equal(resolveDisplayedModel(agent, null), "claude-sonnet-5-5");
  assert.equal(resolvePendingModel(agent, names), "Opus 5.5");
  assert.equal(resolvePendingModel({ ...agent, reportedModel: "claude-opus-5-5" }, names), null);
});

test("dashboard state diffs contain only changed fields", () => {
  const baseline = {
    counts: { total: 0, working: 0, finished: 0, idle: 0 }, agents: [], teams: [],
    usage: { claude: null, codex: null },
    plans: { claude: { available: false, reason: null, status: "unknown", utilizationPercent: null, updatedAt: null, windows: [] },
      codex: { available: false, reason: null, status: "unknown", utilizationPercent: null, updatedAt: null, windows: [] } },
    artifacts: [], roles: [], providerDefaults: { claude: null, codex: null }, providerModelNames: { claude: {}, codex: {} },
  } as unknown as ReturnType<typeof readDashboardState>;
  const updated = { ...baseline, counts: { ...baseline.counts, working: 1 } };
  assert.deepEqual(diffDashboardState(baseline, updated), { counts: updated.counts });
});

test("dashboard state combines registry data with usage and plan status supplied by the runner", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "nemo-dashboard-state-"));
  const store = new AgentStore(path.join(root, "nemo.sqlite"));
  try {
    const claude = store.createAgent({ id: "claude", name: "claude-master", provider: "claude", role: "master", teamId: null, workspace: root, providerConversationId: null, permissionProfile: "command" });
    const codex = store.createAgent({ id: "codex", name: "codex-worker", provider: "codex", role: "worker", teamId: "team", workspace: root, providerConversationId: null, permissionProfile: "command" });
    store.updateAgent(codex.id, { status: "working" });
    const team = store.createTeam("team", "Team");
    const lead = store.createAgent({ id: "lead", name: "lead", provider: "claude", role: "lead", teamId: team.id, workspace: root, providerConversationId: null, permissionProfile: "command" });
    store.setTeamLead(team.id, lead.id);
    const plan: ProviderPlanStatus = { available: true, reason: null, status: "warning", utilizationPercent: 70,
      updatedAt: "2026-11-25T10:00:00.000Z", windows: [{ label: "7d", usedPercent: 70, resetsAt: null, updatedAt: "2026-11-25T10:00:00.000Z", cap: null }] };
    const state = readDashboardState(store, undefined, undefined, { codex: "Codex guard setup failed. Start another turn to retry." },
      { claude: { input: 4, output: 2, cacheRead: 1, cacheWrite: 0 }, codex: null, antigravity: null }, { claude: plan,
        codex: { available: false, reason: "not reported", status: null, utilizationPercent: null, updatedAt: null, windows: [] },
        antigravity: { available: false, reason: "not reported", status: null, utilizationPercent: null, updatedAt: null, windows: [] } });
    assert.deepEqual(state.counts, { total: 3, working: 1, finished: 0, idle: 2 });
    assert.equal(state.teams[0]?.leadId, "lead");
    assert.deepEqual(state.usage.claude, { input: 4, output: 2, cacheRead: 1, cacheWrite: 0 });
    assert.equal(state.usage.codex, null);
    assert.deepEqual(state.plans.claude, plan);
    assert.equal(state.plans.codex.available, false);
    assert.equal(state.agents.some(agent => "providerConversationId" in agent), false);
    assert.equal(state.agents.find(agent => agent.id === codex.id)?.lastError, "Codex guard setup failed. Start another turn to retry.");
    const legacy = new Database(path.join(root, "nemo.sqlite"));
    legacy.prepare("INSERT INTO usage (agent_id, provider, turn_id, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(claude.id, "claude", "old-turn", 99, 99, 0, 0);
    legacy.prepare("INSERT INTO provider_plans (provider, plan_json) VALUES (?, ?)").run("claude", JSON.stringify(plan));
    legacy.close();
    const cleanStart = readDashboardState(store);
    assert.deepEqual(cleanStart.usage, { claude: null, codex: null, antigravity: null });
    assert.equal(cleanStart.plans.claude.available, false);
  } finally { store.close(); await rm(root, { recursive: true, force: true }); }
});
