function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null ? value as Record<string, unknown> : {};
}

function modelName(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const normalized = value.trim();
  return normalized ? normalized : null;
}

export function parseClaudeInitModel(event: unknown): string | null {
  const record = asRecord(event);
  if (record.type !== "system" || record.subtype !== "init") return null;
  return modelName(record.model);
}

export function parseAntigravityInitModel(event: unknown): string | null {
  const record = asRecord(event);
  if (record.type !== "init" && record.event !== "init") return null;
  const init = asRecord(record.init);
  return modelName(record.model) ?? modelName(init.model) ?? modelName(record.model_name) ?? modelName(init.model_name);
}

export function parseCodexThreadModel(response: unknown): string | null {
  const record = asRecord(response);
  const thread = asRecord(record.thread);
  return modelName(thread.model) ?? modelName(thread.modelSlug) ?? modelName(thread.model_slug);
}

export function parseCodexModelEvent(method: unknown, params: unknown): string | null {
  if (method !== "thread/started" && method !== "sessionConfigured" && method !== "session/configured") return null;
  const record = asRecord(params);
  if (method === "thread/started") return parseCodexThreadModel(record);
  return modelName(record.model) ?? parseCodexThreadModel(record) ?? modelName(asRecord(record.session).model);
}
