import type { AgentRecord, AgentRole, Provider, ProviderId, RoleDefinition } from "./types.js";
import { RUNTIME_PROVIDER_IDS } from "./provider/metadata.js";

export interface SpawnRoleRequest { role?: unknown; model?: unknown; teamRole?: unknown; }
export interface SpawnRoleSelection { provider: Provider; teamRole: "lead" | "worker"; assignedRole: string; model: string | null; }

export function modelForRole(provider: ProviderId, role: Pick<RoleDefinition, "providerModels" | "claudeModel" | "codexModel">): string | null {
  const model = role.providerModels?.[provider] ?? legacyRoleValue(provider, role.claudeModel, role.codexModel);
  return model?.trim() || null;
}

export function effortForRole(provider: ProviderId, role: Pick<RoleDefinition, "providerEfforts" | "claudeEffort" | "codexEffort">): string | null {
  const effort = role.providerEfforts?.[provider] ?? legacyRoleValue(provider, role.claudeEffort, role.codexEffort) ?? "";
  return effort?.trim() || null;
}

function legacyRoleValue(provider: ProviderId, claudeValue: string | undefined, codexValue: string | undefined): string | undefined {
  switch (provider) {
    case "claude": return claudeValue;
    case "codex": return codexValue;
    default: return undefined;
  }
}

/**
 * Stored in an agent's `effort` (with `effortOverride`), or in a role's effort, when the agent manages its own effort level.
 * It is a mode, not a provider level: it never reaches a harness, which receives `autoEffort` instead.
 * Nothing selects it by default; the user must choose it for a seat or a role.
 */
export const AUTO_EFFORT = "auto";

/**
 * The effort an agent is configured with: its own override, else its role's. May be the "auto" mode.
 * An agent that inherits its role's effort does not reliably carry that value on its own record, so callers decide from here.
 */
export function configuredEffortSetting(agent: Pick<AgentRecord, "provider" | "assignedRole" | "effort" | "effortOverride">,
  role: RoleDefinition | undefined): string | null {
  if (agent.effortOverride) return agent.effort ?? null;
  return role?.key === agent.assignedRole ? effortForRole(agent.provider, role) : null;
}

/** True when the agent manages its own effort, whether chosen for the seat or inherited from its role. */
export function isAutoEffortAgent(agent: Pick<AgentRecord, "provider" | "assignedRole" | "effort" | "effortOverride">,
  role: RoleDefinition | undefined): boolean {
  return configuredEffortSetting(agent, role) === AUTO_EFFORT;
}

/** The level a harness receives: a fixed setting as saved, or for Auto the level last chosen for the agent (null until one is, meaning the model default). */
export function configuredEffortForAgent(agent: Pick<AgentRecord, "provider" | "assignedRole" | "effort" | "effortOverride" | "autoEffort">,
  role: RoleDefinition | undefined): string | null {
  const setting = configuredEffortSetting(agent, role);
  return setting === AUTO_EFFORT ? agent.autoEffort ?? null : setting;
}

/**
 * Whether Nemo sends a seat the startup-check model turn when it starts. A seat's own setting wins; a seat with none
 * (null/undefined) uses its role's setting; with neither, the default is off, because the turn re-reads the whole conversation.
 */
export function effectiveStartupTurn(agent: Pick<AgentRecord, "startupTurn" | "assignedRole">, role: RoleDefinition | undefined): boolean {
  if (typeof agent.startupTurn === "boolean") return agent.startupTurn;
  return role?.key === agent.assignedRole ? role.startupTurn === true : false;
}

export function configuredModelForAgent(agent: Pick<AgentRecord, "provider" | "assignedRole" | "model" | "modelOverride">,
  role: RoleDefinition | undefined): string | null {
  if (agent.modelOverride) return agent.model;
  return role?.key === agent.assignedRole ? modelForRole(agent.provider, role) : null;
}

export function defaultProviderForRole(role: RoleDefinition): Provider | undefined {
  if (role.defaultProvider) return role.defaultProvider;
  const configured = RUNTIME_PROVIDER_IDS.filter(provider => modelForRole(provider, role));
  return configured.length === 1 ? configured[0] : undefined;
}

export function rolesAvailableForAgent(statusRole: AgentRole, definitions: readonly RoleDefinition[]): RoleDefinition[] {
  return definitions.filter(role => canAssignRoleToAgent(statusRole, role));
}

/** Restricts structural seats to their matching built-in role while allowing custom worker roles. */
export function canAssignRoleToAgent(statusRole: AgentRole, role: RoleDefinition | undefined): role is RoleDefinition {
  return Boolean(role && (role.key === roleForAgentStatus(statusRole) || role.kind === "custom-worker"));
}

/** Validates spawn choices. An explicit model wins over the selected role's provider model. */
export function resolveSpawnRole(providerOverride: Provider | undefined, request: SpawnRoleRequest, definitions: readonly RoleDefinition[]): SpawnRoleSelection {
  const roleGiven = request.role !== undefined && request.role !== null;
  const modelGiven = request.model !== undefined && request.model !== null;
  if (!roleGiven && !modelGiven) throw new Error("Set a role or model to spawn an agent.");
  if (roleGiven && (typeof request.role !== "string" || !request.role.trim())) throw new Error("Role must be a non-empty role key.");
  if (modelGiven && (typeof request.model !== "string" || !request.model.trim() || request.model.trim().length > 200)) {
    throw new Error("Model must be a non-empty model name up to 200 characters.");
  }
  const requestedRole = roleGiven ? (request.role as string).trim() : undefined;
  const inferredTeamRole = requestedRole === "lead" || requestedRole === "team-lead" ? "lead" : "worker";
  const teamRole = request.teamRole === undefined ? inferredTeamRole : request.teamRole;
  if (teamRole !== "lead" && teamRole !== "worker") throw new Error("Team role must be lead or worker.");
  if (teamRole === "lead" && requestedRole && requestedRole !== "lead" && requestedRole !== "team-lead") {
    throw new Error("Team leads receive the Team lead role automatically.");
  }
  if (teamRole === "worker" && requestedRole === "team-lead") throw new Error("Team lead role is assigned automatically when an agent leads a team.");
  const assignedRole = teamRole === "lead" ? "team-lead" : requestedRole === "lead" || requestedRole === "worker" || !requestedRole ? "default-worker" : requestedRole;
  const definition = definitions.find(role => role.key === assignedRole);
  if (!definition) throw new Error("The selected role was not found.");
  const tier = definitions.find(role => role.key === roleForAgentStatus(teamRole)) ?? definition;
  const provider = providerOverride ?? defaultProviderForRole(tier);
  if (!provider) throw new Error(`Choose a default provider for ${tier.name} in the setup wizard, or explicitly override the provider.`);
  return { provider, teamRole, assignedRole, model: modelGiven ? (request.model as string).trim() : modelForRole(provider, definition) };
}

export function roleForAgentStatus(statusRole: AgentRole): string {
  if (statusRole === "master") return "nemo-control";
  if (statusRole === "lead") return "team-lead";
  return "default-worker";
}
