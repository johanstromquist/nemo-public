import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { callLocalService, LocalIpcServer } from "../ipc.js";
import { AgentStore } from "../store.js";

type Call = (agentId: string, method: string, params?: Record<string, unknown>) => Promise<unknown>;
interface EffortReply { applied: boolean; level: string; requested?: string; reason?: string }

/** One master with Claude lead and worker roles on a three-level model catalog; each test adds its own teams and role efforts. */
async function withService(body: (ctx: { store: AgentStore; service: LocalIpcServer; delivered: string[]; call: Call }) => Promise<void>,
  setup: (store: AgentStore) => void = () => undefined): Promise<void> {
  const root = await mkdtemp(path.join(os.tmpdir(), "nemo-effort-requests-"));
  const store = new AgentStore(path.join(root, "nemo.sqlite"));
  store.createAgent({ id: "master", name: "Nemo Control", provider: "claude", role: "master", teamId: null, workspace: root, providerConversationId: null, permissionProfile: "command" });
  store.updateBuiltinRole({ key: "team-lead", claudeModel: "claude-lead", codexModel: "", instructions: "", defaultProvider: "claude" });
  store.updateBuiltinRole({ key: "default-worker", claudeModel: "claude-worker", codexModel: "", instructions: "", defaultProvider: "claude" });
  setup(store);
  const service = new LocalIpcServer(store);
  service.onEffortLevels = async () => ["low", "medium", "high"];
  service.onSetEffort = async (agentId, effort) => store.updateAgentPreferences(agentId, { effort });
  const delivered: string[] = [];
  service.onSendMessage = async (senderId, recipientId, text) => { delivered.push(text); return { id: delivered.length, senderId, recipientId, text, createdAt: "2026-12-09T00:00:00.000Z" }; };
  try {
    await service.start();
    const tokens = new Map<string, string>();
    const call: Call = (agentId, method, params = {}) => {
      if (!tokens.has(agentId)) tokens.set(agentId, service.registerAgent(agentId));
      return callLocalService(service.endpoint, tokens.get(agentId)!, agentId, method, params);
    };
    await body({ store, service, delivered, call });
  } finally { await service.close(); store.close(); await rm(root, { recursive: true, force: true }); }
}

/** A lead with two workers on one team, so there is a supervisor, a report and a peer. */
async function spawnTeam(call: Call, store: AgentStore, name = "team"): Promise<{ lead: string; worker: string; peer: string; teamId: string }> {
  const team = store.createTeam(name, name);
  const lead = await call("master", "spawn_agent", { name: `${name} lead`, role: "lead", teamId: team.id }) as { id: string };
  const worker = await call(lead.id, "spawn_agent", { name: `${name} worker`, role: "worker", teamId: team.id }) as { id: string };
  const peer = await call(lead.id, "spawn_agent", { name: `${name} peer`, role: "worker", teamId: team.id }) as { id: string };
  return { lead: lead.id, worker: worker.id, peer: peer.id, teamId: team.id };
}
/** The fields every effort reply carries, so these tests do not depend on extra fields a later feature adds to it. */
const core = (reply: EffortReply): EffortReply => Object.fromEntries(Object.entries(reply).filter(([key]) => ["applied", "level", "requested", "reason"].includes(key))) as unknown as EffortReply;
/** The stored effort and whether it is the seat's own override. */
const effortState = (store: AgentStore, id: string) => { const agent = store.getAgent(id)!; return [agent.effort ?? null, agent.effortOverride ?? false]; };

test("a supervisor can set its report's effort, and the reply says what was applied", async () => {
  await withService(async ({ store, call, delivered }) => {
    const { lead, worker } = await spawnTeam(call, store);
    // The lead supervises its worker.
    const fromLead = await call(lead, "send_message", { recipientId: worker, text: "small edit", effort: "low" }) as { text: string; effort: EffortReply };
    assert.equal(fromLead.text, "small edit");
    assert.deepEqual(core(fromLead.effort), { applied: true, level: "low", requested: "low" });
    assert.deepEqual(effortState(store, worker), ["low", true], "it becomes the seat's own effort");
    // Nemo Control supervises the lead it spawned.
    const fromMaster = await call("master", "send_message", { recipientId: lead, text: "plan it", effort: "high" }) as { effort: EffortReply };
    assert.deepEqual(core(fromMaster.effort), { applied: true, level: "high", requested: "high" });
    assert.deepEqual(effortState(store, lead), ["high", true]);
    // "default" selects the model's own default as an explicit choice, rather than leaving the previous level in force.
    const toDefault = await call(lead, "send_message", { recipientId: worker, text: "anything", effort: "default" }) as { effort: EffortReply };
    assert.deepEqual(core(toDefault.effort), { applied: true, level: "default", requested: "default" });
    assert.deepEqual(effortState(store, worker), [null, true]);
    assert.deepEqual(delivered, ["small edit", "plan it", "anything"]);
    // A message without effort leaves the reply and the seat's effort alone.
    const plain = await call(lead, "send_message", { recipientId: worker, text: "no effort" }) as Record<string, unknown>;
    assert.equal("effort" in plain, false);
    assert.deepEqual(effortState(store, worker), [null, true]);
  });
});

test("a seat that is not the recipient's supervisor is refused with a reason, and its message is still delivered", async () => {
  await withService(async ({ store, call, delivered }) => {
    const { lead, worker, peer } = await spawnTeam(call, store);
    store.updateAgentPreferences(worker, { effort: "medium" });

    // A peer cannot resize its teammate.
    const fromPeer = await call(peer, "send_message", { recipientId: worker, text: "peer request", effort: "high" }) as { text: string; effort: EffortReply };
    assert.deepEqual(core(fromPeer.effort), { applied: false, level: "medium", requested: "high", reason: "Only the recipient's supervisor can set its effort." });
    assert.equal(fromPeer.text, "peer request");
    // A report cannot resize its lead, and the lead cannot resize Nemo Control, which has no supervisor.
    const upward = await call(worker, "send_message", { recipientId: lead, text: "report", effort: "high" }) as { effort: EffortReply };
    assert.deepEqual([upward.effort.applied, upward.effort.level], [false, "default"]);
    const toMaster = await call(lead, "send_message", { recipientId: "master", text: "status", effort: "low" }) as { effort: EffortReply };
    assert.equal(toMaster.effort.applied, false);
    assert.deepEqual(delivered, ["peer request", "report", "status"], "every refused request still delivers its message");
    assert.deepEqual(effortState(store, worker), ["medium", true]);
    assert.deepEqual(effortState(store, lead), [null, false]);
    assert.deepEqual(effortState(store, "master"), [null, false]);
  });
});

test("another team's lead cannot reach, let alone resize, a seat that is not its report", async () => {
  await withService(async ({ store, call, delivered }) => {
    const mine = await spawnTeam(call, store, "alpha");
    const other = await spawnTeam(call, store, "beta");
    await assert.rejects(call(other.lead, "send_message", { recipientId: mine.worker, text: "intrusion", effort: "low" }), /not permitted to message/);
    await assert.rejects(call(other.lead, "send_message", { recipientId: mine.lead, text: "intrusion", effort: "low" }), /not permitted to message/);
    assert.deepEqual(delivered, []);
    assert.deepEqual(effortState(store, mine.worker), [null, false]);
    assert.deepEqual(effortState(store, mine.lead), [null, false]);
    // Nemo Control supervises leads only: it cannot message a worker directly, so it cannot resize one either.
    await assert.rejects(call("master", "send_message", { recipientId: mine.worker, text: "direct", effort: "low" }), /not permitted to message/);
    assert.deepEqual(effortState(store, mine.worker), [null, false]);
  });
});

test("an unsupported level or an unreadable effort is rejected before anything is delivered", async () => {
  await withService(async ({ store, call, delivered }) => {
    const { lead, worker } = await spawnTeam(call, store);
    await assert.rejects(call(lead, "send_message", { recipientId: worker, text: "never delivered", effort: "turbo" }), /Use one of: low, medium, high, or "default"/);
    await assert.rejects(call(lead, "send_message", { recipientId: worker, text: "never delivered", effort: "  " }), /Effort must be a level name/);
    await assert.rejects(call(lead, "send_message", { recipientId: worker, text: "never delivered", effort: 3 }), /Effort must be a level name/);
    assert.deepEqual(delivered, []);
    assert.deepEqual(effortState(store, worker), [null, false]);
  });
});

test("a recipient whose effort cannot change right now is reported as not applied, and the message is still delivered", async () => {
  await withService(async ({ store, service, call, delivered }) => {
    const { lead, worker } = await spawnTeam(call, store);
    service.onSetEffort = async () => { throw new Error("This Nemo agent is changing runtime state."); };
    const reply = await call(lead, "send_message", { recipientId: worker, text: "during a switch", effort: "low" }) as { effort: EffortReply };
    assert.deepEqual(core(reply.effort), { applied: false, level: "default", requested: "low", reason: "This Nemo agent is changing runtime state." });
    assert.deepEqual(delivered, ["during a switch"]);
    assert.deepEqual(effortState(store, worker), [null, false]);
  });
});

test("spawn_agent's effort is refused when the user fixed the role's effort, and the role's level stands", async () => {
  await withService(async ({ store, call }) => {
    const team = store.createTeam("team", "Team");
    const lead = await call("master", "spawn_agent", { name: "Lead", role: "lead", teamId: team.id, effort: "low" }) as { id: string; effortApplication: EffortReply };
    assert.deepEqual(core(lead.effortApplication), { applied: false, level: "high", requested: "low", reason: "The role has a fixed user-set effort level." });
    assert.deepEqual(effortState(store, lead.id), [null, false], "the seat still follows the role");
    // The same holds for a worker whose role the user fixed, whichever level is requested.
    store.updateBuiltinRole({ key: "default-worker", claudeModel: "claude-worker", codexModel: "", claudeEffort: "medium", instructions: "", defaultProvider: "claude" });
    const worker = await call(lead.id, "spawn_agent", { name: "Worker", role: "worker", teamId: team.id, effort: "default" }) as { id: string; effortApplication: EffortReply };
    assert.deepEqual(core(worker.effortApplication), { applied: false, level: "medium", requested: "default", reason: "The role has a fixed user-set effort level." });
    assert.deepEqual(effortState(store, worker.id), [null, false]);
  }, store => store.updateBuiltinRole({ key: "team-lead", claudeModel: "claude-lead", codexModel: "", claudeEffort: "high", instructions: "", defaultProvider: "claude" }));
});

test("spawn_agent's effort becomes the seat's own effort when the role sets none", async () => {
  await withService(async ({ store, call }) => {
    const team = store.createTeam("team", "Team");
    const lead = await call("master", "spawn_agent", { name: "Lead", role: "lead", teamId: team.id }) as { id: string };
    const sized = await call(lead.id, "spawn_agent", { name: "Sized", role: "worker", teamId: team.id, effort: "low" }) as { id: string; effortApplication: EffortReply };
    assert.deepEqual(core(sized.effortApplication), { applied: true, level: "low", requested: "low" });
    assert.deepEqual(effortState(store, sized.id), ["low", true]);
    const modelDefault = await call(lead.id, "spawn_agent", { name: "Defaulted", role: "worker", teamId: team.id, effort: "default" }) as { id: string; effortApplication: EffortReply };
    assert.deepEqual(core(modelDefault.effortApplication), { applied: true, level: "default", requested: "default" });
    assert.deepEqual(effortState(store, modelDefault.id), [null, true]);
    // The seat's own choice then survives a later change to the role's effort, as any user-set seat effort does.
    store.updateBuiltinRole({ key: "default-worker", claudeModel: "claude-worker", codexModel: "", claudeEffort: "high", instructions: "", defaultProvider: "claude" });
    assert.deepEqual(effortState(store, sized.id), ["low", true]);
    // Without effort the seat is created exactly as before and the reply has no effortApplication.
    const plain = await call(lead.id, "spawn_agent", { name: "Plain", role: "worker", teamId: team.id }) as Record<string, unknown>;
    assert.equal("effortApplication" in plain, false);
    assert.deepEqual(effortState(store, plain.id as string), [null, false]);
  });
});

test("spawn_agent rejects an unsupported effort level without creating the seat", async () => {
  await withService(async ({ store, call }) => {
    const team = store.createTeam("team", "Team");
    const lead = await call("master", "spawn_agent", { name: "Lead", role: "lead", teamId: team.id }) as { id: string };
    await assert.rejects(call(lead.id, "spawn_agent", { name: "Bad", role: "worker", teamId: team.id, effort: "turbo" }), /not supported/);
    assert.equal(store.listAgents().some(agent => agent.name === "Bad"), false);
    // A level the model does not list is rejected even when the role's own effort would have won anyway.
    store.updateBuiltinRole({ key: "default-worker", claudeModel: "claude-worker", codexModel: "", claudeEffort: "medium", instructions: "", defaultProvider: "claude" });
    await assert.rejects(call(lead.id, "spawn_agent", { name: "Bad again", role: "worker", teamId: team.id, effort: "turbo" }), /not supported/);
    assert.equal(store.listAgents().some(agent => agent.name === "Bad again"), false);
  });
});
