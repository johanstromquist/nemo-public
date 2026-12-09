import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { callLocalService } from "../ipc.js";
import { NativeMessageSubmissionRejectedError } from "../provider/native-message.js";
import { NemoRunner } from "../runner.js";
import { MESSAGE_KEY_TTL_MS } from "../store.js";
import type { Provider, RuntimeAdapter, TurnOptions, TurnResult } from "../types.js";

const emptyConfig = { mcpConfigPath: "", hookConfigPath: "", mcpServerPath: "", guardHookPath: "", ipcEndpoint: "", agentToken: "",
  privateConfigRoot: "", guardEvidencePath: "", codexGuardStatePath: "" };

/** Fake Claude runtime that records every submission and can hold or fail them. */
function createRuntime() {
  const sessions = new Set<string>();
  const submitted: Array<{ agentId: string; text: string }> = [];
  const control = { fail: null as Error | null, gate: null as Promise<void> | null };
  const runtime = {
    provider: "claude" as Provider, submitted, control,
    async runTurn(): Promise<TurnResult> { throw new Error("unused"); },
    async openSession(options: TurnOptions) { sessions.add(options.agentId); return "idle" as const; },
    async submitMessage(agentId: string, text: string, _tool: unknown, clientMessageId?: string) {
      if (control.gate) await control.gate;
      if (control.fail) throw control.fail;
      submitted.push({ agentId, text });
      return { clientMessageId: clientMessageId!, nativeSessionId: `c-${agentId}`, completion: Promise.resolve<TurnResult>({ turnId: "t", conversationId: `c-${agentId}`, text: "ok", usage: null, exitCode: 0,
        plan: { available: false, reason: "test", status: null, utilizationPercent: null, updatedAt: null, windows: [] }, guardEvidence: { evaluations: 0, denials: 0, failures: 0 } }) };
    },
    async readHistoryPage() { return { items: [], nextCursor: null }; },
    async stop(id: string) { sessions.delete(id); }, hasLiveSession: (id: string) => sessions.has(id), async close() { sessions.clear(); },
  };
  return runtime as typeof runtime & RuntimeAdapter;
}

async function setup(beforeStart?: (store: NemoRunner["store"]) => void) {
  const root = await mkdtemp(path.join(os.tmpdir(), "nemo-idempotency-"));
  const claude = createRuntime();
  const runner = new NemoRunner({ dataDirectory: path.join(root, "data"), runtimes: { claude }, prepareRuntimeConfig: async () => emptyConfig });
  runner.store.createAgent({ id: "master", name: "master", provider: "claude", role: "master", teamId: null, workspace: root, providerConversationId: null, permissionProfile: "command" });
  const team = runner.store.createTeam("t", "Team");
  runner.store.createTeamLead({ id: "lead", name: "lead", provider: "claude", role: "lead", teamId: team.id, workspace: root, providerConversationId: null, permissionProfile: "command" });
  for (const id of ["worker", "other"]) runner.store.createAgent({ id, name: id, provider: "claude", role: "worker", teamId: team.id, workspace: root,
    providerConversationId: null, permissionProfile: "command", assignedRole: "default-worker", model: "m" });
  beforeStart?.(runner.store);
  await runner.start();
  const call = (from: string, params: Record<string, unknown>) =>
    callLocalService(runner.endpoint, runner.ipc.registerAgent(from), from, "send_message", params) as Promise<Record<string, unknown>>;
  const send = (params: Record<string, unknown>) => call("lead", { recipientId: "worker", ...params });
  return { root, claude, runner, send, call, close: async () => { await runner.close(); await rm(root, { recursive: true, force: true }); } };
}
const delivered = (claude: ReturnType<typeof createRuntime>, text: string) => claude.submitted.filter(item => item.text.includes(text)).length;

test("the same clientKey delivers once and returns the stored reply with duplicate:true", async () => {
  const { claude, send, close } = await setup();
  try {
    const first = await send({ text: "do it", clientKey: "k1" });
    assert.equal(first.duplicate, undefined);
    const again = await send({ text: "do it", clientKey: "k1" });
    assert.equal(again.duplicate, true);
    assert.equal(again.nativeId, first.nativeId, "the stored reply is returned");
    assert.equal(delivered(claude, "do it"), 1);
    await assert.rejects(send({ text: "do it", clientKey: "k1", recipientId: "other" }), /different recipient/);
    assert.equal(delivered(claude, "do it"), 1);
  } finally { await close(); }
});

test("a delivered clientKey still returns its stored reply after the recipient is stopped", async () => {
  const { claude, runner, send, close } = await setup();
  try {
    const first = await send({ text: "complete before stop", clientKey: "stopped-retry" });
    await runner.stopAgent("worker");

    const duplicate = await send({ text: "complete before stop", clientKey: "stopped-retry" });
    assert.equal(duplicate.duplicate, true);
    assert.equal(duplicate.nativeId, first.nativeId, "the original stored reply is returned");

    await assert.rejects(send({ text: "new work", clientKey: "new-after-stop" }), /Resurrect this agent before sending new work/);
    assert.equal(delivered(claude, "complete before stop"), 1);
    assert.equal(delivered(claude, "new work"), 0);
  } finally { await close(); }
});

test("an invalid clientKey is rejected before anything is delivered", async () => {
  const { claude, send, close } = await setup();
  try {
    for (const bad of ["bad key!", "", "x".repeat(129), 7]) await assert.rejects(send({ text: "never", clientKey: bad }), /clientKey must be/);
    assert.equal(delivered(claude, "never"), 0);
    assert.equal((await send({ text: "edge", clientKey: "a".repeat(128) })).duplicate, undefined, "a 128-character key from the allowed set is accepted");
    assert.equal((await send({ text: "chars", clientKey: "A-z_0.9:x" })).duplicate, undefined);
  } finally { await close(); }
});

test("a key reused while its first send is still in flight reports pending and delivers nothing", async () => {
  const { claude, send, close } = await setup();
  try {
    let open!: () => void; claude.control.gate = new Promise<void>(resolve => { open = resolve; });
    const inFlight = send({ text: "slow", clientKey: "k3" });
    await new Promise(resolve => setTimeout(resolve, 50));
    assert.deepEqual(await send({ text: "slow", clientKey: "k3" }), { duplicate: true, pending: true });
    open(); claude.control.gate = null; await inFlight;
    assert.equal(delivered(claude, "slow"), 1);
  } finally { await close(); }
});

test("a definite failure releases the key so a retry delivers", async () => {
  const { claude, send, close } = await setup();
  try {
    claude.control.fail = new NativeMessageSubmissionRejectedError("provider refused");
    await assert.rejects(send({ text: "retry me", clientKey: "k2" }), (error: Error) => /provider refused/.test(error.message) && !/outcome unknown/.test(error.message));
    claude.control.fail = null;
    const retried = await send({ text: "retry me", clientKey: "k2" });
    assert.equal(retried.duplicate, undefined);
    assert.equal(delivered(claude, "retry me"), 1);
  } finally { await close(); }
});

test("a failure after the provider may have accepted the message keeps the key uncertain and says so", async () => {
  const { claude, send, close } = await setup();
  try {
    claude.control.fail = new Error("connection dropped after write");
    await assert.rejects(send({ text: "maybe", clientKey: "u1" }), /Delivery outcome unknown.*check list_messages, or resend with a new clientKey/);
    claude.control.fail = null;
    const repeat = await send({ text: "maybe", clientKey: "u1" });
    assert.deepEqual([repeat.duplicate, repeat.uncertain], [true, true]);
    assert.match(String(repeat.note), /check list_messages, or resend with a new clientKey/);
    assert.equal(delivered(claude, "maybe"), 0, "an uncertain repeat is not redelivered");
    assert.equal((await send({ text: "maybe", clientKey: "u2" })).duplicate, undefined, "a new key sends again");
  } finally { await close(); }
});

test("keys still pending when the runner starts are marked uncertain", async () => {
  const { claude, runner, send, close } = await setup(store => { store.reserveMessageKey("lead", "crashed", "worker", Date.now()); });
  try {
    const reply = await send({ text: "after restart", clientKey: "crashed" });
    assert.deepEqual([reply.duplicate, reply.uncertain, reply.pending], [true, true, undefined]);
    assert.equal(delivered(claude, "after restart"), 0);
    assert.equal(runner.store.reserveMessageKey("lead", "crashed", "worker", Date.now()).state, "uncertain");
  } finally { await close(); }
});

test("keys expire after 24 hours and are purged lazily when a key is reserved, with no timer", async () => {
  const { runner, close } = await setup();
  try {
    assert.equal(MESSAGE_KEY_TTL_MS, 24 * 60 * 60 * 1000);
    const start = 1_000_000_000_000;
    assert.deepEqual(runner.store.reserveMessageKey("lead", "old", "worker", start), { state: "new" });
    runner.store.completeMessageKey("lead", "old", { nativeId: "m1" });
    assert.equal(runner.store.reserveMessageKey("lead", "old", "worker", start + MESSAGE_KEY_TTL_MS - 1).state, "delivered", "still remembered just inside 24 hours");
    runner.store.reserveMessageKey("lead", "other-key", "worker", start + MESSAGE_KEY_TTL_MS + 1);
    const rows = (runner.store as unknown as { db: { prepare(sql: string): { all(): Array<{ client_key: string }> } } }).db.prepare("SELECT client_key FROM message_keys").all();
    assert.deepEqual(rows.map(row => row.client_key), ["other-key"], "the expired key was purged by the later reservation");
    assert.deepEqual(runner.store.reserveMessageKey("lead", "old", "worker", start + MESSAGE_KEY_TTL_MS + 2), { state: "new" }, "an expired key can be used again");
  } finally { await close(); }
});

test("a key is scoped to its sender: two senders may use the same key", async () => {
  const { claude, send, call, close } = await setup();
  try {
    await send({ text: "from lead", clientKey: "shared" });
    const fromMaster = await call("master", { recipientId: "lead", text: "from master", clientKey: "shared" });
    assert.equal(fromMaster.duplicate, undefined, "the master's key is independent of the lead's");
    assert.equal(delivered(claude, "from lead"), 1); assert.equal(delivered(claude, "from master"), 1);
    assert.equal((await send({ text: "from lead", clientKey: "shared" })).duplicate, true);
  } finally { await close(); }
});

test("without a clientKey identical messages are each delivered: there is no keyless dedupe", async () => {
  const { claude, send, close } = await setup();
  try {
    const first = await send({ text: "same" });
    const second = await send({ text: "same" });
    assert.equal(first.duplicate, undefined); assert.equal(second.duplicate, undefined);
    assert.equal(delivered(claude, "same"), 2);
    // A keyless failure that may have been accepted reports the unknown outcome but does not suppress a later identical send.
    claude.control.fail = new Error("connection dropped after write");
    await assert.rejects(send({ text: "same" }), /Delivery outcome unknown/);
    claude.control.fail = null;
    assert.equal((await send({ text: "same" })).duplicate, undefined);
    assert.equal(delivered(claude, "same"), 3);
  } finally { await close(); }
});
