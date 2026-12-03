import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { LocalIpcServer, callLocalService } from "../ipc.js";
import { AgentStore } from "../store.js";

test("lists teams with leadId and memberIds and can replace a lead", async () => {
  const fixture = await createFixture();
  try {
    const oldLead = fixture.agent("old-lead", "lead", fixture.team.id);
    const nextLead = fixture.agent("next-lead", "worker", fixture.team.id);
    const sibling = fixture.agent("sibling", "worker", fixture.team.id);
    fixture.store.setTeamLead(fixture.team.id, oldLead.id);
    const channels = await fixture.call(fixture.master, "list_channels") as Array<{ id: string; leadId: string | null; memberIds: string[] }>;
    assert.deepEqual(channels, [{ id: fixture.team.id, name: fixture.team.name, leadId: oldLead.id, memberIds: [nextLead.id, oldLead.id, sibling.id] }]);

    const updated = await fixture.call(fixture.master, "set_team_lead", { teamId: fixture.team.id, agentId: nextLead.id }) as { id: string; leadId: string; memberIds: string[] };
    assert.equal(updated.leadId, nextLead.id);
    assert.deepEqual(updated.memberIds, [nextLead.id, oldLead.id, sibling.id]);
    assert.equal(fixture.store.getAgent(oldLead.id)?.role, "worker");
    assert.equal(fixture.store.getAgent(nextLead.id)?.role, "lead");
    assert.equal(fixture.store.getAgent(nextLead.id)?.parentId, fixture.master.id);
    assert.equal(fixture.store.getAgent(oldLead.id)?.parentId, nextLead.id);
    assert.equal(fixture.store.getAgent(sibling.id)?.parentId, nextLead.id);
    await fixture.call(fixture.master, "send_message", { recipientId: nextLead.id, text: "new lead reachable" });

    const spawnedTeam = fixture.store.createTeam("spawn-team", "Spawn team");
    const creationEvents: Array<{ agentId: string | undefined; role: string | undefined; leadId: string | null | undefined }> = [];
    const unsubscribe = fixture.store.subscribe(agentId => creationEvents.push({ agentId, role: agentId ? fixture.store.getAgent(agentId)?.role : undefined,
      leadId: fixture.store.getTeam(spawnedTeam.id)?.leadId }));
    const spawned = await fixture.call(fixture.master, "spawn_agent", {
      name: "spawned-lead", provider: "claude", role: "lead", teamId: spawnedTeam.id, workspace: fixture.root,
    }) as { id: string };
    assert.equal(fixture.store.getTeam(spawnedTeam.id)?.leadId, spawned.id);
    assert.deepEqual(creationEvents, [{ agentId: spawned.id, role: "lead", leadId: spawned.id }]);
    const duplicate = { id: "duplicate-lead", name: "Duplicate", provider: "claude" as const, role: "lead" as const,
      teamId: spawnedTeam.id, workspace: fixture.root, providerConversationId: null, permissionProfile: "command" as const };
    assert.throws(() => fixture.store.createSpawnedAgent(duplicate), /already has a lead/);
    assert.equal(fixture.store.getAgent(duplicate.id), undefined);
    assert.equal(creationEvents.length, 1);
    unsubscribe();
  } finally { await fixture.close(); }
});

test("set_team_lead refuses non-members and non-master callers", async () => {
  const fixture = await createFixture();
  try {
    const outsider = fixture.agent("outsider", "worker", null);
    const worker = fixture.agent("worker", "worker", fixture.team.id);
    await assert.rejects(fixture.call(fixture.master, "set_team_lead", { teamId: fixture.team.id, agentId: outsider.id }), /assigned to this team/);
    await assert.rejects(fixture.call(worker, "set_team_lead", { teamId: fixture.team.id, agentId: worker.id }), /Only master/);
  } finally { await fixture.close(); }
});

test("set_agent_team adds and removes an agent and refuses the current lead", async () => {
  const fixture = await createFixture();
  try {
    const worker = fixture.agent("worker", "worker", null);
    const lead = fixture.agent("lead", "lead", fixture.team.id);
    fixture.store.setTeamLead(fixture.team.id, lead.id);
    const secondTeam = fixture.store.createTeam("second", "Second");
    const secondLead = fixture.agent("second-lead", "lead", secondTeam.id);
    fixture.store.setTeamLead(secondTeam.id, secondLead.id);

    const addTo = async (teamId: string | null) => await fixture.call(fixture.master, "set_agent_team",
      { agentId: worker.id, teamId }) as { teamId: string | null; parentId: string | null };
    assert.equal((await addTo(fixture.team.id)).parentId, lead.id);
    assert.equal((await addTo(secondTeam.id)).parentId, secondLead.id);
    await assert.rejects(fixture.call(lead, "read_agent_history", { agentId: worker.id }), /not permitted/);
    const removed = await addTo(null);
    assert.equal(removed.teamId, null);
    assert.equal(removed.parentId, null);
    await assert.rejects(fixture.call(fixture.master, "set_agent_team", { agentId: lead.id, teamId: null }), /Set another team lead before moving/i);
  } finally { await fixture.close(); }
});

async function createFixture() {
  const root = await mkdtemp(path.join(os.tmpdir(), "nemo-team-management-"));
  const store = new AgentStore(path.join(root, "nemo.sqlite"));
  const master = store.createAgent({ id: "master", name: "master", provider: "claude", role: "master", teamId: null, workspace: root, providerConversationId: null, permissionProfile: "command" });
  const team = store.createTeam("team", "Team");
  const service = new LocalIpcServer(store);
  service.onSendMessage = async (senderId, recipientId, text) => ({ id: 1, senderId, recipientId, text, createdAt: new Date(0).toISOString() });
  await service.start();
  const tokens = new Map([[master.id, service.registerAgent(master.id)]]);
  const agent = (id: string, role: "lead" | "worker", teamId: string | null) => {
    const value = store.createAgent({ id, name: id, provider: "claude", role, teamId, workspace: root,
      providerConversationId: null, permissionProfile: "command" });
    tokens.set(id, service.registerAgent(id));
    return value;
  };
  return {
    root, store, master, team,
    agent,
    call: (caller: { id: string }, method: string, params: Record<string, unknown> = {}) => callLocalService(service.endpoint, tokens.get(caller.id)!, caller.id, method, params),
    close: async () => { await service.close(); store.close(); await rm(root, { recursive: true, force: true }); },
  };
}
