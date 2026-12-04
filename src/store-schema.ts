import type Database from "better-sqlite3";
import type { RoleDefinition } from "./types.js";

const builtinRoles: RoleDefinition[] = [
  { key: "nemo-control", name: "Nemo Control", kind: "nemo-control", claudeModel: "", codexModel: "", instructions: "" },
  { key: "team-lead", name: "Team lead", kind: "team-lead", claudeModel: "", codexModel: "", instructions: "" },
  { key: "default-worker", name: "Default Worker", kind: "default-worker", claudeModel: "", codexModel: "", instructions: "" },
];

/** Creates missing schema and upgrades existing databases while preserving supported data. */
export function initializeStoreSchema(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS agents (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      provider TEXT NOT NULL CHECK (provider IN ('claude', 'codex')),
      role TEXT NOT NULL CHECK (role IN ('master', 'lead', 'worker')),
      team_id TEXT,
      workspace TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('idle', 'working', 'finished')),
      conversation_id TEXT,
      permission_profile TEXT NOT NULL CHECK (permission_profile IN ('command', 'read-only')),
      finished_reason TEXT,
      assigned_role TEXT NOT NULL DEFAULT 'default-worker',
      model TEXT,
      model_override INTEGER NOT NULL DEFAULT 0 CHECK (model_override IN (0, 1)),
      effort TEXT,
      effort_override INTEGER NOT NULL DEFAULT 0 CHECK (effort_override IN (0, 1)),
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS role_definitions (
      role_key TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('nemo-control', 'team-lead', 'default-worker', 'custom-worker')),
      claude_model TEXT NOT NULL DEFAULT '',
      codex_model TEXT NOT NULL DEFAULT '',
      claude_effort TEXT NOT NULL DEFAULT '',
      codex_effort TEXT NOT NULL DEFAULT '',
      instructions TEXT NOT NULL DEFAULT '',
      built_in INTEGER NOT NULL DEFAULT 0 CHECK (built_in IN (0, 1))
    );
    CREATE TABLE IF NOT EXISTS app_settings (
      setting_key TEXT PRIMARY KEY,
      setting_value TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS usage (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
      provider TEXT NOT NULL CHECK (provider IN ('claude', 'codex')),
      turn_id TEXT NOT NULL,
      input_tokens INTEGER NOT NULL,
      output_tokens INTEGER NOT NULL,
      cache_read_tokens INTEGER NOT NULL,
      cache_write_tokens INTEGER NOT NULL,
      recorded_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(provider, turn_id)
    );
    CREATE TABLE IF NOT EXISTS provider_plans (
      provider TEXT PRIMARY KEY CHECK (provider IN ('claude', 'codex')),
      plan_json TEXT NOT NULL,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS artifacts (
      id TEXT PRIMARY KEY,
      agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
      team_id TEXT,
      name TEXT NOT NULL,
      extension TEXT NOT NULL,
      media_type TEXT NOT NULL,
      category TEXT NOT NULL,
      preview TEXT NOT NULL,
      size_bytes INTEGER NOT NULL,
      storage_path TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS artifacts_agent_idx ON artifacts(agent_id, created_at);
    CREATE TABLE IF NOT EXISTS results (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
      text TEXT NOT NULL,
      recorded_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS teams (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL UNIQUE,
      lead_id TEXT REFERENCES agents(id) ON DELETE SET NULL,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      sender_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
      recipient_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
      text TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS native_message_index (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      message_id TEXT NOT NULL UNIQUE,
      sender_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
      recipient_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
      session_id TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      history_scan_cursor TEXT,
      history_record_cursor TEXT,
      history_located INTEGER NOT NULL DEFAULT 0 CHECK (history_located IN (0, 1))
    );
    CREATE INDEX IF NOT EXISTS native_message_sender_idx ON native_message_index(sender_id, id);
    CREATE INDEX IF NOT EXISTS native_message_recipient_idx ON native_message_index(recipient_id, id);
    CREATE TABLE IF NOT EXISTS native_agent_sessions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
      provider TEXT NOT NULL CHECK (provider IN ('claude', 'codex')),
      session_id TEXT NOT NULL,
      workspace TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(agent_id, session_id)
    );
    CREATE INDEX IF NOT EXISTS native_agent_sessions_order_idx ON native_agent_sessions(agent_id, id);
    CREATE TABLE IF NOT EXISTS conversation_entries (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
      role TEXT NOT NULL CHECK (role IN ('user', 'assistant')),
      text TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'complete' CHECK (status IN ('queued', 'working', 'complete', 'failed')),
      kind TEXT NOT NULL DEFAULT 'message',
      tool_json TEXT,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS conversation_notices (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
      session_id TEXT NOT NULL,
      text TEXT NOT NULL,
      created_at TEXT NOT NULL,
      UNIQUE(agent_id, session_id)
    );
    CREATE TABLE IF NOT EXISTS chat_attachments (
      id TEXT PRIMARY KEY,
      agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
      client_message_id TEXT,
      reservation_id TEXT,
      name TEXT NOT NULL,
      media_type TEXT NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('image', 'document')),
      size_bytes INTEGER NOT NULL,
      storage_path TEXT NOT NULL,
      extracted_text TEXT,
      page_count INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS chat_attachments_message_idx ON chat_attachments(agent_id, client_message_id, created_at, id);
  `);
  const agentColumns = db.prepare("PRAGMA table_info(agents)").all() as Array<{ name: string }>;
  // Role and team now determine supervision, so the old overrides have no callers.
  if (agentColumns.some(column => column.name === "parent_id")) db.exec("ALTER TABLE agents DROP COLUMN parent_id");
  const addedRole = !agentColumns.some(column => column.name === "assigned_role");
  if (addedRole) db.exec("ALTER TABLE agents ADD COLUMN assigned_role TEXT NOT NULL DEFAULT 'default-worker'");
  if (!agentColumns.some(column => column.name === "model")) db.exec("ALTER TABLE agents ADD COLUMN model TEXT");
  if (!agentColumns.some(column => column.name === "model_override")) db.exec("ALTER TABLE agents ADD COLUMN model_override INTEGER NOT NULL DEFAULT 0 CHECK (model_override IN (0, 1))");
  if (!agentColumns.some(column => column.name === "effort")) db.exec("ALTER TABLE agents ADD COLUMN effort TEXT");
  if (!agentColumns.some(column => column.name === "effort_override")) db.exec("ALTER TABLE agents ADD COLUMN effort_override INTEGER NOT NULL DEFAULT 0 CHECK (effort_override IN (0, 1))");
  if (!agentColumns.some(column => column.name === "reported_model")) db.exec("ALTER TABLE agents ADD COLUMN reported_model TEXT");
  const roleColumns = db.prepare("PRAGMA table_info(role_definitions)").all() as Array<{ name: string }>;
  if (!roleColumns.some(column => column.name === "default_provider")) {
    db.exec("ALTER TABLE role_definitions ADD COLUMN default_provider TEXT CHECK (default_provider IN ('claude', 'codex'))");
  }
  if (!roleColumns.some(column => column.name === "claude_effort")) db.exec("ALTER TABLE role_definitions ADD COLUMN claude_effort TEXT NOT NULL DEFAULT ''");
  if (!roleColumns.some(column => column.name === "codex_effort")) db.exec("ALTER TABLE role_definitions ADD COLUMN codex_effort TEXT NOT NULL DEFAULT ''");
  const nativeMessageColumns = db.prepare("PRAGMA table_info(native_message_index)").all() as Array<{ name: string }>;
  if (!nativeMessageColumns.some(column => column.name === "history_scan_cursor")) db.exec("ALTER TABLE native_message_index ADD COLUMN history_scan_cursor TEXT");
  if (!nativeMessageColumns.some(column => column.name === "history_record_cursor")) db.exec("ALTER TABLE native_message_index ADD COLUMN history_record_cursor TEXT");
  if (!nativeMessageColumns.some(column => column.name === "history_located")) {
    db.exec("ALTER TABLE native_message_index ADD COLUMN history_located INTEGER NOT NULL DEFAULT 0 CHECK (history_located IN (0, 1))");
  }
  const attachmentColumns = db.prepare("PRAGMA table_info(chat_attachments)").all() as Array<{ name: string }>;
  if (!attachmentColumns.some(column => column.name === "reservation_id")) db.exec("ALTER TABLE chat_attachments ADD COLUMN reservation_id TEXT");
  if (!attachmentColumns.some(column => column.name === "page_count")) db.exec("ALTER TABLE chat_attachments ADD COLUMN page_count INTEGER NOT NULL DEFAULT 0");
  const seedRoles = db.transaction(() => {
    const insert = db.prepare(`INSERT OR IGNORE INTO role_definitions (role_key, name, kind, built_in)
      VALUES (@key, @name, @kind, 1)`);
    for (const role of builtinRoles) insert.run(role);
    if (addedRole) db.exec(`UPDATE agents SET assigned_role = CASE role WHEN 'master' THEN 'nemo-control' WHEN 'lead' THEN 'team-lead' ELSE 'default-worker' END`);
  });
  seedRoles();
  migrateUniqueAgentNames(db);
}

function migrateUniqueAgentNames(db: Database.Database): void {
  db.transaction(() => {
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'agents_name_unique'").get()) return;
    const agents = db.prepare("SELECT id, name FROM agents ORDER BY role = 'master' DESC, created_at, id")
      .all() as Array<{ id: string; name: string }>;
    // Reserve existing names before renaming duplicates so a generated suffix cannot take another seat's name.
    const reservedNames = new Set(agents.map(agent => agent.name.trim()));
    const nextSuffix = new Map<string, number>();
    const rename = db.prepare("UPDATE agents SET name = ? WHERE id = ?");
    for (const agent of agents) {
      const baseName = agent.name.trim();
      const previousSuffix = nextSuffix.get(baseName);
      if (previousSuffix === undefined) {
        nextSuffix.set(baseName, 2);
        if (baseName !== agent.name) rename.run(baseName, agent.id);
        continue;
      }
      let suffix = previousSuffix;
      while (reservedNames.has(`${baseName} (${suffix})`)) suffix++;
      const name = `${baseName} (${suffix})`;
      rename.run(name, agent.id);
      reservedNames.add(name);
      nextSuffix.set(baseName, suffix + 1);
    }
    db.exec("CREATE UNIQUE INDEX agents_name_unique ON agents(name)");
  }).immediate();
}
