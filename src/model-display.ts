import type { Provider, ProviderModelCatalog, ProviderModelOption } from "./types.js";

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
