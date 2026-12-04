import { ClaudeRuntime } from "./claude.js";
import { CodexRuntime } from "./codex.js";
import { AntigravityRuntime } from "./antigravity.js";
import { parseAntigravityModelCatalog, parseClaudeModelCatalog, parseCodexModelCatalog } from "./model-catalog.js";
import { parseAntigravityInitModel, parseClaudeInitModel, parseCodexModelEvent, parseCodexThreadModel } from "./reported-model.js";
import { findProviderExecutable } from "../paths.js";
import type { Provider, ProviderModelCatalog, RuntimeAdapter } from "../types.js";
import { PROVIDER_METADATA, type ProviderMetadata } from "./metadata.js";

export interface ProviderRegistryContext { dataDirectory: string; }
export interface RuntimeProviderDefinition {
  metadata: ProviderMetadata;
  createRuntime(context: ProviderRegistryContext): RuntimeAdapter;
  parseModelCatalog(value: unknown): ProviderModelCatalog;
  parseReportedModel(eventOrMethod: unknown, params?: unknown): string | null;
  findExecutable(env?: NodeJS.ProcessEnv): Promise<string>;
}

const runtimeProviders: Record<Provider, RuntimeProviderDefinition> = {
  claude: {
    metadata: PROVIDER_METADATA.claude,
    createRuntime: () => new ClaudeRuntime(),
    parseModelCatalog: parseClaudeModelCatalog,
    parseReportedModel: event => parseClaudeInitModel(event),
    findExecutable: env => findProviderExecutable("claude", env),
  },
  codex: {
    metadata: PROVIDER_METADATA.codex,
    createRuntime: ({ dataDirectory }) => new CodexRuntime(undefined, dataDirectory),
    parseModelCatalog: parseCodexModelCatalog,
    parseReportedModel: (method, params) => typeof method === "string"
      ? parseCodexModelEvent(method, params)
      : parseCodexThreadModel(method),
    findExecutable: env => findProviderExecutable("codex", env),
  },
  antigravity: {
    metadata: PROVIDER_METADATA.antigravity,
    createRuntime: () => new AntigravityRuntime(),
    parseModelCatalog: parseAntigravityModelCatalog,
    parseReportedModel: event => parseAntigravityInitModel(event),
    findExecutable: env => findProviderExecutable("antigravity", env),
  },
};

export function runtimeProviderDefinition(provider: Provider): RuntimeProviderDefinition {
  return runtimeProviders[provider];
}

export function createRuntimeRegistry(context: ProviderRegistryContext): Record<Provider, RuntimeAdapter> {
  return Object.fromEntries(Object.entries(runtimeProviders).map(([provider, definition]) =>
    [provider, definition.createRuntime(context)])) as Record<Provider, RuntimeAdapter>;
}

export function runtimeProviderIds(): Provider[] { return Object.keys(runtimeProviders) as Provider[]; }
