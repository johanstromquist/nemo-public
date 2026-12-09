import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { callLocalService, LocalIpcServer } from "../ipc.js";
import { AgentStore } from "../store.js";
import { readDashboardState } from "../dashboard-state.js";

/** One master, one lead and its worker on Claude with a three-level model catalog; roles and caps are set per test. */
async function withService(body: (ctx: { store: AgentStore; service: LocalIpcServer; root: string; delivered: string[];
  call: (agentId: string, method: string, params?: Record<string, unknown>) => Promise<unknown> }) => Promise<void>,
  setup: (store: AgentStore) => void = () => undefined): Promise<void> {
  const root = await mkdtemp(path.join(os.tmpdir(), "nemo-auto-effort-"));
  const store = new AgentStore(path.join(root, "nemo.sqlite"));
  store.createAgent({ id: "master", name: "Nemo Control", provider: "claude", role: "master", teamId: null, workspace: root, providerConversationId: null, permissionProfile: "command" });
  store.updateBuiltinRole({ key: "team-lead", claudeModel: "claude-lead", codexModel: "", instructions: "", defaultProvider: "claude" });
  store.updateBuiltinRole({ key: "default-worker", claudeModel: "claude-worker", codexModel: "", instructions: "", defaultProvider: "claude" });
  setup(store);
  const service = new LocalIpcServer(store);
  service.onEffortLevels = async () => ["low", "medium", "high", "max"];
  service.onEffortDefault = async () => "max";
  service.onSetEffort = async (agentId, effort) => store.updateAgentPreferences(agentId, { effort });
  const delivered: string[] = [];
  service.onSendMessage = async (senderId, recipientId, text) => { delivered.push(text); return { id: delivered.length, senderId, recipientId, text, createdAt: "2026-12-08T00:00:00.000Z" }; };
  try {
    await service.start();
    const tokens = new Map<string, string>();
    const call = (agentId: string, method: string, params: Record<string, unknown> = {}) => {
      if (!tokens.has(agentId)) tokens.set(agentId, service.registerAgent(agentId));
      return callLocalService(service.endpoint, tokens.get(agentId)!, agentId, method, params);
    };
    await body({ store, service, root, delivered, call });
  } finally { await service.close(); store.close(); await rm(root, { recursive: true, force: true }); }
}

async function spawnTeam(call: (agentId: string, method: string, params?: Record<string, unknown>) => Promise<unknown>, store: AgentStore): Promise<{ lead: string; worker: string; peer: string }> {
  const team = store.createTeam("team", "Team");
  const lead = await call("master", "spawn_agent", { name: "Lead", role: "lead", teamId: team.id }) as { id: string };
  const worker = await call(lead.id, "spawn_agent", { name: "Worker", role: "worker", teamId: team.id }) as { id: string };
  const peer = await call(lead.id, "spawn_agent", { name: "Peer", role: "worker", teamId: team.id }) as { id: string };
  return { lead: lead.id, worker: worker.id, peer: peer.id };
}
const effortState = (store: AgentStore, id: string) => { const agent = store.getAgent(id)!; return [agent.effort ?? null, agent.effortOverride ?? false, agent.autoEffort ?? null]; };

test("Auto is off by default: no built-in role is Auto, seats keep their effort, and no cap is set", async () => {
  await withService(async ({ store, call }) => {
    for (const role of store.listRoleDefinitions()) {
      assert.ok(!Object.values(role.providerEfforts ?? {}).includes("auto"), `${role.key} must not default to Auto`);
      assert.notEqual(role.claudeEffort, "auto"); assert.notEqual(role.codexEffort, "auto");
      assert.equal(role.effortCap ?? null, null, `${role.key} has no role cap by default`);
    }
    assert.equal(store.getGlobalEffortCap(), null);
    const { lead, worker } = await spawnTeam(call, store);
    for (const id of ["master", lead, worker]) assert.deepEqual(effortState(store, id), [null, false, null]);
    const agents = await call(lead, "list_agents") as Array<{ effortMode: string; effortCap: string | null; effortAboveCapByUser: boolean }>;
    assert.ok(agents.every(agent => agent.effortMode === "fixed" && agent.effortCap === null && agent.effortAboveCapByUser === false));
    const state = readDashboardState(store);
    assert.equal(state.globalEffortCap, null);
    assert.ok(state.agents.every(agent => agent.effortMode === "auto" ? false : agent.effortCap === null && !agent.effortAboveCapByUser));
    // A spawn that asks for an effort gives the seat a fixed level; it does not opt the seat into Auto.
    const extra = await call(lead, "spawn_agent", { name: "Asked", role: "worker", teamId: "team", effort: "high" }) as { id: string; effortApplication: { applied: boolean } };
    assert.equal(extra.effortApplication.applied, true);
    assert.deepEqual(effortState(store, extra.id), ["high", true, null]);
    const asked = (await call(lead, "list_agents") as Array<{ id: string; effortMode: string }>).find(agent => agent.id === extra.id)!;
    assert.equal(asked.effortMode, "fixed");
    // set_effort is refused while the seat is not on Auto.
    await assert.rejects(call(worker, "set_effort", { effort: "low" }), /set by the user/);
  }, store => {
    // Seats created before this feature keep whatever effort they had.
    store.createAgent({ id: "legacy", name: "Legacy", provider: "claude", role: "worker", teamId: null, workspace: ".", providerConversationId: null, permissionProfile: "command", effort: "high", effortOverride: true });
    assert.deepEqual([store.getAgent("legacy")?.effort, store.getAgent("legacy")?.effortOverride, store.getAgent("legacy")?.autoEffort], ["high", true, null]);
  });
});

test("an Auto seat's level is set only by its supervisor; a refused request still delivers the message", async () => {
  await withService(async ({ store, call, delivered }) => {
    const { lead, worker, peer } = await spawnTeam(call, store);
    for (const id of [lead, worker]) store.updateAgentPreferences(id, { effort: "auto" });

    // A peer cannot resize its teammate, and neither can the seat itself through send_message.
    const refused = await call(peer, "send_message", { recipientId: worker, text: "peer request", effort: "max" }) as { text: string; effort: { applied: boolean; level: string; reason: string } };
    assert.equal(refused.effort.applied, false);
    assert.match(refused.effort.reason, /Only the recipient's supervisor/);
    assert.equal(refused.effort.level, "default");
    assert.deepEqual(effortState(store, worker), ["auto", true, null]);
    assert.deepEqual(delivered, ["peer request"], "the message itself is still delivered");

    // A report cannot resize its lead either.
    const upward = await call(worker, "send_message", { recipientId: lead, text: "report", effort: "max" }) as { effort: { applied: boolean } };
    assert.equal(upward.effort.applied, false);
    assert.deepEqual(effortState(store, lead), ["auto", true, null]);

    // The supervisor can: the lead for its worker, and Nemo Control for the lead.
    const applied = await call(lead, "send_message", { recipientId: worker, text: "small edit", effort: "low" }) as { effort: { applied: boolean; level: string } };
    assert.equal(applied.effort.applied, true); assert.equal(applied.effort.level, "low");
    assert.deepEqual(effortState(store, worker), ["auto", true, "low"]);
    const fromMaster = await call("master", "send_message", { recipientId: lead, text: "plan", effort: "high" }) as { effort: { applied: boolean; level: string } };
    assert.equal(fromMaster.effort.level, "high");
    assert.deepEqual(effortState(store, lead), ["auto", true, "high"]);

    // A seat that is not on Auto takes its supervisor's level as a fixed effort, never as an Auto level.
    const fixed = await call(lead, "send_message", { recipientId: peer, text: "task", effort: "low" }) as { effort: { applied: boolean; level: string } };
    assert.deepEqual([fixed.effort.applied, fixed.effort.level], [true, "low"]);
    assert.deepEqual(effortState(store, peer), ["low", true, null]);

    // An unsupported level is rejected before delivery.
    const before = delivered.length;
    await assert.rejects(call(lead, "send_message", { recipientId: worker, text: "never delivered", effort: "turbo" }), /Use one of: low, medium, high, max, or "default"/);
    assert.equal(delivered.length, before);
  });
});

test("spawn_agent's effort sizes an Auto role but never overrides a fixed role effort or turns Auto on", async () => {
  await withService(async ({ store, call }) => {
    const team = store.createTeam("team", "Team");
    const lead = await call("master", "spawn_agent", { name: "Lead", role: "lead", teamId: team.id, effort: "low" }) as { id: string; effortApplication: Record<string, unknown> };
    // The team-lead role has a fixed effort ("high"), so the request is reported as not applied and the role's value stands.
    assert.deepEqual(lead.effortApplication, { applied: false, level: "high", requested: "low", cap: null, capSource: null, reason: "The role has a fixed user-set effort level." });
    assert.deepEqual(effortState(store, lead.id), [null, false, null]);
    const sized = await call(lead.id, "spawn_agent", { name: "Sized", role: "worker", teamId: team.id, effort: "low" }) as { id: string; effortApplication: Record<string, unknown> };
    assert.deepEqual(sized.effortApplication, { applied: true, level: "low", requested: "low", clamped: false, cap: null, capSource: null });
    assert.deepEqual(effortState(store, sized.id), [null, false, "low"], "the seat follows the role's Auto and records the level");
    await assert.rejects(call(lead.id, "spawn_agent", { name: "Bad", role: "worker", teamId: team.id, effort: "turbo" }), /not supported/);
    assert.equal(store.listAgents().some(agent => agent.name === "Bad"), false, "a rejected level leaves no seat behind");
    const plain = await call(lead.id, "spawn_agent", { name: "Plain", role: "worker", teamId: team.id }) as Record<string, unknown>;
    assert.equal("effortApplication" in plain, false);
  }, store => {
    store.updateBuiltinRole({ key: "team-lead", claudeModel: "claude-lead", codexModel: "", claudeEffort: "high", instructions: "", defaultProvider: "claude" });
    store.updateBuiltinRole({ key: "default-worker", claudeModel: "claude-worker", codexModel: "", claudeEffort: "auto", instructions: "", defaultProvider: "claude" });
  });
});

test("effort requests are clamped to the effective cap and report the cap and its source, whether the seat is Auto or fixed", async () => {
  await withService(async ({ store, call }) => {
    const { lead, worker, peer } = await spawnTeam(call, store);
    store.updateAgentPreferences(worker, { effort: "auto" });
    store.updateAgentPreferences(lead, { effort: "auto" });
    store.setGlobalEffortCap("high");

    // The cap also lowers a level an agent gives a seat that is not on Auto, so a supervisor cannot go around it with a fixed effort.
    const fixedPeer = await call(lead, "send_message", { recipientId: peer, text: "fixed", effort: "max" }) as { effort: Record<string, unknown> };
    assert.deepEqual(fixedPeer.effort, { applied: true, level: "high", requested: "max", clamped: true, cap: "high", capSource: "global" });
    assert.deepEqual(effortState(store, peer), ["high", true, null]);
    const spawned = await call(lead, "spawn_agent", { name: "Capped", role: "worker", teamId: store.getAgent(peer)!.teamId, effort: "max" }) as { id: string; effortApplication: Record<string, unknown> };
    assert.deepEqual(spawned.effortApplication, { applied: true, level: "high", requested: "max", clamped: true, cap: "high", capSource: "global" });
    assert.deepEqual(effortState(store, spawned.id), ["high", true, null]);

    const fromMessage = await call(lead, "send_message", { recipientId: worker, text: "hard", effort: "max" }) as { effort: Record<string, unknown> };
    assert.deepEqual(fromMessage.effort, { applied: true, level: "high", requested: "max", clamped: true, cap: "high", capSource: "global" });
    assert.deepEqual(effortState(store, worker), ["auto", true, "high"]);

    // A stricter role cap wins and is named as the source.
    const role = store.getRoleDefinition("default-worker")!;
    store.updateBuiltinRole({ key: role.key, claudeModel: role.claudeModel, codexModel: role.codexModel, instructions: role.instructions, defaultProvider: "claude", effortCap: "medium" });
    const own = await call(worker, "set_effort", { effort: "max" }) as Record<string, unknown>;
    assert.deepEqual(own, { applied: true, level: "medium", requested: "max", clamped: true, cap: "medium", capSource: "role", appliesFrom: "the next turn that starts while the seat is idle" });
    assert.equal(store.getAgent(worker)?.autoEffort, "medium");

    // A level under the cap is untouched, and "default" is clamped when the model's default is above the cap.
    const under = await call(worker, "set_effort", { effort: "low" }) as { clamped: boolean; level: string };
    assert.deepEqual([under.level, under.clamped], ["low", false]);
    const toDefault = await call(worker, "set_effort", { effort: "default" }) as { level: string; requested: string; clamped: boolean };
    assert.deepEqual([toDefault.level, toDefault.requested, toDefault.clamped], ["medium", "default", true]);
  });
});

test("a user-set level above the cap is flagged in list_agents and the dashboard state, not clamped", async () => {
  await withService(async ({ store, call }) => {
    const { lead, worker } = await spawnTeam(call, store);
    store.updateAgentPreferences(worker, { effort: "max" });
    store.updateAgentPreferences(lead, { effort: "low" });
    store.setGlobalEffortCap("medium");
    const agents = await call(lead, "list_agents") as Array<{ id: string; effort: string | null; effortCap: string | null; effortAboveCapByUser: boolean; effortMode: string }>;
    const workerRow = agents.find(agent => agent.id === worker)!;
    assert.deepEqual([workerRow.effort, workerRow.effortCap, workerRow.effortAboveCapByUser, workerRow.effortMode], ["max", "medium", true, "fixed"]);
    assert.equal(agents.find(agent => agent.id === lead)!.effortAboveCapByUser, false);
    assert.deepEqual(effortState(store, worker), ["max", true, null], "the stored level is untouched");
    const state = readDashboardState(store);
    const shown = state.agents.find(agent => agent.id === worker)!;
    assert.deepEqual([shown.effortAboveCapByUser, shown.effectiveEffort, shown.effortCap, state.globalEffortCap], [true, "max", "medium", "medium"]);
    // Raising the cap clears the flag.
    store.setGlobalEffortCap(null);
    assert.equal(readDashboardState(store).agents.find(agent => agent.id === worker)!.effortAboveCapByUser, false);
  });
});

test("Auto state follows the seat's own choice or its role, and resets when the model or mode changes", async () => {
  await withService(async ({ store, call }) => {
    const { worker } = await spawnTeam(call, store);
    assert.equal(store.setAgentAutoEffort(worker, "low"), false, "a seat that is not on Auto ignores a recorded level");
    store.updateAgentPreferences(worker, { effort: "auto" });
    assert.equal(store.setAgentAutoEffort(worker, "low"), true);
    store.updateAgentPreferences(worker, { effort: "auto" });
    assert.equal(store.getAgent(worker)?.autoEffort, "low", "choosing Auto again keeps the level");
    store.updateAgentPreferences(worker, { model: "claude-other" });
    assert.equal(store.getAgent(worker)?.autoEffort, null, "a new model starts over at the model default");
    store.setAgentAutoEffort(worker, "medium");
    store.updateAgentPreferences(worker, { effort: "high" });
    assert.deepEqual(effortState(store, worker), ["high", true, null], "a fixed level replaces Auto and forgets its level");
    // Role-level Auto: seats inheriting it carry a level only while the role stays on Auto.
    store.updateAgentPreferences(worker, { effort: null });
    store.updateBuiltinRole({ key: "default-worker", claudeModel: "claude-other", codexModel: "", claudeEffort: "auto", instructions: "", defaultProvider: "claude" });
    assert.equal(store.setAgentAutoEffort(worker, "high"), true);
    store.updateBuiltinRole({ key: "default-worker", claudeModel: "claude-other", codexModel: "", claudeEffort: "auto", instructions: "", defaultProvider: "claude" });
    assert.equal(store.getAgent(worker)?.autoEffort, "high");
    store.updateBuiltinRole({ key: "default-worker", claudeModel: "claude-other", codexModel: "", claudeEffort: "low", instructions: "", defaultProvider: "claude" });
    assert.deepEqual(effortState(store, worker), ["low", false, null]);
  });
});

test("the global and role caps are stored, validated and cleared", async () => {
  await withService(async ({ store }) => {
    assert.equal(store.getGlobalEffortCap(), null);
    store.setGlobalEffortCap("high"); assert.equal(store.getGlobalEffortCap(), "high");
    assert.throws(() => store.setGlobalEffortCap("turbo"), /supported level/);
    assert.equal(store.getGlobalEffortCap(), "high");
    store.setGlobalEffortCap(null); assert.equal(store.getGlobalEffortCap(), null);
    const role = store.getRoleDefinition("default-worker")!;
    const save = (effortCap: string | null) => store.updateBuiltinRole({ key: role.key, claudeModel: role.claudeModel, codexModel: role.codexModel, instructions: role.instructions, defaultProvider: "claude", effortCap });
    assert.equal(save("low").effortCap, "low");
    assert.equal(store.getRoleDefinition(role.key)?.effortCap, "low");
    assert.equal(save(null).effortCap ?? null, null);
    const custom = store.saveCustomRole({ key: "reviewer", name: "Reviewer", claudeModel: "claude-worker", codexModel: "", instructions: "", effortCap: "medium" });
    assert.equal(custom.effortCap, "medium");
  });
});
