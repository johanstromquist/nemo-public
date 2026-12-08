import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { NemoRunner } from "../runner.js";
import { AgentStore } from "../store.js";
import { MAX_CONSECUTIVE_START_FAILURES, ProviderStartFailureError, START_BREAKER_OPEN_MESSAGE, STARTUP_TIMEOUT_MS, StartCircuitBreaker } from "../supervision/start-breaker.js";
import type { NativeHistoryPage, RuntimeAdapter, TurnResult } from "../types.js";

test("startup budgets allow five minutes for provider initialization", () => {
  assert.equal(STARTUP_TIMEOUT_MS, 300_000);
});

test("the breaker allows two explicit failures, opens on the third, and resets on success or manual retry", () => {
  const breaker = new StartCircuitBreaker();
  assert.equal(MAX_CONSECUTIVE_START_FAILURES, 3);
  assert.equal(breaker.recordFailure("agent"), 1);
  assert.equal(breaker.isOpen("agent"), false);
  assert.equal(breaker.recordFailure("agent"), 2);
  assert.equal(breaker.isOpen("agent"), false);
  assert.equal(breaker.recordFailure("agent"), 3);
  assert.equal(breaker.isOpen("agent"), true);

  breaker.reset("agent");
  assert.equal(breaker.failureCount("agent"), 0);
  assert.equal(breaker.isOpen("agent"), false);
  breaker.recordFailure("agent");
  breaker.recordFailure("agent");
  breaker.recordSuccess("agent");
  assert.equal(breaker.failureCount("agent"), 0);
});

test("timeouts and unrelated startup errors do not count as explicit start failures", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "nemo-start-breaker-unclassified-"));
  const store = new AgentStore(path.join(root, "nemo.sqlite"));
  store.createAgent({ id: "slow-agent", name: "Slow agent", provider: "claude", role: "worker", teamId: null,
    workspace: root, providerConversationId: null, permissionProfile: "command" });
  // A restart sends no startup turn by default; these tests cover the automatic startup path, so the seat opts in.
  store.setAgentStartupTurn("slow-agent", true);
  store.close();
  const errors: string[] = [];
  const runtime: RuntimeAdapter = {
    provider: "claude",
    async runTurn(): Promise<TurnResult> { throw new Error("unexpected direct turn"); },
    async openSession() { throw new Error(`Provider initialization exceeded ${STARTUP_TIMEOUT_MS} ms.`); },
    async submitMessage() { throw new Error("unexpected message submission"); },
    async stop() {}, hasLiveSession() { return false; }, async close() {},
  };
  const runner = new NemoRunner({ dataDirectory: root, runtimes: { claude: runtime }, onError: (_agent, error) => errors.push(error.message) });
  try {
    await runner.start();
    await waitUntil(() => errors.length === 1);
    assert.deepEqual(runner.store.getStartFailureCounts(), {});
  } finally { await runner.close(); await rm(root, { recursive: true, force: true }); }
});

test("three explicit provider start failures stop automatic startup until a user retry", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "nemo-start-breaker-"));
  const seed = new AgentStore(path.join(root, "nemo.sqlite"));
  const agent = seed.createAgent({ id: "breaker-agent", name: "Breaker agent", provider: "claude", role: "worker", teamId: null,
    workspace: root, providerConversationId: null, permissionProfile: "command" });
  // Automatic startup only runs for a seat that opts in to the startup turn on restart.
  seed.setAgentStartupTurn(agent.id, true);
  seed.close();
  let shouldFail = true;
  let opens = 0;
  let live = false;
  const runtime: RuntimeAdapter = {
    provider: "claude",
    async runTurn(): Promise<TurnResult> { throw new Error("unexpected direct turn"); },
    async openSession() {
      opens++;
      if (shouldFail) throw new ProviderStartFailureError("Claude exited before accepting its first message.");
      live = true;
      return "idle";
    },
    async submitMessage(_agentId, _text, _onToolCall, clientMessageId) {
      return { clientMessageId: clientMessageId ?? "retry", nativeSessionId: "claude-session", completion: Promise.resolve(result("claude-session")) };
    },
    async readHistoryPage(): Promise<NativeHistoryPage> { return { items: [], nextCursor: null }; },
    async stop() { live = false; },
    hasLiveSession() { return live; },
    async close() { live = false; },
  };
  const created: NemoRunner[] = [];
  try {
    let thirdRunner: NemoRunner | undefined;
    for (let attempt = 1; attempt <= 3; attempt++) {
      const runner = new NemoRunner({ dataDirectory: root, runtimes: { claude: runtime } });
      created.push(runner);
      await runner.start();
      await waitUntil(() => runner.store.getStartFailureCounts()[agent.id] === attempt);
      assert.equal(runner.store.getStartFailureCounts()[agent.id], attempt);
      if (attempt === 3) {
        assert.match(runner.dashboardLastErrors[agent.id] ?? "", /stopped after 3 consecutive provider start failures/);
        thirdRunner = runner;
      } else {
        assert.notEqual(runner.dashboardLastErrors[agent.id], START_BREAKER_OPEN_MESSAGE);
        await runner.close();
      }
    }
    assert.ok(thirdRunner);
    await thirdRunner.close();

    const retryRunner = new NemoRunner({ dataDirectory: root, runtimes: { claude: runtime } });
    try {
      await retryRunner.start();
      assert.equal(opens, 3, "an open breaker must skip automatic startup after restart");
      assert.equal(retryRunner.dashboardLastErrors[agent.id], START_BREAKER_OPEN_MESSAGE);
      shouldFail = false;
      await retryRunner.talkToAgent(agent.id, "Try again");
      assert.equal(opens, 4, "a user message explicitly retries startup");
      assert.deepEqual(retryRunner.store.getStartFailureCounts(), {});
      assert.equal(retryRunner.dashboardLastErrors[agent.id], undefined);
    } finally { await retryRunner.close(); }
  } finally { for (const runner of created) await runner.close().catch(() => undefined); await rm(root, { recursive: true, force: true }); }
});

function result(conversationId: string): TurnResult {
  return { turnId: "turn", conversationId, text: "ready", usage: null,
    plan: { available: false, reason: "test", status: null, utilizationPercent: null, updatedAt: null, windows: [] },
    guardEvidence: { evaluations: 0, denials: 0, failures: 0 }, exitCode: 0 };
}

async function waitUntil(predicate: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt++) {
    if (predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  assert.fail("Timed out waiting for breaker state.");
}
