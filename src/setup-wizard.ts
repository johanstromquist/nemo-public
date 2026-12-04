import type { Provider, ProviderModelCatalog, RoleDefinition } from "./types.js";
import { RUNTIME_PROVIDER_IDS, providerMetadata } from "./provider/metadata.js";
import { modelForRole } from "./roles.js";

export const BUILTIN_SETUP_ROLES = ["nemo-control", "team-lead", "default-worker"] as const;
export type BuiltinSetupRole = typeof BUILTIN_SETUP_ROLES[number];
export type SetupProviderStatus = { installed: boolean; signedIn: boolean | null };
export type SetupProviderStatuses = Partial<Record<Provider, SetupProviderStatus>>;
export type SetupRoleSelections = Record<BuiltinSetupRole, Partial<Record<Provider, string>> & { defaultProvider?: Provider | undefined }>;
export type SetupChoiceConfirmation = {
  models: Partial<Record<Provider, string>>;
  confirmedProviders: Partial<Record<Provider, boolean>>;
  defaultProvider: Provider;
  confirmedDefault: boolean;
};
export type SetupChoiceConfirmations = Record<BuiltinSetupRole, SetupChoiceConfirmation>;

function activeProviders(providers: SetupProviderStatuses): Provider[] {
  return RUNTIME_PROVIDER_IDS.filter(provider => providers[provider]?.installed && providers[provider]?.signedIn === true);
}

export function setupRolesReady(roles: readonly RoleDefinition[], providers: SetupProviderStatuses): boolean {
  const active = activeProviders(providers);
  if (!active.length) return false;
  return BUILTIN_SETUP_ROLES.every(key => {
    const role = roles.find(item => item.key === key);
    return Boolean(role && active.every(provider => (modelForRole(provider, role) ?? "").trim())
      && role.defaultProvider && active.includes(role.defaultProvider)
      && (modelForRole(role.defaultProvider, role) ?? "").trim());
  });
}

export function setupConfirmationsMatch(roles: readonly RoleDefinition[], providers: SetupProviderStatuses, candidate: unknown): boolean {
  if (!candidate || typeof candidate !== "object") return false;
  const confirmations = candidate as Partial<SetupChoiceConfirmations>;
  const active = activeProviders(providers);
  if (!active.length) return false;
  return BUILTIN_SETUP_ROLES.every(key => {
    const role = roles.find(item => item.key === key);
    const confirmation = confirmations[key];
    if (!role || !confirmation || confirmation.confirmedDefault !== true || !confirmation.confirmedProviders
      || !confirmation.models || !role.defaultProvider || confirmation.defaultProvider !== role.defaultProvider || !active.includes(role.defaultProvider)) return false;
    return active.every(provider => confirmation.confirmedProviders[provider] === true
      && confirmation.models[provider] === (modelForRole(provider, role) ?? "")
      && Boolean(confirmation.models[provider]?.trim()));
  });
}

export function setupSelectionsReady(selections: SetupRoleSelections, providers: SetupProviderStatuses,
  confirmed: Record<BuiltinSetupRole, Partial<Record<Provider, boolean>>>, confirmedDefaults: Record<BuiltinSetupRole, boolean>): boolean {
  const active = activeProviders(providers);
  if (!active.length) return false;
  return BUILTIN_SETUP_ROLES.every(key => {
    const selection = selections[key];
    return active.every(provider => selection[provider]?.trim() && confirmed[key][provider])
      && Boolean(confirmedDefaults[key] && selection.defaultProvider && active.includes(selection.defaultProvider) && selection[selection.defaultProvider]?.trim());
  });
}

export function hasUnsetBuiltinRoleModels(roles: readonly RoleDefinition[], providers: SetupProviderStatuses): boolean {
  if (!activeProviders(providers).length) return false;
  return !setupRolesReady(roles, providers);
}

export function preselectedModels(catalogs: Partial<Record<Provider, ProviderModelCatalog>>): Record<BuiltinSetupRole, Record<Provider, string>> {
  const result: Record<BuiltinSetupRole, Record<Provider, string>> = {
    "nemo-control": emptyModels(),
    "team-lead": emptyModels(),
    "default-worker": emptyModels(),
  };
  for (const provider of RUNTIME_PROVIDER_IDS) {
    const catalog = catalogs[provider];
    if (!catalog) continue;
    const models = catalog.models.map(model => fullModelId(provider, model)).filter((model): model is string => Boolean(model));
    const reportedDefault = catalog.models.find(model => model.isDefault || model.value === catalog.defaultModel || model.resolvedModel === catalog.defaultModel);
    const preferred = reportedDefault ? fullModelId(provider, reportedDefault) : null;
    const choices = preferred ? [preferred, ...models.filter(model => model !== preferred)] : models;
    result["nemo-control"][provider] = choices[0] ?? "";
    result["team-lead"][provider] = choices[1] ?? choices[0] ?? "";
    result["default-worker"][provider] = choices.at(-1) ?? "";
  }
  return result;
}

export function builtinRoles(roles: readonly RoleDefinition[]): RoleDefinition[] {
  return BUILTIN_SETUP_ROLES.map(key => roles.find(role => role.key === key)).filter((role): role is RoleDefinition => Boolean(role));
}

export function fullModelId(provider: Provider, model: ProviderModelCatalog["models"][number]): string | null {
  const value = model.value.trim();
  if (provider === "antigravity") return value || null;
  if (providerMetadata(provider)?.id === "codex") return model.resolvedModel?.trim() || value || null;
  if (value.startsWith("claude-")) return value;
  const resolved = model.resolvedModel?.trim();
  return resolved?.startsWith("claude-") ? resolved : null;
}

function emptyModels(): Record<Provider, string> {
  return Object.fromEntries(RUNTIME_PROVIDER_IDS.map(provider => [provider, ""])) as Record<Provider, string>;
}
