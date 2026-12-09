import type { Accent } from "./accent.js";
import type { AgentRecord, AgentStatus, ArtifactRecord, Provider, ProviderPlanStatus, RoleDefinition, TeamRecord, TokenUsage } from "./types.js";
import { AgentStore, isDecommissioned } from "./store.js";
import { RUNTIME_PROVIDER_IDS, providerMetadata } from "./provider/metadata.js";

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
  reportedModel: string | null;
  teamId: string | null;
  parentId: string | null;
  workspace: string;
  status: AgentStatus;
  permissionProfile: AgentRecord["permissionProfile"];
  finishedReason: string | null;
  lastError: string | null;
}


/** Full dashboard snapshot with model catalogs and diagnostics alongside persisted store data. */
export interface DashboardState {
  counts: AgentCounts;
  agents: DashboardAgent[];
  teams: TeamRecord[];
  usage: Record<Provider, TokenUsage | null>;
  plans: Record<Provider, ProviderPlanStatus>;
  artifacts: ArtifactRecord[];
  roles: RoleDefinition[];
  providerDefaults: Record<Provider, string | null>;
  providerModelNames: Record<Provider, Record<string, string>>;
  /** The saved accent tone, or null when none was chosen (the dashboard then shows the default tone). */
  accent: Accent | null;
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
  plans: Record<Provider, ProviderPlanStatus> = noPlans): DashboardState {
  const allAgents = store.listAgents();
  const agents = allAgents.filter(agent => !isDecommissioned(agent));
  const activeTeamIds = new Set(agents.map(agent => agent.teamId));
  const occupiedTeamIds = new Set(allAgents.map(agent => agent.teamId));

  return {
    counts: countAgents(agents),
    agents: agents.map(({ id, name, provider, role, assignedRole, model, modelOverride, effort, effortOverride, reportedModel, teamId, parentId, workspace, status, permissionProfile, finishedReason }) =>
      ({ id, name, provider, role, assignedRole, model, modelOverride: Boolean(modelOverride), effort: effort ?? null, effortOverride: Boolean(effortOverride), reportedModel, teamId, parentId, workspace, status, permissionProfile, finishedReason, lastError: lastErrors[id] ?? null })),
    teams: store.listTeams().filter(team => !occupiedTeamIds.has(team.id) || activeTeamIds.has(team.id)),
    usage,
    plans,
    artifacts: store.listArtifacts(),
    roles: store.listRoleDefinitions(),
    providerDefaults,
    providerModelNames,
    accent: store.getAccent(),
  };
}
