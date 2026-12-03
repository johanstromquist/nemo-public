import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { AgentStore } from "../store.js";

test("store subscribers receive affected agent ids and global changes after writes", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "nemo-store-subscribe-"));
  const store = new AgentStore(path.join(root, "nemo.sqlite"));
  const changes: Array<string | undefined> = [];
  const unsubscribe = store.subscribe(id => changes.push(id));
  try {
    const agent = store.createAgent({ id: "master", name: "Master", provider: "claude", role: "master", teamId: null,
      workspace: root, providerConversationId: null, permissionProfile: "command" });
    assert.deepEqual(changes.splice(0), [agent.id]);

    store.updateAgent(agent.id, { status: "working" });
    store.updateAgentModel(agent.id, "claude-sonnet-5-5");
    assert.deepEqual(changes.splice(0), [agent.id, agent.id]);

    store.createTeam("team", "Research");
    assert.deepEqual(changes.splice(0), [undefined]);

    unsubscribe();
    store.updateAgent(agent.id, { status: "working" });
    assert.deepEqual(changes, []);
  } finally {
    unsubscribe();
    store.close();
    await rm(root, { recursive: true, force: true });
  }
});
