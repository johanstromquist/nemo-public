import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { loadBetterSqlite } from "./sqlite-diagnostics.js";
import type Database from "better-sqlite3";
const DatabaseRuntime = loadBetterSqlite(() => createRequire(import.meta.url)("better-sqlite3") as typeof Database);
import { mkdirSync } from "node:fs";
import path from "node:path";
import type { AgentRecord, AgentRole, ArtifactRecord, AssignmentRecord, AssignmentStatus, ChatAttachmentInput, ChatAttachmentSummary, ConversationNotice, NativeMessageLocator, NativeSessionReference, Provider, ProviderPlanStatus, RoleDefinition, RoleKind, ScheduledPromptRecord, TeamRecord, TokenUsage } from "./types.js";
import { AUTO_EFFORT, canAssignRoleToAgent, effortForRole, isAutoEffortAgent, modelForRole } from "./roles.js";
import { EFFORT_LEVELS } from "./effort-levels.js";
import { RUNTIME_PROVIDER_IDS } from "./provider/metadata.js";
import { isAccent, type Accent } from "./accent.js";
import { initializeStoreSchema } from "./store-schema.js";
import type { SupervisionEpisode } from "./supervision/episode-gate.js";
import type { ProviderHold, ProviderHoldMap } from "./supervision/provider-hold.js";

/** Signals that the requested team name is already in use. */
export class DuplicateTeamNameError extends Error {
  constructor() {
    super("A team with that name already exists.");
  }
}

/** Signals that the requested seat name is already in use. */
export class DuplicateAgentNameError extends Error {
  constructor() {
    super("A seat with that name already exists.");
  }
}

/** Longest seat name accepted by rename; matches the limit on creating a seat from the dashboard. */
export const MAX_AGENT_NAME_LENGTH = 200;

/** Signals that a seat name is empty or longer than {@link MAX_AGENT_NAME_LENGTH}. */
export class AgentNameInvalidError extends Error {
  constructor() {
    super(`Name must be 1-${MAX_AGENT_NAME_LENGTH} characters.`);
  }
}

/** Internal store record retaining the private path used to serve an artefact. */
export interface StoredArtifact extends ArtifactRecord { storagePath: string; }
type AgentCreateInput = Omit<AgentRecord, "status" | "finishedReason" | "parentId" | "assignedRole" | "model" | "reportedModel" | "modelOverride">
  & Partial<Pick<AgentRecord, "assignedRole" | "model" | "reportedModel" | "modelOverride" | "effort" | "effortOverride" | "effortAgentSelected">>;
const masterAgentIdQuery = "SELECT id FROM agents WHERE role = 'master' ORDER BY created_at, name, id LIMIT 1";

// The team table owns worker supervision, so team moves and lead changes take effect on the next read.
const agentSelect = `SELECT agents.*, CASE agents.role
  WHEN 'lead' THEN (${masterAgentIdQuery})
  WHEN 'worker' THEN (SELECT lead_id FROM teams WHERE id = agents.team_id)
  END AS effective_parent_id FROM agents`;

export const MESSAGE_PAGE_SIZE = 100;

/** How long a send_message clientKey is remembered. Expired keys are purged lazily when a key is reserved; no timer sweeps them. */
export const MESSAGE_KEY_TTL_MS = 24 * 60 * 60 * 1000;

export function isDecommissioned(agent: AgentRecord | undefined): boolean {
  return agent?.status === "finished" && ["Decommissioned", "Stopped by dashboard", "Stopped by Nemo agent"].includes(agent.finishedReason ?? "");
}

/** Persists Nemo seat state, native references, and notifications for committed writes. */
export class AgentStore {
  private readonly db: Database.Database;
  private readonly listeners = new Set<(changedAgentId?: string) => void>();
  private notificationDepth = 0;
  private readonly pendingChanges = new Set<string>();
  private pendingGlobalChange = false;

  constructor(filename: string) {
    mkdirSync(path.dirname(filename), { recursive: true });
    this.db = new DatabaseRuntime(filename);
    this.db.pragma("journal_mode = WAL");
    this.db.pragma("foreign_keys = ON");
    initializeStoreSchema(this.db);
  }

  getRemoteDevice(deviceId: string): { deviceId: string; ownerSub: string; publicKey: string; credentialId: string; signCount: number; label: string } | undefined {
    const row = this.db.prepare("SELECT device_id AS deviceId, owner_sub AS ownerSub, device_public_key AS publicKey, credential_id AS credentialId, sign_count AS signCount, label FROM remote_devices WHERE device_id = ?").get(deviceId);
    return row as { deviceId: string; ownerSub: string; publicKey: string; credentialId: string; signCount: number; label: string } | undefined;
  }

  getRemoteDeviceByCredential(ownerSub: string, credentialId: string): { deviceId: string; ownerSub: string; publicKey: string; credentialId: string; signCount: number; label: string } | undefined {
    const row = this.db.prepare("SELECT device_id AS deviceId, owner_sub AS ownerSub, device_public_key AS publicKey, credential_id AS credentialId, sign_count AS signCount, label FROM remote_devices WHERE owner_sub = ? AND credential_id = ? ORDER BY created_at, device_id LIMIT 1").get(ownerSub, credentialId);
    return row as { deviceId: string; ownerSub: string; publicKey: string; credentialId: string; signCount: number; label: string } | undefined;
  }

  getRemoteDeviceByCredentialId(credentialId: string): { deviceId: string; ownerSub: string; publicKey: string; credentialId: string; signCount: number; label: string } | undefined {
    const row = this.db.prepare("SELECT device_id AS deviceId, owner_sub AS ownerSub, device_public_key AS publicKey, credential_id AS credentialId, sign_count AS signCount, label FROM remote_devices WHERE credential_id = ? ORDER BY created_at, device_id LIMIT 1").get(credentialId);
    return row as { deviceId: string; ownerSub: string; publicKey: string; credentialId: string; signCount: number; label: string } | undefined;
  }

  listRemoteDevices(): Array<{ deviceId: string; ownerSub: string; publicKey: string; label: string; createdAt: string }> {
    return this.db.prepare("SELECT device_id AS deviceId, owner_sub AS ownerSub, device_public_key AS publicKey, label, created_at AS createdAt FROM remote_devices ORDER BY created_at, device_id").all() as Array<{ deviceId: string; ownerSub: string; publicKey: string; label: string; createdAt: string }>;
  }

  saveRemoteDevice(device: { deviceId: string; ownerSub: string; publicKey: string; credentialId: string; signCount?: number; label: string }): void {
    this.db.prepare("INSERT INTO remote_devices (device_id, owner_sub, device_public_key, credential_id, sign_count, label) VALUES (?, ?, ?, ?, ?, ?)")
      .run(device.deviceId, device.ownerSub, device.publicKey, device.credentialId, device.signCount ?? 0, device.label);
  }

  updateRemoteDeviceSignCount(deviceId: string, signCount: number): void {
    if (!Number.isSafeInteger(signCount) || signCount <= 0) return;
    const changed = this.db.prepare("UPDATE remote_devices SET sign_count = ? WHERE device_id = ? AND (sign_count = 0 OR sign_count < ?)").run(signCount, deviceId, signCount).changes;
    if (!changed) throw new Error("WebAuthn signature counter did not advance.");
  }

  revokeRemoteDevice(deviceId: string): boolean {
    return this.db.prepare("DELETE FROM remote_devices WHERE device_id = ?").run(deviceId).changes > 0;
  }

  /** Revokes every paired device after the configured Headscale control server changes. */
  revokeAllRemoteDevices(): number {
    return this.db.prepare("DELETE FROM remote_devices").run().changes;
  }

  remoteAccessEnabled(): boolean { return (this.db.prepare("SELECT setting_value FROM app_settings WHERE setting_key = 'remote_access_enabled'").get() as { setting_value: string } | undefined)?.setting_value === "true"; }
  setRemoteAccessEnabled(enabled: boolean): void {
    this.db.prepare("INSERT INTO app_settings (setting_key, setting_value) VALUES ('remote_access_enabled', ?) ON CONFLICT(setting_key) DO UPDATE SET setting_value = excluded.setting_value").run(String(enabled));
  }

  /** Admits a signed nonce atomically; expired rows are pruned and live rows are never evicted. */
  admitRemoteNonce(nonce: string, expiresAt: number, now: number): "accepted" | "replay" | "full" {
    return this.db.transaction(() => {
      this.db.prepare("DELETE FROM remote_seen_nonces WHERE expires_at <= ?").run(now);
      if ((this.db.prepare("SELECT COUNT(*) AS count FROM remote_seen_nonces WHERE expires_at > ?").get(now) as { count: number }).count >= 10_000) return "full" as const;
      return this.db.prepare("INSERT OR IGNORE INTO remote_seen_nonces (nonce, expires_at) VALUES (?, ?)").run(nonce, expiresAt).changes ? "accepted" as const : "replay" as const;
    })();
  }

  countLiveRemoteNonces(now: number): number {
    return (this.db.prepare("SELECT COUNT(*) AS count FROM remote_seen_nonces WHERE expires_at > ?").get(now) as { count: number }).count;
  }

  listRemoteAudit(): Array<{ pathname: string; detail: string; outcome: string }> {
    return this.db.prepare("SELECT pathname, detail, outcome FROM remote_audit_log ORDER BY id").all() as Array<{ pathname: string; detail: string; outcome: string }>;
  }

  recordRemoteAudit(event: { deviceId?: string; ownerSub?: string; eventType: string; method: string; pathname: string; outcome: string; detail?: string }): void {
    this.db.prepare("INSERT INTO remote_audit_log (device_id, owner_sub, event_type, method, pathname, outcome, detail) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(event.deviceId ?? null, event.ownerSub ?? null, event.eventType, event.method, new URL(event.pathname, "http://localhost").pathname, event.outcome, event.detail ?? "");
  }

  /** Subscribes to committed writes. Notifications include an agent ID when scoped and omit it for global changes. */
  subscribe(listener: (changedAgentId?: string) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  notifyAgentChanged(agentId: string): void { this.publish(agentId); }

  /** Tells subscribers that non-persisted dashboard data (such as seat health) changed. */
  notifyChanged(): void { this.publish(); }

  private publish(changedAgentId?: string): void {
    if (this.notificationDepth) {
      if (changedAgentId === undefined) this.pendingGlobalChange = true;
      else this.pendingChanges.add(changedAgentId);
      return;
    }
    for (const listener of this.listeners) {
      try { listener(changedAgentId); } catch { /* observers cannot invalidate a committed store write */ }
    }
  }

  private batch<T>(work: () => T): T {
    this.notificationDepth++;
    try {
      const result = work();
      this.notificationDepth--;
      if (this.notificationDepth === 0) this.flushNotifications();
      return result;
    } catch (error) {
      this.notificationDepth--;
      if (this.notificationDepth === 0) { this.pendingChanges.clear(); this.pendingGlobalChange = false; }
      throw error;
    }
  }

  private flushNotifications(): void {
    if (this.pendingGlobalChange) this.publish();
    else for (const id of this.pendingChanges) this.publish(id);
    this.pendingChanges.clear();
    this.pendingGlobalChange = false;
  }

  /** Creates a seat with a name unique across the installation. */
  createAgent(agent: AgentCreateInput): AgentRecord {
    const assignedRole = agent.role === "master" ? "nemo-control" : agent.role === "lead" ? "team-lead" : agent.assignedRole ?? "default-worker";
    const model = agent.model ?? null;
    const result = this.db.prepare(`INSERT INTO agents
      (id, name, provider, role, team_id, workspace, status, conversation_id, permission_profile, assigned_role, model, model_override, effort, effort_override)
      VALUES (@id, @name, @provider, @role, @teamId, @workspace, 'idle', @providerConversationId, @permissionProfile, @assignedRole, @model, @modelOverride, @effort, @effortOverride)
      ON CONFLICT(name) DO NOTHING`)
      .run({ ...agent, name: agent.name.trim(), assignedRole, model, modelOverride: agent.modelOverride ? 1 : 0,
        effort: agent.effort ?? null, effortOverride: agent.effortOverride ? 1 : 0 });
    if (result.changes === 0) throw new DuplicateAgentNameError();
    if (agent.providerConversationId) this.recordNativeSession(agent.id, agent.provider, agent.providerConversationId, agent.workspace);
    this.publish(agent.id);
    return this.getAgent(agent.id)!;
  }

  createTeamLead(agent: AgentCreateInput): AgentRecord {
    const teamId = agent.teamId;
    if (agent.role !== "lead" || !teamId) throw new Error("A team lead must be assigned to a team.");
    return this.batch(() => this.db.transaction(() => {
      this.createAgent(agent);
      this.setTeamLead(teamId, agent.id);
      return this.getAgent(agent.id)!;
    })());
  }

  createSpawnedAgent(agent: AgentCreateInput): AgentRecord {
    if (agent.role === "lead") return this.createTeamLead(agent);
    if (agent.role !== "worker") throw new Error("Only team leads and workers can be spawned.");
    return this.createAgent(agent);
  }

  /** Creates an unassigned team and rejects a name already in use. */
  createTeam(id: string, name: string): TeamRecord {
    const trimmedName = name.trim();
    if (!trimmedName) throw new Error("Team name is required.");
    const result = this.db.prepare("INSERT INTO teams (id, name) VALUES (?, ?) ON CONFLICT(name) DO NOTHING").run(id, trimmedName);
    if (result.changes === 0) throw new DuplicateTeamNameError();
    this.publish();
    return { id, name: trimmedName, leadId: null };
  }

  /**
   * Records one completed turn's token counts. A repeated (provider, turn id) pair is ignored, so a replayed
   * completion never counts twice. Returns true only when a new row was written.
   */
  recordUsage(agentId: string, provider: Provider, turnId: string, usage: TokenUsage): boolean {
    const info = this.db.prepare(`INSERT OR IGNORE INTO usage (agent_id, provider, turn_id, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens)
      VALUES (?, ?, ?, ?, ?, ?, ?)`).run(agentId, provider, turnId, usage.input, usage.output, usage.cacheRead, usage.cacheWrite);
    return info.changes > 0;
  }

  /** Sums every stored turn per provider since the data directory was created; a provider with no rows is omitted. */
  getUsageTotals(): Partial<Record<Provider, TokenUsage>> {
    const rows = this.db.prepare(`SELECT provider, SUM(input_tokens) AS input, SUM(output_tokens) AS output,
      SUM(cache_read_tokens) AS cacheRead, SUM(cache_write_tokens) AS cacheWrite FROM usage GROUP BY provider`).all() as
      { provider: Provider; input: number; output: number; cacheRead: number; cacheWrite: number }[];
    const totals: Partial<Record<Provider, TokenUsage>> = {};
    for (const row of rows) if (RUNTIME_PROVIDER_IDS.includes(row.provider)) totals[row.provider] = { input: row.input, output: row.output, cacheRead: row.cacheRead, cacheWrite: row.cacheWrite };
    return totals;
  }

  /** Saves the latest turn-reported plan status for a provider (one row per provider, replaced each time). */
  savePlan(provider: Provider, plan: ProviderPlanStatus): void {
    this.db.prepare(`INSERT INTO provider_plans (provider, plan_json, updated_at) VALUES (?, ?, CURRENT_TIMESTAMP)
      ON CONFLICT(provider) DO UPDATE SET plan_json = excluded.plan_json, updated_at = excluded.updated_at`).run(provider, JSON.stringify(plan));
  }

  /** Reads the saved plans; a row that does not parse as an object with a windows array is skipped. */
  getPlans(): Partial<Record<Provider, ProviderPlanStatus>> {
    const rows = this.db.prepare("SELECT provider, plan_json FROM provider_plans").all() as { provider: Provider; plan_json: string }[];
    const plans: Partial<Record<Provider, ProviderPlanStatus>> = {};
    for (const row of rows) {
      if (!RUNTIME_PROVIDER_IDS.includes(row.provider)) continue;
      try {
        const parsed = JSON.parse(row.plan_json) as ProviderPlanStatus;
        if (parsed && typeof parsed === "object" && Array.isArray(parsed.windows)) plans[row.provider] = parsed;
      } catch { /* a corrupt row reads as no saved plan */ }
    }
    return plans;
  }

  listRoleDefinitions(): RoleDefinition[] {
    return (this.db.prepare("SELECT role_key, name, kind, claude_model, codex_model, claude_effort, codex_effort, provider_models_json, provider_efforts_json, instructions, default_provider, effort_cap, startup_turn FROM role_definitions ORDER BY CASE kind WHEN 'nemo-control' THEN 0 WHEN 'team-lead' THEN 1 WHEN 'default-worker' THEN 2 ELSE 3 END, name").all() as RoleDefinitionRow[]).map(roleFromRow);
  }

  getRoleDefinition(key: string): RoleDefinition | undefined {
    const row = this.db.prepare("SELECT role_key, name, kind, claude_model, codex_model, claude_effort, codex_effort, provider_models_json, provider_efforts_json, instructions, default_provider, effort_cap, startup_turn FROM role_definitions WHERE role_key = ?").get(key) as RoleDefinitionRow | undefined;
    return row ? roleFromRow(row) : undefined;
  }

  getProjectRoot(): string | undefined {
    return (this.db.prepare("SELECT setting_value FROM app_settings WHERE setting_key = 'project_root'").get() as { setting_value: string } | undefined)?.setting_value;
  }

  /** Returns the installation-wide maximum for agent-selected effort, or null when uncapped (the default). */
  getGlobalEffortCap(): string | null {
    const value = (this.db.prepare("SELECT setting_value FROM app_settings WHERE setting_key = 'effort_cap'").get() as { setting_value: string } | undefined)?.setting_value;
    return value && (EFFORT_LEVELS as readonly string[]).includes(value) ? value : null;
  }

  /** Stores the installation-wide effort cap; null removes it. */
  setGlobalEffortCap(value: string | null): void {
    if (value !== null && !(EFFORT_LEVELS as readonly string[]).includes(value)) throw new Error("Effort cap must be a supported level or null.");
    this.db.prepare("INSERT INTO app_settings (setting_key, setting_value) VALUES ('effort_cap', ?) ON CONFLICT(setting_key) DO UPDATE SET setting_value = excluded.setting_value").run(value ?? "");
    this.publish();
  }

  getStartFailureCounts(): Record<string, number> {
    const value = (this.db.prepare("SELECT setting_value FROM app_settings WHERE setting_key = 'start_failure_counts'").get() as { setting_value: string } | undefined)?.setting_value;
    if (!value) return {};
    try {
      const parsed: unknown = JSON.parse(value);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
      return Object.fromEntries(Object.entries(parsed).filter((entry): entry is [string, number] =>
        typeof entry[0] === "string" && Number.isInteger(entry[1]) && Number(entry[1]) > 0));
    } catch { return {}; }
  }

  /** Returns the persisted provider usage-limit holds exactly as stored, expired ones included; malformed storage reads as none. */
  getProviderHolds(): ProviderHoldMap {
    const value = (this.db.prepare("SELECT setting_value FROM app_settings WHERE setting_key = 'provider_usage_holds'").get() as { setting_value: string } | undefined)?.setting_value;
    if (!value) return {};
    try {
      const parsed: unknown = JSON.parse(value);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
      return Object.fromEntries(Object.entries(parsed).filter(([provider, item]) => RUNTIME_PROVIDER_IDS.includes(provider as Provider) && item && typeof item === "object"
        && typeof (item as ProviderHold).since === "string" && typeof (item as ProviderHold).reason === "string" && Number.isFinite(Date.parse((item as ProviderHold).expiresAt))));
    } catch { return {}; }
  }

  /** Replaces the persisted usage-limit holds and notifies dashboard subscribers. */
  saveProviderHolds(value: ProviderHoldMap): void {
    this.db.prepare("INSERT INTO app_settings (setting_key, setting_value) VALUES ('provider_usage_holds', ?) ON CONFLICT(setting_key) DO UPDATE SET setting_value = excluded.setting_value")
      .run(JSON.stringify(value));
    this.publish();
  }

  setStartFailureCounts(counts: Record<string, number>): void {
    const currentAgentIds = new Set(this.listAgents().map(agent => agent.id));
    const activeCounts = Object.fromEntries(Object.entries(counts).filter(([agentId, count]) => currentAgentIds.has(agentId) && count > 0));
    this.db.prepare("INSERT INTO app_settings (setting_key, setting_value) VALUES ('start_failure_counts', ?) ON CONFLICT(setting_key) DO UPDATE SET setting_value = excluded.setting_value")
      .run(JSON.stringify(activeCounts));
  }

  /** Returns the saved dashboard accent, or null when none was chosen (the page then shows the default tone). */
  getAccent(): Accent | null {
    const value = (this.db.prepare("SELECT setting_value FROM app_settings WHERE setting_key = 'accent'").get() as { setting_value: string } | undefined)?.setting_value;
    return isAccent(value) ? value : null;
  }

  /** Saves the dashboard accent for every window and browser profile; throws for a tone that is not offered. */
  setAccent(value: Accent): void {
    if (!isAccent(value)) throw new Error("Accent is not supported.");
    this.db.prepare("INSERT INTO app_settings (setting_key, setting_value) VALUES ('accent', ?) ON CONFLICT(setting_key) DO UPDATE SET setting_value = excluded.setting_value").run(value);
    this.publish();
  }

  setProjectRoot(workspace: string): void {
    const root = workspace.trim();
    if (!root) throw new Error("Project root is required.");
    this.db.prepare("INSERT INTO app_settings (setting_key, setting_value) VALUES ('project_root', ?) ON CONFLICT(setting_key) DO UPDATE SET setting_value = excluded.setting_value").run(root);
    this.publish();
  }

  saveCustomRole(role: Pick<RoleDefinition, "key" | "name" | "claudeModel" | "codexModel" | "instructions"> & Partial<Pick<RoleDefinition, "claudeEffort" | "codexEffort" | "providerModels" | "providerEfforts" | "effortCap">>,
    effortResets: ReadonlyMap<string, string | null> = new Map()): RoleDefinition {
    const saved = this.batch(() => this.db.transaction(() => {
    const current = this.getRoleDefinition(role.key);
    this.db.prepare(`INSERT INTO role_definitions (role_key, name, kind, claude_model, codex_model, claude_effort, codex_effort, provider_models_json, provider_efforts_json, instructions, built_in, effort_cap)
      VALUES (@key, @name, 'custom-worker', @claudeModel, @codexModel, @claudeEffort, @codexEffort, @providerModelsJson, @providerEffortsJson, @instructions, 0, @effortCap)
      ON CONFLICT(role_key) DO UPDATE SET name = excluded.name, claude_model = excluded.claude_model,
        codex_model = excluded.codex_model, claude_effort = excluded.claude_effort, codex_effort = excluded.codex_effort, provider_models_json = excluded.provider_models_json, provider_efforts_json = excluded.provider_efforts_json,
        instructions = excluded.instructions, effort_cap = excluded.effort_cap WHERE role_definitions.built_in = 0`).run({ ...role, claudeEffort: role.claudeEffort ?? "", codexEffort: role.codexEffort ?? "", effortCap: role.effortCap ?? "",
      providerModelsJson: JSON.stringify({ ...role.providerModels, claude: role.claudeModel, codex: role.codexModel }),
      providerEffortsJson: JSON.stringify({ ...role.providerEfforts, claude: role.claudeEffort ?? "", codex: role.codexEffort ?? "" }) });
    const saved = this.getRoleDefinition(role.key);
    if (!saved || saved.kind !== "custom-worker") throw new Error("Role key is reserved for a built-in role.");
    if (current) this.propagateRoleModels(saved, effortResets);
    return saved;
    })());
    this.publish();
    return saved;
  }

  deleteCustomRole(key: string): void {
    const role = this.getRoleDefinition(key);
    if (!role || role.kind !== "custom-worker") throw new Error("Custom worker role was not found.");
    if ((this.db.prepare("SELECT COUNT(*) AS count FROM agents WHERE assigned_role = ?").get(key) as { count: number }).count > 0) {
      throw new Error("This role is assigned to agents. Reassign them before removing it.");
    }
    this.db.prepare("DELETE FROM role_definitions WHERE role_key = ? AND built_in = 0").run(key);
    this.publish();
  }

  updateBuiltinRole(role: Pick<RoleDefinition, "key" | "claudeModel" | "codexModel" | "instructions" | "defaultProvider"> & Partial<Pick<RoleDefinition, "claudeEffort" | "codexEffort" | "providerModels" | "providerEfforts" | "effortCap">>,
    effortResets: ReadonlyMap<string, string | null> = new Map()): RoleDefinition {
    const saved = this.batch(() => this.db.transaction(() => {
      const result = this.db.prepare(`UPDATE role_definitions SET claude_model = @claudeModel, codex_model = @codexModel, claude_effort = @claudeEffort, codex_effort = @codexEffort, provider_models_json = @providerModelsJson, provider_efforts_json = @providerEffortsJson, instructions = @instructions, effort_cap = @effortCap, default_provider = CASE COALESCE(@defaultProvider, default_provider)
          WHEN 'claude' THEN CASE WHEN @claudeModel <> '' THEN 'claude' END
          WHEN 'codex' THEN CASE WHEN @codexModel <> '' THEN 'codex' END
          WHEN 'antigravity' THEN CASE WHEN json_extract(@providerModelsJson, '$.antigravity') <> '' THEN 'antigravity' END END WHERE role_key = @key AND built_in = 1`)
        .run({ ...role, claudeEffort: role.claudeEffort ?? "", codexEffort: role.codexEffort ?? "",
          providerModelsJson: JSON.stringify({ ...role.providerModels, claude: role.claudeModel, codex: role.codexModel }),
          providerEffortsJson: JSON.stringify({ ...role.providerEfforts, claude: role.claudeEffort ?? "", codex: role.codexEffort ?? "" }), defaultProvider: role.defaultProvider ?? null, effortCap: role.effortCap ?? "" });
      if (result.changes !== 1) throw new Error("Built-in role was not found.");
      const saved = this.getRoleDefinition(role.key)!;
      this.propagateRoleModels(saved, effortResets);
      return saved;
    })());
    this.publish();
    return saved;
  }

  private propagateRoleModels(role: RoleDefinition, effortResets: ReadonlyMap<string, string | null> = new Map()): void {
    for (const provider of RUNTIME_PROVIDER_IDS) {
      const model = modelForRole(provider, role) ?? "";
      // A level chosen under the previous model may not exist on the new one, so Auto seats start over at the model default.
      this.db.prepare("UPDATE agents SET auto_effort = NULL WHERE assigned_role = ? AND provider = ? AND model_override = 0 AND model IS NOT ?")
        .run(role.key, provider, model.trim() || null);
      this.db.prepare("UPDATE agents SET model = ? WHERE assigned_role = ? AND provider = ? AND model_override = 0")
        .run(model.trim() || null, role.key, provider);
      // Seats inheriting the role keep the level they chose only while the role stays on Auto.
      this.db.prepare("UPDATE agents SET effort = @effort, auto_effort = CASE WHEN @effort = 'auto' THEN auto_effort ELSE NULL END WHERE assigned_role = @role AND provider = @provider AND effort_override = 0")
        .run({ effort: effortForRole(provider, role), role: role.key, provider });
    }
    const resetAgentEffort = this.db.prepare(`UPDATE agents SET effort = ?, effort_override = 0, auto_effort = NULL, effort_agent_selected = 0
      WHERE id = ? AND assigned_role = ? AND model_override = 0 AND effort_override = 1`);
    for (const [agentId, effort] of effortResets) resetAgentEffort.run(effort, agentId, role.key);
  }

  setTeamLead(teamId: string, agentId: string): void {
    const agent = this.getAgent(agentId);
    if (!agent || agent.role !== "lead" || agent.teamId !== teamId) throw new Error("Team lead must be a lead agent assigned to this team.");
    const result = this.db.prepare("UPDATE teams SET lead_id = ? WHERE id = ? AND lead_id IS NULL").run(agentId, teamId);
    if (result.changes !== 1) throw new Error("Team was not found or already has a lead.");
    this.publish(agentId);
  }

  setTeamLeadRole(teamId: string, agentId: string): TeamRecord & { memberIds: string[] } {
    const updated = this.batch(() => this.db.transaction(() => {
      const team = this.getTeam(teamId);
      if (!team) throw new Error("Team was not found.");
      const nextLead = this.getAgent(agentId);
      if (!nextLead || nextLead.teamId !== teamId || nextLead.role === "master") throw new Error("Team lead must be a non-master agent assigned to this team.");
      const master = this.getMaster();
      if (!master) throw new Error("Nemo master agent is unavailable.");
      if (team.leadId && team.leadId !== agentId) {
        this.db.prepare("UPDATE agents SET role = 'worker', assigned_role = 'default-worker' WHERE id = ?").run(team.leadId);
      }
      this.db.prepare("UPDATE agents SET role = 'lead', assigned_role = 'team-lead' WHERE id = ?").run(agentId);
      this.db.prepare("UPDATE teams SET lead_id = ? WHERE id = ?").run(agentId, teamId);
      return this.getTeamWithMembers(teamId)!;
    })());
    this.publish();
    return updated;
  }

  getMaster(): AgentRecord | undefined { return this.listAgents().find(agent => agent.role === "master"); }

  getTeam(teamId: string): TeamRecord | undefined {
    const row = this.db.prepare("SELECT id, name, lead_id FROM teams WHERE id = ?").get(teamId) as { id: string; name: string; lead_id: string | null } | undefined;
    return row ? { id: row.id, name: row.name, leadId: row.lead_id } : undefined;
  }

  listTeams(): TeamRecord[] {
    return (this.db.prepare("SELECT id, name, lead_id FROM teams ORDER BY created_at, name").all() as Array<{ id: string; name: string; lead_id: string | null }>).map(row => ({ id: row.id, name: row.name, leadId: row.lead_id }));
  }

  getTeamWithMembers(teamId: string): (TeamRecord & { memberIds: string[] }) | undefined {
    const team = this.getTeam(teamId);
    if (!team) return undefined;
    const memberIds = (this.db.prepare("SELECT id FROM agents WHERE team_id = ? ORDER BY created_at, name").all(teamId) as Array<{ id: string }>).map(row => row.id);
    return { ...team, memberIds };
  }

  listTeamsWithMembers(): Array<TeamRecord & { memberIds: string[] }> {
    const teams = this.listTeams();
    const members = new Map(teams.map(team => [team.id, [] as string[]]));
    const rows = this.db.prepare("SELECT id, team_id FROM agents WHERE team_id IS NOT NULL ORDER BY created_at, name")
      .all() as Array<{ id: string; team_id: string }>;
    for (const row of rows) members.get(row.team_id)?.push(row.id);
    return teams.map(team => ({ ...team, memberIds: members.get(team.id)! }));
  }

  getSupervisionEpisode(monitorKey: string, scopeId: string): SupervisionEpisode | undefined {
    const row = this.db.prepare(`SELECT monitor_key, scope_id, active, fingerprint, last_notified_fingerprint, last_notified_at,
      notice_count, active_since, revision FROM supervision_episodes WHERE monitor_key = ? AND scope_id = ?`)
      .get(monitorKey, scopeId) as { monitor_key: string; scope_id: string; active: number; fingerprint: string;
        last_notified_fingerprint: string | null; last_notified_at: number | null; notice_count: number; active_since: number | null; revision: number } | undefined;
    return row ? { monitorKey: row.monitor_key, scopeId: row.scope_id, active: row.active === 1, fingerprint: row.fingerprint,
      lastNotifiedFingerprint: row.last_notified_fingerprint, lastNotifiedAt: row.last_notified_at, noticeCount: row.notice_count,
      activeSince: row.active_since, revision: row.revision } : undefined;
  }

  saveSupervisionEpisode(episode: SupervisionEpisode): SupervisionEpisode {
    this.db.prepare(`INSERT INTO supervision_episodes
      (monitor_key, scope_id, active, fingerprint, last_notified_fingerprint, last_notified_at, notice_count, active_since)
      VALUES (@monitorKey, @scopeId, @active, @fingerprint, @lastNotifiedFingerprint, @lastNotifiedAt, @noticeCount, @activeSince)
      ON CONFLICT(monitor_key, scope_id) DO UPDATE SET active = excluded.active, fingerprint = excluded.fingerprint,
        last_notified_fingerprint = excluded.last_notified_fingerprint, last_notified_at = excluded.last_notified_at,
        notice_count = excluded.notice_count, active_since = excluded.active_since,
        revision = supervision_episodes.revision + 1`)
      .run({ ...episode, active: Number(episode.active) });
    return this.getSupervisionEpisode(episode.monitorKey, episode.scopeId)!;
  }

  /**
   * Reserves a send_message client key for one sender before delivery. Returns "new" when this call owns the delivery,
   * or the earlier delivery's state; throws when the key was already used for another recipient. Keys older than
   * MESSAGE_KEY_TTL_MS are purged first, so an expired key is "new" again.
   */
  reserveMessageKey(senderId: string, clientKey: string, recipientId: string, now: number): { state: "new" } | { state: "pending" } | { state: "uncertain" } | { state: "delivered"; result: unknown } {
    this.db.prepare("DELETE FROM message_keys WHERE created_at < ?").run(now - MESSAGE_KEY_TTL_MS);
    const existing = this.db.prepare("SELECT recipient_id, status, result_json FROM message_keys WHERE sender_id = ? AND client_key = ?")
      .get(senderId, clientKey) as { recipient_id: string; status: "pending" | "delivered" | "uncertain"; result_json: string | null } | undefined;
    if (!existing) {
      this.db.prepare("INSERT INTO message_keys (sender_id, client_key, recipient_id, status, created_at) VALUES (?, ?, ?, 'pending', ?)").run(senderId, clientKey, recipientId, now);
      return { state: "new" };
    }
    if (existing.recipient_id !== recipientId) throw new Error("clientKey was already used for a different recipient; use a new key.");
    if (existing.status === "delivered") return { state: "delivered", result: existing.result_json ? JSON.parse(existing.result_json) as unknown : null };
    return { state: existing.status };
  }

  /** Marks a reserved key whose delivery may have been accepted, so retries report the outcome as unknown instead of redelivering. */
  markMessageKeyUncertain(senderId: string, clientKey: string): void {
    this.db.prepare("UPDATE message_keys SET status = 'uncertain' WHERE sender_id = ? AND client_key = ? AND status = 'pending'").run(senderId, clientKey);
  }

  /** After a crash or restart no delivery is in flight, so any still-pending key may or may not have been delivered. */
  markPendingMessageKeysUncertain(): number {
    return this.db.prepare("UPDATE message_keys SET status = 'uncertain' WHERE status = 'pending'").run().changes;
  }

  /** Records the delivered result for a reserved client key. */
  completeMessageKey(senderId: string, clientKey: string, result: unknown): void {
    this.db.prepare("UPDATE message_keys SET status = 'delivered', result_json = ? WHERE sender_id = ? AND client_key = ?").run(JSON.stringify(result), senderId, clientKey);
  }

  /** Drops a reservation after a definite failure so a retry with the same key can deliver. */
  releaseMessageKey(senderId: string, clientKey: string): void {
    this.db.prepare("DELETE FROM message_keys WHERE sender_id = ? AND client_key = ? AND status = 'pending'").run(senderId, clientKey);
  }

  createScheduledPrompt(prompt: Pick<ScheduledPromptRecord, "id" | "targetAgentId" | "createdByAgentId" | "prompt" | "scheduleKind" | "intervalMs" | "nextRunAt"> & { createdAt?: number }): ScheduledPromptRecord {
    this.db.prepare(`INSERT INTO scheduled_prompts
      (id, target_agent_id, created_by_agent_id, prompt, schedule_kind, interval_ms, next_run_at, enabled, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?)`)
      .run(prompt.id, prompt.targetAgentId, prompt.createdByAgentId, prompt.prompt, prompt.scheduleKind, prompt.intervalMs,
        prompt.nextRunAt, prompt.createdAt ?? Date.now());
    return this.getScheduledPrompt(prompt.id)!;
  }

  listScheduledPrompts(createdByAgentId: string): ScheduledPromptRecord[] {
    return (this.db.prepare(`SELECT * FROM scheduled_prompts WHERE created_by_agent_id = ? ORDER BY created_at, id`)
      .all(createdByAgentId) as ScheduledPromptRow[]).map(scheduledPromptFromRow);
  }

  getDueScheduledPrompts(now: number, limit = 100): ScheduledPromptRecord[] {
    return (this.db.prepare(`SELECT * FROM scheduled_prompts WHERE enabled = 1 AND next_run_at <= ? ORDER BY next_run_at, id LIMIT ?`)
      .all(now, Math.max(1, Math.min(100, Math.floor(limit)))) as ScheduledPromptRow[]).map(scheduledPromptFromRow);
  }

  claimScheduledPrompt(id: string, now: number): boolean {
    return this.db.prepare(`UPDATE scheduled_prompts SET enabled = CASE schedule_kind WHEN 'once' THEN 0 ELSE 1 END,
      next_run_at = CASE WHEN schedule_kind = 'interval' THEN ? + interval_ms ELSE next_run_at END, last_run_at = ?
      WHERE id = ? AND enabled = 1 AND next_run_at <= ?`)
      .run(now, now, id, now).changes === 1;
  }

  completeScheduledPrompt(id: string): void {
    this.db.prepare("UPDATE scheduled_prompts SET last_error = NULL, consecutive_failures = 0 WHERE id = ?").run(id);
  }

  failScheduledPrompt(id: string, error: string, now: number, definite: boolean, retryDelayMs: number, failureLimit: number): ScheduledPromptRecord | undefined {
    const prompt = this.getScheduledPrompt(id);
    if (!prompt) return undefined;
    const failures = definite ? prompt.consecutiveFailures + 1 : 0;
    const disabled = definite && failures >= failureLimit;
    const retryOneShot = definite && !disabled && !prompt.cancelled && prompt.scheduleKind === "once";
    this.db.prepare(`UPDATE scheduled_prompts SET last_error = ?, consecutive_failures = ?,
      enabled = CASE WHEN cancelled = 1 THEN 0 WHEN ? THEN 0 WHEN ? THEN 1 ELSE enabled END,
      next_run_at = CASE WHEN ? THEN ? ELSE next_run_at END
      WHERE id = ?`)
      .run(error, failures, Number(disabled), Number(retryOneShot), Number(retryOneShot), now + retryDelayMs, id);
    return this.getScheduledPrompt(id);
  }

  /** Counts a creator's enabled scheduled prompts, which the per-creator cap limits. */
  countEnabledScheduledPrompts(createdByAgentId: string): number {
    return (this.db.prepare("SELECT COUNT(*) AS count FROM scheduled_prompts WHERE created_by_agent_id = ? AND enabled = 1").get(createdByAgentId) as { count: number }).count;
  }

  /** Re-arms an interval prompt one full interval after `now` without recording a run or a failure, so skipped ticks never accumulate. */
  deferScheduledPrompt(id: string, now: number): void {
    this.db.prepare("UPDATE scheduled_prompts SET next_run_at = ? + interval_ms WHERE id = ? AND enabled = 1 AND schedule_kind = 'interval'").run(now, id);
  }

  /** Disables every enabled prompt an agent created or that targets it, recording why. Returns how many were disabled. */
  cancelScheduledPromptsForAgent(agentId: string, reason: string): number {
    return this.db.prepare("UPDATE scheduled_prompts SET enabled = 0, cancelled = 1, disabled_reason = ? WHERE enabled = 1 AND (created_by_agent_id = ? OR target_agent_id = ?)")
      .run(reason, agentId, agentId).changes;
  }

  /** Records a task whose result is expected; a repeated message id keeps the first record. */
  createAssignment(assignment: Pick<AssignmentRecord, "messageId" | "workerId" | "assignerId" | "task"> & { id?: string; now?: number }): void {
    const now = assignment.now ?? Date.now();
    this.db.prepare(`INSERT OR IGNORE INTO assignments (id, message_id, worker_id, assigner_id, task, created_at, last_event_at) VALUES (?, ?, ?, ?, ?, ?, ?)`)
      .run(assignment.id ?? randomUUID(), assignment.messageId, assignment.workerId, assignment.assignerId, assignment.task, now, now);
  }

  /** Lists assignments that can still produce reminders or notices: open, turn_done and failed. Pass a worker to limit them to that seat. */
  listLiveAssignments(workerId?: string): AssignmentRecord[] {
    const rows = this.db.prepare(`SELECT * FROM assignments WHERE status IN ('open', 'turn_done', 'failed') ${workerId ? "AND worker_id = ?" : ""} ORDER BY created_at, id`)
      .all(...(workerId ? [workerId] : [])) as AssignmentRow[];
    return rows.map(assignmentFromRow);
  }

  /** Lists every assignment for a worker, including finished ones. */
  listAssignmentsForWorker(workerId: string): AssignmentRecord[] {
    return (this.db.prepare("SELECT * FROM assignments WHERE worker_id = ? ORDER BY created_at, id").all(workerId) as AssignmentRow[]).map(assignmentFromRow);
  }

  /** Marks open assignments whose delivery a finished turn consumed as turn_done. */
  markAssignmentsTurnDone(workerId: string, messageIds: readonly string[], now = Date.now()): void {
    const update = this.db.prepare("UPDATE assignments SET status = 'turn_done', last_event_at = ? WHERE worker_id = ? AND message_id = ? AND status = 'open'");
    for (const messageId of messageIds) update.run(now, workerId, messageId);
  }

  /** Counts one more reminder sent for the assignment and keeps it waiting for a result. */
  recordAssignmentReminder(id: string, now = Date.now()): void {
    this.db.prepare("UPDATE assignments SET status = 'turn_done', reminder_count = reminder_count + 1, last_event_at = ? WHERE id = ? AND status IN ('open', 'turn_done', 'failed')").run(now, id);
  }

  /** Sets a final or terminal status. Returns false when the assignment already left the live statuses. */
  setAssignmentStatus(id: string, status: AssignmentStatus, now = Date.now()): boolean {
    return this.db.prepare("UPDATE assignments SET status = ?, last_event_at = ? WHERE id = ? AND status IN ('open', 'turn_done', 'failed')").run(status, now, id).changes > 0;
  }

  /** Marks a live assignment failed with the turn's diagnostic. Returns true only when this diagnostic is new for the assignment, so the assigner is told once. */
  recordAssignmentFailure(id: string, diagnostic: string, now = Date.now()): boolean {
    const row = this.db.prepare("SELECT status, last_failure FROM assignments WHERE id = ?").get(id) as { status: AssignmentStatus; last_failure: string | null } | undefined;
    if (!row || !["open", "turn_done", "failed"].includes(row.status)) return false;
    const fresh = row.last_failure !== diagnostic;
    this.db.prepare("UPDATE assignments SET status = 'failed', last_failure = ?, last_event_at = ? WHERE id = ?").run(diagnostic, now, id);
    return fresh;
  }

  /** Marks the worker's live assignments from one assigner as reported. */
  markAssignmentsReported(workerId: string, assignerId: string, now = Date.now()): void {
    this.db.prepare("UPDATE assignments SET status = 'reported', last_event_at = ? WHERE worker_id = ? AND assigner_id = ? AND status IN ('open', 'turn_done', 'failed')").run(now, workerId, assignerId);
  }

  /**
   * Undoes a claim whose delivery was refused because the target's provider is held, without counting a run or a failure.
   * A one-shot becomes due again; an interval prompt keeps the next run claim already set one interval ahead. A cancelled prompt stays disabled.
   */
  deferClaimedScheduledPrompt(id: string, previousLastRunAt: number | null): void {
    this.db.prepare("UPDATE scheduled_prompts SET last_run_at = ?, enabled = CASE WHEN cancelled = 1 THEN 0 ELSE 1 END WHERE id = ?").run(previousLastRunAt, id);
  }

  cancelScheduledPrompt(createdByAgentId: string, id: string): ScheduledPromptRecord | undefined {
    this.db.prepare("UPDATE scheduled_prompts SET enabled = 0, cancelled = 1 WHERE id = ? AND created_by_agent_id = ?").run(id, createdByAgentId);
    const row = this.db.prepare("SELECT * FROM scheduled_prompts WHERE id = ? AND created_by_agent_id = ?")
      .get(id, createdByAgentId) as ScheduledPromptRow | undefined;
    return row ? scheduledPromptFromRow(row) : undefined;
  }

  private getScheduledPrompt(id: string): ScheduledPromptRecord | undefined {
    const row = this.db.prepare("SELECT * FROM scheduled_prompts WHERE id = ?").get(id) as ScheduledPromptRow | undefined;
    return row ? scheduledPromptFromRow(row) : undefined;
  }

  listVisibleAgents(agentId: string): AgentRecord[] {
    const agents = this.listAgents();
    const caller = agents.find(agent => agent.id === agentId);
    if (!caller) throw new Error("Nemo agent identity is unavailable.");
    if (caller.role === "master") return agents;
    const ids = new Set<string>([caller.id]);
    if (caller.teamId) {
      for (const agent of agents) if (agent.teamId === caller.teamId) ids.add(agent.id);
    }
    if (caller.parentId) ids.add(caller.parentId);
    return agents.filter(agent => ids.has(agent.id));
  }

  recordNativeMessageLocator(locator: Pick<NativeMessageLocator, "messageId" | "senderId" | "recipientId" | "sessionId" | "createdAt">): NativeMessageLocator {
    this.db.prepare(`INSERT OR IGNORE INTO native_message_index (message_id, sender_id, recipient_id, session_id, created_at)
      VALUES (?, ?, ?, ?, ?)`).run(locator.messageId, locator.senderId, locator.recipientId, locator.sessionId, locator.createdAt);
    const row = this.db.prepare("SELECT id, message_id, sender_id, recipient_id, session_id, created_at, history_scan_cursor, history_record_cursor, history_located FROM native_message_index WHERE message_id = ?")
      .get(locator.messageId) as NativeMessageLocatorRow;
    this.publish(locator.senderId);
    this.publish(locator.recipientId);
    return nativeMessageLocatorFromRow(row);
  }

  updateNativeMessageScanCursor(id: number, cursor: string | null): void {
    this.db.prepare("UPDATE native_message_index SET history_scan_cursor = ?, history_record_cursor = NULL, history_located = 0 WHERE id = ?")
      .run(cursor, id);
  }

  markNativeMessageLocated(id: number, cursor: string | null): void {
    this.db.prepare("UPDATE native_message_index SET history_scan_cursor = NULL, history_record_cursor = ?, history_located = 1 WHERE id = ?")
      .run(cursor, id);
  }

  resetNativeMessageHistoryLocator(id: number): void {
    this.db.prepare("UPDATE native_message_index SET history_scan_cursor = NULL, history_record_cursor = NULL, history_located = 0 WHERE id = ?")
      .run(id);
  }

  private recordNativeSession(agentId: string, provider: Provider, sessionId: string, workspace: string): void {
    this.db.prepare("INSERT OR IGNORE INTO native_agent_sessions (agent_id, provider, session_id, workspace) VALUES (?, ?, ?, ?)")
      .run(agentId, provider, sessionId, workspace);
  }

  nativeSessionsFor(agentId: string): NativeSessionReference[] {
    // Insertion order is the stable cross-provider history order, independent of provider timestamps.
    return (this.db.prepare("SELECT id, agent_id, provider, session_id, workspace, created_at FROM native_agent_sessions WHERE agent_id = ? ORDER BY id")
      .all(agentId) as NativeSessionReferenceRow[]).map(row => ({ id: row.id, agentId: row.agent_id, provider: row.provider,
        sessionId: row.session_id, workspace: row.workspace, createdAt: row.created_at }));
  }

  recordCodexHistoryReset(agentId: string, previousSessionId: string, sessionId: string, text: string, createdAt: string): boolean {
    const recorded = this.db.transaction(() => {
      const agent = this.getAgent(agentId);
      if (!agent || agent.provider !== "codex"
        || (agent.providerConversationId !== previousSessionId && agent.providerConversationId !== sessionId)) return false;
      this.db.prepare("DELETE FROM native_agent_sessions WHERE agent_id = ? AND session_id = ? AND session_id <> ?")
        .run(agentId, previousSessionId, sessionId);
      this.recordNativeSession(agentId, agent.provider, sessionId, agent.workspace);
      this.db.prepare("UPDATE agents SET conversation_id = ? WHERE id = ?").run(sessionId, agentId);
      this.db.prepare(`INSERT OR IGNORE INTO conversation_notices (agent_id, session_id, text, created_at)
        VALUES (?, ?, ?, ?)`).run(agentId, sessionId, text, createdAt);
      return true;
    })();
    if (!recorded) return false;
    this.publish(agentId);
    return true;
  }

  conversationNoticesFor(agentId: string): ConversationNotice[] {
    return (this.db.prepare("SELECT agent_id, session_id, text, created_at FROM conversation_notices WHERE agent_id = ? ORDER BY id")
      .all(agentId) as ConversationNoticeRow[]).map(row => ({ agentId: row.agent_id, sessionId: row.session_id,
        text: row.text, createdAt: row.created_at }));
  }

  nativeMessageLocatorsPageFor(agentId: string, afterId = 0): { messages: NativeMessageLocator[]; nextCursor: number | null } {
    const peers = this.nativeMessagePeerIds(agentId);
    if (!peers.length) return { messages: [], nextCursor: null };
    const placeholders = peers.map(() => "?").join(",");
    const rows = this.db.prepare(`SELECT id, message_id, sender_id, recipient_id, session_id, created_at, history_scan_cursor, history_record_cursor, history_located FROM native_message_index
      WHERE id > ? AND ((sender_id = ? AND recipient_id IN (${placeholders})) OR (recipient_id = ? AND sender_id IN (${placeholders})))
      ORDER BY id LIMIT ?`).all(afterId, agentId, ...peers, agentId, ...peers, MESSAGE_PAGE_SIZE + 1) as NativeMessageLocatorRow[];
    const hasMore = rows.length > MESSAGE_PAGE_SIZE;
    const messages = rows.slice(0, MESSAGE_PAGE_SIZE).map(nativeMessageLocatorFromRow);
    return { messages, nextCursor: hasMore ? messages.at(-1)!.id : null };
  }

  nativeOutgoingLocatorsPageFor(agentId: string, beforeId: number | null = null, pageSize = MESSAGE_PAGE_SIZE): {
    messages: NativeMessageLocator[]; hasMore: boolean;
  } {
    const limit = Math.max(1, Math.min(MESSAGE_PAGE_SIZE, Math.floor(pageSize)));
    const peers = this.nativeMessagePeerIds(agentId);
    if (!peers.length) return { messages: [], hasMore: false };
    const placeholders = peers.map(() => "?").join(",");
    const maxRow = beforeId === null ? this.db.prepare(`SELECT MAX(id) AS id FROM native_message_index WHERE sender_id = ? AND recipient_id IN (${placeholders})`)
      .get(agentId, ...peers) as { id: number | null } : null;
    const endId = beforeId ?? maxRow?.id ?? 0;
    const rows = this.db.prepare(`SELECT id, message_id, sender_id, recipient_id, session_id, created_at, history_scan_cursor, history_record_cursor, history_located FROM native_message_index
      WHERE sender_id = ? AND recipient_id IN (${placeholders}) AND id <= ? ORDER BY id DESC LIMIT ?`)
      .all(agentId, ...peers, endId, limit + 1) as NativeMessageLocatorRow[];
    const hasMore = rows.length > limit;
    const messages = rows.slice(0, limit).map(nativeMessageLocatorFromRow);
    return { messages, hasMore };
  }

  private nativeMessagePeerIds(agentId: string): string[] {
    const caller = this.getAgent(agentId);
    if (!caller) throw new Error("Nemo agent identity is unavailable.");
    return caller.role === "master"
      ? (this.db.prepare(`SELECT id FROM agents WHERE role = 'lead' AND ? = (${masterAgentIdQuery})`).all(agentId) as Array<{ id: string }>).map(row => row.id)
      : (this.db.prepare("SELECT id FROM agents WHERE id != ? AND ((? IS NOT NULL AND id = ?) OR (? IS NOT NULL AND team_id = ?))")
        .all(agentId, caller.parentId, caller.parentId, caller.teamId, caller.teamId) as Array<{ id: string }>).map(row => row.id);
  }

  getAgent(id: string): AgentRecord | undefined {
    const row = this.db.prepare(`${agentSelect} WHERE agents.id = ?`).get(id) as AgentRow | undefined;
    return row ? fromRow(row) : undefined;
  }

  listAgents(): AgentRecord[] {
    return (this.db.prepare(`${agentSelect} ORDER BY created_at, name, id`).all() as AgentRow[]).map(fromRow);
  }

  updateAgent(id: string, update: Partial<Pick<AgentRecord, "status" | "providerConversationId" | "permissionProfile" | "finishedReason" | "reportedModel">>): void {
    if (update.providerConversationId) {
      const current = this.getAgent(id);
      if (current && current.providerConversationId !== update.providerConversationId) {
        this.recordNativeSession(id, current.provider, update.providerConversationId, current.workspace);
      }
    }
    const columns: Record<string, unknown> = {
      status: update.status,
      conversation_id: update.providerConversationId,
      permission_profile: update.permissionProfile,
      finished_reason: update.finishedReason,
      reported_model: update.reportedModel,
    };
    const entries = Object.entries(columns).filter(([, value]) => value !== undefined);
    if (entries.length === 0) return;
    const assignment = entries.map(([column]) => `${column} = @${column}`).join(", ");
    this.db.prepare(`UPDATE agents SET ${assignment} WHERE id = @id`).run(Object.fromEntries([...entries, ["id", id]]));
    this.publish(id);
  }

  updateAgentWorkspace(id: string, workspace: string): AgentRecord {
    const saved = this.db.transaction(() => {
      const current = this.getAgent(id);
      if (!current) throw new Error("Nemo agent was not found.");
      if (current.providerConversationId) this.recordNativeSession(id, current.provider, current.providerConversationId, current.workspace);
      this.db.prepare("UPDATE agents SET workspace = ?, conversation_id = NULL, reported_model = NULL WHERE id = ?")
        .run(workspace, id);
      return this.getAgent(id)!;
    })();
    this.publish(id);
    return saved;
  }

  /**
   * Moves a seat to another provider session and resets reported model state. Effort is cleared (the role's effort for the new
   * provider applies) unless `effortState` supplies the saved effort, whether it is a user override, and the level an Auto seat runs at.
   */
  switchAgentRuntime(id: string, provider: Provider, model: string | null, providerConversationId: string | null = null, modelOverride?: boolean,
    effortState?: { effort: string | null; effortOverride: boolean; autoEffort?: string | null; effortAgentSelected?: boolean }): AgentRecord {
    const saved = this.db.transaction(() => {
      const current = this.getAgent(id);
      if (!current) throw new Error("Nemo agent was not found.");
      if (current.providerConversationId) this.recordNativeSession(id, current.provider, current.providerConversationId, current.workspace);
      if (providerConversationId) this.recordNativeSession(id, provider, providerConversationId, current.workspace);
      this.db.prepare(`UPDATE agents SET provider = ?, conversation_id = ?, model = ?, reported_model = NULL,
        status = 'idle', finished_reason = NULL, model_override = ?, effort = ?, effort_override = ?, auto_effort = ?, effort_agent_selected = ? WHERE id = ?`)
        .run(provider, providerConversationId, model, Number(modelOverride ?? current.modelOverride), effortState?.effort ?? null, Number(effortState?.effortOverride ?? false),
          effortState?.autoEffort ?? null, Number(effortState?.effortAgentSelected ?? false), id);
      return this.getAgent(id)!;
    })();
    this.publish(id);
    return saved;
  }

  /** Sets a seat's "Startup turn on restart" override; null clears it so the seat uses its role's setting. Throws when the seat does not exist. */
  setAgentStartupTurn(id: string, value: boolean | null): AgentRecord {
    const result = this.db.prepare("UPDATE agents SET startup_turn = ? WHERE id = ?").run(value === null ? null : Number(value), id);
    if (result.changes !== 1) throw new Error("Nemo agent was not found.");
    this.publish(id);
    return this.getAgent(id)!;
  }

  /** Sets a role's default for "Startup turn on restart"; seats without their own setting inherit it. Throws when the role does not exist. */
  setRoleStartupTurn(key: string, value: boolean): RoleDefinition {
    const result = this.db.prepare("UPDATE role_definitions SET startup_turn = ? WHERE role_key = ?").run(Number(value), key);
    if (result.changes !== 1) throw new Error("Role was not found.");
    this.publish();
    return this.getRoleDefinition(key)!;
  }

  updateAgentModel(id: string, model: string | null): void {
    this.db.prepare("UPDATE agents SET model = ? WHERE id = ? AND model_override = 0").run(model, id);
    this.publish(id);
  }

  /**
   * Records the level an Auto-effort seat runs at from its next turn; null selects the model default.
   * Returns false without changing anything when the seat is missing or is not on Auto, by its own choice or its role's.
   */
  setAgentAutoEffort(id: string, level: string | null): boolean {
    const agent = this.getAgent(id);
    if (!agent || !isAutoEffortAgent(agent, this.getRoleDefinition(agent.assignedRole))) return false;
    this.db.prepare("UPDATE agents SET auto_effort = ? WHERE id = ?").run(level, id);
    this.publish(id);
    return true;
  }

  /** Records a supervisor-selected fixed effort, distinct from a user's uncapped override. */
  setAgentSelectedEffort(id: string, level: string | null): boolean {
    const changed = this.db.prepare("UPDATE agents SET effort = ?, effort_override = 1, effort_agent_selected = 1 WHERE id = ?").run(level, id).changes > 0;
    if (changed) this.publish(id);
    return changed;
  }

  updateAgentPreferences(id: string, update: { assignedRole?: string; model?: string | null; effort?: string | null }, effortSource: "user" | "agent" = "user"): AgentRecord {
    const saved = this.db.transaction(() => {
      const agent = this.getAgent(id);
      if (!agent) throw new Error("Nemo agent was not found.");
      const assignedRole = update.assignedRole ?? agent.assignedRole;
      const role = this.getRoleDefinition(assignedRole);
      if (update.assignedRole !== undefined && !canAssignRoleToAgent(agent.role, role)) {
        throw new Error("Role is not available for this agent position.");
      }
      if (!role) throw new Error("Agent role was not found.");

      let model = agent.model;
      let modelOverride = Boolean(agent.modelOverride);
      let effort = agent.effort ?? null;
      let effortOverride = Boolean(agent.effortOverride);
      let effortAgentSelected = Boolean(agent.effortAgentSelected);
      let autoEffort = agent.autoEffort ?? null;
      const wasAuto = isAutoEffortAgent(agent, this.getRoleDefinition(agent.assignedRole));
      if (update.model !== undefined) {
        if (update.model === null) {
          modelOverride = false;
          model = modelForRole(agent.provider, role);
        } else {
          const selected = update.model.trim();
          if (!selected || selected.length > 200) throw new Error("Model must be a non-empty model name up to 200 characters.");
          model = selected;
          modelOverride = true;
          if (update.effort === undefined) { effort = null; effortOverride = false; effortAgentSelected = false; }
          // The levels a model supports differ, so an Auto choice made for the old model no longer applies.
          autoEffort = null;
        }
      } else if (update.assignedRole !== undefined && !modelOverride) {
        model = modelForRole(agent.provider, role);
      }

      if (update.effort !== undefined) {
        effortAgentSelected = effortSource === "agent";
        if (update.effort === null) {
          effortOverride = false;
          effort = effortForRole(agent.provider, role);
        } else if (update.effort === "") {
          effortOverride = true;
          effort = null;
        } else {
          const selected = update.effort.trim();
          if (selected.length > 40) throw new Error("Effort must be a supported level.");
          // Selecting Auto when the seat already runs on Auto (its own choice or its role's) keeps its level unless the model changed above.
          if (selected !== AUTO_EFFORT || !wasAuto) autoEffort = null;
          effort = selected;
          effortOverride = true;
        }
      } else if (update.assignedRole !== undefined && !effortOverride) {
        effort = effortForRole(agent.provider, role);
      }

      // The chosen level only has meaning while the seat runs on Auto, whether by its own choice or its role's.
      if ((effortOverride ? effort : effortForRole(agent.provider, role)) !== AUTO_EFFORT) autoEffort = null;

      this.db.prepare("UPDATE agents SET assigned_role = ?, model = ?, model_override = ?, effort = ?, effort_override = ?, auto_effort = ?, effort_agent_selected = ? WHERE id = ?")
        .run(assignedRole, model, modelOverride ? 1 : 0, effort, effortOverride ? 1 : 0, autoEffort, effortAgentSelected ? 1 : 0, id);
      return this.getAgent(id)!;
    })();
    this.publish(id);
    return saved;
  }

  /** Stores a new display name, trimmed and unique across seats; the seat id, history and message cards are unchanged. */
  renameAgent(id: string, name: string): AgentRecord {
    const next = name.trim();
    if (!next || next.length > MAX_AGENT_NAME_LENGTH) throw new AgentNameInvalidError();
    if (!this.getAgent(id)) throw new Error("Nemo agent was not found.");
    // The unique index decides duplicates, as it does when a seat is created.
    const result = this.db.prepare("UPDATE agents SET name = ? WHERE id = ? AND NOT EXISTS (SELECT 1 FROM agents WHERE name = ? AND id <> ?)").run(next, id, next, id);
    if (result.changes === 0) throw new DuplicateAgentNameError();
    this.publish(id);
    return this.getAgent(id)!;
  }

  /** Moves a non-master seat between teams (or out of all teams); shared by the MCP tool and the dashboard. */
  moveAgentToTeam(targetId: string, teamId: string | null): AgentRecord {
    const target = this.getAgent(targetId);
    if (!target) throw new Error("Nemo agent was not found.");
    if (target.role === "master") throw new Error("The master cannot be moved between teams.");
    if (target.teamId && this.getTeam(target.teamId)?.leadId === target.id) throw new Error("Set another team lead before moving the current lead.");
    if (teamId && !this.getTeam(teamId)) throw new Error("Team was not found.");
    return this.setAgentTeam(targetId, teamId);
  }

  setAgentTeam(id: string, teamId: string | null): AgentRecord {
    this.db.prepare("UPDATE agents SET team_id = ? WHERE id = ?").run(teamId, id);
    this.publish(id);
    return this.getAgent(id)!;
  }

  recordArtifact(artifact: StoredArtifact): ArtifactRecord {
    this.db.prepare(`INSERT INTO artifacts
      (id, agent_id, team_id, name, extension, media_type, category, preview, size_bytes, storage_path)
      VALUES (@id, @agentId, @teamId, @name, @extension, @mediaType, @category, @preview, @sizeBytes, @storagePath)`)
      .run(artifact);
    this.publish(artifact.agentId);
    const { storagePath: _storagePath, ...publicRecord } = artifact;
    return publicRecord;
  }

  stageChatAttachment(attachment: ChatAttachmentInput): ChatAttachmentSummary {
    this.db.prepare(`INSERT INTO chat_attachments (id, agent_id, name, media_type, kind, size_bytes, storage_path, extracted_text, page_count)
      VALUES (@id, @agentId, @name, @mediaType, @kind, @sizeBytes, @storagePath, @extractedText, @pageCount)`).run({
      ...attachment, agentId: attachment.agentId, pageCount: attachment.pageCount ?? 0,
    });
    this.publish(attachment.agentId);
    return chatAttachmentSummary(attachment);
  }

  chatAttachmentsForAgent(agentId: string, ids: string[]): ChatAttachmentInput[] {
    if (!ids.length) return [];
    const placeholders = ids.map(() => "?").join(",");
    const rows = this.db.prepare(`SELECT id, agent_id, name, media_type, kind, size_bytes, storage_path, extracted_text, page_count
      FROM chat_attachments WHERE agent_id = ? AND client_message_id IS NULL AND reservation_id IS NULL AND id IN (${placeholders})`).all(agentId, ...ids) as ChatAttachmentRow[];
    const byId = new Map(rows.map(row => [row.id, chatAttachmentFromRow(row)]));
    return ids.map(id => byId.get(id)).filter((value): value is ChatAttachmentInput => Boolean(value));
  }

  reserveChatAttachments(agentId: string, ids: string[], reservationId: string): ChatAttachmentInput[] {
    if (!ids.length) return [];
    return this.db.transaction(() => {
      const available = this.chatAttachmentsForAgent(agentId, ids);
      if (available.length !== ids.length) throw new Error("One or more attachments are already being sent or are unavailable.");
      const update = this.db.prepare(`UPDATE chat_attachments SET reservation_id = ?
        WHERE id = ? AND agent_id = ? AND client_message_id IS NULL AND reservation_id IS NULL`);
      for (const id of ids) {
        if (update.run(reservationId, id, agentId).changes !== 1) throw new Error("An attachment is already being sent or is unavailable.");
      }
      return available;
    })();
  }

  releaseChatAttachmentReservation(agentId: string, ids: string[], reservationId: string): void {
    if (!ids.length) return;
    const update = this.db.prepare(`UPDATE chat_attachments SET reservation_id = NULL
      WHERE id = ? AND agent_id = ? AND client_message_id IS NULL AND reservation_id = ?`);
    this.db.transaction(() => { for (const id of ids) update.run(id, agentId, reservationId); })();
  }

  associateChatAttachments(agentId: string, ids: string[], clientMessageId: string): void {
    if (!ids.length) return;
    const update = this.db.prepare(`UPDATE chat_attachments SET client_message_id = ?, reservation_id = NULL
      WHERE id = ? AND agent_id = ? AND client_message_id IS NULL AND reservation_id = ?`);
    this.db.transaction(() => {
      for (const id of ids) {
        if (update.run(clientMessageId, id, agentId, clientMessageId).changes !== 1) throw new Error("A chat attachment is no longer reserved for this message.");
      }
    })();
    this.publish(agentId);
  }

  chatAttachmentsForMessage(agentId: string, clientMessageId: string): ChatAttachmentSummary[] {
    return this.chatAttachmentHistoryForMessage(agentId, clientMessageId).map(({ extractedText: _extractedText, ...attachment }) => attachment);
  }

  chatAttachmentHistoryForMessage(agentId: string, clientMessageId: string): Array<ChatAttachmentSummary & { extractedText: string | null }> {
    const rows = this.db.prepare(`SELECT id, name, media_type, kind, size_bytes, extracted_text
      FROM chat_attachments WHERE agent_id = ? AND client_message_id = ? ORDER BY created_at, id`)
      .all(agentId, clientMessageId) as Array<Pick<ChatAttachmentRow, "id" | "name" | "media_type" | "kind" | "size_bytes" | "extracted_text">>;
    return rows.map(row => ({ id: row.id, name: row.name, mediaType: row.media_type, kind: row.kind, sizeBytes: row.size_bytes,
      extractedText: row.extracted_text }));
  }

  getChatAttachment(id: string): ChatAttachmentInput | undefined {
    const row = this.db.prepare(`SELECT id, agent_id, name, media_type, kind, size_bytes, storage_path, extracted_text, page_count
      FROM chat_attachments WHERE id = ?`).get(id) as ChatAttachmentRow | undefined;
    return row ? chatAttachmentFromRow(row) : undefined;
  }

  deleteUnsentChatAttachment(agentId: string, id: string): string | null {
    const row = this.db.prepare("SELECT storage_path FROM chat_attachments WHERE id = ? AND agent_id = ? AND client_message_id IS NULL AND reservation_id IS NULL").get(id, agentId) as { storage_path: string } | undefined;
    if (!row) return null;
    this.db.prepare("DELETE FROM chat_attachments WHERE id = ? AND agent_id = ? AND client_message_id IS NULL").run(id, agentId);
    this.publish(agentId);
    return row.storage_path;
  }

  discardUnsentChatAttachments(): string[] {
    const rows = this.db.prepare("SELECT storage_path FROM chat_attachments WHERE client_message_id IS NULL AND reservation_id IS NULL").all() as Array<{ storage_path: string }>;
    this.db.prepare("DELETE FROM chat_attachments WHERE client_message_id IS NULL AND reservation_id IS NULL").run();
    return rows.map(row => row.storage_path);
  }

  getArtifact(id: string): StoredArtifact | undefined {
    const row = this.db.prepare("SELECT * FROM artifacts WHERE id = ?").get(id) as ArtifactRow | undefined;
    return row ? artifactFromRow(row) : undefined;
  }

  listArtifacts(): ArtifactRecord[] {
    return (this.db.prepare("SELECT * FROM artifacts ORDER BY created_at DESC, id").all() as ArtifactRow[])
      .map(row => {
        const { storagePath: _storagePath, ...record } = artifactFromRow(row);
        return record;
      });
  }


  close(): void { this.db.close(); this.listeners.clear(); }
}

interface AgentRow {
  id: string; name: string; provider: Provider; role: AgentRole; team_id: string | null; effective_parent_id: string | null;
  workspace: string; status: AgentRecord["status"]; conversation_id: string | null;
  permission_profile: AgentRecord["permissionProfile"]; finished_reason: string | null; assigned_role: string; model: string | null; model_override: number; effort: string | null; effort_override: number; effort_agent_selected: number; auto_effort: string | null; reported_model: string | null; startup_turn: number | null;
}
interface RoleDefinitionRow { default_provider: Provider | null; role_key: string; name: string; kind: RoleKind; claude_model: string; codex_model: string; claude_effort: string; codex_effort: string; provider_models_json: string; provider_efforts_json: string; instructions: string; effort_cap: string; startup_turn: number; }
interface NativeMessageLocatorRow { id: number; message_id: string; sender_id: string; recipient_id: string; session_id: string; created_at: string;
  history_scan_cursor: string | null; history_record_cursor: string | null; history_located: number; }
interface NativeSessionReferenceRow { id: number; agent_id: string; provider: Provider; session_id: string; workspace: string; created_at: string; }
interface ConversationNoticeRow { agent_id: string; session_id: string; text: string; created_at: string; }
interface AssignmentRow {
  id: string; message_id: string; worker_id: string; assigner_id: string; task: string; status: AssignmentStatus;
  reminder_count: number; last_failure: string | null; created_at: number; last_event_at: number;
}
function assignmentFromRow(row: AssignmentRow): AssignmentRecord {
  return { id: row.id, messageId: row.message_id, workerId: row.worker_id, assignerId: row.assigner_id, task: row.task, status: row.status,
    reminderCount: row.reminder_count, lastFailure: row.last_failure, createdAt: row.created_at, lastEventAt: row.last_event_at };
}
interface ScheduledPromptRow {
  id: string; target_agent_id: string; created_by_agent_id: string; prompt: string; schedule_kind: ScheduledPromptRecord["scheduleKind"];
  interval_ms: number | null; next_run_at: number; enabled: number; cancelled: number; last_run_at: number | null; last_error: string | null;
  consecutive_failures: number; created_at: number; disabled_reason?: string | null;
}
function scheduledPromptFromRow(row: ScheduledPromptRow): ScheduledPromptRecord {
  return { id: row.id, targetAgentId: row.target_agent_id, createdByAgentId: row.created_by_agent_id, prompt: row.prompt,
    scheduleKind: row.schedule_kind, intervalMs: row.interval_ms, nextRunAt: row.next_run_at, enabled: Boolean(row.enabled), cancelled: Boolean(row.cancelled),
    lastRunAt: row.last_run_at, lastError: row.last_error, consecutiveFailures: row.consecutive_failures, createdAt: row.created_at, disabledReason: row.disabled_reason ?? null };
}
interface ChatAttachmentRow { id: string; agent_id: string; name: string; media_type: string; kind: "image" | "document"; size_bytes: number; storage_path: string; extracted_text: string | null; page_count: number; }
function chatAttachmentFromRow(row: ChatAttachmentRow): ChatAttachmentInput {
  return { id: row.id, agentId: row.agent_id, name: row.name, mediaType: row.media_type, kind: row.kind,
    sizeBytes: row.size_bytes, storagePath: row.storage_path, extractedText: row.extracted_text, ...(row.page_count ? { pageCount: row.page_count } : {}) };
}
function chatAttachmentSummary(value: ChatAttachmentInput): ChatAttachmentSummary {
  return { id: value.id, name: value.name, mediaType: value.mediaType, kind: value.kind, sizeBytes: value.sizeBytes };
}
function nativeMessageLocatorFromRow(row: NativeMessageLocatorRow): NativeMessageLocator {
  return { id: row.id, messageId: row.message_id, senderId: row.sender_id, recipientId: row.recipient_id,
    sessionId: row.session_id, createdAt: row.created_at, scanCursor: row.history_scan_cursor,
    recordCursor: row.history_record_cursor, located: Boolean(row.history_located) };
}
interface ArtifactRow {
  id: string; agent_id: string; team_id: string | null; name: string; extension: string; media_type: string;
  category: ArtifactRecord["category"]; preview: ArtifactRecord["preview"]; size_bytes: number; storage_path: string; created_at: string;
}
function artifactFromRow(row: ArtifactRow): StoredArtifact {
  return { id: row.id, agentId: row.agent_id, teamId: row.team_id, name: row.name, extension: row.extension,
    mediaType: row.media_type, category: row.category, preview: row.preview, sizeBytes: row.size_bytes,
    storagePath: row.storage_path, createdAt: row.created_at };
}
function fromRow(row: AgentRow): AgentRecord {
  return { id: row.id, name: row.name, provider: row.provider, role: row.role, teamId: row.team_id, parentId: row.effective_parent_id,
    assignedRole: row.assigned_role, model: row.model, modelOverride: Boolean(row.model_override), effort: row.effort, effortOverride: Boolean(row.effort_override), effortAgentSelected: Boolean(row.effort_agent_selected), autoEffort: row.auto_effort, reportedModel: row.reported_model,
    startupTurn: row.startup_turn === null || row.startup_turn === undefined ? null : Boolean(row.startup_turn),
    workspace: row.workspace, status: row.status, providerConversationId: row.conversation_id,
    permissionProfile: row.permission_profile, finishedReason: row.finished_reason };
}
function roleFromRow(row: RoleDefinitionRow): RoleDefinition {
  const providerModels = parseProviderValues(row.provider_models_json, { claude: row.claude_model, codex: row.codex_model });
  const providerEfforts = parseProviderValues(row.provider_efforts_json, { claude: row.claude_effort, codex: row.codex_effort });
  return { key: row.role_key, name: row.name, kind: row.kind, claudeModel: providerModels.claude ?? row.claude_model,
    codexModel: providerModels.codex ?? row.codex_model, claudeEffort: providerEfforts.claude ?? row.claude_effort,
    codexEffort: providerEfforts.codex ?? row.codex_effort, providerModels, providerEfforts, instructions: row.instructions, effortCap: row.effort_cap || null, startupTurn: Boolean(row.startup_turn),
    ...(row.default_provider ? { defaultProvider: row.default_provider } : {}) };
}
function parseProviderValues(value: string, legacy: Record<string, string>): Record<string, string> {
  try {
    const parsed: unknown = JSON.parse(value);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return { ...legacy };
    return { ...legacy, ...(parsed as Record<string, string>) };
  } catch { return { ...legacy }; }
}
