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

test("existing provider-constrained databases migrate without losing rows and store provider-keyed role values", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "nemo-provider-migration-"));
  const databasePath = path.join(root, "existing.sqlite");
  const fixture = new Database(databasePath);
  fixture.exec(`
    CREATE TABLE agents (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, provider TEXT NOT NULL CHECK (provider IN ('claude', 'codex')),
      role TEXT NOT NULL CHECK (role IN ('master', 'lead', 'worker')), team_id TEXT, workspace TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('idle', 'working', 'finished')), conversation_id TEXT,
      permission_profile TEXT NOT NULL CHECK (permission_profile IN ('command', 'read-only')), finished_reason TEXT,
      assigned_role TEXT NOT NULL DEFAULT 'default-worker', model TEXT, model_override INTEGER NOT NULL DEFAULT 0,
      effort TEXT, effort_override INTEGER NOT NULL DEFAULT 0, reported_model TEXT,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE role_definitions (
      role_key TEXT PRIMARY KEY, name TEXT NOT NULL, kind TEXT NOT NULL,
      claude_model TEXT NOT NULL DEFAULT '', codex_model TEXT NOT NULL DEFAULT '', claude_effort TEXT NOT NULL DEFAULT '',
      codex_effort TEXT NOT NULL DEFAULT '', instructions TEXT NOT NULL DEFAULT '', built_in INTEGER NOT NULL DEFAULT 0,
      default_provider TEXT CHECK (default_provider IN ('claude', 'codex'))
    );
    CREATE TABLE usage (id INTEGER PRIMARY KEY AUTOINCREMENT, agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
      provider TEXT NOT NULL CHECK (provider IN ('claude', 'codex')), turn_id TEXT NOT NULL, input_tokens INTEGER NOT NULL,
      output_tokens INTEGER NOT NULL, cache_read_tokens INTEGER NOT NULL, cache_write_tokens INTEGER NOT NULL,
      recorded_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, UNIQUE(provider, turn_id));
    CREATE TABLE provider_plans (provider TEXT PRIMARY KEY CHECK (provider IN ('claude', 'codex')),
      plan_json TEXT NOT NULL, updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP);
    CREATE TABLE native_agent_sessions (id INTEGER PRIMARY KEY AUTOINCREMENT, agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
      provider TEXT NOT NULL CHECK (provider IN ('claude', 'codex')), session_id TEXT NOT NULL, workspace TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, UNIQUE(agent_id, session_id));
    INSERT INTO agents (id,name,provider,role,workspace,status,permission_profile,assigned_role,conversation_id)
      VALUES ('old','Old agent','codex','worker','/old','idle','command','default-worker','old-session');
    INSERT INTO role_definitions (role_key,name,kind,claude_model,codex_model,claude_effort,codex_effort,instructions,built_in,default_provider)
      VALUES ('default-worker','Default Worker','default-worker','claude-v1','codex-v1','','','',1,'codex');
    INSERT INTO usage (agent_id,provider,turn_id,input_tokens,output_tokens,cache_read_tokens,cache_write_tokens)
      VALUES ('old','codex','turn-old',1,2,3,4);
    INSERT INTO provider_plans (provider,plan_json) VALUES ('codex','{}');
    INSERT INTO native_agent_sessions (agent_id,provider,session_id,workspace) VALUES ('old','codex','old-session','/old');
  `);
  fixture.close();
  try {
    const store = new AgentStore(databasePath);
    try {
      assert.equal(store.getAgent("old")?.providerConversationId, "old-session");
      assert.equal(store.getRoleDefinition("default-worker")?.codexModel, "codex-v1");
      const database = new Database(databasePath);
      try {
        database.prepare("UPDATE agents SET provider = 'antigravity' WHERE id = 'old'").run();
        database.prepare("UPDATE usage SET provider = 'antigravity' WHERE turn_id = 'turn-old'").run();
        database.prepare("INSERT INTO provider_plans (provider,plan_json) VALUES ('antigravity','{}')").run();
        database.prepare("UPDATE native_agent_sessions SET provider = 'antigravity' WHERE session_id = 'old-session'").run();
        database.prepare("UPDATE role_definitions SET default_provider = 'antigravity' WHERE role_key = 'default-worker'").run();
        database.prepare("UPDATE role_definitions SET provider_models_json = ? WHERE role_key = 'default-worker'")
          .run(JSON.stringify({ claude: "claude-v1", codex: "codex-v1", antigravity: "agy-v1" }));
        assert.deepEqual(database.pragma("foreign_key_check"), []);
      } finally { database.close(); }
    } finally { store.close(); }
    const reopened = new AgentStore(databasePath);
    try {
      const role = reopened.getRoleDefinition("default-worker");
      assert.equal(role?.providerModels?.antigravity, "agy-v1");
      assert.equal(reopened.getAgent("old")?.providerConversationId, "old-session");
    } finally { reopened.close(); }
  } finally { await rm(root, { recursive: true, force: true }); }
});
