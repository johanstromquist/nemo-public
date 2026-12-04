import type { ProviderModelCatalog, ProviderModelOption } from "../types.js";

function record(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null ? value as Record<string, unknown> : {};
}

function text(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

export function parseClaudeModelCatalog(value: unknown): ProviderModelCatalog {
  const input = Array.isArray(value) ? value : [];
  const models: ProviderModelOption[] = [];
  let defaultModel: string | null = null;
  for (const item of input) {
    const model = record(item);
    const id = text(model.value);
    if (!id) continue;
    const resolvedModel = text(model.resolvedModel);
    if (id === "default") {
      defaultModel = resolvedModel;
      continue;
    }
    models.push({ value: id, displayName: text(model.displayName) ?? id,
      ...(resolvedModel ? { resolvedModel } : {}),
      ...(Array.isArray(model.supportedEffortLevels) && model.supportedEffortLevels.length
        ? { supportedEffortLevels: model.supportedEffortLevels.filter((level): level is string => typeof level === "string" && Boolean(level.trim())) } : {}) });
  }
  return { models, defaultModel };
}

export function parseCodexModelCatalog(value: unknown): ProviderModelCatalog {
  const response = record(value);
  const input = Array.isArray(response.data) ? response.data : [];
  const models: ProviderModelOption[] = [];
  let defaultModel: string | null = null;
  for (const item of input) {
    const model = record(item);
    const id = text(model.model) ?? text(model.id);
    if (!id || model.hidden === true) continue;
    const displayName = text(model.displayName) ?? id;
    const isDefault = model.isDefault === true;
    const supportedEffortLevels = Array.isArray(model.supportedReasoningEfforts)
      ? model.supportedReasoningEfforts.map(item => text(record(item).reasoningEffort)).filter((level): level is string => level !== null) : [];
    const defaultEffortLevel = text(model.defaultReasoningEffort);
    models.push({ value: id, displayName, ...(isDefault ? { isDefault: true } : {}),
      ...(supportedEffortLevels.length ? { supportedEffortLevels } : {}),
      ...(defaultEffortLevel ? { defaultEffortLevel } : {}) });
    if (isDefault) defaultModel = id;
  }
  return { models, defaultModel };
}

export function parseAntigravityModelCatalog(value: unknown): ProviderModelCatalog {
  if (typeof value !== "string") return { models: [], defaultModel: null };
  const rows: Array<{ value: string; displayName: string; family: string; effort?: string }> = [];
  const familyEfforts = new Map<string, Set<string>>();
  for (const line of value.split(/\r?\n/)) {
    const match = /^([^\t\s]+)\t(.+)$/.exec(line.trim());
    if (!match) continue;
    const [, id, displayName] = match;
    const effortMatch = /^(.*)-(low|medium|high|xhigh|max)$/.exec(id!);
    const family = effortMatch?.[1] ?? id!;
    const effort = effortMatch?.[2];
    rows.push({ value: id!, displayName: displayName!, family, ...(effort ? { effort } : {}) });
    if (effort) {
      const efforts = familyEfforts.get(family) ?? new Set<string>();
      efforts.add(effort); familyEfforts.set(family, efforts);
    }
  }
  return { models: rows.map(row => ({ value: row.value, displayName: row.displayName,
    ...(familyEfforts.has(row.family) ? { supportedEffortLevels: [...familyEfforts.get(row.family)!] } : {}) })), defaultModel: null };
}
