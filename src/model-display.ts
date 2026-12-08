import type { PermissionProfile, Provider, ProviderModelCatalog, ProviderModelOption, ProviderPlanStatus, RoleDefinition } from "./types.js";

/** Returns the fixed panel name for the master while preserving configured names for other seats. */
export function dashboardAgentDisplayName(agent: { name: string; role: string }): string {
  return agent.role === "master" ? "Nemo Control" : agent.name;
}

/** Shortens a displayed Claude model for the seat list, for example "Sonnet 5.5" becomes "sonnet-5.5". Other names are returned unchanged. */
export function shortModelName(model: string): string {
  const value = model.trim().replace(/^claude[-\s]/i, "");
  const familyVersion = /^([a-z]+)[-\s]+(\d+)[-.](\d+)$/i.exec(value);
  return familyVersion ? `${familyVersion[1]!.toLowerCase()}-${familyVersion[2]}.${familyVersion[3]}` : value;
}

/** Returns the effort level a seat runs at: its own override when set, otherwise its role's level for the seat's harness, or null for the model default. */
export function seatEffortLevel(
  agent: { provider: Provider; effort: string | null; effortOverride: boolean },
  role: Pick<RoleDefinition, "claudeEffort" | "codexEffort" | "providerEfforts"> | undefined,
): string | null {
  if (agent.effortOverride) return agent.effort || null;
  return role?.providerEfforts?.[agent.provider] || (agent.provider === "claude" ? role?.claudeEffort : agent.provider === "codex" ? role?.codexEffort : "") || null;
}

/** Formats a seat's effort level for its compact seat-list badge; null reads as "default". */
export function effortBadgeLabel(level: string | null): string {
  return level ?? "default";
}

export function permissionProfileLabel(profile: PermissionProfile): string {
  return profile === "command" ? "Full access" : "Read-only";
}

export function formatModelDisplayName(provider: Provider, model: ProviderModelOption): string {
  if (provider !== "claude" || !model.resolvedModel) return model.displayName;
  const version = /-(\d+)-(\d+)$/.exec(model.resolvedModel);
  if (!version) return model.displayName;
  const versionLabel = `${version[1]}.${version[2]}`;
  return model.displayName.endsWith(versionLabel) ? model.displayName : `${model.displayName} ${versionLabel}`;
}

export function providerModelNames(provider: Provider, catalog: ProviderModelCatalog): Record<string, string> {
  const names: Record<string, string> = {};
  for (const model of catalog.models) {
    const displayName = formatModelDisplayName(provider, model);
    names[model.value] = displayName;
    if (model.resolvedModel) names[model.resolvedModel] = displayName;
  }
  return names;
}

export function resolveDisplayedModel(
  agent: { reportedModel: string | null; model: string | null; modelOverride?: boolean },
  providerDefault: string | null,
  modelNames: Record<string, string> = {},
): string {
  const value = agent.reportedModel || agent.model || providerDefault;
  return value ? modelNames[value] ?? value : "Unknown model";
}

export function resolvePendingModel(agent: { reportedModel: string | null; model: string | null }, modelNames: Record<string, string> = {}): string | null {
  if (!agent.model || agent.model === agent.reportedModel) return null;
  return modelNames[agent.model] ?? agent.model;
}

export function providerPlanDisplay(plan: ProviderPlanStatus | null | undefined): {
  available: boolean;
  statusLabel: string;
  reason: string;
  utilizationPercent: number | null;
  updatedAt: string | null;
  windows: ProviderPlanStatus["windows"];
} {
  const value = plan ?? { available: false, reason: null, status: null, utilizationPercent: null, updatedAt: null, windows: [] };
  return {
    available: value.available,
    statusLabel: value.available ? value.status ?? "Available" : "Unavailable",
    reason: value.reason ?? "Plan status unavailable.",
    utilizationPercent: value.utilizationPercent,
    updatedAt: value.updatedAt,
    windows: value.windows,
  };
}
