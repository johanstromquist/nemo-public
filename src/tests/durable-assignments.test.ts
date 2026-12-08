import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { callLocalService } from "../ipc.js";
import { AgentStore } from "../store.js";
import { NemoRunner } from "../runner.js";
import { ASSIGNMENT_REMINDER_TEXT, MAX_ASSIGNMENT_REMINDERS } from "../supervision/assignments.js";
import { parseNemoInboundMessage } from "../message-marker.js";
import type { NativeHistoryItem, RuntimeAdapter, TurnOptions, TurnResult } from "../types.js";

type Call = { agentId: string; prompt: string };
type Handler = (options: TurnOptions, call: Call) => Promise<void> | void;

/** Offline Claude seat: every submitted message runs one turn through `handler`, which may throw to fail the turn. */
function fakeRuntime(calls: Call[], handler?: Handler): RuntimeAdapter {
  const sessions = new Map<string, TurnOptions>();
  const histories = new Map<string, NativeHistoryItem[]>();
  let turnNumber = 0;
  return {
    provider: "claude",
    async runTurn(options: TurnOptions): Promise<TurnResult> {
      const call = { agentId: options.agentId, prompt: options.prompt };
      calls.push(call);
      await handler?.(options, call);
      const conversationId = options.conversationId ?? `conversation-${options.agentId}`;
      return { turnId: `turn-${++turnNumber}`, conversationId, text: "ack", usage: null,
        plan: { available: false, reason: "offline test", status: null, utilizationPercent: null, updatedAt: null, windows: [] },
        guardEvidence: { evaluations: 0, denials: 0, failures: 0 }, exitCode: 0 };
    },
    async openSession(options, onStatus) {
      sessions.set(options.agentId, { ...options, conversationId: options.conversationId ?? `conversation-${options.agentId}` });
      onStatus?.("idle"); return "idle";
    },
    async submitMessage(agentId, text, _onToolCall, suppliedClientMessageId) {
      const options = sessions.get(agentId);
      if (!options) throw new Error("no fake native session");
      const clientMessageId = suppliedClientMessageId ?? `fake-${calls.length + 1}`;
      const completion = this.runTurn({ ...options, prompt: text }).then(result => {
        const history = histories.get(result.conversationId) ?? [];
        const delivered = parseNemoInboundMessage(text, clientMessageId);
        history.push({ id: `${result.turnId}:user`, sessionId: result.conversationId, role: "user", kind: "message", text: delivered?.text ?? text,
          createdAtMs: Date.now(), toolCall: null, clientMessageId, ...(delivered ? { delivery: delivered.marker } : {}) });
        histories.set(result.conversationId, history);
        return { ...result, clientMessageIds: [clientMessageId] };
      });
      return { clientMessageId, nativeSessionId: options.conversationId ?? `conversation-${agentId}`, completion };
    },
    async readHistoryPage(sessionId, _workspace, cursor = null, pageSize = 100) {
      const history = histories.get(sessionId) ?? [];
      const end = cursor === null ? history.length : Number(cursor);
      const start = Math.max(0, end - pageSize);
      return { items: history.slice(start, end), nextCursor: start > 0 ? String(start) : null };
    },
    async stop(agentId) { sessions.delete(agentId); },
    hasLiveSession(agentId) { return sessions.has(agentId); },
    async close() {},
  };
}

interface Fixture { root: string; calls: Call[]; runner: NemoRunner; lead: string; worker: string }

/** Starts a runner with a master, a lead and one idle worker; `seed` runs before start so a restart sees saved state. */
async function startFixture(root: string, handler?: Handler, calls: Call[] = []): Promise<Fixture> {
  const runner = new NemoRunner({ dataDirectory: root, runtimes: { claude: fakeRuntime(calls, handler) } });
  await runner.start();
  if (!runner.store.getMaster()) {
    runner.store.createAgent({ id: "master", name: "master", provider: "claude", role: "master", teamId: null, workspace: root, providerConversationId: null, permissionProfile: "command" });
    const team = runner.store.createTeam("team", "Team");
    runner.store.createAgent({ id: "lead", name: "lead", provider: "claude", role: "lead", teamId: team.id, workspace: root, providerConversationId: null, permissionProfile: "command" });
    runner.store.setTeamLead(team.id, "lead");
    runner.store.createAgent({ id: "worker", name: "worker", provider: "claude", role: "worker", teamId: team.id, workspace: root, providerConversationId: null, permissionProfile: "command" });
  }
  return { root, calls, runner, lead: "lead", worker: "worker" };
}

const assign = (fixture: Fixture, text = "build the thing") => (fixture.runner as unknown as { sendAgentMessage(a: string, b: string, t: string, e: boolean): Promise<unknown> })
  .sendAgentMessage(fixture.lead, fixture.worker, text, true);
const reminders = (fixture: Fixture) => fixture.calls.filter(call => call.agentId === fixture.worker && call.prompt.includes(ASSIGNMENT_REMINDER_TEXT));
const noticesToLead = (fixture: Fixture, text: string) => fixture.calls.filter(call => call.agentId === fixture.lead && call.prompt.includes(text));
const statusOf = (fixture: Fixture) => fixture.runner.store.listAssignmentsForWorker(fixture.worker).map(item => `${item.status}:${item.reminderCount}`);

async function waitUntil(predicate: () => boolean): Promise<void> {
  const deadline = Date.now() + 5000;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error("Timed out waiting for the assignment event.");
    await new Promise(resolve => setTimeout(resolve, 5));
  }
}
const settle = () => new Promise(resolve => setTimeout(resolve, 150));

async function withRoot(run: (root: string) => Promise<void>): Promise<void> {
  const root = await mkdtemp(path.join(os.tmpdir(), "nemo-assignments-"));
  try { await run(root); } finally { await rm(root, { recursive: true, force: true }); }
}

test("a worker turn that ends without report_result earns the first reminder", () => withRoot(async root => {
  const fixture = await startFixture(root);
  try {
    await assign(fixture);
    await waitUntil(() => reminders(fixture).length >= 1);
    assert.equal(fixture.runner.store.listAssignmentsForWorker("worker")[0]?.task, "build the thing");
    // The reminder is itself a turn, so the record may already have advanced; it has certainly left "open" and counted a reminder.
    assert.notEqual(fixture.runner.store.listAssignmentsForWorker("worker")[0]!.status, "open");
    assert.ok(fixture.runner.store.listAssignmentsForWorker("worker")[0]!.reminderCount >= 1);
  } finally { await fixture.runner.close(); }
}));

test("later turns send one more reminder, then escalate once to the assigner with no timers", () => withRoot(async root => {
  const fixture = await startFixture(root);
  try {
    await assign(fixture);
    await waitUntil(() => noticesToLead(fixture, "hasn't reported").length >= 1);
    await settle();
    assert.equal(reminders(fixture).length, MAX_ASSIGNMENT_REMINDERS);
    assert.equal(noticesToLead(fixture, "hasn't reported").length, 1, "the assigner is told once");
    assert.match(noticesToLead(fixture, "hasn't reported")[0]!.prompt, new RegExp(`Worker worker finished its turn but hasn't reported after ${MAX_ASSIGNMENT_REMINDERS} reminders`));
    assert.deepEqual(statusOf(fixture), [`escalated:${MAX_ASSIGNMENT_REMINDERS}`]);
    // Once escalated, further worker turns cause no reminders or notices.
    await fixture.runner.runAgent(fixture.runner.store.getAgent("worker")!, "unrelated chat");
    await settle();
    assert.equal(reminders(fixture).length, MAX_ASSIGNMENT_REMINDERS);
    assert.equal(noticesToLead(fixture, "hasn't reported").length, 1);
  } finally { await fixture.runner.close(); }
}));

test("a failed worker turn tells the assigner once per distinct diagnostic", () => withRoot(async root => {
  const fixture = await startFixture(root, (_options, call) => { const match = /FAIL\((\w+)\)/.exec(call.prompt); if (match) throw new Error(`provider ${match[1]}`); });
  try {
    await assign(fixture, "FAIL(exploded) the task");
    await waitUntil(() => noticesToLead(fixture, "provider exploded").length >= 1);
    assert.deepEqual(statusOf(fixture), ["failed:0"]);
    await fixture.runner.runAgent(fixture.runner.store.getAgent("worker")!, "FAIL(exploded) again").catch(() => undefined);
    await settle();
    assert.equal(noticesToLead(fixture, "provider exploded").length, 1, "an identical diagnostic does not notify again");
    await fixture.runner.runAgent(fixture.runner.store.getAgent("worker")!, "FAIL(timeout) once more").catch(() => undefined);
    await waitUntil(() => noticesToLead(fixture, "provider timeout").length >= 1);
    assert.equal(noticesToLead(fixture, "provider exploded").length, 1);
  } finally { await fixture.runner.close(); }
}));

test("stopping a worker closes its live assignments and tells each assigner once", () => withRoot(async root => {
  const fixture = await startFixture(root);
  try {
    fixture.runner.store.createAssignment({ messageId: "m1", workerId: "worker", assignerId: "lead", task: "task one" });
    fixture.runner.store.createAssignment({ messageId: "m2", workerId: "worker", assignerId: "lead", task: "task two" });
    await fixture.runner.stopAgent("worker");
    await waitUntil(() => noticesToLead(fixture, "was stopped without reporting").length >= 2);
    assert.deepEqual(statusOf(fixture), ["closed:0", "closed:0"]);
    await settle();
    assert.equal(noticesToLead(fixture, "was stopped without reporting").length, 2, "one notice per assignment, none repeated");
  } finally { await fixture.runner.close(); }
}));

test("restart with an idle worker sends a reminder, and the assignment survives a store reopen", () => withRoot(async root => {
  const first = await startFixture(root);
  first.runner.store.createAssignment({ messageId: "m1", workerId: "worker", assignerId: "lead", task: "survive the restart" });
  await first.runner.close();
  const reopened = new AgentStore(path.join(root, "nemo.sqlite"));
  assert.deepEqual(reopened.listLiveAssignments("worker").map(item => [item.task, item.status]), [["survive the restart", "open"]]);
  reopened.close();

  const calls: Call[] = [];
  const second = await startFixture(root, async (options, call) => {
    if (call.prompt.includes(ASSIGNMENT_REMINDER_TEXT)) await callLocalService(options.ipcEndpoint, options.agentToken, options.agentId, "report_result", { result: "done" });
  }, calls);
  try {
    await waitUntil(() => reminders(second).length >= 1);
    await waitUntil(() => statusOf(second)[0] === "reported:1");
    await settle();
    assert.equal(reminders(second).length, 1, "report_result closes the assignment and stops further reminders");
  } finally { await second.runner.close(); }
}));

test("restart escalates an assignment whose reminders are spent instead of looping", () => withRoot(async root => {
  const first = await startFixture(root);
  first.runner.store.createAssignment({ messageId: "m1", workerId: "worker", assignerId: "lead", task: "spent" });
  first.runner.store.recordAssignmentReminder(first.runner.store.listLiveAssignments("worker")[0]!.id);
  first.runner.store.recordAssignmentReminder(first.runner.store.listLiveAssignments("worker")[0]!.id);
  await first.runner.close();
  const second = await startFixture(root);
  try {
    await waitUntil(() => noticesToLead(second, "hasn't reported").length >= 1);
    assert.equal(reminders(second).length, 0);
    assert.deepEqual(statusOf(second), [`escalated:${MAX_ASSIGNMENT_REMINDERS}`]);
  } finally { await second.runner.close(); }
}));

test("restart closes assignments of a stopped worker and tells the assigner", () => withRoot(async root => {
  const first = await startFixture(root);
  first.runner.store.createAssignment({ messageId: "m1", workerId: "worker", assignerId: "lead", task: "orphaned" });
  first.runner.store.updateAgent("worker", { status: "finished", finishedReason: "Decommissioned" });
  await first.runner.close();
  const second = await startFixture(root);
  try {
    await waitUntil(() => noticesToLead(second, "no longer available").length >= 1);
    assert.deepEqual(statusOf(second), ["closed:0"]);
    assert.equal(reminders(second).length, 0);
  } finally { await second.runner.close(); }
}));

test("report_result marks the reporter's assignments reported and no reminder follows", () => withRoot(async root => {
  const fixture = await startFixture(root, async (options, call) => {
    if (call.agentId === "worker" && call.prompt.includes("report now")) await callLocalService(options.ipcEndpoint, options.agentToken, options.agentId, "report_result", { result: "all done" });
  });
  try {
    await assign(fixture, "report now");
    await waitUntil(() => statusOf(fixture)[0] === "reported:0");
    await settle();
    assert.equal(reminders(fixture).length, 0);
    assert.equal(noticesToLead(fixture, "hasn't reported").length, 0);
  } finally { await fixture.runner.close(); }
}));
