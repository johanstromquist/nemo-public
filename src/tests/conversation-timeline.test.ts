import assert from "node:assert/strict";
import test from "node:test";
import { ConversationRequestOwner } from "../conversation-timeline.js";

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
