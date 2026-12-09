import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { AgentStore } from "../store.js";
import { NemoRunner } from "../runner.js";
import type { RuntimeAdapter } from "../types.js";
import { LocalIpcServer, callLocalService } from "../ipc.js";
import { DefiniteDeliveryError } from "../supervision/episode-gate.js";
import { MAX_SCHEDULED_PROMPTS_PER_CREATOR, MIN_SCHEDULE_INTERVAL_SECONDS, ScheduledPromptScheduler } from "../supervision/scheduled-prompts.js";

test("one-shot prompts claim before delivery and do not repeat after overlap, success, or restart", async () => {
  const fixture = await createFixture();
  let now = 10_000;
  let calls = 0;
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const deliver = async () => { calls++; await held; };
  const prompt = createPrompt(fixture.store, { id: "once", now, kind: "once" });
  const scheduler = new ScheduledPromptScheduler({ store: fixture.store, now: () => now, deliverSystemNotice: deliver });
  try {
    const first = scheduler.tick();
    await new Promise(resolve => setImmediate(resolve));
    await scheduler.tick();
    assert.equal(calls, 1, "overlapping ticks do not submit the same prompt twice");
    assert.equal(fixture.store.getDueScheduledPrompts(now).length, 0, "one-shot is disabled before delivery starts");
    release();
    await first;
    assert.equal(fixture.store.listScheduledPrompts("master").find(item => item.id === prompt.id)?.enabled, false);

    await new ScheduledPromptScheduler({ store: fixture.store, now: () => now, deliverSystemNotice: deliver }).tick();
    assert.equal(calls, 1, "a new scheduler instance does not repeat the delivered one-shot");
  } finally { fixture.store.close(); await rm(fixture.root, { recursive: true, force: true }); }
});

test("recurring prompts advance their cursor before each native delivery", async () => {
  const fixture = await createFixture();
  let now = 25_000;
  let calls = 0;
  const prompt = createPrompt(fixture.store, { id: "recurring", now, kind: "interval", intervalMs: 60_000 });
  const scheduler = new ScheduledPromptScheduler({ store: fixture.store, now: () => now, deliverSystemNotice: () => { calls++; } });
  try {
    await scheduler.tick();
    assert.equal(calls, 1);
    assert.equal(fixture.store.listScheduledPrompts("master").find(item => item.id === prompt.id)?.nextRunAt, now + 60_000);
    await scheduler.tick();
    assert.equal(calls, 1);
    now += 59_999;
    await scheduler.tick();
    assert.equal(calls, 1);
    now++;
    await scheduler.tick();
    assert.equal(calls, 2);
  } finally { fixture.store.close(); await rm(fixture.root, { recursive: true, force: true }); }
});

test("an ambiguous delivery failure remains claimed across scheduler restart", async () => {
  const fixture = await createFixture();
  let calls = 0;
  const prompt = createPrompt(fixture.store, { id: "ambiguous", now: 1, kind: "once" });
  try {
    await new ScheduledPromptScheduler({ store: fixture.store, now: () => 1, deliverSystemNotice: async () => {
      calls++;
      throw new Error("submission outcome is uncertain");
    } }).tick();
    const stored = fixture.store.listScheduledPrompts("master").find(item => item.id === prompt.id)!;
    assert.equal(stored.enabled, false);
    assert.match(stored.lastError ?? "", /submission outcome is uncertain/);
    await new ScheduledPromptScheduler({ store: fixture.store, now: () => 10_000, deliverSystemNotice: () => { calls++; } }).tick();
    assert.equal(calls, 1, "an uncertain accepted input is not replayed after restart");
  } finally { fixture.store.close(); await rm(fixture.root, { recursive: true, force: true }); }
});

test("cancellation during a claimed one-shot prevents retry after definite rejection", async () => {
  const fixture = await createFixture();
  let now = 100;
  let rejectDelivery!: (error: unknown) => void;
  let calls = 0;
  const blocked = new Promise<void>((_resolve, reject) => { rejectDelivery = reject; });
  const prompt = createPrompt(fixture.store, { id: "cancel-race", now, kind: "once" });
  const scheduler = new ScheduledPromptScheduler({ store: fixture.store, now: () => now, deliverSystemNotice: async () => {
    calls++;
    await blocked;
  } });
  try {
    const active = scheduler.tick();
    await new Promise(resolve => setImmediate(resolve));
    fixture.store.cancelScheduledPrompt("master", prompt.id);
    rejectDelivery(new DefiniteDeliveryError("provider rejected after cancellation"));
    await active;
    const canceled = fixture.store.listScheduledPrompts("master").find(item => item.id === prompt.id)!;
    assert.equal(canceled.enabled, false);
    assert.equal(canceled.cancelled, true);
    now = canceled.nextRunAt + 30_000;
    await scheduler.tick();
    assert.equal(calls, 1, "a canceled one-shot is not re-enabled for retry");
  } finally { fixture.store.close(); await rm(fixture.root, { recursive: true, force: true }); }
});

test("three definite failures disable a one-shot and notify Nemo Control", async () => {
  const fixture = await createFixture();
  let now = 100;
  let deliveries = 0;
  const alerts: Array<{ targetId: string | undefined; text: string }> = [];
  const prompt = createPrompt(fixture.store, { id: "retry", now, kind: "once" });
  const scheduler = new ScheduledPromptScheduler({ store: fixture.store, now: () => now, deliverSystemNotice: async (targetId, text) => {
    if (text === prompt.prompt) { deliveries++; throw new DefiniteDeliveryError("provider rejected input"); }
    alerts.push({ targetId, text });
  } });
  try {
    for (let failure = 1; failure <= 3; failure++) {
      await scheduler.tick();
      const current = fixture.store.listScheduledPrompts("master").find(item => item.id === prompt.id)!;
      assert.equal(current.consecutiveFailures, failure);
      if (failure < 3) {
        assert.equal(current.enabled, true);
        now = current.nextRunAt;
      } else assert.equal(current.enabled, false);
    }
    assert.equal(deliveries, 3);
    assert.equal(alerts.length, 1);
    assert.equal(alerts[0]?.targetId, "master");
    assert.match(alerts[0]!.text, /disabled after 3 definite delivery failures/);
  } finally { fixture.store.close(); await rm(fixture.root, { recursive: true, force: true }); }
});

test("scheduled prompt MCP methods default to caller, enforce ownership, and support cancellation", async () => {
  const fixture = await createFixture();
  const team = fixture.store.createTeam("team", "Research");
  const lead = fixture.store.createTeamLead({ id: "lead", name: "Lead", provider: "claude", role: "lead", teamId: team.id,
    workspace: fixture.root, providerConversationId: null, permissionProfile: "command" });
  const readOnly = fixture.store.createAgent({ id: "reader", name: "Reader", provider: "claude", role: "worker", teamId: null,
    workspace: fixture.root, providerConversationId: null, permissionProfile: "read-only" });
  const ipc = new LocalIpcServer(fixture.store);
  try {
    await ipc.start();
    const masterToken = ipc.registerAgent("master");
    const leadToken = ipc.registerAgent(lead.id);
    const readerToken = ipc.registerAgent(readOnly.id);
    const once = await callLocalService(ipc.endpoint, masterToken, "master", "schedule_prompt", { prompt: "Check the queue", delaySeconds: 30 }) as Record<string, unknown>;
    assert.equal(once.targetAgentId, "master");
    assert.equal(once.scheduleKind, "once");
    const recurring = await callLocalService(ipc.endpoint, masterToken, "master", "schedule_prompt", {
      prompt: "Review progress", intervalSeconds: MIN_SCHEDULE_INTERVAL_SECONDS, targetAgentId: lead.id,
    }) as Record<string, unknown>;
    assert.equal(recurring.targetAgentId, lead.id);
    assert.equal(recurring.intervalMs, MIN_SCHEDULE_INTERVAL_SECONDS * 1000);
    assert.equal((await callLocalService(ipc.endpoint, leadToken, lead.id, "list_scheduled_prompts") as unknown[]).length, 0);
    assert.equal((await callLocalService(ipc.endpoint, masterToken, "master", "list_scheduled_prompts") as unknown[]).length, 2);
    await assert.rejects(callLocalService(ipc.endpoint, leadToken, lead.id, "cancel_scheduled_prompt", { id: once.id }), /not found or is not owned/);
    await assert.rejects(callLocalService(ipc.endpoint, readerToken, readOnly.id, "schedule_prompt", { prompt: "No", delaySeconds: 1 }), /read-only/);
    await assert.rejects(callLocalService(ipc.endpoint, masterToken, "master", "schedule_prompt", { prompt: "Invalid", delaySeconds: 1, intervalSeconds: 1 }), /exactly one/);
    const canceled = await callLocalService(ipc.endpoint, masterToken, "master", "cancel_scheduled_prompt", { id: once.id }) as { enabled: boolean };
    assert.equal(canceled.enabled, false);
  } finally { await ipc.close(); fixture.store.close(); await rm(fixture.root, { recursive: true, force: true }); }
});

async function createFixture() {
  const root = await mkdtemp(path.join(os.tmpdir(), "nemo-scheduled-prompts-"));
  const store = new AgentStore(path.join(root, "nemo.sqlite"));
  store.createAgent({ id: "master", name: "Nemo Control", provider: "claude", role: "master", teamId: null,
    workspace: root, providerConversationId: null, permissionProfile: "command" });
  return { root, store };
}

function createPrompt(store: AgentStore, options: { id: string; now: number; kind: "once" | "interval"; intervalMs?: number }) {
  return store.createScheduledPrompt({ id: options.id, targetAgentId: "master", createdByAgentId: "master", prompt: `scheduled ${options.id}`,
    scheduleKind: options.kind, intervalMs: options.intervalMs ?? null, nextRunAt: options.now, createdAt: options.now });
}

test("recurring prompts skip busy targets without accumulating or failing; one-shots stay due", async () => {
  const fixture = await createFixture();
  const interval = MIN_SCHEDULE_INTERVAL_SECONDS * 1000;
  let now = 1_000_000; let calls = 0; let busy = true;
  const recurring = createPrompt(fixture.store, { id: "recurring", now, kind: "interval", intervalMs: interval });
  const once = createPrompt(fixture.store, { id: "once", now, kind: "once" });
  const scheduler = new ScheduledPromptScheduler({ store: fixture.store, now: () => now, deliverSystemNotice: () => { calls++; }, shouldDefer: () => busy });
  try {
    now += 3_600_000; // an hour of missed ticks must collapse into one future run
    await scheduler.tick();
    assert.equal(calls, 0);
    const after = fixture.store.listScheduledPrompts("master");
    assert.equal(after.find(item => item.id === recurring.id)?.nextRunAt, now + interval);
    assert.equal(after.find(item => item.id === recurring.id)?.consecutiveFailures, 0);
    assert.equal(after.find(item => item.id === once.id)?.enabled, true, "one-shot remains due");
    assert.equal(after.find(item => item.id === once.id)?.consecutiveFailures, 0);
    busy = false;
    await scheduler.tick();
    assert.equal(calls, 1, "only the one-shot runs; the recurring prompt waits its interval");
    now += interval;
    await scheduler.tick();
    assert.equal(calls, 2);
  } finally { fixture.store.close(); await rm(fixture.root, { recursive: true, force: true }); }
});

test("a legacy table gains disabled_reason and its short intervals are raised on load; creators are capped", async () => {
  const fixture = await createFixture();
  const file = path.join(fixture.root, "nemo.sqlite");
  const open: Array<{ close(): void | Promise<void> }> = [];
  const min = MIN_SCHEDULE_INTERVAL_SECONDS; const max = MAX_SCHEDULED_PROMPTS_PER_CREATOR;
  try {
    createPrompt(fixture.store, { id: "fast", now: 5, kind: "interval", intervalMs: 1_000 });
    fixture.store.close();
    // Rebuild the pre-upgrade shape: a scheduled_prompts table without disabled_reason, holding a 1-second interval.
    const legacy = new Database(file);
    legacy.exec("ALTER TABLE scheduled_prompts DROP COLUMN disabled_reason");
    assert.equal((legacy.prepare("PRAGMA table_info(scheduled_prompts)").all() as Array<{ name: string }>).some(column => column.name === "disabled_reason"), false);
    legacy.close();
    const reopened = new AgentStore(file); open.push(reopened);
    assert.equal(reopened.listScheduledPrompts("master")[0]?.intervalMs, min * 1000, "migrated, not deleted");
    assert.equal(reopened.listScheduledPrompts("master")[0]?.disabledReason, null, "the added column reads as no reason");
    reopened.close();
    const store = new AgentStore(file); open.push(store);
    const server = new LocalIpcServer(store); open.push(server);
    await server.start();
    const token = server.registerAgent("master");
    // The messages interpolate the constants, so retuning them needs no test or message edits.
    await assert.rejects(callLocalService(server.endpoint, token, "master", "schedule_prompt", { prompt: "x", intervalSeconds: min - 1 }), new RegExp(`at least ${min} seconds`));
    await callLocalService(server.endpoint, token, "master", "schedule_prompt", { prompt: "x", delaySeconds: 1 });
    for (let i = 0; i < max - 3; i++) await callLocalService(server.endpoint, token, "master", "schedule_prompt", { prompt: `p${i}`, intervalSeconds: min });
    assert.equal(store.countEnabledScheduledPrompts("master"), max - 1, "the migrated prompt counts too");
    await callLocalService(server.endpoint, token, "master", "schedule_prompt", { prompt: "last", delaySeconds: 60 });
    await assert.rejects(callLocalService(server.endpoint, token, "master", "schedule_prompt", { prompt: "over", delaySeconds: 60 }), new RegExp(`at most ${max} enabled`));
  } finally { for (const item of open.reverse()) await item.close(); await rm(fixture.root, { recursive: true, force: true }); }
});

test("runner.stopAgent disables the prompts the stopped seat created or is targeted by, keeping the reason", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "nemo-scheduled-stop-"));
  const runtime = { stop: async () => {}, hasLiveSession: () => false } as unknown as RuntimeAdapter;
  const runner = new NemoRunner({ dataDirectory: root, runtimes: { claude: runtime } });
  try {
    for (const [id, name, role] of [["master", "Nemo Control", "master"], ["worker", "Worker", "worker"]] as const) {
      runner.store.createAgent({ id, name, provider: "claude", role, teamId: null, workspace: root, providerConversationId: null, permissionProfile: "command" });
    }
    const schedule = (id: string, createdBy: string, target: string) => runner.store.createScheduledPrompt({ id, targetAgentId: target, createdByAgentId: createdBy,
      prompt: id, scheduleKind: "interval", intervalMs: MIN_SCHEDULE_INTERVAL_SECONDS * 1000, nextRunAt: 1, createdAt: 1 });
    schedule("by-worker", "worker", "master");
    schedule("for-worker", "master", "worker");
    schedule("unrelated", "master", "master");
    await runner.stopAgent("worker");
    const byId = new Map(runner.store.listScheduledPrompts("master").concat(runner.store.listScheduledPrompts("worker")).map(item => [item.id, item]));
    assert.equal(byId.get("by-worker")?.enabled, false);
    assert.equal(byId.get("by-worker")?.disabledReason, "Worker was stopped");
    assert.equal(byId.get("for-worker")?.enabled, false);
    assert.equal(byId.get("for-worker")?.disabledReason, "Worker was stopped");
    assert.equal(byId.get("unrelated")?.enabled, true, "prompts between other seats keep running");
  } finally { runner.store.close(); await rm(root, { recursive: true, force: true }); } // never started, so only the store is open
});
