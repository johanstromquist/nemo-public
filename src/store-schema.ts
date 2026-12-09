import type Database from "better-sqlite3";
import type { RoleDefinition } from "./types.js";
import { MIN_SCHEDULE_INTERVAL_SECONDS } from "./supervision/scheduled-prompts.js";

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
      provider TEXT NOT NULL CHECK (provider IN ('claude', 'codex', 'antigravity')),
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
      provider_models_json TEXT NOT NULL DEFAULT '{}',
      provider_efforts_json TEXT NOT NULL DEFAULT '{}',
      instructions TEXT NOT NULL DEFAULT '',
      built_in INTEGER NOT NULL DEFAULT 0 CHECK (built_in IN (0, 1))
    );
    CREATE TABLE IF NOT EXISTS app_settings (
      setting_key TEXT PRIMARY KEY,
      setting_value TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS remote_devices (
      device_id TEXT PRIMARY KEY, owner_sub TEXT NOT NULL, device_public_key TEXT NOT NULL, credential_id TEXT NOT NULL DEFAULT '', sign_count INTEGER NOT NULL DEFAULT 0, label TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS remote_seen_nonces (nonce TEXT PRIMARY KEY, expires_at INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS remote_seen_nonces_expiry_idx ON remote_seen_nonces(expires_at);
    CREATE TABLE IF NOT EXISTS remote_audit_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT, occurred_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, device_id TEXT, owner_sub TEXT, event_type TEXT NOT NULL, method TEXT NOT NULL, pathname TEXT NOT NULL, outcome TEXT NOT NULL, detail TEXT NOT NULL DEFAULT ''
    );
    CREATE TABLE IF NOT EXISTS usage (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
      provider TEXT NOT NULL CHECK (provider IN ('claude', 'codex', 'antigravity')),
      turn_id TEXT NOT NULL,
      input_tokens INTEGER NOT NULL,
      output_tokens INTEGER NOT NULL,
      cache_read_tokens INTEGER NOT NULL,
      cache_write_tokens INTEGER NOT NULL,
      recorded_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(provider, turn_id)
    );
    CREATE TABLE IF NOT EXISTS provider_plans (
      provider TEXT PRIMARY KEY CHECK (provider IN ('claude', 'codex', 'antigravity')),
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
      provider TEXT NOT NULL CHECK (provider IN ('claude', 'codex', 'antigravity')),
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
    CREATE TABLE IF NOT EXISTS supervision_episodes (
      monitor_key TEXT NOT NULL,
      scope_id TEXT NOT NULL,
      active INTEGER NOT NULL CHECK (active IN (0, 1)),
      fingerprint TEXT NOT NULL,
      last_notified_fingerprint TEXT,
      last_notified_at INTEGER,
      notice_count INTEGER NOT NULL DEFAULT 0,
      active_since INTEGER,
      revision INTEGER NOT NULL DEFAULT 1,
      PRIMARY KEY (monitor_key, scope_id)
    );
    CREATE TABLE IF NOT EXISTS assignments (
      id TEXT PRIMARY KEY,
      message_id TEXT NOT NULL UNIQUE,
      worker_id TEXT NOT NULL,
      assigner_id TEXT NOT NULL,
      task TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'turn_done', 'failed', 'reported', 'escalated', 'closed')),
      reminder_count INTEGER NOT NULL DEFAULT 0,
      last_failure TEXT,
      created_at INTEGER NOT NULL,
      last_event_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS assignments_worker_status_idx ON assignments(worker_id, status);
    CREATE TABLE IF NOT EXISTS scheduled_prompts (
      id TEXT PRIMARY KEY,
      target_agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
      created_by_agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
      prompt TEXT NOT NULL,
      schedule_kind TEXT NOT NULL CHECK (schedule_kind IN ('once', 'interval')),
      interval_ms INTEGER CHECK ((schedule_kind = 'once' AND interval_ms IS NULL) OR (schedule_kind = 'interval' AND interval_ms IS NOT NULL AND interval_ms > 0)),
      next_run_at INTEGER NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
      cancelled INTEGER NOT NULL DEFAULT 0 CHECK (cancelled IN (0, 1)),
      last_run_at INTEGER,
      last_error TEXT,
      consecutive_failures INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS scheduled_prompts_due_idx ON scheduled_prompts(enabled, next_run_at);
    CREATE INDEX IF NOT EXISTS scheduled_prompts_owner_idx ON scheduled_prompts(created_by_agent_id, created_at, id);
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
    CREATE TABLE IF NOT EXISTS message_keys (
      sender_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
      client_key TEXT NOT NULL,
      recipient_id TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('pending', 'delivered', 'uncertain')),
      result_json TEXT,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (sender_id, client_key)
    );
    CREATE INDEX IF NOT EXISTS chat_attachments_message_idx ON chat_attachments(agent_id, client_message_id, created_at, id);
  `);
  const promptColumns = db.prepare("PRAGMA table_info(scheduled_prompts)").all() as Array<{ name: string }>;
  if (!promptColumns.some(column => column.name === "disabled_reason")) db.exec("ALTER TABLE scheduled_prompts ADD COLUMN disabled_reason TEXT");
  // Saved intervals shorter than the minimum are raised, not deleted, so existing schedules keep running at the allowed rate.
  db.prepare("UPDATE scheduled_prompts SET interval_ms = ? WHERE schedule_kind = 'interval' AND interval_ms < ?")
    .run(MIN_SCHEDULE_INTERVAL_SECONDS * 1000, MIN_SCHEDULE_INTERVAL_SECONDS * 1000);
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
    db.exec("ALTER TABLE role_definitions ADD COLUMN default_provider TEXT CHECK (default_provider IN ('claude', 'codex', 'antigravity'))");
  }
  if (!roleColumns.some(column => column.name === "claude_effort")) db.exec("ALTER TABLE role_definitions ADD COLUMN claude_effort TEXT NOT NULL DEFAULT ''");
  if (!roleColumns.some(column => column.name === "codex_effort")) db.exec("ALTER TABLE role_definitions ADD COLUMN codex_effort TEXT NOT NULL DEFAULT ''");
  if (!roleColumns.some(column => column.name === "provider_models_json")) db.exec("ALTER TABLE role_definitions ADD COLUMN provider_models_json TEXT NOT NULL DEFAULT '{}'");
  if (!roleColumns.some(column => column.name === "provider_efforts_json")) db.exec("ALTER TABLE role_definitions ADD COLUMN provider_efforts_json TEXT NOT NULL DEFAULT '{}'");
  db.exec(`UPDATE role_definitions SET provider_models_json = json_object('claude', claude_model, 'codex', codex_model)
    WHERE provider_models_json = '{}';
    UPDATE role_definitions SET provider_efforts_json = json_object('claude', claude_effort, 'codex', codex_effort)
    WHERE provider_efforts_json = '{}';`);
  const nativeMessageColumns = db.prepare("PRAGMA table_info(native_message_index)").all() as Array<{ name: string }>;
  if (!nativeMessageColumns.some(column => column.name === "history_scan_cursor")) db.exec("ALTER TABLE native_message_index ADD COLUMN history_scan_cursor TEXT");
  if (!nativeMessageColumns.some(column => column.name === "history_record_cursor")) db.exec("ALTER TABLE native_message_index ADD COLUMN history_record_cursor TEXT");
  if (!nativeMessageColumns.some(column => column.name === "history_located")) {
    db.exec("ALTER TABLE native_message_index ADD COLUMN history_located INTEGER NOT NULL DEFAULT 0 CHECK (history_located IN (0, 1))");
  }
  const attachmentColumns = db.prepare("PRAGMA table_info(chat_attachments)").all() as Array<{ name: string }>;
  if (!attachmentColumns.some(column => column.name === "reservation_id")) db.exec("ALTER TABLE chat_attachments ADD COLUMN reservation_id TEXT");
  if (!attachmentColumns.some(column => column.name === "page_count")) db.exec("ALTER TABLE chat_attachments ADD COLUMN page_count INTEGER NOT NULL DEFAULT 0");
  const remoteDeviceColumns = db.prepare("PRAGMA table_info(remote_devices)").all() as Array<{ name: string }>;
  if (!remoteDeviceColumns.some(column => column.name === "credential_id")) db.exec("ALTER TABLE remote_devices ADD COLUMN credential_id TEXT NOT NULL DEFAULT ''");
  if (!remoteDeviceColumns.some(column => column.name === "sign_count")) db.exec("ALTER TABLE remote_devices ADD COLUMN sign_count INTEGER NOT NULL DEFAULT 0");
  const seedRoles = db.transaction(() => {
    const insert = db.prepare(`INSERT OR IGNORE INTO role_definitions (role_key, name, kind, built_in)
      VALUES (@key, @name, @kind, 1)`);
    for (const role of builtinRoles) insert.run(role);
    if (addedRole) db.exec(`UPDATE agents SET assigned_role = CASE role WHEN 'master' THEN 'nemo-control' WHEN 'lead' THEN 'team-lead' ELSE 'default-worker' END`);
  });
  seedRoles();
  migrateUniqueAgentNames(db);
  widenProviderConstraints(db);
  // Added after the provider-constraint rebuild, which copies these tables by an explicit column list.
  const currentAgentColumns = db.prepare("PRAGMA table_info(agents)").all() as Array<{ name: string }>;
  // The level an Auto-effort seat runs at; null means the model default. Meaningful only while the seat's effort mode is "auto".
  if (!currentAgentColumns.some(column => column.name === "auto_effort")) db.exec("ALTER TABLE agents ADD COLUMN auto_effort TEXT");
  // Distinguishes supervisor-selected fixed effort from user-selected overrides, which caps must not lower.
  if (!currentAgentColumns.some(column => column.name === "effort_agent_selected")) db.exec("ALTER TABLE agents ADD COLUMN effort_agent_selected INTEGER NOT NULL DEFAULT 0 CHECK (effort_agent_selected IN (0, 1))");
  const currentRoleColumns = db.prepare("PRAGMA table_info(role_definitions)").all() as Array<{ name: string }>;
  // Maximum agent-selected effort for the role; empty means no role cap.
  if (!currentRoleColumns.some(column => column.name === "effort_cap")) db.exec("ALTER TABLE role_definitions ADD COLUMN effort_cap TEXT NOT NULL DEFAULT ''");
  addStartupTurnColumns(db);
}

/**
 * "Startup turn on restart": a seat's own NULL/0/1 override and its role's 0/1 default (off). Added after
 * widenProviderConstraints because that rebuild copies a fixed column list and would drop columns added before it.
 */
function addStartupTurnColumns(db: Database.Database): void {
  const agentColumns = db.prepare("PRAGMA table_info(agents)").all() as Array<{ name: string }>;
  if (!agentColumns.some(column => column.name === "startup_turn")) db.exec("ALTER TABLE agents ADD COLUMN startup_turn INTEGER CHECK (startup_turn IN (0, 1))");
  const roleColumns = db.prepare("PRAGMA table_info(role_definitions)").all() as Array<{ name: string }>;
  if (!roleColumns.some(column => column.name === "startup_turn")) db.exec("ALTER TABLE role_definitions ADD COLUMN startup_turn INTEGER NOT NULL DEFAULT 0 CHECK (startup_turn IN (0, 1))");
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


function widenProviderConstraints(db: Database.Database): void {
  const constrained = ["agents", "usage", "provider_plans", "native_agent_sessions", "role_definitions"];
  const needsMigration = constrained.some(table => {
    const row = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?").get(table) as { sql?: string } | undefined;
    return Boolean(row?.sql?.includes("'claude', 'codex'") && !row.sql.includes("'antigravity'"));
  });
  if (!needsMigration) return;

  // SQLite cannot widen CHECK constraints in place, so rebuild only the affected tables while retaining their rows and indexes.
  db.pragma("foreign_keys = OFF");
  try {
    db.transaction(() => {
      db.exec(`
        CREATE TABLE role_definitions_provider_new (
          role_key TEXT PRIMARY KEY, name TEXT NOT NULL,
          kind TEXT NOT NULL CHECK (kind IN ('nemo-control', 'team-lead', 'default-worker', 'custom-worker')),
          claude_model TEXT NOT NULL DEFAULT '', codex_model TEXT NOT NULL DEFAULT '',
          claude_effort TEXT NOT NULL DEFAULT '', codex_effort TEXT NOT NULL DEFAULT '',
          provider_models_json TEXT NOT NULL DEFAULT '{}', provider_efforts_json TEXT NOT NULL DEFAULT '{}',
          instructions TEXT NOT NULL DEFAULT '', built_in INTEGER NOT NULL DEFAULT 0 CHECK (built_in IN (0, 1)),
          default_provider TEXT CHECK (default_provider IN ('claude', 'codex', 'antigravity'))
        );
        INSERT INTO role_definitions_provider_new SELECT role_key, name, kind, claude_model, codex_model, claude_effort,
          codex_effort, provider_models_json, provider_efforts_json, instructions, built_in, default_provider FROM role_definitions;
        DROP TABLE role_definitions;
        ALTER TABLE role_definitions_provider_new RENAME TO role_definitions;

        CREATE TABLE agents_provider_new (
          id TEXT PRIMARY KEY, name TEXT NOT NULL, provider TEXT NOT NULL CHECK (provider IN ('claude', 'codex', 'antigravity')),
          role TEXT NOT NULL CHECK (role IN ('master', 'lead', 'worker')), team_id TEXT, workspace TEXT NOT NULL,
          status TEXT NOT NULL CHECK (status IN ('idle', 'working', 'finished')), conversation_id TEXT,
          permission_profile TEXT NOT NULL CHECK (permission_profile IN ('command', 'read-only')), finished_reason TEXT,
          assigned_role TEXT NOT NULL DEFAULT 'default-worker', model TEXT,
          model_override INTEGER NOT NULL DEFAULT 0 CHECK (model_override IN (0, 1)), effort TEXT,
          effort_override INTEGER NOT NULL DEFAULT 0 CHECK (effort_override IN (0, 1)), reported_model TEXT,
          created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
        );
        INSERT INTO agents_provider_new SELECT id, name, provider, role, team_id, workspace, status, conversation_id,
          permission_profile, finished_reason, assigned_role, model, model_override, effort, effort_override, reported_model, created_at FROM agents;
        DROP TABLE agents;
        ALTER TABLE agents_provider_new RENAME TO agents;
        CREATE UNIQUE INDEX IF NOT EXISTS agents_name_unique ON agents(name);

        CREATE TABLE usage_provider_new (
          id INTEGER PRIMARY KEY AUTOINCREMENT, agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
          provider TEXT NOT NULL CHECK (provider IN ('claude', 'codex', 'antigravity')), turn_id TEXT NOT NULL,
          input_tokens INTEGER NOT NULL, output_tokens INTEGER NOT NULL, cache_read_tokens INTEGER NOT NULL,
          cache_write_tokens INTEGER NOT NULL, recorded_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
          UNIQUE(provider, turn_id)
        );
        INSERT INTO usage_provider_new SELECT * FROM usage;
        DROP TABLE usage;
        ALTER TABLE usage_provider_new RENAME TO usage;

        CREATE TABLE provider_plans_provider_new (
          provider TEXT PRIMARY KEY CHECK (provider IN ('claude', 'codex', 'antigravity')),
          plan_json TEXT NOT NULL, updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
        );
        INSERT INTO provider_plans_provider_new SELECT * FROM provider_plans;
        DROP TABLE provider_plans;
        ALTER TABLE provider_plans_provider_new RENAME TO provider_plans;

        CREATE TABLE native_agent_sessions_provider_new (
          id INTEGER PRIMARY KEY AUTOINCREMENT, agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
          provider TEXT NOT NULL CHECK (provider IN ('claude', 'codex', 'antigravity')),
          session_id TEXT NOT NULL, workspace TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
          UNIQUE(agent_id, session_id)
        );
        INSERT INTO native_agent_sessions_provider_new SELECT * FROM native_agent_sessions;
        DROP TABLE native_agent_sessions;
        ALTER TABLE native_agent_sessions_provider_new RENAME TO native_agent_sessions;
        CREATE INDEX IF NOT EXISTS native_agent_sessions_order_idx ON native_agent_sessions(agent_id, id);
      `);
    }).immediate();
  } finally {
    db.pragma("foreign_keys = ON");
  }
}
