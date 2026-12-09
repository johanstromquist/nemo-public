import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { NemoDashboard } from "../dashboard.js";
import { readDashboardState, type DashboardState } from "../dashboard-state.js";
import { isDesktopOnlyRoute } from "../remote-access.js";
import { NemoRunner } from "../runner.js";
import { AgentStore } from "../store.js";
import { DefiniteDeliveryError } from "../supervision/episode-gate.js";
import { activeProviderHolds, ProviderHeldError, ProviderHoldTracker, USAGE_LIMIT_RECHECK_MS, type ProviderHoldMap } from "../supervision/provider-hold.js";
import type { Provider, ProviderPlanStatus, RuntimeAdapter, TurnResult } from "../types.js";

const emptyConfig = { mcpConfigPath: "", hookConfigPath: "", mcpServerPath: "", guardHookPath: "", ipcEndpoint: "", agentToken: "",
  privateConfigRoot: "", guardEvidencePath: "", codexGuardStatePath: "" };
const plan = (status: ProviderPlanStatus["status"], resetsAt: string | null = null): ProviderPlanStatus => ({ available: true, reason: null, status,
  utilizationPercent: null, updatedAt: null, windows: resetsAt ? [{ label: "5h", usedPercent: 100, resetsAt, updatedAt: "2026-01-01T00:00:00Z", cap: null }] : [] });
const turnResult = (p: ProviderPlanStatus): TurnResult => ({ turnId: "t", conversationId: "c", text: "ok", usage: null, exitCode: 0, plan: p,
  guardEvidence: { evaluations: 0, denials: 0, failures: 0 } });

/** Fake provider: each submission takes the next scripted outcome (an Error rejects the turn, a plan completes it). */
function fakeRuntime(provider: Provider) {
  let live = new Set<string>();
  const runtime = {
    provider, submissions: [] as string[], outcomes: [] as (Error | ProviderPlanStatus)[],
    async runTurn() { throw new Error("unused"); },
    async openSession(options: { agentId: string }) { live.add(options.agentId); return "idle" as const; },
    async submitMessage(_id: string, text: string, _t: unknown, clientMessageId?: string) {
      runtime.submissions.push(text);
      const outcome = runtime.outcomes.shift() ?? plan("allowed");
      return { clientMessageId: clientMessageId!, completion: outcome instanceof Error ? Promise.reject(outcome) : Promise.resolve(turnResult(outcome)) };
    },
    async stop(id: string) { live.delete(id); }, hasLiveSession: (id: string) => live.has(id), async close() { live = new Set(); },
  };
  return runtime as typeof runtime & RuntimeAdapter;
}

async function setup(existingRoot?: string) {
  const root = existingRoot ?? await mkdtemp(path.join(os.tmpdir(), "nemo-hold-"));
  const claude = fakeRuntime("claude"); const codex = fakeRuntime("codex");
  const errors: Error[] = [];
  const runner = new NemoRunner({ dataDirectory: path.join(root, "data"), runtimes: { claude, codex }, prepareRuntimeConfig: async () => emptyConfig,
    onError: (_agent, error) => errors.push(error) });
  const make = (id: string, provider: Provider, role: "master" | "lead") => runner.store.getAgent(id) ?? runner.store.createAgent({ id, name: id, provider, role, teamId: null,
    workspace: root, providerConversationId: null, permissionProfile: "command", ...(role === "lead" ? { parentId: "master" } : {}) });
  const seats = [make("master", "claude", "master"), make("worker", "codex", "lead"), make("peer", "claude", "lead")];
  for (const agent of seats) runner.store.updateAgent(agent.id, { status: "finished" });
  await runner.start();
  for (const agent of seats) runner.store.updateAgent(agent.id, { status: "idle" });
  const settle = async () => { for (let i = 0; i < 20; i++) await new Promise(resolve => setTimeout(resolve, 5)); };
  const sendAsAgent = (recipient: string, text: string) => (runner as unknown as { sendAgentMessage(s: string, r: string, t: string): Promise<unknown> }).sendAgentMessage("master", recipient, text);
  const sweep = () => (runner as unknown as { teamIdleMonitor: { sweep(): Promise<void> } }).teamIdleMonitor.sweep();
  const noticesTo = (runtime: { submissions: string[] }) => runtime.submissions.filter(text => /usage limit reached/.test(text));
  return { root, claude, codex, runner, errors, settle, sendAsAgent, sweep, noticesTo };
}

const hold = (overrides: Partial<ProviderHoldMap["codex"]> = {}) => ({ since: new Date().toISOString(), resetsAt: null,
  expiresAt: new Date(Date.now() + USAGE_LIMIT_RECHECK_MS).toISOString(), reason: "usage limit", noticeSentAt: new Date().toISOString(), ...overrides });

test("the recheck time for an unknown reset is a named 15 minute constant", () => {
  assert.equal(USAGE_LIMIT_RECHECK_MS, 15 * 60_000);
});

test("tracker: unknown reset holds for the recheck time, a known reset holds until it, and expiry is lazy", () => {
  let now = Date.parse("2026-01-01T00:00:00Z"); let saved: ProviderHoldMap = {}; let writes = 0;
  const tracker = new ProviderHoldTracker({ getProviderHolds: () => saved, saveProviderHolds: value => { saved = value; writes++; } }, () => now);
  assert.equal(tracker.record("codex", "r", null), true);
  assert.equal(tracker.get("codex")?.expiresAt, "2026-01-01T00:15:00.000Z");
  assert.equal(tracker.record("claude", "r", "2026-01-01T01:00:00.000Z"), true);
  assert.equal(tracker.get("claude")?.expiresAt, "2026-01-01T01:00:00.000Z");

  const writesBefore = writes;
  now = Date.parse("2026-01-01T00:14:59Z");
  assert.ok(tracker.get("codex"));
  now = Date.parse("2026-01-01T00:15:00Z");
  assert.equal(tracker.get("codex"), undefined, "the hold ends exactly at its expiry time");
  assert.ok(tracker.get("claude"));
  assert.equal(writes, writesBefore, "reading never writes: nothing sweeps expired holds");
  assert.deepEqual(Object.keys(saved).sort(), ["claude", "codex"], "the expired record stays in storage until the next write");
  assert.deepEqual(Object.keys(activeProviderHolds(saved, now)), ["claude"]);

  assert.equal(tracker.record("codex", "again", null), true, "a hold that expired can start again");
  assert.deepEqual(Object.keys(saved).sort(), ["claude", "codex"]);
  assert.equal(tracker.get("codex")?.expiresAt, "2026-01-01T00:30:00.000Z");
});

test("tracker: refining, a past reset time, one notice per hold, and clearing", () => {
  let now = Date.parse("2026-01-01T00:00:00Z"); let saved: ProviderHoldMap = {};
  const tracker = new ProviderHoldTracker({ getProviderHolds: () => saved, saveProviderHolds: value => { saved = value; } }, () => now);
  assert.equal(tracker.record("codex", "r", "2025-12-31T00:00:00.000Z"), true);
  assert.equal(tracker.get("codex")?.resetsAt, null, "a reset time already in the past is treated as unknown");
  assert.equal(tracker.get("codex")?.expiresAt, "2026-01-01T00:15:00.000Z");
  assert.equal(tracker.record("codex", "again", "2026-01-01T03:00:00.000Z"), false, "a second signal refines, it does not start a new hold");
  assert.equal(tracker.get("codex")?.expiresAt, "2026-01-01T03:00:00.000Z");

  assert.equal(tracker.claimNotice("codex"), true);
  assert.equal(tracker.claimNotice("codex"), false, "one notice per hold");
  tracker.releaseNotice("codex");
  assert.equal(tracker.claimNotice("codex"), true, "a notice that definitely failed can be retried");
  assert.equal(tracker.clear("codex"), true);
  assert.equal(tracker.clear("codex"), false);
  assert.equal(tracker.claimNotice("codex"), false, "no hold, no notice");
  now += 1; assert.equal(tracker.record("codex", "r", null), true);
  assert.equal(tracker.claimNotice("codex"), true, "a new hold gets its own notice");
});

test("a hold persists across a store reopen and shows in dashboard state only while in force", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "nemo-hold-store-"));
  const file = path.join(root, "nemo.sqlite");
  try {
    const first = new AgentStore(file);
    const tracker = new ProviderHoldTracker(first);
    tracker.record("codex", "usage limit", new Date(Date.now() + 3_600_000).toISOString());
    assert.equal(tracker.claimNotice("codex"), true);
    first.close?.();
    const second = new AgentStore(file);
    const again = new ProviderHoldTracker(second);
    assert.equal(again.get("codex")?.reason, "usage limit");
    assert.equal(again.claimNotice("codex"), false, "the persisted notice flag prevents a repeat after restart");
    assert.deepEqual(Object.keys(readDashboardState(second).providerHolds), ["codex"]);
    second.saveProviderHolds({ codex: hold({ expiresAt: new Date(Date.now() - 1000).toISOString() }) });
    assert.deepEqual(readDashboardState(second).providerHolds, {}, "an expired hold is not exposed");
    second.close?.();
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("a usage-limit turn failure holds the provider, survives a restart, and notifies Nemo Control once", async () => {
  const { root, codex, claude, runner, errors, settle, noticesTo } = await setup();
  try {
    codex.outcomes.push(new Error("You've hit your usage limit. Resets at 2099-01-01T10:00:00Z"));
    await runner.talkToAgent("worker", "first");
    await settle();
    const state = runner.store.getProviderHolds().codex!;
    assert.equal(state.resetsAt, "2099-01-01T10:00:00.000Z");
    assert.equal(state.expiresAt, "2099-01-01T10:00:00.000Z");
    assert.equal(runner.store.getProviderHolds().claude, undefined);
    assert.equal(noticesTo(claude).length, 1, "Nemo Control is told once");
    assert.match(claude.submissions.at(-1)!, /Affected seats: worker/);
    assert.match(claude.submissions.at(-1)!, /will not switch provider/);

    codex.outcomes.push(new Error("You've hit your usage limit."));
    await runner.talkToAgent("worker", "second");
    await settle();
    assert.equal(noticesTo(claude).length, 1, "a second failure in the same hold does not notify again");
    assert.equal(errors.filter(error => /usage limit/.test(error.message)).length, 2, "turn failures still surface through onError");

    await runner.close();
    const reopened = await setup(root);
    try { assert.equal(reopened.runner.store.getProviderHolds().codex?.resetsAt, "2099-01-01T10:00:00.000Z", "the hold survived the restart");
      assert.equal(noticesTo(reopened.claude).length, 0, "a restart does not repeat the notice");
      await assert.rejects(reopened.sendAsAgent("worker", "hi"), ProviderHeldError);
    } finally { await reopened.runner.close(); }
  } finally { await runner.close().catch(() => undefined); await rm(root, { recursive: true, force: true }); }
});

test("a limit message with an out-of-range duration still settles the failed turn and holds for the recheck time", async () => {
  const { root, codex, runner, errors, settle } = await setup();
  try {
    codex.outcomes.push(new Error("You've hit your usage limit. Try again in 99999999999999999999999 days."));
    await runner.talkToAgent("worker", "first");
    await settle();
    const hold = runner.store.getProviderHolds().codex;
    assert.ok(hold, "the provider is held");
    assert.equal(hold.resetsAt, null, "the unusable duration reads as an unknown reset");
    assert.ok(Date.parse(hold.expiresAt) - Date.now() <= USAGE_LIMIT_RECHECK_MS, "the hold ends at the recheck time");
    assert.equal(runner.store.getAgent("worker")?.status, "idle", "the failed turn settled normally");
    assert.ok(errors.some(error => /usage limit/.test(error.message)), "the original provider error still surfaces");
    assert.equal(errors.some(error => error instanceof RangeError), false, "no RangeError replaces it");
  } finally { await runner.close(); await rm(root, { recursive: true, force: true }); }
});

test("rate limits, auth and network errors do not hold a provider", async () => {
  const { root, codex, runner, settle } = await setup();
  try {
    for (const text of ["429 Too Many Requests", "Rate limit reached for gpt-5 on tokens per min. Please try again in 6s.", "401 Unauthorized", "ETIMEDOUT"]) {
      codex.outcomes.push(new Error(text));
      await runner.talkToAgent("worker", "x");
      await settle();
    }
    assert.deepEqual(runner.store.getProviderHolds(), {});
  } finally { await runner.close(); await rm(root, { recursive: true, force: true }); }
});

test("a held provider refuses agent sends and system notices with a definite error; the user's own message still goes through and clears the hold", async () => {
  const { root, codex, claude, runner, settle, sendAsAgent } = await setup();
  try {
    codex.outcomes.push(new Error("You've hit your usage limit."));
    await runner.talkToAgent("worker", "trigger");
    await settle();
    assert.ok(runner.store.getProviderHolds().codex);
    const before = codex.submissions.length;

    await assert.rejects(sendAsAgent("worker", "hi"), (error: unknown) => {
      assert.ok(error instanceof ProviderHeldError); assert.ok(error instanceof DefiniteDeliveryError, "nothing counts as an uncertain delivery");
      assert.match(error.message, /Codex usage limit reached \(resets unknown \(rechecks at .+\)\); message not delivered\. Ask the user whether another model should take over\./);
      return true;
    });
    await assert.rejects((runner as unknown as { deliverSystemNotice(id: string, text: string): Promise<void> }).deliverSystemNotice("worker", "notice"), DefiniteDeliveryError);
    assert.equal(codex.submissions.length, before, "nothing was submitted to the held provider");

    await sendAsAgent("peer", "hi");
    assert.ok(claude.submissions.some(text => /Message from master: hi/.test(text)), "other providers keep working");

    codex.outcomes.push(plan("allowed"));
    await runner.talkToAgent("worker", "explicit retry");
    await settle();
    assert.equal(codex.submissions.length, before + 1, "the user's message reached the held provider");
    assert.equal(runner.store.getProviderHolds().codex, undefined, "a successful turn clears the hold");
    await sendAsAgent("worker", "again");
  } finally { await runner.close(); await rm(root, { recursive: true, force: true }); }
});

test("a hold ends by itself at its expiry without any sweep", async () => {
  const { root, codex, runner, sendAsAgent } = await setup();
  try {
    runner.store.saveProviderHolds({ codex: hold({ expiresAt: new Date(Date.now() + 60_000).toISOString() }) });
    await assert.rejects(sendAsAgent("worker", "hi"), ProviderHeldError);
    runner.store.saveProviderHolds({ codex: hold({ expiresAt: new Date(Date.now() - 1).toISOString() }) });
    await sendAsAgent("worker", "hi");
    assert.ok(codex.submissions.some(text => /Message from master: hi/.test(text)));
  } finally { await runner.close(); await rm(root, { recursive: true, force: true }); }
});

test("a rejected plan holds the provider with the plan's reset time", async () => {
  const { root, codex, runner, settle } = await setup();
  try {
    codex.outcomes.push(plan("rejected", "2099-02-02T02:00:00.000Z"));
    await runner.talkToAgent("worker", "x");
    await settle();
    assert.equal(runner.store.getProviderHolds().codex?.resetsAt, "2099-02-02T02:00:00.000Z");
  } finally { await runner.close(); await rm(root, { recursive: true, force: true }); }
});

test("Nemo Control on the held provider is not messaged, and the notice is not retried", async () => {
  const { root, claude, runner, settle, noticesTo } = await setup();
  try {
    claude.outcomes.push(new Error("You've hit your limit · resets 3pm"));
    await runner.talkToAgent("peer", "x");
    await settle();
    assert.ok(runner.store.getProviderHolds().claude?.noticeSentAt, "the notice is marked even when delivery is skipped");
    assert.equal(noticesTo(claude).length, 0);
  } finally { await runner.close(); await rm(root, { recursive: true, force: true }); }
});

test("scheduled prompts to a held provider are deferred, not failed: intervals re-arm one interval ahead and one-shots stay due", async () => {
  const { root, codex, runner, settle, sweep } = await setup();
  try {
    const now = Date.now();
    runner.store.createScheduledPrompt({ id: "once", targetAgentId: "worker", createdByAgentId: "master", prompt: "ping", scheduleKind: "once",
      intervalMs: null, nextRunAt: now - 1, createdAt: now });
    runner.store.createScheduledPrompt({ id: "every", targetAgentId: "worker", createdByAgentId: "master", prompt: "pong", scheduleKind: "interval",
      intervalMs: 300_000, nextRunAt: now - 1, createdAt: now });
    runner.store.saveProviderHolds({ codex: hold() });
    const before = codex.submissions.length;
    for (let round = 0; round < 4; round++) { await sweep(); await settle(); }
    assert.equal(codex.submissions.length, before, "nothing is submitted while the provider is held");
    const prompts = runner.store.listScheduledPrompts("master");
    const once = prompts.find(item => item.id === "once")!; const every = prompts.find(item => item.id === "every")!;
    assert.equal(once.enabled, true, "four sweeps would have disabled it after three failures");
    assert.equal(once.consecutiveFailures, 0); assert.equal(once.lastError, null); assert.equal(once.lastRunAt, null);
    assert.ok(once.nextRunAt <= Date.now(), "the one-shot is still due");
    assert.equal(every.enabled, true); assert.equal(every.consecutiveFailures, 0); assert.equal(every.lastError, null);
    assert.ok(every.nextRunAt > now + 250_000 && every.nextRunAt <= Date.now() + 300_000, "the interval prompt waits one interval");

    runner.markProviderAvailable("codex");
    await sweep(); await settle();
    assert.ok(codex.submissions.slice(before).some(text => /ping/.test(text)), "the one-shot is delivered once the hold ends");
    assert.equal(runner.store.listScheduledPrompts("master").find(item => item.id === "once")!.enabled, false);
  } finally { await runner.close(); await rm(root, { recursive: true, force: true }); }
});

test("POST /api/providers/:provider/available needs the dashboard session, refuses a foreign origin, and changes nothing without both", async () => {
  const { root, runner } = await setup();
  const dashboard = new NemoDashboard(runner, 0);
  try {
    await dashboard.start();
    const token = /<meta name="nemo-session" content="([^"]+)">/.exec(await (await fetch(dashboard.url)).text())?.[1]!;
    const origin = new URL(dashboard.url).origin;
    const send = (route: string, body: string, headers: Record<string, string>) => fetch(new URL(route, dashboard.url), { method: "POST", body, headers: { "Content-Type": "application/json", ...headers } });
    const route = "api/providers/codex/available";
    runner.store.saveProviderHolds({ codex: hold() });
    const rejected: Array<[string, Record<string, string>]> = [
      ["no session header", { Origin: origin }],
      ["wrong session token", { Origin: origin, "X-Nemo-Session": "not-the-token" }],
      ["wrong origin", { Origin: "http://evil.example", "X-Nemo-Session": token }],
      ["no origin", { "X-Nemo-Session": token }],
      ["origin of another local port", { Origin: "http://127.0.0.1:1", "X-Nemo-Session": token }],
    ];
    for (const [label, headers] of rejected) {
      assert.equal((await send(route, "{}", headers)).status, 403, label);
      assert.ok(runner.store.getProviderHolds().codex, `${label} must not clear the hold`);
    }
    assert.equal((await send(route, "{not json", { Origin: origin })).status, 403, "unauthorized garbage body is a 403, not a 400");

    const state = await (await fetch(new URL("api/state", dashboard.url))).json() as DashboardState;
    assert.equal(state.providerHolds.codex?.reason, "usage limit");

    const accepted = await send(route, "{}", { Origin: origin, "X-Nemo-Session": token });
    assert.equal(accepted.status, 200);
    assert.deepEqual(await accepted.json(), { cleared: true });
    assert.equal(runner.store.getProviderHolds().codex, undefined);
    assert.deepEqual(await (await send(route, "{}", { Origin: origin, "X-Nemo-Session": token })).json(), { cleared: false });
    assert.equal((await send("api/providers/unknown/available", "{}", { Origin: origin, "X-Nemo-Session": token })).status, 400);
  } finally { await dashboard.close(); await runner.close(); await rm(root, { recursive: true, force: true }); }
});

test("the Mark available route is desktop-only, so a paired remote session cannot clear a hold", () => {
  assert.equal(isDesktopOnlyRoute("POST", "/api/providers/codex/available"), true);
  assert.equal(isDesktopOnlyRoute("post", "/api/providers/claude/available"), true);
  assert.equal(isDesktopOnlyRoute("GET", "/api/state"), false);
});
