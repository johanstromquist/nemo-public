import { activeProviderHolds, type ProviderHoldMap } from "./supervision/provider-hold.js";
import type { Accent } from "./accent.js";
import type { AgentRecord, AgentStatus, ArtifactRecord, Provider, ProviderPlanStatus, RestartCard, RoleDefinition, TeamRecord, TokenUsage } from "./types.js";
import { AgentStore, isDecommissioned } from "./store.js";
import { effectiveStartupTurn } from "./roles.js";
import { RUNTIME_PROVIDER_IDS, providerMetadata } from "./provider/metadata.js";
import { clampEffort, effectiveCap, isAboveCap } from "./effort-levels.js";
import { AUTO_EFFORT, configuredEffortForAgent, configuredEffortSetting } from "./roles.js";

export interface AgentCounts {
  total: number;
  working: number;
  finished: number;
  idle: number;
}

export interface DashboardAgent {
  id: string;
  name: string;
  provider: Provider;
  role: AgentRecord["role"];
  assignedRole: string;
  model: string | null;
  modelOverride: boolean;
  effort: string | null;
  effortOverride: boolean;
  /** Level an Auto seat runs at; null is the model default. */
  autoEffort: string | null;
  /** "auto" when the seat or its role is on Auto, otherwise "fixed". */
  effortMode: "auto" | "fixed";
  /** The level the seat is configured to run at after the cap: the Auto level, or the fixed level, or null for the model default. */
  effectiveEffort: string | null;
  /** The effort cap that applies to this seat (the stricter of the global and role caps), or null. */
  effortCap: string | null;
  /** True when a fixed level the user set is above the cap. The level is kept as chosen. */
  effortAboveCapByUser: boolean;
  reportedModel: string | null;
  teamId: string | null;
  parentId: string | null;
  workspace: string;
  status: AgentStatus;
  permissionProfile: AgentRecord["permissionProfile"];
  finishedReason: string | null;
  lastError: string | null;
  /** The seat's own "Startup turn on restart" setting; null means it uses its role's. */
  startupTurn: boolean | null;
  /** What actually applies: the seat's setting, else its role's, else off. */
  effectiveStartupTurn: boolean;
}


/** Full dashboard snapshot with model catalogs and diagnostics alongside persisted store data. */
export interface DashboardState {
  counts: AgentCounts;
  agents: DashboardAgent[];
  teams: TeamRecord[];
  usage: Record<Provider, TokenUsage | null>;
  plans: Record<Provider, ProviderPlanStatus>;
  /** Start-up health check per seat id (empty while the check is off): ok, or warn with short reasons. */
  health: Record<string, { status: "ok" | "warn"; reasons: string[] }>;
  /** Zero-token "Nemo restarted at HH:MM" card for the bottom of Nemo Control's conversation; null before the runner has started. UI only: never sent to a model. */
  restartCard: RestartCard | null;
  artifacts: ArtifactRecord[];
  roles: RoleDefinition[];
  providerDefaults: Record<Provider, string | null>;
  providerModelNames: Record<Provider, Record<string, string>>;
  /** The saved accent tone, or null when none was chosen (the dashboard then shows the default tone). */
  accent: Accent | null;
  /** Installation-wide maximum for agent-selected effort, or null when uncapped (the default). */
  globalEffortCap: string | null;
  /** Providers currently held at their usage limit, with the reset time (or recheck time) each hold ends at. */
  providerHolds: ProviderHoldMap;
}

export type DashboardStatePatch = Partial<DashboardState>;

const noUsage: Record<Provider, TokenUsage | null> = Object.fromEntries(RUNTIME_PROVIDER_IDS.map(provider => [provider, null])) as Record<Provider, TokenUsage | null>;
const noPlans: Record<Provider, ProviderPlanStatus> = Object.fromEntries(RUNTIME_PROVIDER_IDS.map(provider => [provider, {
  available: false, reason: providerMetadata(provider)?.usageUnavailableMessage ?? "Provider usage and plan status have not been reported in this run.",
  status: null, utilizationPercent: null, updatedAt: null, windows: [],
}])) as unknown as Record<Provider, ProviderPlanStatus>;

export function diffDashboardState(previous: DashboardState, current: DashboardState): DashboardStatePatch {
  const patch: DashboardStatePatch = {};
  for (const key of Object.keys(current) as (keyof DashboardState)[]) {
    if (JSON.stringify(previous[key]) !== JSON.stringify(current[key])) {
      (patch as Record<string, unknown>)[key] = current[key];
    }
  }
  return patch;
}

export function countAgents(agents: readonly Pick<AgentRecord, "status">[]): AgentCounts {
  const counts: AgentCounts = { total: agents.length, working: 0, finished: 0, idle: 0 };
  for (const agent of agents) counts[agent.status]++;
  return counts;
}

/** Builds the dashboard snapshot while excluding decommissioned seats from active counts and lists. */
export function readDashboardState(store: AgentStore, providerDefaults: Record<Provider, string | null> = Object.fromEntries(RUNTIME_PROVIDER_IDS.map(provider => [provider, null])) as Record<Provider, string | null>,
  providerModelNames: Record<Provider, Record<string, string>> = Object.fromEntries(RUNTIME_PROVIDER_IDS.map(provider => [provider, {}])) as Record<Provider, Record<string, string>>, lastErrors: Record<string, string> = {},
  usage: Record<Provider, TokenUsage | null> = noUsage,
  plans: Record<Provider, ProviderPlanStatus> = noPlans,
  health: DashboardState["health"] = {},
  restartCard: RestartCard | null = null): DashboardState {
  const allAgents = store.listAgents();
  const agents = allAgents.filter(agent => !isDecommissioned(agent));
  const activeTeamIds = new Set(agents.map(agent => agent.teamId));
  const occupiedTeamIds = new Set(allAgents.map(agent => agent.teamId));

  return {
    counts: countAgents(agents),
    agents: agents.map(agent => {
      const { id, name, provider, role, assignedRole, model, modelOverride, effort, effortOverride, autoEffort, reportedModel, teamId, parentId, workspace, status, permissionProfile, finishedReason } = agent;
      const roleDefinition = store.getRoleDefinition(assignedRole);
      const cap = effectiveCap(store.getGlobalEffortCap(), roleDefinition?.effortCap).cap;
      const configured = configuredEffortSetting(agent, roleDefinition);
      const effortMode = configured === AUTO_EFFORT ? "auto" : "fixed";
      const effortAboveCapByUser = effortMode === "fixed" && isAboveCap(configured, cap);
      // The catalog is not read here, so an Auto level is shown clamped only when it names a level above the cap; launch clamps with the model's own levels.
      const effectiveEffort = effortMode === "auto" ? clampEffort(configuredEffortForAgent(agent, roleDefinition), [], null, cap).applied : configured;
      return { id, name, provider, role, assignedRole, model, modelOverride: Boolean(modelOverride), effort: effort ?? null, effortOverride: Boolean(effortOverride), autoEffort: autoEffort ?? null,
        effortMode, effectiveEffort, effortCap: cap, effortAboveCapByUser, reportedModel, teamId, parentId, workspace, status, permissionProfile, finishedReason, lastError: lastErrors[id] ?? null,
        startupTurn: agent.startupTurn ?? null, effectiveStartupTurn: effectiveStartupTurn(agent, roleDefinition) };
    }),
    teams: store.listTeams().filter(team => !occupiedTeamIds.has(team.id) || activeTeamIds.has(team.id)),
    usage,
    plans,
    health,
    restartCard,
    artifacts: store.listArtifacts(),
    roles: store.listRoleDefinitions(),
    providerDefaults,
    providerModelNames,
    accent: store.getAccent(),
    globalEffortCap: store.getGlobalEffortCap(),
    providerHolds: activeProviderHolds(store.getProviderHolds()),
  };
}
