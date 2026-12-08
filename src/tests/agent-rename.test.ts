import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { AgentNameInvalidError, AgentStore, DuplicateAgentNameError, MAX_AGENT_NAME_LENGTH } from "../store.js";

async function withStore(body: (store: AgentStore, root: string) => void): Promise<void> {
  const root = await mkdtemp(path.join(os.tmpdir(), "nemo-rename-"));
  const store = new AgentStore(path.join(root, "nemo.sqlite"));
  try {
    for (const [id, name] of [["a", "Alpha"], ["b", "Beta"]] as const) {
      store.createAgent({ id, name, provider: "claude", role: "worker", teamId: null, workspace: root, providerConversationId: `conversation-${id}`, permissionProfile: "command" });
    }
    body(store, root);
  } finally { store.close(); await rm(root, { recursive: true, force: true }); }
}

test("renameAgent trims the name, keeps the seat id and native session, and notifies subscribers", async () => {
  await withStore(store => {
    let published = 0; store.subscribe(() => { published++; });
    const renamed = store.renameAgent("a", "  Gamma  ");
    assert.equal(renamed.name, "Gamma");
    assert.equal(renamed.id, "a");
    assert.equal(renamed.providerConversationId, "conversation-a");
    assert.equal(store.getAgent("a")?.name, "Gamma");
    assert.ok(store.listAgents().some(agent => agent.id === "a" && agent.name === "Gamma"));
    assert.ok(published > 0);
    assert.equal(store.renameAgent("a", "Gamma").name, "Gamma", "renaming a seat to its current name is not a duplicate");
  });
});

test("renameAgent rejects duplicates with the same message as creating a seat, and changes nothing", async () => {
  await withStore(store => {
    assert.throws(() => store.renameAgent("a", "Beta"), error => error instanceof DuplicateAgentNameError && error.message === "A seat with that name already exists.");
    assert.throws(() => store.renameAgent("a", "  Beta "), DuplicateAgentNameError);
    assert.equal(store.getAgent("a")?.name, "Alpha");
    assert.throws(() => store.createAgent({ id: "c", name: "Alpha", provider: "claude", role: "worker", teamId: null, workspace: ".", providerConversationId: null, permissionProfile: "command" }),
      error => error instanceof DuplicateAgentNameError && error.message === "A seat with that name already exists.");
  });
});

test("renameAgent validates length and the seat id", async () => {
  await withStore(store => {
    for (const bad of ["", "   ", "x".repeat(MAX_AGENT_NAME_LENGTH + 1)]) {
      assert.throws(() => store.renameAgent("a", bad), AgentNameInvalidError);
    }
    assert.equal(store.getAgent("a")?.name, "Alpha");
    assert.equal(store.renameAgent("a", "x".repeat(MAX_AGENT_NAME_LENGTH)).name.length, MAX_AGENT_NAME_LENGTH);
    assert.throws(() => store.renameAgent("missing", "Whatever"), /Nemo agent was not found\./);
  });
});

test("moveAgentToTeam enforces the master, lead and team rules shared with the MCP tool", async () => {
  await withStore((store, root) => {
    const team = store.createTeam("t1", "One"); const other = store.createTeam("t2", "Two");
    store.createAgent({ id: "m", name: "Master", provider: "claude", role: "master", teamId: null, workspace: root, providerConversationId: null, permissionProfile: "command" });
    store.createTeamLead({ id: "l", name: "Lead", provider: "claude", role: "lead", teamId: team.id, workspace: root, providerConversationId: null, permissionProfile: "command" });
    assert.equal(store.moveAgentToTeam("a", team.id).teamId, team.id);
    assert.equal(store.moveAgentToTeam("a", null).teamId, null);
    assert.throws(() => store.moveAgentToTeam("m", team.id), /master cannot be moved/);
    assert.throws(() => store.moveAgentToTeam("l", other.id), /Set another team lead/);
    assert.throws(() => store.moveAgentToTeam("a", "nope"), /Team was not found/);
    assert.throws(() => store.moveAgentToTeam("missing", null), /not found/);
  });
});
