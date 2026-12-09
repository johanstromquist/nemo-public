import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import Database from "better-sqlite3";
import { INTERNAL_STARTUP_CHECK_PROMPT } from "../conversation-timeline.js";
import { NemoDashboard } from "../dashboard.js";
import { readDashboardState } from "../dashboard-state.js";
import { buildRestartCard, restartTimeLabel } from "../dashboard-restart-card.js";
import { effectiveStartupTurn } from "../roles.js";
import { NemoRunner } from "../runner.js";
import { checkSeatHealth, type SeatHealthChecks } from "../seat-health.js";
import { AgentStore } from "../store.js";
import type { Provider, RuntimeAdapter, TurnOptions, TurnResult } from "../types.js";

const emptyConfig = { mcpConfigPath: "", hookConfigPath: "", mcpServerPath: "", guardHookPath: "", ipcEndpoint: "", agentToken: "",
  privateConfigRoot: "", guardEvidencePath: "", codexGuardStatePath: "" };
const settle = async () => { for (let i = 0; i < 25; i++) await new Promise(resolve => setTimeout(resolve, 5)); };
const startupTurns = (runtime: { submissions: { agentId: string; text: string }[] }) => runtime.submissions.filter(item => item.text.includes(INTERNAL_STARTUP_CHECK_PROMPT));

/** Fake provider that records every session open (with its conversation id) and every submitted message. */
function fakeRuntime(provider: Provider) {
  let live = new Set<string>();
  const runtime = {
    provider, opens: [] as { agentId: string; conversationId: string | null }[], submissions: [] as { agentId: string; text: string }[], failOpen: false,
    async runTurn(): Promise<TurnResult> { throw new Error("unexpected direct turn"); },
    async openSession(options: TurnOptions) {
      if (runtime.failOpen) throw new Error("session open failed");
      runtime.opens.push({ agentId: options.agentId, conversationId: options.conversationId ?? null }); live.add(options.agentId); return "idle" as const;
    },
    async submitMessage(agentId: string, text: string, _t: unknown, clientMessageId?: string) {
      runtime.submissions.push({ agentId, text });
      return { clientMessageId: clientMessageId!, nativeSessionId: `${agentId}-session`, completion: Promise.resolve({ turnId: `turn-${runtime.submissions.length}`,
        conversationId: `${agentId}-session`, text: "ok", usage: null, exitCode: 0,
        plan: { available: false, reason: "n/a", status: null, utilizationPercent: null, updatedAt: null, windows: [] }, guardEvidence: { evaluations: 0, denials: 0, failures: 0 } }) };
    },
    async stop(id: string) { live.delete(id); }, hasLiveSession: (id: string) => live.has(id), async close() { live = new Set(); },
  };
  return runtime as typeof runtime & RuntimeAdapter;
}

const goodChecks = (): SeatHealthChecks => ({ cliFound: async () => true, transcriptFound: async () => true, auth: async () => "ok", workspaceExists: async () => true });

/** Persisted seats from a "previous run": Control (claude), a lead, an idle worker with a saved conversation, and a fresh worker with none. */
async function restartedRunner(options: { checks?: SeatHealthChecks; setup?: (runner: NemoRunner, root: string) => void } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), "nemo-lazy-resume-"));
  const claude = fakeRuntime("claude"); const codex = fakeRuntime("codex");
  const runner = new NemoRunner({ dataDirectory: path.join(root, "data"), runtimes: { claude, codex }, prepareRuntimeConfig: async () => emptyConfig,
    ...(options.checks ? { seatHealth: options.checks } : {}) });
  const make = (id: string, provider: Provider, role: "master" | "lead" | "worker", conversation: string | null, team: string | null = null) => runner.store.createAgent({
    id, name: id, provider, role, teamId: team, workspace: root, providerConversationId: conversation, permissionProfile: "command" });
  const team = runner.store.createTeam("team", "Team");
  const master = make("master", "claude", "master", "control-thread");
  const lead = make("lead", "claude", "lead", "lead-thread", team.id); runner.store.setTeamLead(team.id, lead.id);
  const worker = make("worker", "codex", "worker", "worker-thread", team.id);
  const fresh = make("fresh", "codex", "worker", null, team.id);
  options.setup?.(runner, root);
  await runner.start();
  await settle();
  return { root, claude, codex, runner, master, lead, worker, fresh, close: async () => { await runner.close(); await rm(root, { recursive: true, force: true }); } };
}

test("a restart sends no model turn to any seat and opens no session for idle seats", async () => {
  const ctx = await restartedRunner({ setup: runner => runner.store.updateAgent("fresh", { status: "working" }) });
  try {
    assert.deepEqual(ctx.claude.submissions, []); assert.deepEqual(ctx.codex.submissions, []);
    assert.deepEqual(ctx.claude.opens, [], "idle seats are not reopened eagerly"); assert.deepEqual(ctx.codex.opens, []);
    assert.equal(ctx.runner.store.getAgent("fresh")?.status, "idle", "a stale working flag with no saved conversation is corrected, without a turn");
    assert.equal(ctx.runner.store.getAgent("worker")?.providerConversationId, "worker-thread", "the saved conversation id is untouched");
  } finally { await ctx.close(); }
});

test("a seat that was working at restart is reopened to observe its work, without a turn", async () => {
  const ctx = await restartedRunner({ setup: runner => runner.store.updateAgent("worker", { status: "working" }) });
  try {
    assert.deepEqual(ctx.codex.opens, [{ agentId: "worker", conversationId: "worker-thread" }], "only the working seat is reopened, from its saved conversation");
    assert.deepEqual(ctx.claude.opens, []);
    assert.deepEqual(ctx.codex.submissions, [], "restoring a working seat sends no turn");
    assert.deepEqual(ctx.runner.dashboardRestartCard?.workingSeats, ["worker"]);
  } finally { await ctx.close(); }
});

test("the first message after a restart resumes the stored conversation; a seat with none starts fresh", async () => {
  const ctx = await restartedRunner();
  try {
    await ctx.runner.talkToAgent("worker", "continue the task"); await settle();
    assert.deepEqual(ctx.codex.opens, [{ agentId: "worker", conversationId: "worker-thread" }], "resumed from the stored conversation id");
    assert.deepEqual(ctx.codex.submissions.map(item => item.text), ["continue the task"], "no startup prompt is sent");
    assert.equal(ctx.runner.store.getAgent("worker")?.status, "idle");
    await ctx.runner.talkToAgent("fresh", "hello"); await settle();
    assert.deepEqual(ctx.codex.opens.at(-1), { agentId: "fresh", conversationId: null }, "no saved conversation, so it starts fresh");
    assert.equal(ctx.runner.store.getAgent("fresh")?.providerConversationId, "fresh-session");
  } finally { await ctx.close(); }
});

test("an agent message to an unresumed seat resumes it from its saved conversation", async () => {
  const ctx = await restartedRunner();
  try {
    await (ctx.runner as unknown as { sendAgentMessage(sender: string, recipient: string, text: string): Promise<unknown> }).sendAgentMessage("lead", "worker", "please report"); await settle();
    assert.deepEqual(ctx.codex.opens, [{ agentId: "worker", conversationId: "worker-thread" }]);
    assert.equal(ctx.codex.submissions.length, 1);
    assert.doesNotMatch(ctx.codex.submissions[0]!.text, new RegExp(INTERNAL_STARTUP_CHECK_PROMPT));
  } finally { await ctx.close(); }
});

test("a failed resume leaves the seat idle and retryable, not stopped", async () => {
  const ctx = await restartedRunner();
  try {
    ctx.codex.failOpen = true;
    await assert.rejects(ctx.runner.talkToAgent("worker", "try"), /session open failed/);
    assert.equal(ctx.runner.store.getAgent("worker")?.status, "idle");
    ctx.codex.failOpen = false;
    await ctx.runner.talkToAgent("worker", "retry"); await settle();
    assert.deepEqual(ctx.codex.opens, [{ agentId: "worker", conversationId: "worker-thread" }]);
  } finally { await ctx.close(); }
});

test("startup turn on restart is off by default and sends the existing startup check only to a seat that opts in", async () => {
  const ctx = await restartedRunner({ setup: runner => runner.store.setAgentStartupTurn("worker", true) });
  try {
    assert.equal(startupTurns(ctx.codex).length, 1, "the opted-in seat gets one startup check");
    assert.equal(ctx.codex.submissions[0]!.agentId, "worker");
    assert.deepEqual(ctx.codex.opens, [{ agentId: "worker", conversationId: "worker-thread" }], "the startup check resumed its saved conversation");
    assert.deepEqual(ctx.claude.submissions, [], "seats that did not opt in get nothing");
    assert.equal(ctx.codex.submissions.filter(item => item.agentId === "fresh").length, 0);
  } finally { await ctx.close(); }
});

test("a seat's own startup-turn setting wins over its role's; null inherits the role's", async () => {
  const role = (startupTurn: boolean) => ({ key: "default-worker", startupTurn }) as Parameters<typeof effectiveStartupTurn>[1];
  assert.equal(effectiveStartupTurn({ startupTurn: null, assignedRole: "default-worker" }, role(false)), false, "default is off");
  assert.equal(effectiveStartupTurn({ startupTurn: null, assignedRole: "default-worker" }, role(true)), true, "role on, seat inherits");
  assert.equal(effectiveStartupTurn({ startupTurn: false, assignedRole: "default-worker" }, role(true)), false, "seat off beats role on");
  assert.equal(effectiveStartupTurn({ startupTurn: true, assignedRole: "default-worker" }, role(false)), true, "seat on beats role off");

  // Through the runner: the role is on for both workers; one seat turns itself off.
  const ctx = await restartedRunner({ setup: runner => {
    runner.store.setRoleStartupTurn("default-worker", true);
    runner.store.setAgentStartupTurn("worker", false);
  } });
  try {
    assert.deepEqual(startupTurns(ctx.codex).map(item => item.agentId), ["fresh"], "the role's setting reaches the seat that inherits it; the seat that opted out stays quiet");
    assert.deepEqual(ctx.claude.submissions, [], "the lead and Control use other roles, which stay off");
  } finally { await ctx.close(); }
});

test("startup-turn settings persist, validate over HTTP, and reach the dashboard state", async () => {
  const ctx = await restartedRunner();
  const dashboard = new NemoDashboard(ctx.runner);
  try {
    await dashboard.start();
    const post = async (route: string, body: unknown) => {
      const page = await (await fetch(new URL("/", dashboard.url))).text();
      const session = /name="nemo-session" content="([^"]+)"/.exec(page)?.[1] ?? "";
      return fetch(new URL(route, dashboard.url), { method: "POST", headers: { "Content-Type": "application/json", "X-Nemo-Session": session, Origin: new URL(dashboard.url).origin }, body: JSON.stringify(body) });
    };
    assert.equal((await post("/api/agents/worker/startup-turn", { enabled: true })).status, 200);
    assert.equal(ctx.runner.store.getAgent("worker")?.startupTurn, true);
    assert.equal((await post("/api/agents/worker/startup-turn", { enabled: "yes" })).status, 400);
    assert.equal((await post("/api/agents/nobody/startup-turn", { enabled: true })).status, 404);
    assert.equal((await post("/api/roles/default-worker/startup-turn", { enabled: true })).status, 200);
    assert.equal((await post("/api/roles/default-worker/startup-turn", { enabled: null })).status, 400);
    assert.equal((await post("/api/roles/missing-role/startup-turn", { enabled: true })).status, 404);
    const state = await (await fetch(new URL("/api/state", dashboard.url))).json() as ReturnType<typeof readDashboardState>;
    assert.equal(state.agents.find(agent => agent.id === "worker")?.startupTurn, true);
    assert.equal(state.agents.find(agent => agent.id === "fresh")?.startupTurn, null);
    assert.equal(state.agents.find(agent => agent.id === "fresh")?.effectiveStartupTurn, true, "fresh inherits the role's on");
    assert.equal(state.roles.find(item => item.key === "default-worker")?.startupTurn, true);
    assert.ok(state.restartCard, "the state carries the restart card");
    ctx.runner.store.setAgentStartupTurn("worker", null);
    assert.equal(ctx.runner.store.getAgent("worker")?.startupTurn, null, "null clears the seat value");
  } finally { await dashboard.close(); await ctx.close(); }
});

test("the startup-turn columns are added to an existing database without losing rows, defaulting to off", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "nemo-startup-migration-"));
  const file = path.join(root, "nemo.sqlite");
  try {
    const seed = new AgentStore(file);
    seed.createAgent({ id: "a", name: "A", provider: "claude", role: "worker", teamId: null, workspace: root, providerConversationId: "c", permissionProfile: "command" });
    seed.close();
    // Reproduce a database from before this feature by dropping both columns.
    const raw = new Database(file);
    raw.exec("ALTER TABLE agents DROP COLUMN startup_turn; ALTER TABLE role_definitions DROP COLUMN startup_turn;");
    raw.close();
    const reopened = new AgentStore(file);
    try {
      assert.equal(reopened.getAgent("a")?.providerConversationId, "c");
      assert.equal(reopened.getAgent("a")?.startupTurn, null, "a seat has no override");
      assert.equal(reopened.getRoleDefinition("default-worker")?.startupTurn, false, "a role defaults to off");
      reopened.setAgentStartupTurn("a", false);
      assert.equal(reopened.getAgent("a")?.startupTurn, false, "an explicit off is kept apart from inherit");
    } finally { reopened.close(); }
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("checkSeatHealth reports ok, or a short reason per failed probe; unknown sign-in and n/a transcript are not failures", async () => {
  const root = os.tmpdir();
  const agent = { id: "a", name: "a", provider: "claude", role: "worker", workspace: root, providerConversationId: "c" } as unknown as Parameters<typeof checkSeatHealth>[0];
  assert.deepEqual((await checkSeatHealth(agent, goodChecks())).reasons, []);
  assert.equal((await checkSeatHealth(agent, { ...goodChecks(), auth: async () => "unknown", transcriptFound: async () => null })).status, "ok");
  const bad = await checkSeatHealth(agent, { cliFound: async () => false, transcriptFound: async () => false, auth: async () => "expired", workspaceExists: async () => false });
  assert.equal(bad.status, "warn");
  assert.deepEqual(bad.reasons, ["Claude Code CLI not found", "Saved conversation file not found", "Claude Code sign-in expired", "Workspace folder missing"]);
  assert.deepEqual((await checkSeatHealth(agent, { ...goodChecks(), auth: async () => "missing" })).reasons, ["Claude Code sign-in missing"]);
  const noConversation = { ...agent, providerConversationId: null } as typeof agent;
  let transcriptCalls = 0;
  await checkSeatHealth(noConversation, { ...goodChecks(), transcriptFound: async () => { transcriptCalls++; return false; } });
  assert.equal(transcriptCalls, 0, "a seat with no saved conversation has no transcript to check");
  assert.equal((await checkSeatHealth(agent, { ...goodChecks(), cliFound: async () => { throw new Error("boom"); } })).status, "warn", "a throwing probe fails only itself");
});

test("start-up health checks run in parallel, make no provider call, and reach the dashboard state; a warning clears after a successful turn", async () => {
  let release!: () => void; const gate = new Promise<void>(resolve => { release = resolve; });
  let started = 0;
  const checks: SeatHealthChecks = { ...goodChecks(), cliFound: async () => { started++; if (started >= 4) release(); await gate; return true; },
    transcriptFound: async agent => agent.id !== "worker" };
  const ctx = await restartedRunner({ checks });
  try {
    await ctx.runner.whenSeatHealthChecked();
    assert.ok(started >= 4, "every seat's probe started before any finished");
    assert.deepEqual(ctx.claude.submissions.concat(ctx.codex.submissions), []);
    assert.equal(ctx.runner.dashboardHealth.master?.status, "ok");
    assert.deepEqual(ctx.runner.dashboardHealth.worker, { status: "warn", reasons: ["Saved conversation file not found"] });
    assert.equal(readDashboardState(ctx.runner.store, undefined, undefined, {}, undefined, undefined, ctx.runner.dashboardHealth).health.worker?.status, "warn");
    await ctx.runner.talkToAgent("worker", "go"); await settle();
    assert.equal(ctx.runner.dashboardHealth.worker?.status, "ok", "a successful turn clears the warning");
  } finally { await ctx.close(); }
});

test("a slow health check that started before a successful turn cannot put a stale warning back", async () => {
  let release!: () => void; const gate = new Promise<void>(resolve => { release = resolve; });
  let slow = false;
  const ctx = await restartedRunner({ checks: { ...goodChecks(), transcriptFound: async agent => { if (agent.id !== "worker" || !slow) return true; await gate; return false; } } });
  try {
    await ctx.runner.whenSeatHealthChecked();
    assert.equal(ctx.runner.dashboardHealth.worker?.status, "ok");
    // Start a check that will resolve with a warning, then complete a successful turn while it is still running.
    slow = true;
    ctx.codex.failOpen = true;
    await assert.rejects(ctx.runner.talkToAgent("worker", "fail"), /session open failed/);
    ctx.codex.failOpen = false;
    await ctx.runner.talkToAgent("worker", "succeed"); await settle();
    release(); await settle();
    assert.equal(ctx.runner.dashboardHealth.worker?.status, "ok", "the older warning was dropped");
  } finally { await ctx.close(); }
});

test("a failed resume re-runs the seat's health check", async () => {
  let transcript = false;
  const ctx = await restartedRunner({ checks: { ...goodChecks(), transcriptFound: async agent => agent.id !== "worker" || transcript } });
  try {
    await ctx.runner.whenSeatHealthChecked();
    assert.equal(ctx.runner.dashboardHealth.worker?.status, "warn");
    transcript = true; ctx.codex.failOpen = true;
    await assert.rejects(ctx.runner.talkToAgent("worker", "try"), /session open failed/); await settle();
    assert.equal(ctx.runner.dashboardHealth.worker?.status, "ok", "the check ran again after the failed resume");
  } finally { await ctx.close(); }
});

test("the restart card is built from live state: health summary, working seats, and no model turn", async () => {
  let release!: () => void; const gate = new Promise<void>(resolve => { release = resolve; });
  const ctx = await restartedRunner({ checks: { ...goodChecks(), cliFound: async () => { await gate; return true; }, transcriptFound: async agent => agent.id !== "lead" },
    setup: runner => runner.store.updateAgent("worker", { status: "working" }) });
  try {
    assert.equal(ctx.runner.dashboardRestartCard?.health?.pending, true, "checking… until the start-up checks finish");
    release(); await ctx.runner.whenSeatHealthChecked(); await settle();
    const card = ctx.runner.dashboardRestartCard!;
    assert.ok(!Number.isNaN(Date.parse(card.restartedAt)));
    assert.deepEqual(card.health, { pending: false, ok: 3, warnings: [{ seat: "lead", reasons: ["Saved conversation file not found"] }] });
    assert.deepEqual(card.workingSeats, ["worker"]);
    assert.deepEqual(ctx.claude.submissions, [], "the card is never sent to a model");
    assert.deepEqual(ctx.codex.submissions, []);
    assert.deepEqual(readDashboardState(ctx.runner.store, undefined, undefined, {}, undefined, undefined, ctx.runner.dashboardHealth, card).restartCard, card);
  } finally { await ctx.close(); }
  const off = await restartedRunner();
  try { assert.equal(off.runner.dashboardRestartCard?.health, null, "no health summary when the check is off"); } finally { await off.close(); }
});

test("the restart card renderer shows the time, the health summary and the working seats, and Dismiss calls back", () => {
  const made: Array<{ tag: string; text: string; className: string; children: unknown[]; listeners: Record<string, () => void> }> = [];
  const node = ((tag: string, text = "") => {
    const element = { tag, text, className: "", children: [] as unknown[], listeners: {} as Record<string, () => void>,
      setAttribute() {}, append(...items: unknown[]) { element.children.push(...items); }, addEventListener(name: string, handler: () => void) { element.listeners[name] = handler; } };
    made.push(element); return element;
  }) as unknown as Parameters<typeof buildRestartCard>[2];
  let dismissed = 0;
  buildRestartCard({ restartedAt: "2026-12-08T14:05:00", health: { pending: true, ok: 2, warnings: [{ seat: "Writer", reasons: ["CLI not found", "Workspace folder missing"] }] }, workingSeats: ["Lead"] },
    () => { dismissed++; }, node);
  // Plain strings appended to a row (the seat names) are children, not nodes.
  const texts = [...made.map(item => item.text), ...made.flatMap(item => item.children.filter((child): child is string => typeof child === "string"))];
  assert.ok(texts.includes(`Nemo restarted at ${restartTimeLabel("2026-12-08T14:05:00")}`));
  assert.ok(texts.includes("checking… ✓ 2"));
  assert.ok(texts.includes("⚠ Writer: CLI not found; Workspace folder missing"));
  assert.ok(texts.includes("Lead"));
  assert.ok(!texts.some(text => /assignment|limit|hold/i.test(text)), "no assignments or usage-limit holds on this card");
  made.find(item => item.text === "Dismiss")!.listeners.click!();
  assert.equal(dismissed, 1);
});
