import assert from "node:assert/strict";
import test from "node:test";
import { chronologicalConversationTimeline, ConversationRequestOwner, hideInternalStartupChecks, INTERNAL_STARTUP_CHECK_PROMPT, mergeOutgoingByTime, turnFailureText } from "../conversation-timeline.js";
import type { ConversationEntry, ConversationTimelineItem, ConversationTimelinePage } from "../types.js";

function entry(id: string, role: ConversationEntry["role"], text: string, options: Partial<ConversationEntry> = {}): ConversationTimelineItem {
  return { kind: "entry", entry: { id: id.length, nativeId: id, agentId: "agent", role, text, status: "complete",
    createdAt: "2026-12-04T10:00:00.000Z", kind: "message", toolCall: null, ...options } };
}

function page(items: ConversationTimelineItem[]): ConversationTimelinePage { return { items, nextCursor: null }; }

test("internal startup check and its READY reply stay out of user-visible history across pages", () => {
  const prompt = entry("startup-user", "user", INTERNAL_STARTUP_CHECK_PROMPT);
  const ready = entry("startup-ready", "assistant", "READY");
  const actual = entry("actual-user", "user", "Please do the real task");
  const reply = entry("actual-reply", "assistant", "Done");
  const visible = chronologicalConversationTimeline([page([actual, reply]), page([prompt, ready])]);

  assert.deepEqual(visible.map(item => item.kind === "entry" ? item.entry.text : item.message.text), ["Please do the real task", "Done"]);
  assert.deepEqual(hideInternalStartupChecks([prompt, ready, actual, reply]).map(item => item.kind === "entry" ? item.entry.text : item.message.text),
    ["Please do the real task", "Done"]);
});

test("failed turn appears once at its submitted turn position in the chronological timeline", () => {
  const firstUser = entry("user-1", "user", "first", { nativeClientMessageId: "client-1" });
  const firstTool = entry("live:client-1:tool:read", "assistant", "Read", {
    nativeClientMessageId: "client-1", kind: "tool_call", status: "failed",
    toolCall: { callId: "read", name: "Read", arguments: null, result: null, resultTruncated: false, status: "failed" },
  });
  const failure = entry("live:client-1:failure", "assistant", "Turn failed: Turn failed: provider refused\nprovider refused", {
    nativeClientMessageId: "client-1", status: "failed",
  });
  const newerUser = entry("user-2", "user", "later", { nativeClientMessageId: "client-2" });
  const timeline = chronologicalConversationTimeline([page([newerUser]), page([firstUser, firstTool, failure])]);

  assert.deepEqual(timeline.map(item => item.kind === "entry" ? item.entry.nativeId : item.message.nativeId),
    ["user-1", "live:client-1:tool:read", "live:client-1:failure", "user-2"]);
  const visibleFailure = timeline[2]!;
  assert.equal(visibleFailure.kind, "entry");
  if (visibleFailure.kind === "entry") {
    assert.equal(visibleFailure.entry.role, "assistant");
    assert.equal(visibleFailure.entry.text, "Turn failed: provider refused");
    assert.equal(visibleFailure.entry.kind, "message");
  }
  assert.equal(turnFailureText("Turn failed: Turn failed: provider refused\nprovider refused"), "Turn failed: provider refused");
});

test("native history replaces its matching live failure instead of adding a second failed card", () => {
  const timeline = chronologicalConversationTimeline([page([
    entry("native-error", "assistant", "Turn failed: provider refused", { nativeClientMessageId: "client-1", status: "failed" }),
    entry("live:client-1:failure", "assistant", "Turn failed: provider refused", { nativeClientMessageId: "client-1", status: "failed" }),
  ])]);
  assert.equal(timeline.length, 1);
  assert.equal(timeline[0]?.kind, "entry");
  if (timeline[0]?.kind === "entry") {
    assert.equal(timeline[0].entry.nativeId, "native-error");
    assert.equal(timeline[0].entry.role, "assistant");
    assert.equal(timeline[0].entry.text, "Turn failed: provider refused");
  }
});

test("legacy native/live failures pair only with the failure after their submitted message", () => {
  const timeline = chronologicalConversationTimeline([page([
    entry("user-1", "user", "first", { nativeClientMessageId: "client-1" }),
    entry("native-error-1", "assistant", "provider refused", { status: "failed" }),
    entry("user-2", "user", "second", { nativeClientMessageId: "client-2" }),
    entry("native-error-2", "assistant", "provider refused", { status: "failed" }),
    entry("live:client-1:failure", "assistant", "Turn failed: provider refused", { nativeClientMessageId: "client-1", status: "failed" }),
    entry("live:client-2:failure", "assistant", "Turn failed: provider refused", { nativeClientMessageId: "client-2", status: "failed" }),
  ])]);
  assert.deepEqual(timeline.filter(item => item.kind === "entry" && item.entry.role === "assistant")
    .map(item => item.kind === "entry" ? item.entry.nativeId : ""), ["native-error-1", "native-error-2"]);
  assert.deepEqual(timeline.filter(item => item.kind === "entry" && item.entry.status === "failed")
    .map(item => item.kind === "entry" ? item.entry.text : ""), ["Turn failed: provider refused", "Turn failed: provider refused"]);
});

test("adjacent failures with different submission IDs are not paired by matching text", () => {
  const timeline = chronologicalConversationTimeline([page([
    entry("native-error-b", "assistant", "Turn failed: weekly limit", { nativeClientMessageId: "client-b", status: "failed" }),
    entry("live:client-a:failure", "assistant", "Turn failed: weekly limit", { nativeClientMessageId: "client-a", status: "failed" }),
  ])]);
  assert.deepEqual(timeline.filter(item => item.kind === "entry" && item.entry.status === "failed")
    .map(item => item.kind === "entry" ? [item.entry.nativeId, item.entry.nativeClientMessageId] : []), [
      ["native-error-b", "client-b"], ["live:client-a:failure", "client-a"],
    ]);
});

test("unrelated intervening tool call blocks legacy failure pairing", () => {
  const timeline = chronologicalConversationTimeline([page([
    entry("user-a", "user", "first", { nativeClientMessageId: "client-a" }),
    entry("tool-b", "assistant", "Read", { nativeClientMessageId: "client-b", kind: "tool_call", status: "failed",
      toolCall: { callId: "read-b", name: "Read", arguments: null, result: null, resultTruncated: false, status: "failed" } }),
    entry("native-error-b", "assistant", "Turn failed: weekly limit", { status: "failed" }),
    entry("live:client-a:failure", "assistant", "Turn failed: weekly limit", { nativeClientMessageId: "client-a", status: "failed" }),
  ])]);
  assert.deepEqual(timeline.filter(item => item.kind === "entry" && item.entry.status === "failed")
    .map(item => item.kind === "entry" ? item.entry.nativeId : "").sort(), ["live:client-a:failure", "native-error-b", "tool-b"]);
});

test("identical failed diagnostics on separate turns survive live and reloaded timelines", () => {
  const persisted = [
    entry("user-1", "user", "first", { nativeClientMessageId: "client-1", createdAt: "2026-12-04T10:00:00.000Z" }),
    entry("native-error-1", "assistant", "Turn failed: weekly limit", { status: "failed", createdAt: "2026-12-04T10:01:00.000Z" }),
    entry("user-2", "user", "second", { nativeClientMessageId: "client-2", createdAt: "2026-12-04T11:00:00.000Z" }),
    entry("native-error-2", "assistant", "Turn failed: weekly limit", { status: "failed", createdAt: "2026-12-04T11:01:00.000Z" }),
  ];
  const reloaded = chronologicalConversationTimeline([page(persisted)]);
  assert.deepEqual(reloaded.filter(item => item.kind === "entry" && item.entry.status === "failed")
    .map(item => item.kind === "entry" ? [item.entry.nativeId, item.entry.createdAt] : []), [
      ["native-error-1", "2026-12-04T10:01:00.000Z"], ["native-error-2", "2026-12-04T11:01:00.000Z"],
    ]);

  const live = chronologicalConversationTimeline([page([...persisted,
    entry("live:client-1:failure", "assistant", "Turn failed: weekly limit", { nativeClientMessageId: "client-1", status: "failed" }),
    entry("live:client-2:failure", "assistant", "Turn failed: weekly limit", { nativeClientMessageId: "client-2", status: "failed" }),
  ])]);
  assert.deepEqual(live.filter(item => item.kind === "entry" && item.entry.status === "failed")
    .map(item => item.kind === "entry" ? item.entry.nativeId : ""), ["native-error-1", "native-error-2"]);
});

test("stored failed-turn entries keep one normalized inline message after reload", () => {
  const timeline = chronologicalConversationTimeline([page([
    entry("stored-failure", "assistant", "Turn failed: provider refused\nprovider refused", { status: "failed" }),
  ])]);
  assert.equal(timeline.length, 1);
  assert.equal(timeline[0]?.kind, "entry");
  if (timeline[0]?.kind === "entry") {
    assert.equal(timeline[0].entry.status, "failed");
    assert.equal(timeline[0].entry.text, "Turn failed: provider refused");
    assert.equal(timeline[0].entry.role, "assistant");
  }
});

test("distinct concurrent failures with the same diagnostic remain separate messages", () => {
  const timeline = chronologicalConversationTimeline([page([
    entry("user-1", "user", "first", { nativeClientMessageId: "client-1" }),
    entry("user-2", "user", "second", { nativeClientMessageId: "client-2" }),
    entry("live:client-1:failure", "assistant", "Turn failed: refused", { nativeClientMessageId: "client-1", status: "failed" }),
    entry("live:client-2:failure", "assistant", "Turn failed: refused", { nativeClientMessageId: "client-2", status: "failed" }),
  ])]);
  assert.equal(timeline.filter(item => item.kind === "entry" && item.entry.status === "failed").length, 2);
});

test("conversation requests serialize by agent and coalesce adjacent refreshes", async () => {
  const owner = new ConversationRequestOwner();
  const order: string[] = [];
  let runningAgentA = 0;
  let maximumAgentA = 0;
  let releaseFirst!: () => void;
  let startFirst!: () => void;
  const firstGate = new Promise<void>(resolve => { releaseFirst = resolve; });
  const firstStarted = new Promise<void>(resolve => { startFirst = resolve; });
  const runAgentA = (name: string, wait = false) => async (): Promise<void> => {
    runningAgentA++;
    maximumAgentA = Math.max(maximumAgentA, runningAgentA);
    order.push(name);
    if (wait) startFirst();
    try { if (wait) await firstGate; }
    finally { runningAgentA--; }
  };

  const first = owner.refresh("agent-a", runAgentA("refresh" , true));
  await firstStarted;
  const older = owner.loadOlder("agent-a", runAgentA("older"));
  const refreshDue = owner.refresh("agent-a", runAgentA("refresh-due"));
  const coalescedRefresh = owner.refresh("agent-a", runAgentA("coalesced-refresh"));
  assert.equal(owner.isPending("agent-a", "older"), true);
  assert.equal(owner.isPending("agent-a", "refresh"), true);

  let otherAgentCompleted = false;
  await owner.refresh("agent-b", async () => { otherAgentCompleted = true; });
  assert.equal(otherAgentCompleted, true);
  assert.deepEqual(order, ["refresh"]);

  releaseFirst();
  await Promise.all([first, older, refreshDue, coalescedRefresh]);
  assert.deepEqual(order, ["refresh", "older", "refresh-due"]);
  assert.equal(maximumAgentA, 1);
  assert.equal(owner.isPending("agent-a", "older"), false);
  assert.equal(owner.isPending("agent-a", "refresh"), false);
});

test("outgoing message cards sit before the reply that followed them and the newest reply stays last", () => {
  const entry = (id: number, createdAt: string): ConversationTimelineItem => ({ kind: "entry", entry: { id, agentId: "a", role: "assistant", text: `r${id}`, status: "complete", createdAt, kind: "message", toolCall: null } });
  const card = (id: number, createdAt: string): ConversationTimelineItem => ({ kind: "message", message: { id, senderId: "a", recipientId: "b", text: `m${id}`, createdAt } });
  const label = (items: ConversationTimelineItem[]) => items.map(item => item.kind === "entry" ? `r${item.entry.id}` : `m${item.message.id}`);
  const native = [entry(1, "2026-01-01T21:00:00Z"), entry(2, "2026-01-01T21:10:00Z"), entry(3, "2026-01-01T21:20:00Z")];
  assert.deepEqual(label(mergeOutgoingByTime(native, [card(10, "2026-01-01T21:05:00Z"), card(11, "2026-01-01T21:15:00Z")])), ["r1", "m10", "r2", "m11", "r3"]);
  assert.deepEqual(label(mergeOutgoingByTime(native, [card(12, "2026-01-01T22:00:00Z")])), ["r1", "r2", "r3", "m12"], "a card newer than every native item goes last");
  assert.deepEqual(label(mergeOutgoingByTime(native, [card(13, "2026-01-01T21:10:00Z")])), ["r1", "r2", "m13", "r3"], "ties keep the native item first");
  assert.deepEqual(label(mergeOutgoingByTime([], [card(14, "2026-01-01T21:00:00Z")])), ["m14"]);
});
