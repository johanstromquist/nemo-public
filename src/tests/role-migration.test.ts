import assert from "node:assert/strict";
import Database from "better-sqlite3";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { AgentStore } from "../store.js";

test("startup assigns roles and repairs duplicate names and drops obsolete parent data while preserving seats", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "nemo-role-migration-"));
  const source = path.join(root, "fixture.sqlite");
  const databasePath = path.join(root, "copied-existing.sqlite");
  const fixture = new Database(source);
  fixture.exec(`
    CREATE TABLE agents (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, provider TEXT NOT NULL,
      role TEXT NOT NULL, team_id TEXT, parent_id TEXT, workspace TEXT NOT NULL,
      status TEXT NOT NULL, conversation_id TEXT, permission_profile TEXT NOT NULL,
      finished_reason TEXT, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE teams (id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE, lead_id TEXT, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP);
    CREATE TABLE conversation_entries (id INTEGER PRIMARY KEY AUTOINCREMENT, agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE, role TEXT NOT NULL, text TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP);
    INSERT INTO agents (id,name,provider,role,team_id,parent_id,workspace,status,conversation_id,permission_profile)
      VALUES ('master','Master','claude','master',NULL,NULL,'/fixture','idle','master-thread','command'),
        ('lead',' Master (2) ','claude','lead','team-a','master','/fixture','idle','lead-thread','command'),
        ('worker',' Master ','codex','worker','team-a','master','/fixture','finished','worker-thread','read-only');
    INSERT INTO teams (id,name,lead_id) VALUES ('team-a','Fixture team','lead');
    INSERT INTO conversation_entries (agent_id,role,text) VALUES ('worker','assistant','kept conversation text');
  `);
  fixture.close();
  const { copyFile } = await import("node:fs/promises");
  await copyFile(source, databasePath);

  try {
    for (let pass = 0; pass < 2; pass++) {
      const store = new AgentStore(databasePath);
      try {
        assert.deepEqual(store.listAgents().sort((left, right) => left.id.localeCompare(right.id)).map(agent => [agent.id, agent.assignedRole, agent.model, agent.status]), [
          ["lead", "team-lead", null, "idle"],
          ["master", "nemo-control", null, "idle"],
          ["worker", "default-worker", null, "finished"],
        ]);
        assert.deepEqual(store.listTeams().map(team => [team.id, team.name, team.leadId]), [["team-a", "Fixture team", "lead"]]);
        assert.equal(store.getAgent("master")?.name, "Master");
        assert.equal(store.getAgent("lead")?.name, "Master (2)");
        assert.equal(store.getAgent("worker")?.name, "Master (3)");
        assert.equal(store.getAgent("worker")?.parentId, "lead");
        assert.equal(store.getAgent("worker")?.providerConversationId, "worker-thread");
        const history = new Database(databasePath, { readonly: true });
        try {
          const columns = history.prepare("PRAGMA table_info(agents)").all() as Array<{ name: string }>;
          assert.equal(columns.some(column => column.name === "parent_id"), false);
          assert.deepEqual(history.pragma("foreign_key_check"), []);
          assert.deepEqual((history.prepare("SELECT text FROM conversation_entries WHERE agent_id = ? ORDER BY id").all("worker") as Array<{ text: string }>)
            .map(entry => entry.text), ["kept conversation text"]);
        } finally { history.close(); }
      } finally {
        store.close();
      }
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
