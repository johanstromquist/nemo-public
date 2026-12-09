import type { DashboardState, DashboardAgent } from "./dashboard-state.js";
import { chronologicalConversationTimeline, ConversationRequestOwner } from "./conversation-timeline.js";
import type { AgentRecord, ArtifactRecord, ChatAttachmentSummary, ConversationTimelineItem, ConversationTimelinePage, Provider, ProviderAccountStatus, ProviderModelCatalog, ProviderPlanStatus, ToolCallRecord } from "./types.js";
import { renderMarkdown } from "./markdown.js";
import { harnessChipLabel } from "./harness.js";
import { dashboardAgentDisplayName, effortBadgeLabel, permissionProfileLabel, providerPlanDisplay, resolveDisplayedModel, resolvePendingModel, seatEffortLevel } from "./model-display.js";
import { fullModelId, preselectedModels, setupSelectionsReady, type SetupChoiceConfirmations } from "./setup-wizard.js";
import { loadProviderModelCatalog, modelCatalogChoices, modelForSelection, type ModelSelectChoice } from "./dashboard-model-options.js";
import { ComposerDraftState } from "./composer-drafts.js";
import { DashboardSettings, type DashboardRemoteStatus } from "./dashboard-settings.js";
import { AUTO_EFFORT, rolesAvailableForAgent, modelForRole } from "./roles.js";
import { buildRestartCard, RESTART_CARD_DISMISSED_KEY } from "./dashboard-restart-card.js";
import { providerMetadata, RUNTIME_PROVIDER_IDS, isRuntimeProvider } from "./provider/metadata.js";
import { ContextMenu, effortMenuChoices, teamDecommissionOrder, type MenuItem } from "./dashboard-context-menu.js";

const session = document.querySelector<HTMLMetaElement>('meta[name="nemo-session"]')?.content ?? "";
const isRemoteSession = document.querySelector<HTMLMetaElement>('meta[name="nemo-remote-session"]')?.content === "true";
const MAX_SEAT_NAME_LENGTH = 200; // mirrors the server's rename limit
const isDesktopClient = (): boolean => !isRemoteSession && ["127.0.0.1", "localhost"].includes(window.location.hostname);
let modelPreviewActive = false;
let artifactPreviewRevision = 0;
let artifactPreviewController: AbortController | null = null;
let state: DashboardState | null = null;
/** Latest start-up health result per seat id, read by the seat rows. */
let seatHealth: DashboardState["health"] = {};
let selectedAgentId: string | null = null;
let activePanel = "overview";
type SetupStatus = { providers: Record<Provider, ProviderAccountStatus>; roles: DashboardState["roles"]; modelsUnset: boolean; needsControl: boolean; shouldOpen: boolean; projectRoot: string };
type SetupSelection = Record<Provider, string> & { defaultProvider?: Provider | undefined };
let setupStatus: SetupStatus | null = null;
let setupCatalogs: Partial<Record<Provider, ProviderModelCatalog>> = {};
const emptyProviderValues = <T>(value: T): Record<Provider, T> => Object.fromEntries(RUNTIME_PROVIDER_IDS.map(provider => [provider, value])) as Record<Provider, T>;
let setupSelections: Record<"nemo-control" | "team-lead" | "default-worker", SetupSelection> = {
  "nemo-control": { ...emptyProviderValues("") }, "team-lead": { ...emptyProviderValues("") }, "default-worker": { ...emptyProviderValues("") },
};
let setupProjectRoot = "";
let confirmedSetupModels: Record<"nemo-control" | "team-lead" | "default-worker", Record<Provider, boolean>> = {
  "nemo-control": emptyProviderValues(false), "team-lead": emptyProviderValues(false), "default-worker": emptyProviderValues(false),
};
let confirmedSetupDefaults: Record<"nemo-control" | "team-lead" | "default-worker", boolean> = {
  "nemo-control": false, "team-lead": false, "default-worker": false,
};
let setupStep: 1 | 2 | 3 = 1;
let setupBusy = false;
let setupTimer: number | undefined;
const conversations = new Map<string, ConversationTimelinePage[]>();
const conversationRequests = new ConversationRequestOwner();
const conversationNodes = new Map<string, Map<string, HTMLElement>>();
const conversationSignatures = new Map<string, string>();
const collapsedTeams = new Set<string>();
const agentRowNodes = new Map<string, HTMLButtonElement>();
const modelCatalogs = new Map<Provider, { expiresAt: number; request: Promise<ProviderModelCatalog> }>();
const inspectorSignatures = new Map<string, string>();
const composerDrafts = new ComposerDraftState();
const stagedAttachments = new Map<string, ChatAttachmentSummary[]>();
const attachmentObjectUrls = new Map<string, string>();
const attachmentObjectUrlRequests = new Map<string, Promise<string>>();
const retryingComposerFailureIds = new Set<number>();
let composerViewAgentId: string | null = null;
let composerFailuresSignature = "";
let treeStructureSignature = "";
const byId = <T extends HTMLElement>(id: string): T => {
  const value = document.getElementById(id);
  if (!value) throw new Error(`Dashboard element ${id} is missing.`);
  return value as T;
};
const node = <K extends keyof HTMLElementTagNameMap>(tag: K, text = ""): HTMLElementTagNameMap[K] => {
  const element = document.createElement(tag);
  element.textContent = text;
  return element;
};
const icon = (name: string, size = ""): SVGElement => {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("class", `icon${size ? ` ${size}` : ""}`);
  const use = document.createElementNS("http://www.w3.org/2000/svg", "use");
  use.setAttribute("href", `#i-${name}`);
  svg.append(use);
  return svg;
};
const notice = (message: string): void => { const root = byId("notice"); root.textContent = message; root.hidden = !message; };

async function request<T>(url: string, init?: RequestInit): Promise<T> {
  const headers = new Headers(init?.headers);
  if (init?.body) headers.set("Content-Type", "application/json");
  if (init?.method && init.method !== "GET") headers.set("X-Nemo-Session", session);
  const response = await fetch(url, { ...init, headers, credentials: "same-origin" });
  if (!response.ok) {
    let detail = "";
    try { detail = (await response.json() as { error?: string }).error ?? ""; } catch { detail = await response.text(); }
    throw new Error(detail || `Request failed (${response.status}).`);
  }
  return await response.json() as T;
}

function statusText(agent: DashboardAgent): string {
  if (agent.status === "working") return "Working now";
  if (agent.status === "finished") return agent.finishedReason ? `Finished · ${agent.finishedReason}` : "Finished";
  return "Ready to talk";
}

function modelLabel(agent: DashboardAgent): string {
  const names = state?.providerModelNames[agent.provider] ?? {};
  const running = resolveDisplayedModel(agent, state?.providerDefaults[agent.provider] ?? null, names);
  const pending = resolvePendingModel(agent, names);
  return pending ? `${agent.reportedModel ? `${running} running · ` : "Starting "} ${pending} next start` : running;
}

function defaultProjectWorkspace(): string {
  return setupStatus?.projectRoot || state?.agents.find(agent => agent.role === "master")?.workspace
    || state?.agents.find(agent => agent.id === selectedAgentId)?.workspace || "";
}

function loadModelCatalog(provider: Provider): Promise<ProviderModelCatalog> {
  const existing = modelCatalogs.get(provider);
  if (existing && existing.expiresAt > Date.now()) return existing.request;
  const pending = loadProviderModelCatalog(provider, setupStatus?.providers[provider].installed,
    requestedProvider => request<ProviderModelCatalog>(`/api/models/${requestedProvider}`));
  const entry = { expiresAt: Date.now() + 60_000, request: pending };
  modelCatalogs.set(provider, entry);
  void pending.catch(() => { if (modelCatalogs.get(provider) === entry) modelCatalogs.delete(provider); });
  return pending;
}

async function openSetupWizard(automatic = false): Promise<void> {
  setupStep = 1; setupBusy = false; setupCatalogs = {}; confirmedSetupModels = {
    "nemo-control": emptyProviderValues(false), "team-lead": emptyProviderValues(false), "default-worker": emptyProviderValues(false),
  };
  confirmedSetupDefaults = { "nemo-control": false, "team-lead": false, "default-worker": false };
  try {
    setupStatus = await request<SetupStatus>("/api/setup");
    setupProjectRoot = setupStatus.projectRoot;
    for (const provider of RUNTIME_PROVIDER_IDS) {
      if (!setupStatus.providers[provider].installed || setupStatus.providers[provider].signedIn !== true) continue;
      modelCatalogs.delete(provider); setupCatalogs[provider] = await loadModelCatalog(provider);
      const missingId = setupCatalogs[provider].models.find(model => !fullModelId(provider, model));
      if (missingId) throw new Error(`${provider} model catalog entry has no full ID: ${JSON.stringify(missingId)}`);
    }
    initializeSetupSelections();
    renderSetupWizard();
    byId("setup-wizard-backdrop").hidden = false;
  } catch (error) {
    notice(error instanceof Error ? `${automatic ? "Setup" : "Wizard"} could not load: ${error.message}` : "Setup could not load.");
  }
}

function initializeSetupSelections(): void {
  if (!setupStatus) return;
  for (const roleKey of ["nemo-control", "team-lead", "default-worker"] as const) {
    const saved = setupStatus.roles.find(item => item.key === roleKey);
    const models = Object.fromEntries(RUNTIME_PROVIDER_IDS.map(provider => {
      const stored = saved?.providerModels?.[provider] ?? (provider === "claude" ? saved?.claudeModel : provider === "codex" ? saved?.codexModel : "") ?? "";
      return [provider, stored ? resolveStoredModelId(provider, stored) : ""];
    })) as Record<Provider, string>;
    setupSelections[roleKey] = { defaultProvider: saved?.defaultProvider, ...models };
    confirmedSetupModels[roleKey] = Object.fromEntries(RUNTIME_PROVIDER_IDS.map(provider => [provider, Boolean(models[provider])])) as Record<Provider, boolean>;
    confirmedSetupDefaults[roleKey] = Boolean(saved?.defaultProvider);
  }
}

function resolveStoredModelId(provider: Provider, stored: string): string {
  const catalog = setupCatalogs[provider];
  const entry = catalog?.models.find(model => model.value === stored || model.resolvedModel === stored || fullModelId(provider, model) === stored);
  return entry ? fullModelId(provider, entry) ?? stored : stored;
}

function providerReady(provider: Provider): boolean {
  const status = setupStatus?.providers[provider];
  return Boolean(status?.installed && status.signedIn === true);
}

function renderModelChoices(select: HTMLSelectElement, provider: Provider, catalog: ProviderModelCatalog,
  selectedValue: string, leadingChoices: readonly ModelSelectChoice[] = [], savedChoiceBeforeModels = false): void {
  const result = modelCatalogChoices(provider, catalog, selectedValue, leadingChoices, savedChoiceBeforeModels);
  select.replaceChildren(...result.choices.map(choice => {
    const option = node("option", choice.label);
    option.value = choice.value;
    return option;
  }));
  select.value = result.selectedValue;
}

function providerDefaultLabel(provider: Provider, catalog: ProviderModelCatalog): string {
  if (!catalog.defaultModel) return "Unknown model";
  return catalog.models.find(model => model.value === catalog.defaultModel || model.resolvedModel === catalog.defaultModel)?.displayName
    ?? state?.providerModelNames[provider][catalog.defaultModel] ?? catalog.defaultModel;
}

function renderSetupWizard(): void {
  byId("setup-wizard-close").hidden = Boolean(setupStatus?.needsControl || setupStatus?.modelsUnset || !setupProjectRoot.trim());
  const root = byId("setup-wizard-content"); root.replaceChildren();
  const heading = node("h2", setupStep === 1 ? "Provider setup" : setupStep === 2 ? "Choose role models" : "Review and save"); heading.id = "setup-wizard-title"; root.append(heading);
  root.append(node("p", setupStep === 1 ? "Check provider availability and sign-in before selecting models."
    : setupStep === 2 ? "Choose a model for each signed-in provider and a default harness for every role. You can change every suggestion."
    : "Save these choices to the existing role settings."));
  if (setupStep === 1) renderProviderStep(root);
  else if (setupStep === 2) renderModelStep(root);
  else renderReviewStep(root);
  const actions = node("div"); actions.className = "setup-actions";
  if (setupStep > 1) { const back = node("button", "Back"); back.type = "button"; back.className = "button"; back.addEventListener("click", () => { setupStep = setupStep === 3 ? 2 : 1; renderSetupWizard(); }); actions.append(back); }
  if (setupStep < 3) {
    const next = node("button", setupStep === 1 ? "Choose models" : "Review"); next.type = "button"; next.className = "button primary";
    next.setAttribute("aria-busy", String(setupBusy));
    next.disabled = setupBusy || (setupStep === 1 && !Object.values(setupCatalogs).some(catalog => catalog?.models.length))
      || (setupStep === 1 && !setupProjectRoot.trim())
      || (setupStep === 2 && !setupSelectionsReady(setupSelections, setupStatus!.providers, confirmedSetupModels, confirmedSetupDefaults));
    next.addEventListener("click", () => { if (setupStep === 1) void saveProjectRootAndContinue(); else { setupStep = 3; renderSetupWizard(); } }); actions.append(next);
  } else {
    const save = node("button", "Save and finish"); save.type = "button"; save.className = "button primary";
    save.setAttribute("aria-busy", String(setupBusy));
    save.disabled = setupBusy || !setupProjectRoot.trim() || !setupSelectionsReady(setupSelections, setupStatus!.providers, confirmedSetupModels, confirmedSetupDefaults);
    save.addEventListener("click", () => { void saveSetupModels(); }); actions.append(save);
  }
  root.append(actions);
}

function renderProviderStep(root: HTMLElement): void {
  const project = node("label"); project.className = "field setup-project-root";
  project.append(node("span", "Project root"));
  const workspace = node("input"); workspace.type = "text"; workspace.value = setupProjectRoot; workspace.placeholder = "/path/to/your/project";
  workspace.setAttribute("aria-label", "Project root"); workspace.required = true;
  workspace.addEventListener("input", () => { setupProjectRoot = workspace.value; const next = root.parentElement?.querySelector<HTMLButtonElement>(".setup-actions button.primary"); if (next) next.disabled = !setupProjectRoot.trim() || setupBusy; });
  project.append(workspace); root.append(project);
  for (const provider of RUNTIME_PROVIDER_IDS) {
    const status = setupStatus?.providers[provider] ?? { installed: false, signedIn: null };
    const card = node("section"); card.className = "setup-provider";
    card.append(node("h3", providerMetadata(provider)?.displayName ?? provider));
    card.append(node("p", !status.installed ? "Not installed" : status.signedIn === true ? "Installed and signed in" : status.signedIn === false ? "Installed and signed out" : "Installed; sign-in status could not be confirmed."));
    const authMode = providerMetadata(provider)?.authMode;
    if (authMode === "terminal" && status.installed && status.signedIn !== true) {
      card.append(node("p", "Sign in with Claude Code in a terminal by running claude /login, then return here."));
    }
    if (status.diagnostic) card.append(node("p", status.diagnostic));
    if (authMode === "browser" && status.signedIn !== true) {
      const retry = node("button", providerMetadata(provider)?.authRetryLabel ?? "Retry provider check"); retry.className = "button"; retry.type = "button"; retry.disabled = setupBusy; retry.setAttribute("aria-busy", String(setupBusy));
      retry.addEventListener("click", () => { void retryCodexCheck(); }); card.append(retry);
    }
    if (authMode === "browser" && status.installed && status.signedIn !== true) {
      const login = node("button", `Sign in with ${providerMetadata(provider)?.displayName ?? provider}`); login.className = "button"; login.type = "button"; login.disabled = setupBusy; login.setAttribute("aria-busy", String(setupBusy));
      login.addEventListener("click", () => { void beginCodexLogin(); }); card.append(login);
      const info = setupStatus as SetupStatus & { codexLogin?: { status: string; authUrl?: string; error?: string; browserOpened?: boolean; browserError?: string } };
      if (info.codexLogin?.browserError) card.append(node("p", info.codexLogin.browserError));
      if (info.codexLogin?.browserOpened === false && info.codexLogin.authUrl) { const link = node("a", providerMetadata(provider)?.authLinkLabel ?? `${providerMetadata(provider)?.displayName ?? provider} sign-in`); link.href = info.codexLogin.authUrl; link.target = "_blank"; link.rel = "noopener noreferrer"; card.append(link); }
      if (info.codexLogin?.error) card.append(node("p", info.codexLogin.error));
      if (info.codexLogin?.status === "pending") card.append(node("p", "Complete sign-in in your browser. Nemo will confirm it here."));
    }
    root.append(card);
  }
}

function renderModelStep(root: HTMLElement): void {
  const suggestions = preselectedModels(setupCatalogs);
  for (const roleKey of ["nemo-control", "team-lead", "default-worker"] as const) {
    const role = setupStatus?.roles.find(item => item.key === roleKey); if (!role) continue;
    const activeProviders = (RUNTIME_PROVIDER_IDS).filter(providerReady);
    const card = node("section"); card.className = "setup-role";
    card.style.gridTemplateColumns = `repeat(${Math.max(1, activeProviders.length)}, minmax(0, 1fr))`;
    card.append(node("h3", role.name));
    for (const provider of activeProviders) {
      const field = node("label"); field.className = "field";
      field.append(node("span", providerMetadata(provider)?.modelLabel ?? `${provider} model`));
      const select = node("select");
      const catalog = setupCatalogs[provider];
      const selected = setupSelections[roleKey][provider];
      const suggested = suggestions[roleKey][provider];
      const choices = catalog ? {
        ...catalog,
        models: catalog.models.map(model => fullModelId(provider, model) === suggested
          ? { ...model, displayName: `${model.displayName} (suggested)` } : model),
      } : { models: [], defaultModel: null };
      renderModelChoices(select, provider, choices, selected, [{ value: "", label: "Choose a model" }], true);
      select.dataset.setupChoice = `${roleKey}-${provider}`;
      select.addEventListener("change", () => {
        const selection = setupSelections[roleKey];
        selection[provider] = select.value;
        confirmedSetupModels[roleKey][provider] = Boolean(select.value);
        if (!select.value && selection.defaultProvider === provider) selection.defaultProvider = undefined;
        renderSetupWizard();
        root.querySelector<HTMLSelectElement>(`[data-setup-choice="${roleKey}-${provider}"]`)?.focus();
      });
      field.append(select);
      const column = node("div");
      const defaultLabel = node("label", "Default");
      const radio = node("input"); radio.type = "radio"; radio.name = `default-${roleKey}`;
      radio.setAttribute("aria-label", `Default ${role.name}: ${providerMetadata(provider)?.displayName ?? provider}`);
      radio.checked = setupSelections[roleKey].defaultProvider === provider;
      radio.disabled = !selected;
      radio.addEventListener("change", () => {
        setupSelections[roleKey].defaultProvider = provider;
        confirmedSetupDefaults[roleKey] = true;
        renderSetupWizard();
        root.querySelector<HTMLInputElement>(`input[aria-label="Default ${role.name}: ${providerMetadata(provider)?.displayName ?? provider}"]`)?.focus();
      });
      defaultLabel.prepend(radio);
      const options = node("div"); options.className = "setup-model-options";
      options.append(defaultLabel);
      column.append(field, options); card.append(column);
    }
    root.append(card);
  }
}

async function saveProjectRootAndContinue(): Promise<void> {
  if (!setupProjectRoot.trim()) return;
  setupBusy = true; renderSetupWizard();
  try {
    const saved = await request<{ projectRoot: string }>("/api/setup/project-root", { method: "POST", body: JSON.stringify({ projectRoot: setupProjectRoot }) });
    setupProjectRoot = saved.projectRoot;
    if (setupStatus) setupStatus.projectRoot = saved.projectRoot;
    setupBusy = false; setupStep = 2; renderSetupWizard();
  } catch (error) { setupBusy = false; notice(error instanceof Error ? error.message : "Project root could not be saved."); renderSetupWizard(); }
}

function renderReviewStep(root: HTMLElement): void {
  root.append(node("p", `Project root: ${setupProjectRoot || "Not set"}`));
  const list = node("div"); list.className = "setup-review";
  for (const role of setupStatus?.roles.filter(item => ["nemo-control", "team-lead", "default-worker"].includes(item.key)) ?? []) {
    const selected = setupSelections[role.key as keyof typeof setupSelections];
    const choices = (RUNTIME_PROVIDER_IDS).filter(providerReady).map(provider => {
      const modelId = selected[provider];
      const model = setupCatalogs[provider]?.models.find(entry => fullModelId(provider, entry) === modelId);
      const label = providerMetadata(provider)?.displayName ?? provider;
      return `${label}: ${modelId ? model?.displayName ?? modelId : "Not set"}${selected.defaultProvider === provider ? " (default)" : ""}`;
    });
    list.append(node("p", `${role.name}: ${choices.join(" · ") || "No models available"}${!selected.defaultProvider || !providerReady(selected.defaultProvider) ? " · Choose a default" : ""}`));
  }
  root.append(list);
}

async function retryCodexCheck(): Promise<void> {
  setupBusy = true; renderSetupWizard();
  try {
    const status = await request<SetupStatus>("/api/setup");
    if (status.providers.codex.signedIn === true) await refreshCodexModelsAfterLogin(status);
    else if (setupStatus) setupStatus.providers.codex = status.providers.codex;
  } catch (error) { notice(error instanceof Error ? error.message : "Codex status could not be checked."); }
  finally { setupBusy = false; renderSetupWizard(); }
}

async function beginCodexLogin(): Promise<void> {
  setupBusy = true; renderSetupWizard();
  try {
    const result = await request<{ authUrl: string; status: "pending" | "signed-in"; browserOpened: boolean; browserError?: string }>("/api/setup/codex-login", { method: "POST", body: "{}" });
    const login = await request<{ status: string; authUrl?: string; error?: string; browserOpened?: boolean; browserError?: string }>("/api/setup/codex-login");
    setupStatus = await request<SetupStatus>("/api/setup");
    (setupStatus as SetupStatus & { codexLogin?: typeof login }).codexLogin = { ...login, ...(result.authUrl || login.authUrl ? { authUrl: result.authUrl || login.authUrl } : {}) };
    setupBusy = false; renderSetupWizard();
    if (login.status === "pending") pollCodexLogin(); else await refreshCodexModelsAfterLogin();
  } catch (error) { setupBusy = false; notice(error instanceof Error ? error.message : "Codex sign-in could not start."); renderSetupWizard(); }
}

function pollCodexLogin(): void {
  if (setupTimer !== undefined) window.clearTimeout(setupTimer);
  setupTimer = window.setTimeout(async () => {
    try {
      const login = await request<{ status: string; authUrl?: string; error?: string; browserOpened?: boolean; browserError?: string }>("/api/setup/codex-login");
      if (setupStatus) (setupStatus as SetupStatus & { codexLogin?: typeof login }).codexLogin = login;
      if (login.status === "pending") { renderSetupWizard(); pollCodexLogin(); return; }
      if (login.status === "signed-in") await refreshCodexModelsAfterLogin(); else renderSetupWizard();
    } catch { pollCodexLogin(); }
  }, 1000);
}

async function refreshCodexModelsAfterLogin(status?: SetupStatus): Promise<void> {
  try {
    setupStatus = status ?? await request<SetupStatus>("/api/setup");
    modelCatalogs.delete("codex"); setupCatalogs.codex = await loadModelCatalog("codex");
    const missingId = setupCatalogs.codex.models.find(model => !fullModelId("codex", model));
    if (missingId) throw new Error(`codex model catalog entry has no full ID: ${JSON.stringify(missingId)}`);
    for (const roleKey of ["nemo-control", "team-lead", "default-worker"] as const) {
      const saved = setupStatus.roles.find(item => item.key === roleKey);
      setupSelections[roleKey].codex = saved?.codexModel ? resolveStoredModelId("codex", saved.codexModel) : "";
      confirmedSetupModels[roleKey].codex = Boolean(setupSelections[roleKey].codex);
    }
    renderSetupWizard();
  } catch (error) {
    if (setupStatus) (setupStatus as SetupStatus & { codexLogin?: { error?: string } }).codexLogin = { error: error instanceof Error ? error.message : "Codex models could not be refreshed." };
    renderSetupWizard();
  }
}

async function saveSetupModels(): Promise<void> {
  if (!setupStatus) return;
  if (!setupProjectRoot.trim() || !setupSelectionsReady(setupSelections, setupStatus.providers, confirmedSetupModels, confirmedSetupDefaults)) {
    notice("Save a project root and choose the models and default harness for every role before continuing.");
    return;
  }
  setupBusy = true; renderSetupWizard();
  try {
    const confirmedChoices = {} as SetupChoiceConfirmations;
    for (const roleKey of ["nemo-control", "team-lead", "default-worker"] as const) {
      const role = setupStatus.roles.find(item => item.key === roleKey)!; const selected = setupSelections[roleKey];
      const defaultProvider = selected.defaultProvider;
      if (!defaultProvider) throw new Error("Choose a default harness for each role.");
      const providerModels = Object.fromEntries(RUNTIME_PROVIDER_IDS.map(provider => [provider,
        providerReady(provider) ? selected[provider] : role.providerModels?.[provider] ?? (provider === "claude" ? role.claudeModel : provider === "codex" ? role.codexModel : "") ?? ""])) as Record<Provider, string>;
      const saved = await request<DashboardState["roles"][number]>(`/api/roles/${encodeURIComponent(roleKey)}`, { method: "POST", body: JSON.stringify({ name: role.name, providerModels, defaultProvider, instructions: role.instructions }) });
      setupStatus.roles = setupStatus.roles.map(item => item.key === saved.key ? saved : item);
      if (state) state.roles = state.roles.map(item => item.key === saved.key ? saved : item);
      confirmedChoices[roleKey] = {
        models: Object.fromEntries(RUNTIME_PROVIDER_IDS.map(provider => [provider,
          saved.providerModels?.[provider] ?? (provider === "claude" ? saved.claudeModel : provider === "codex" ? saved.codexModel : "") ?? ""])) as Record<Provider, string>,
        confirmedProviders: { ...confirmedSetupModels[roleKey] },
        defaultProvider,
        confirmedDefault: confirmedSetupDefaults[roleKey],
      };
    }
    await finishSetup(confirmedChoices);
  } catch (error) { setupBusy = false; notice(error instanceof Error ? error.message : "Role models could not be saved."); renderSetupWizard(); }
}

async function finishSetup(confirmedChoices: SetupChoiceConfirmations): Promise<void> {
  try { await request("/api/setup/finish", { method: "POST", body: JSON.stringify({ confirmedChoices }) }); }
  catch (error) { setupBusy = false; notice(error instanceof Error ? error.message : "Setup could not be finished."); renderSetupWizard(); return; }
  setupBusy = false; byId("setup-wizard-backdrop").hidden = true;
  if (setupTimer !== undefined) window.clearTimeout(setupTimer);
  if (state && activePanel === "settings") settingsPanel.render(state);
}

function modelSelect(label: string, provider: Provider, value: string, loadCatalog: boolean): HTMLSelectElement {
  const wrapper = node("label"); wrapper.className = "field"; wrapper.append(node("span", label));
  const select = node("select");
  const defaultOption = node("option"); defaultOption.value = "";
  defaultOption.textContent = state?.providerDefaults[provider]
    ? state.providerModelNames[provider][state.providerDefaults[provider]!] ?? state.providerDefaults[provider]!
    : "Unknown model";
  select.append(defaultOption);
  if (value) { const saved = node("option", value); saved.value = value; select.append(saved); }
  select.value = value;
  const populate = (catalog: ProviderModelCatalog): void => {
    renderModelChoices(select, provider, catalog, select.value, [{ value: "", label: providerDefaultLabel(provider, catalog) }]);
  };
  if (loadCatalog) void loadModelCatalog(provider).then(populate).catch(error => {
    notice(error instanceof Error ? `Could not load ${provider} models: ${error.message}` : `Could not load ${provider} models.`);
  });
  wrapper.append(select);
  return select;
}

const settingsPanel = new DashboardSettings({
  getState: () => state,
  isActive: () => activePanel === "settings",
  byId,
  node,
  request,
  notice,
  modelSelect,
  loadModelCatalog,
  openSetupWizard: () => { void openSetupWizard(false); },
  isDesktop: isDesktopClient,
  onRemoteStatus: updateRemoteSessionBanner,
});

const mobileBackdrop = byId<HTMLButtonElement>("mobile-backdrop");
function syncMobileBackdrop(): void {
  const app = byId("app");
  mobileBackdrop.hidden = !app.classList.contains("sidebar-open") && !app.classList.contains("inspector-open");
}
function closeMobileOverlays(): void {
  byId("app").classList.remove("sidebar-open", "inspector-open");
  byId("inspector-toggle").classList.remove("active");
  syncMobileBackdrop();
}
byId<HTMLButtonElement>("menu-toggle").addEventListener("click", () => {
  const app = byId("app");
  app.classList.remove("inspector-open");
  byId("inspector-toggle").classList.remove("active");
  app.classList.toggle("sidebar-open");
  syncMobileBackdrop();
});
mobileBackdrop.addEventListener("click", closeMobileOverlays);
byId<HTMLElement>("remote-session-pill").hidden = !isRemoteSession;

function updateRemoteSessionBanner(status: DashboardRemoteStatus | null): void {
  const banner = byId("remote-session-banner");
  if (!isDesktopClient() || !status) { banner.hidden = true; return; }
  const recent = status.sessions.filter(item => item.active || Date.now() - item.lastActivity < 60_000);
  banner.hidden = recent.length === 0;
  byId("remote-session-device").textContent = recent.map(item => item.label).join(", ");
}

function makeAgentRow(agent: DashboardAgent, selected: boolean): HTMLButtonElement {
  let button = agentRowNodes.get(agent.id);
  if (!button) {
    button = node("button"); button.type = "button"; button.dataset.agentId = agent.id;
    button.addEventListener("click", () => { selectedAgentId = agent.id; closeMobileOverlays(); render(state!); void refreshConversation(agent.id); byId<HTMLTextAreaElement>("message-input").focus(); });
    agentRowNodes.set(agent.id, button);
  }
  updateAgentRow(button, agent, selected);
  return button;
}

function updateAgentRow(button: HTMLButtonElement, agent: DashboardAgent, selected: boolean): void {
  const rowClass = `tree-row${selected ? " selected" : ""}`;
  if (button.className !== rowClass) button.className = rowClass;
  const current = selected ? "true" : "false";
  if (button.getAttribute("aria-current") !== current) button.setAttribute("aria-current", current);
  let avatar = button.querySelector<HTMLElement>(".tree-avatar");
  if (!avatar) { avatar = node("span"); button.append(avatar); }
  const avatarClass = `tree-avatar ${agent.role}`;
  if (avatar.className !== avatarClass) avatar.className = avatarClass;
  const displayName = dashboardAgentDisplayName(agent);
  const avatarText = initials(displayName);
  if (avatar.textContent !== avatarText) avatar.textContent = avatarText;
  let copy = button.querySelector<HTMLElement>(".tree-copy");
  if (!copy) { copy = node("span"); copy.className = "tree-copy"; button.append(copy); }
  let name = copy.querySelector<HTMLElement>(".tree-name");
  if (!name) { name = node("span"); name.className = "tree-name"; copy.append(name); }
  if (name.textContent !== displayName) name.textContent = displayName;
  let subtitle = copy.querySelector<HTMLElement>(".tree-sub");
  if (!subtitle) { subtitle = node("span"); subtitle.className = "tree-sub"; copy.append(subtitle); }
  let dot = subtitle.querySelector<HTMLElement>(".status-dot");
  if (!dot) { dot = node("i"); dot.setAttribute("aria-hidden", "true"); subtitle.prepend(dot); }
  const dotClass = `status-dot ${agent.status}`;
  if (dot.className !== dotClass) dot.className = dotClass;
  let status = subtitle.querySelector<HTMLElement>(".tree-status-text");
  if (!status) { status = node("span"); status.className = "tree-status-text"; subtitle.append(status); }
  const statusValue = statusText(agent);
  if (status.textContent !== statusValue) status.textContent = statusValue;
  const label = harnessChipLabel(agent.provider);
  let chip = button.querySelector<HTMLElement>(".harness-chip");
  if (label) {
    if (!chip) { chip = node("span"); chip.className = "harness-chip"; subtitle.append(chip); }
    if (chip.textContent !== label) chip.textContent = label;
  } else chip?.remove();
  let roleModel = subtitle.querySelector<HTMLElement>(".agent-role-model");
  if (!roleModel) { roleModel = node("span"); roleModel.className = "agent-role-model"; subtitle.append(roleModel); }
  const roleName = state?.roles.find(role => role.key === agent.assignedRole)?.name ?? agent.assignedRole;
  const compactRole = roleName === "Default Worker" ? "Default" : roleName;
  const roleModelText = `${compactRole} · ${modelLabel(agent)}`;
  if (roleModel.textContent !== roleModelText) roleModel.textContent = roleModelText;
  let effortBadge = subtitle.querySelector<HTMLElement>(".agent-effort-badge");
  if (!effortBadge) { effortBadge = node("span"); effortBadge.className = "agent-effort-badge"; subtitle.append(effortBadge); }
  const effortText = effortBadgeLabel(seatEffortLevel(agent, state?.roles.find(role => role.key === agent.assignedRole)));
  if (effortBadge.textContent !== effortText) effortBadge.textContent = effortText;
  // Muted ✓ when the zero-token start-up check passed, amber ⚠ when it found something; the row tooltip lists the reasons.
  const health = seatHealth[agent.id];
  let healthMark = subtitle.querySelector<HTMLElement>(".seat-health");
  if (!health) healthMark?.remove();
  else {
    if (!healthMark) { healthMark = node("span"); healthMark.setAttribute("aria-hidden", "true"); subtitle.append(healthMark); }
    const markClass = `seat-health ${health.status}`;
    if (healthMark.className !== markClass) healthMark.className = markClass;
    const markText = health.status === "ok" ? "✓" : "⚠";
    if (healthMark.textContent !== markText) healthMark.textContent = markText;
  }
  const healthTitle = health?.status === "warn" ? `Health check: ${health.reasons.join("; ")}` : health ? "Health check passed" : "";
  if (button.title !== healthTitle) button.title = healthTitle;
}

function initials(value: string): string {
  const parts = value.trim().split(/\s+/).filter(Boolean);
  return (parts.length > 1 ? `${parts[0]![0]}${parts[1]![0]}` : value.slice(0, 1)).toUpperCase();
}

function renderTree(current: DashboardState): void {
  const root = byId("agent-tree");
  const structure = JSON.stringify([
    current.teams.map(team => [team.id, team.name, team.leadId]),
    current.agents.map(agent => [agent.id, agent.teamId, agent.parentId, agent.role]),
    [...collapsedTeams].sort(),
  ]);
  if (structure === treeStructureSignature) {
    for (const agent of current.agents) {
      const row = agentRowNodes.get(agent.id);
      if (row) updateAgentRow(row, agent, selectedAgentId === agent.id);
    }
    return;
  }
  // A rename or move can reorder rows, which rebuilds the tree and would drop keyboard focus; remember the focused row and restore it afterwards.
  const focused = root.contains(document.activeElement) ? (document.activeElement as HTMLElement).dataset : null;
  const focusedAgent = focused?.agentId; const focusedTeam = focused?.teamId;
  root.replaceChildren();
  const agents = current.agents;
  const master = agents.find(agent => agent.role === "master");
  if (master) root.append(makeAgentRow(master, selectedAgentId === master.id));
  for (const team of current.teams) {
    const group = node("div"); group.className = "tree-group";
    const row = node("button"); row.type = "button"; row.className = "tree-row team-row"; row.dataset.teamId = team.id;
    const chevron = icon("chevron", "small"); chevron.style.transform = collapsedTeams.has(team.id) ? "rotate(-90deg)" : "";
    const teamIcon = icon("team", "small"); teamIcon.style.color = "var(--accent)";
    row.append(chevron, teamIcon, node("span", team.name));
    row.addEventListener("click", () => { collapsedTeams.has(team.id) ? collapsedTeams.delete(team.id) : collapsedTeams.add(team.id); render(state!); });
    group.append(row);
    if (!collapsedTeams.has(team.id)) {
      const members = node("div"); members.className = "team-members";
      const teamAgents = agents.filter(agent => agent.teamId === team.id);
      const lead = teamAgents.find(agent => agent.role === "lead" && (!team.leadId || agent.id === team.leadId));
      if (lead) {
        members.append(makeAgentRow(lead, selectedAgentId === lead.id));
        const workers = teamAgents.filter(agent => agent.role === "worker" && agent.parentId === lead.id);
        if (workers.length) { const nested = node("div"); nested.className = "tree-indent"; for (const worker of workers) nested.append(makeAgentRow(worker, selectedAgentId === worker.id)); members.append(nested); }
      }
      const placed = new Set([lead?.id, ...teamAgents.filter(agent => agent.role === "worker" && agent.parentId === lead?.id).map(agent => agent.id)]);
      const otherMembers = teamAgents.filter(agent => !placed.has(agent.id));
      if (otherMembers.length) { const nested = node("div"); nested.className = "tree-indent"; for (const agent of otherMembers) nested.append(makeAgentRow(agent, selectedAgentId === agent.id)); members.append(nested); }
      if (!teamAgents.length) { const blank = node("div", "No agents yet"); blank.className = "tree-sub"; blank.style.padding = "5px 10px 8px 27px"; members.append(blank); }
      group.append(members);
    }
    root.append(group);
  }
  const assigned = new Set([master?.id, ...current.teams.flatMap(team => agents.filter(agent => agent.teamId === team.id).map(agent => agent.id))]);
  const otherAgents = agents.filter(agent => !assigned.has(agent.id));
  if (otherAgents.length) { const heading = node("div", "Other agents"); heading.className = "tree-sub"; heading.style.padding = "8px 10px"; root.append(heading); for (const agent of otherAgents) root.append(makeAgentRow(agent, selectedAgentId === agent.id)); }
  const currentIds = new Set(agents.map(agent => agent.id));
  for (const [id, row] of agentRowNodes) if (!currentIds.has(id)) { row.remove(); agentRowNodes.delete(id); }
  treeStructureSignature = structure;
  if (focusedAgent) agentRowNodes.get(focusedAgent)?.focus();
  else if (focusedTeam) root.querySelector<HTMLElement>(`[data-team-id="${CSS.escape(focusedTeam)}"]`)?.focus();
}

// ---- Context menu on conversation-tree rows (seat and team rows only; messages have none). ----
const treeMenu = new ContextMenu();
const MENU_ROLE_MODEL = "__role_model__";

async function stopAgentById(id: string): Promise<void> { await request(`/api/agents/${encodeURIComponent(id)}/stop`, { method: "POST", body: "{}" }); }
async function copyText(text: string, what: string): Promise<void> {
  try { await navigator.clipboard.writeText(text); notice(`${what} copied.`); } catch { notice(`${what} could not be copied.`); }
}
/** Posts one menu action and reports its success or the server's refusal as a notice. */
async function menuAction(route: string, body: unknown, success: string, failure: string): Promise<void> {
  try { await request(route, { method: "POST", body: JSON.stringify(body) }); notice(success); }
  catch (error) { notice(error instanceof Error ? error.message : failure); }
}

function seatMenuItems(agent: DashboardAgent): MenuItem[] {
  const provider = agent.provider;
  const effectiveModel = agent.reportedModel ?? agent.model ?? "";
  const id = encodeURIComponent(agent.id);
  const lead = agent.teamId ? state?.teams.find(team => team.id === agent.teamId)?.leadId === agent.id : false;
  const items: MenuItem[] = [
    { label: "Open in Overview", run: () => {
      selectedAgentId = agent.id; render(state!); void refreshConversation(agent.id);
      byId("app").classList.add("inspector-open"); byId("inspector-toggle").classList.add("active");
      document.querySelector<HTMLButtonElement>('.inspector-tab[data-panel="overview"]')?.click();
    } },
  ];
  // Rename, team and history actions are desktop-only on the server, so a paired remote browser does not offer them.
  if (!isRemoteSession && agent.role !== "master") {
    items.push(
      { label: "Rename", separatorBefore: true, input: { value: agent.name, label: "Rename seat", maxLength: MAX_SEAT_NAME_LENGTH,
        onSubmit: name => menuAction(`/api/agents/${id}/name`, { name }, `Renamed to ${name}.`, "Could not rename the seat.") } },
      { label: "Move to team", children: () => [
        ...(state?.teams ?? []).map(team => ({ label: team.name, checked: agent.teamId === team.id,
          ...(lead && agent.teamId !== team.id ? { disabled: true, hint: "lead" } : {}),
          run: () => menuAction(`/api/agents/${id}/team`, { teamId: team.id }, `${agent.name} moved to ${team.name}.`, "Could not move the seat.") })),
        { label: "No team", checked: agent.teamId === null, ...(lead ? { disabled: true, hint: "lead" } : {}),
          run: () => menuAction(`/api/agents/${id}/team`, { teamId: null }, `${agent.name} has no team.`, "Could not move the seat.") },
      ] },
    );
    if (agent.teamId && !lead) items.push({ label: "Make team lead", run: () => menuAction(`/api/teams/${encodeURIComponent(agent.teamId!)}/lead`, { agentId: agent.id },
      `${agent.name} is now team lead.`, "Could not set the lead.") });
  }
  items.push(
    { label: "Effort", separatorBefore: true, children: async () => {
      const catalog = await loadModelCatalog(provider);
      const levels = modelForSelection(provider, catalog, effectiveModel)?.supportedEffortLevels ?? [];
      if (!levels.length) return [{ label: "This model has no effort levels", disabled: true }];
      return effortMenuChoices(levels, agent.effort, agent.effortOverride).map(choice => ({
        label: choice.label, checked: choice.checked, run: async () => { await updateAgentPreferences(agent, { effort: choice.value }); },
      }));
    } },
    { label: "Harness", children: () => RUNTIME_PROVIDER_IDS.filter(other => other !== provider).map(other => {
      const name = providerMetadata(other)?.displayName ?? other;
      return { label: name,
        confirm: { text: `Switch ${dashboardAgentDisplayName(agent)} from ${providerMetadata(provider)?.displayName ?? provider} to ${name}? The conversation is kept; the seat restarts on ${name} with its role’s model.`, confirmLabel: `Switch to ${name}` },
        run: () => menuAction(`/api/agents/${id}/runtime`, { provider: other, model: null }, "Harness and model saved.", "The harness could not be changed.") };
    }) },
    { label: "Model", children: async () => {
      const catalog = await loadModelCatalog(provider);
      const selected = agent.modelOverride && agent.model ? agent.model : MENU_ROLE_MODEL;
      const { choices, selectedValue } = modelCatalogChoices(provider, catalog, selected, [{ value: MENU_ROLE_MODEL, label: "Use role’s model" }]);
      return choices.map(choice => ({ label: choice.label, checked: choice.value === selectedValue,
        run: async () => { await updateAgentPreferences(agent, { model: choice.value === MENU_ROLE_MODEL ? null : choice.value }); } }));
    } },
    { label: "Copy ID", separatorBefore: true, run: () => copyText(agent.id, "Agent ID") },
    { label: "Copy workspace path", run: () => copyText(agent.workspace, "Workspace path") },
  );
  if (!isRemoteSession && agent.role !== "master") items.push({ label: "Archive history", separatorBefore: true,
    confirm: { text: `Archive earlier history of ${dashboardAgentDisplayName(agent)}? Older records move to an archive and the seat resumes without replaying a turn.`, confirmLabel: "Archive history" },
    run: async () => {
      try {
        const result = await request<{ rotated: boolean }>(`/api/agents/${id}/archive-history`, { method: "POST", body: "{}" });
        notice(result.rotated ? `${agent.name} history archived.` : "No safe checkpoint yet; nothing archived.");
      } catch (error) { notice(error instanceof Error ? error.message : "Could not archive history."); }
    } });
  if (agent.role !== "master") items.push({ label: "Decommission", danger: true, separatorBefore: true,
    confirm: { text: `Decommission ${dashboardAgentDisplayName(agent)}? Its conversation is kept; the seat stops.`, confirmLabel: "Decommission" },
    run: async () => {
      try { await stopAgentById(agent.id); notice(`${agent.name} decommissioned.`); }
      catch (error) { notice(error instanceof Error ? error.message : "Could not decommission agent."); }
    } });
  return items;
}

function teamMenuItems(team: DashboardState["teams"][number], members: DashboardAgent[]): MenuItem[] {
  const collapsed = collapsedTeams.has(team.id);
  const candidates = members.filter(member => member.role !== "master");
  return [
    { label: collapsed ? "Expand" : "Collapse", run: () => { collapsed ? collapsedTeams.delete(team.id) : collapsedTeams.add(team.id); render(state!); } },
    ...(!isRemoteSession && candidates.length ? [{ label: "Set team lead", children: () => candidates.map(member => ({
      label: member.name, checked: member.id === team.leadId,
      run: () => menuAction(`/api/teams/${encodeURIComponent(team.id)}/lead`, { agentId: member.id }, `${member.name} is now lead of ${team.name}.`, "Could not set the lead.") })) } satisfies MenuItem] : []),
    ...(members.length ? [{ label: "Decommission team", danger: true, separatorBefore: true,
      confirm: { text: `Decommission ${team.name}? Its ${members.length} seat${members.length === 1 ? "" : "s"} stop, workers first and the lead last.`, confirmLabel: "Decommission team" },
      run: async () => {
        // Workers first, then the lead; stop at the first failure so the lead is never stopped while workers still run.
        for (const id of teamDecommissionOrder(members)) {
          try { await stopAgentById(id); }
          catch (error) { notice(error instanceof Error ? error.message : "Could not decommission the team."); return; }
        }
        notice(`${team.name} decommissioned.`);
      } } satisfies MenuItem] : []),
  ];
}

function openTreeMenu(row: HTMLElement, x: number, y: number): void {
  const agentId = row.dataset.agentId; const teamId = row.dataset.teamId;
  let items: MenuItem[] = []; let back: () => HTMLElement | null = () => null;
  if (agentId) {
    const agent = state?.agents.find(item => item.id === agentId); if (!agent) return;
    items = seatMenuItems(agent); back = () => agentRowNodes.get(agentId) ?? null;
  } else if (teamId && state) {
    const team = state.teams.find(item => item.id === teamId); if (!team) return;
    items = teamMenuItems(team, state.agents.filter(item => item.teamId === teamId));
    back = () => byId("agent-tree").querySelector<HTMLElement>(`[data-team-id="${CSS.escape(teamId)}"]`);
  } else return;
  treeMenu.open(items, x, y, back);
}

{
  const tree = byId("agent-tree");
  const rowOf = (event: Event): HTMLElement | null => (event.target as HTMLElement).closest<HTMLElement>(".tree-row[data-agent-id], .tree-row[data-team-id]");
  tree.addEventListener("contextmenu", event => {
    const row = rowOf(event); if (!row) return;
    event.preventDefault();
    const box = row.getBoundingClientRect();
    // Keyboard-initiated contextmenu events carry no useful pointer position, so anchor to the row.
    const fromKeyboard = event.clientX === 0 && event.clientY === 0;
    openTreeMenu(row, fromKeyboard ? box.left + 24 : event.clientX, fromKeyboard ? box.bottom : event.clientY);
  });
  tree.addEventListener("keydown", event => {
    if (!(event.key === "ContextMenu" || (event.key === "F10" && event.shiftKey))) return;
    const row = rowOf(event); if (!row) return;
    event.preventDefault();
    const box = row.getBoundingClientRect();
    openTreeMenu(row, box.left + 24, box.bottom);
  });
}

function renderHeader(agent: DashboardAgent | undefined): void {
  const name = byId("active-name"); const avatar = byId("active-avatar"); const role = byId("active-role"); const activity = byId("active-activity"); const model = byId("active-model"); const dot = byId("active-dot");
  const input = byId<HTMLTextAreaElement>("message-input");
  const nextAgentId = agent?.id ?? null;
  const changedAgent = composerViewAgentId !== nextAgentId;
  const draft = composerDrafts.selectAgent(nextAgentId, input.value);
  composerViewAgentId = nextAgentId;
  if (input.value !== draft) input.value = draft;
  renderStagedAttachments(agent?.id ?? null);
  renderFailedComposerMessages(agent?.id ?? null);
  if (changedAgent) notice("");
  if (!agent) {
    name.textContent = "Nemo"; avatar.textContent = "N"; avatar.className = "agent-avatar master";
    role.textContent = "Local workspace"; activity.textContent = "Start a master from your terminal"; model.textContent = ""; dot.className = "status-dot";
    byId<HTMLButtonElement>("send-button").disabled = true;
    byId<HTMLTextAreaElement>("message-input").disabled = true;
    return;
  }
  name.textContent = dashboardAgentDisplayName(agent); avatar.textContent = initials(name.textContent); avatar.className = `agent-avatar ${agent.role}`;
  role.textContent = state?.roles.find(item => item.key === agent.assignedRole)?.name ?? agent.assignedRole;
  activity.textContent = statusText(agent); model.textContent = modelLabel(agent); dot.className = `status-dot ${agent.status}`;
  byId<HTMLTextAreaElement>("message-input").placeholder = `Message ${agent.name}…`;
  const stopped = agent.status === "finished";
  byId<HTMLButtonElement>("send-button").disabled = stopped;
  byId<HTMLTextAreaElement>("message-input").disabled = stopped;
}

function renderFailedComposerMessages(agentId: string | null): void {
  const root = byId("composer-failures");
  const failures = composerDrafts.failedFor(agentId);
  const signature = JSON.stringify([agentId, failures.map(failure => [failure.id, failure.text, failure.error, retryingComposerFailureIds.has(failure.id)])]);
  if (signature === composerFailuresSignature) return;
  composerFailuresSignature = signature;
  root.replaceChildren();
  root.hidden = failures.length === 0;
  for (const failure of failures) {
    const card = node("section"); card.className = "composer-failure";
    const heading = node("div"); heading.className = "composer-failure-head";
    heading.append(node("strong", "Message not sent"), node("span", failure.error));
    heading.lastElementChild!.className = "composer-failure-error";
    const actions = node("div"); actions.className = "composer-failure-actions";
    const busy = retryingComposerFailureIds.has(failure.id);
    const retry = node("button", busy ? "Retrying…" : "Retry"); retry.type = "button"; retry.disabled = busy; retry.setAttribute("aria-busy", String(busy));
    retry.addEventListener("click", () => {
      if (!agentId || retryingComposerFailureIds.has(failure.id)) return;
      retryingComposerFailureIds.add(failure.id);
      renderFailedComposerMessages(agentId);
      void sendComposerMessage(agentId, failure.text, failure.id).finally(() => {
        retryingComposerFailureIds.delete(failure.id);
        if (selectedAgentId === agentId) renderFailedComposerMessages(agentId);
      });
    });
    const dismiss = node("button", "Dismiss"); dismiss.type = "button"; dismiss.disabled = busy;
    dismiss.addEventListener("click", () => { if (agentId && !retryingComposerFailureIds.has(failure.id)) { composerDrafts.dismiss(agentId, failure.id); renderFailedComposerMessages(agentId); } });
    actions.append(retry, dismiss); heading.append(actions);
    const details = node("details");
    details.append(node("summary", "Show failed message"));
    const text = node("pre", failure.text); details.append(text);
    card.append(heading, details); root.append(card);
  }
}

function timeLabel(value: string): string {
  const date = new Date(value.includes("T") ? value : `${value.replace(" ", "T")}Z`);
  return Number.isNaN(date.valueOf()) ? "" : date.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
}

function renderConversation(current: DashboardState, agent: DashboardAgent | undefined,
  timeline = agent ? chronologicalConversationTimeline(conversations.get(agent.id) ?? []) : []): void {
  const scroll = byId("conversation-scroll");
  const root = byId("conversation");
  // Opening a different seat always lands on its latest reply; otherwise only follow when the user is already near the bottom.
  const followLatest = root.dataset.agentId !== (agent?.id ?? "__welcome__") || scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight < 100;
  const historyButton = byId<HTMLButtonElement>("load-older");
  const key = agent?.id ?? "__welcome__";
  if (!conversationNodes.has(key)) conversationNodes.set(key, new Map());
  const elements = conversationNodes.get(key)!;
  if (!agent) {
    historyButton.hidden = true;
    if (root.dataset.agentId !== key) { root.replaceChildren(); elements.clear(); root.dataset.agentId = key; }
    const welcome = node("div"); welcome.className = "welcome";
    const mark = node("div", "N"); mark.className = "welcome-mark";
    const heading = node("h2", "Your work, in conversation.");
    const description = node("p", "Start Nemo from your terminal. Once an agent is ready, you can continue the conversation here and message any lead or worker directly.");
    if (!root.firstElementChild) { welcome.append(mark, heading, description); root.append(welcome); } return;
  }
  if (root.dataset.agentId !== agent.id) { root.replaceChildren(); root.dataset.agentId = agent.id; }
  const welcomeElement = elements.get(`welcome:${agent.id}`);
  const pages = conversations.get(agent.id) ?? [];
  historyButton.hidden = !pages.at(-1)?.nextCursor;
  historyButton.disabled = conversationRequests.isPending(agent.id, "older");
  historyButton.setAttribute("aria-busy", String(historyButton.disabled));
  historyButton.textContent = historyButton.disabled ? "Loading history…" : "Load older history";
  if (!timeline.length) {
    const welcome = node("div"); welcome.className = "welcome";
    const mark = node("div", initials(agent.name)); mark.className = "welcome-mark";
    const welcomeKey = `welcome:${agent.id}`;
    let welcomeNode = elements.get(welcomeKey);
    if (!welcomeNode) { welcome.append(mark, node("h2", `Talk with ${agent.name}`), node("p", "Send a message to continue this agent’s conversation.")); elements.set(welcomeKey, welcome); welcomeNode = welcome; }
    if (!welcomeNode.isConnected) root.append(welcomeNode); return;
  }
  if (welcomeElement) { welcomeElement.remove(); elements.delete(`welcome:${agent.id}`); }
  const live = new Set<string>();
  const agentNames = timeline.some(item => item.kind === "message")
    ? new Map(current.agents.map(value => [value.id, value.name])) : null;
  for (const item of timeline) {
    const itemKey = timelineItemKey(item);
    live.add(itemKey);
    const existing = elements.get(itemKey);
    if (item.kind === "entry") {
      const entry = item.entry;
      if (entry.kind === "tool_call" && entry.toolCall) {
        if (existing instanceof HTMLDetailsElement) updateToolChip(existing, entry.toolCall);
        else elements.set(itemKey, createToolChip(entry.toolCall));
        continue;
      }
      if (!existing) {
        const row = node("article"); row.className = `entry ${entry.role}`;
        const avatar = node("span", entry.role === "user" ? "Y" : initials(agent.name)); avatar.className = "entry-avatar";
        const body = node("div"); body.className = "entry-body";
        const label = node("div"); label.className = "entry-label";
        label.append(node("strong", entry.role === "user" ? "You" : agent.name), node("time", timeLabel(entry.createdAt)));
        const text = node("div"); text.className = "entry-text";
        if (entry.status === "failed" || entry.role === "user") text.textContent = entry.text;
        else text.innerHTML = renderMarkdown(entry.text);
        body.append(label, text); row.append(avatar, body); elements.set(itemKey, row);
      }
      // A rename changes names on cards already drawn, so refresh them in place.
      const nameLabel = elements.get(itemKey)?.querySelector<HTMLElement>(".entry-label strong");
      if (nameLabel && entry.role !== "user" && nameLabel.textContent !== agent.name) nameLabel.textContent = agent.name;
      const messageRow = elements.get(itemKey);
      const messageBody = messageRow?.querySelector<HTMLElement>(".entry-body");
      if (messageBody) syncMessageAttachmentChips(messageBody, entry.attachments ?? []);
    } else {
      const message = item.message;
      const cardTitle = `${agentNames?.get(message.senderId) ?? "Agent"} → ${agentNames?.get(message.recipientId) ?? "Agent"}`;
      const cardLabel = existing?.querySelector<HTMLElement>("summary > span");
      if (cardLabel && cardLabel.textContent !== cardTitle) cardLabel.textContent = cardTitle;
      if (!existing) {
        const details = node("details"); details.className = "activity-details";
        const summary = node("summary"); summary.append(icon("worker", "small"), node("span", cardTitle), node("time", timeLabel(message.createdAt)));
        const content = node("div"); content.className = "activity-content";
        const entry = node("div"); entry.className = "activity-item";
        const strong = node("strong", "Team activity"); const paragraph = node("p"); paragraph.innerHTML = renderMarkdown(message.text);
        entry.append(strong, paragraph); content.append(entry); details.append(summary, content); elements.set(itemKey, details);
      }
    }
  }
  for (let index = 0; index < timeline.length; index++) {
    const item = timeline[index]!;
    const element = elements.get(timelineItemKey(item));
    const next = root.children[index] ?? null;
    if (element && element !== next) root.insertBefore(element, next);
  }
  for (const [oldKey, element] of elements) if (!live.has(oldKey)) { element.remove(); elements.delete(oldKey); }
  conversationSignatures.set(agent.id, signature(timeline));
  if (followLatest) requestAnimationFrame(() => { scroll.scrollTop = scroll.scrollHeight; });
}

function prettyToolValue(value: unknown): string {
  if (value === null || value === undefined) return "";
  try { return JSON.stringify(value, null, 2); } catch { return String(value); }
}

function createToolChip(toolCall: ToolCallRecord): HTMLDetailsElement {
  const details = node("details"); details.className = "tool-call-chip";
  const summary = node("summary"); summary.append(node("span", toolCall.name));
  const status = node("span"); status.className = "tool-call-status"; summary.append(status);
  const body = node("div"); body.className = "tool-call-body";
  const argsTitle = node("strong", "Arguments"); const args = node("pre"); args.className = "tool-call-arguments";
  const resultTitle = node("strong", "Result"); const result = node("pre"); result.className = "tool-call-result";
  const truncation = node("span", "Stored result was truncated to 64 KiB."); truncation.className = "tool-call-truncated";
  const expand = node("button", "Show all stored output"); expand.type = "button"; expand.className = "tool-call-expand";
  expand.addEventListener("click", () => {
    result.textContent = expand.dataset.fullResult ?? "";
    expand.dataset.expanded = "true";
    expand.hidden = true;
  });
  body.append(argsTitle, args, resultTitle, result, truncation, expand); details.append(summary, body);
  updateToolChip(details, toolCall);
  return details;
}

function updateToolChip(details: HTMLDetailsElement, toolCall: ToolCallRecord): void {
  const name = details.querySelector<HTMLElement>("summary span");
  if (name) setTextIfChanged(name, toolCall.name);
  const status = details.querySelector<HTMLElement>(".tool-call-status");
  if (status) setTextIfChanged(status, toolCall.status);
  const args = details.querySelector<HTMLElement>(".tool-call-arguments");
  if (args && toolCall.arguments !== null) setTextIfChanged(args, prettyToolValue(toolCall.arguments));
  const result = details.querySelector<HTMLElement>(".tool-call-result");
  const expand = details.querySelector<HTMLButtonElement>(".tool-call-expand");
  if (result && expand && toolCall.result !== null) {
    const fullResult = prettyToolValue(toolCall.result);
    const expanded = expand.dataset.expanded === "true";
    expand.dataset.fullResult = fullResult;
    setTextIfChanged(result, fullResult.length > 8000 && !expanded ? `${fullResult.slice(0, 8000)}…` : fullResult);
    expand.hidden = fullResult.length <= 8000 || expanded;
  }
  const truncated = details.querySelector<HTMLElement>(".tool-call-truncated");
  if (truncated) truncated.hidden = !toolCall.resultTruncated;
}

function setTextIfChanged(element: HTMLElement, value: string): void {
  if (element.textContent !== value) element.textContent = value;
}

function renderPlan(container: HTMLElement, provider: Provider, plan: ProviderPlanStatus | null | undefined): void {
  const display = providerPlanDisplay(plan);
  const card = node("div"); card.className = "usage-provider";
  const title = node("h4", providerMetadata(provider)?.displayName ?? provider);
  title.append(node("span", display.statusLabel)); card.append(title);
  if (!display.available) { card.append(node("p", display.reason)); container.append(card); return; }
  if (display.windows.length) {
    for (const window of display.windows) {
      const reset = window.resetsAt ? ` · resets ${new Date(window.resetsAt).toLocaleString()}` : "";
      const line = node("p", `${window.label}: ${window.usedPercent}% used${reset}`); card.append(line);
    }
  } else if (display.utilizationPercent !== null) card.append(node("p", `${display.utilizationPercent}% used`));
  card.append(node("p", display.updatedAt ? `Updated ${new Date(display.updatedAt).toLocaleString()}` : "Update time unavailable."));
  container.append(card);
}

function inspectorRow(label: string, value: string): HTMLElement {
  const row = node("div"); row.className = "inspector-row"; row.append(node("span", label), node("span", value)); row.lastElementChild!.className = "inspector-value"; return row;
}

/** Overview's read-only effort line: the mode, the level in force, the cap, and a flag when a level the user set is above the cap. */
function effortStatusRow(agent: DashboardAgent): HTMLElement {
  const level = agent.effectiveEffort ?? "model default";
  const cap = agent.effortCap ? ` · cap ${agent.effortCap}` : "";
  const row = inspectorRow("Effort", agent.effortMode === "auto" ? `Auto · ${level}${cap}`
    : agent.effortAboveCapByUser ? `${level} · above the ${agent.effortCap} cap` : `${level}${cap}`);
  row.dataset.effortMode = agent.effortMode;
  if (agent.effortAboveCapByUser) {
    row.classList.add("effort-flag");
    row.title = "You set this level above the effort cap. Nemo keeps it as chosen; the cap limits only what agents choose for themselves.";
  }
  return row;
}

function renderOverview(current: DashboardState, agent: DashboardAgent | undefined): void {
  const root = document.querySelector<HTMLElement>('[data-section="overview"]')!;
  let counts = root.querySelector<HTMLElement>(".overview-counts");
  let workspace = root.querySelector<HTMLElement>(".overview-agent");
  if (!counts || !workspace) {
    counts = node("section"); counts.className = "overview-counts";
    workspace = node("section"); workspace.className = "overview-agent";
    root.replaceChildren(counts, workspace);
  }
  renderInspectorPart("overview-counts", counts, current.counts, () => {
    counts!.replaceChildren(node("h3", "Agent activity"),
      inspectorRow("Total agents", String(current.counts.total)), inspectorRow("Working", String(current.counts.working)),
      inspectorRow("Ready", String(current.counts.idle)), inspectorRow("Finished", String(current.counts.finished)));
  });
  const roles = current.roles.map(role => [role.key, role.name, role.kind, role.startupTurn]);
  renderInspectorPart("overview-agent", workspace, [agentInspectorValues(agent), roles, current.providerDefaults, current.providerModelNames], () => {
    renderOverviewAgent(workspace!, current, agent);
  }, true);
}

function renderOverviewAgent(workspace: HTMLElement, current: DashboardState, agent: DashboardAgent | undefined): void {
  workspace.replaceChildren(node("h3", "Selected agent"));
  if (agent) {
    let selectedAgent = agent;
    if (agent.lastError) {
      const lastError = node("p", `Last error: ${agent.lastError}`); lastError.className = "notice-line"; workspace.append(lastError);
    }
    workspace.append(inspectorRow("Name", dashboardAgentDisplayName(agent)), effortStatusRow(agent));
    const roleField = node("label"); roleField.className = "field"; roleField.append(node("span", "Role"));
    const roleSelect = node("select");
    for (const role of rolesAvailableForAgent(agent.role, current.roles)) {
      const option = node("option", role.name); option.value = role.key; roleSelect.append(option);
    }
    roleSelect.value = agent.assignedRole;
    roleField.append(roleSelect); workspace.append(roleField);
    const harnessField = node("label"); harnessField.className = "field"; harnessField.append(node("span", "Harness"));
    const harnessSelect = node("select"); harnessSelect.setAttribute("aria-label", "Harness");
    for (const provider of RUNTIME_PROVIDER_IDS) {
      const option = node("option", providerMetadata(provider)?.displayName ?? provider); option.value = provider; harnessSelect.append(option);
    }
    harnessSelect.value = agent.provider;
    harnessField.append(harnessSelect);
    const modelField = node("label"); modelField.className = "field"; modelField.append(node("span", "Model"));
    const modelSelect = node("select"); modelSelect.setAttribute("aria-label", "Model"); modelField.append(modelSelect);
    const effortField = node("label"); effortField.className = "field"; effortField.hidden = true;
    effortField.append(node("span", "Effort"));
    const effortSelect = node("select"); effortSelect.setAttribute("aria-label", "Effort"); effortField.append(effortSelect);
    const save = node("button", "Save harness and model"); save.type = "button"; save.className = "button overview-spaced-action";
    const hint = node("p"); hint.className = "notice-line"; hint.setAttribute("role", "status");
    let loading = false;
    let saving = false;
    let roleSaving = false;
    let catalogRequest = 0;
    const updateControls = () => {
      const switching = harnessSelect.value !== selectedAgent.provider;
      const switchUnavailable = switching && selectedAgent.status !== "idle";
      roleSelect.disabled = saving || roleSaving;
      harnessSelect.disabled = saving;
      modelSelect.disabled = loading || saving;
      effortSelect.disabled = loading || saving;
      save.setAttribute("aria-busy", String(saving)); // only a save in flight shows the wait cursor; other disabled states use not-allowed
      save.disabled = loading || saving || switchUnavailable || modelSelect.value === "__current_model__" || !modelSelect.value;
      hint.textContent = switchUnavailable ? "Wait until the seat is idle before changing its harness."
        : selectedAgent.status === "working" ? "A saved model change takes effect after the current work ends, on the next turn." : "";
    };
    const loadChoices = () => {
      const providerValue = harnessSelect.value;
      if (!isRuntimeProvider(providerValue)) { notice("The selected harness is not available in this build."); return; }
      const provider = providerValue;
      const requestId = ++catalogRequest;
      const current = provider === selectedAgent.provider;
      const choices = [
        ...(current ? [{ value: "__current_model__", label: modelLabel(selectedAgent) }] : []),
        { value: "__role_model__", label: "Use role’s model" },
      ];
      modelSelect.replaceChildren(...choices.map(choice => {
        const option = node("option", choice.label); option.value = choice.value; return option;
      }));
      loading = true;
      updateControls();
      void loadModelCatalog(provider).then(catalog => {
        if (requestId === catalogRequest) {
          renderModelChoices(modelSelect, provider, catalog, modelSelect.value, choices);
          renderEffortChoices(catalog, provider);
        }
      }).catch(() => {
        if (requestId === catalogRequest) notice("The harness model list is unavailable.");
      }).finally(() => {
        if (requestId === catalogRequest) { loading = false; updateControls(); }
      });
    };
    const renderEffortChoices = (catalog: ProviderModelCatalog, provider: Provider): void => {
      const selected = modelSelect.value;
      const assigned = current.roles.find(role => role.key === selectedAgent.assignedRole);
      const roleModel = assigned ? modelForRole(provider, assigned) ?? "" : "";
      const selectedModel = selected === "__role_model__" ? roleModel
        : selected === "__current_model__" ? selectedAgent.reportedModel ?? selectedAgent.model ?? roleModel
          : selected;
      const effectiveModel = selectedModel || (provider === selectedAgent.provider ? selectedAgent.reportedModel : null) || catalog.defaultModel || "";
      const model = modelForSelection(provider, catalog, effectiveModel);
      const levels = model?.supportedEffortLevels ?? [];
      effortField.hidden = levels.length === 0;
      if (!levels.length) { effortSelect.replaceChildren(); return; }
      const inherited = { value: "", label: selectedAgent.effortOverride && !selectedAgent.effort ? "Use model default" : "Use role’s effort" };
      const choicesWithSaved = [inherited, { value: AUTO_EFFORT, label: "Auto (agent decides)" }, ...levels.map(level => ({ value: level, label: level }))];
      const currentEffectiveModel = selectedAgent.reportedModel ?? selectedAgent.model ?? (roleModel || catalog.defaultModel);
      const sameModel = provider === selectedAgent.provider && effectiveModel === currentEffectiveModel;
      const selectedEffort = sameModel && selectedAgent.effortOverride ? selectedAgent.effort ?? "" : "";
      if (selectedEffort && selectedEffort !== AUTO_EFFORT && !levels.includes(selectedEffort)) choicesWithSaved.push({ value: selectedEffort, label: `${selectedEffort} (saved)` });
      effortSelect.replaceChildren(...choicesWithSaved.map(choice => { const option = node("option", choice.label); option.value = choice.value; return option; }));
      effortSelect.value = selectedEffort;
    };
    harnessSelect.addEventListener("change", loadChoices);
    modelSelect.addEventListener("change", () => {
      const providerValue = harnessSelect.value;
      if (!isRuntimeProvider(providerValue)) { effortField.hidden = true; return; }
      const provider = providerValue;
      const requestId = catalogRequest;
      void loadModelCatalog(provider).then(catalog => { if (requestId === catalogRequest) renderEffortChoices(catalog, provider); }).catch(() => { effortField.hidden = true; });
      updateControls();
    });
    effortSelect.addEventListener("change", updateControls);
    roleSelect.addEventListener("change", async () => {
      roleSaving = true;
      updateControls();
      const saved = await updateAgentPreferences(selectedAgent, { assignedRole: roleSelect.value });
      if (saved) {
        selectedAgent = saved;
        roleSelect.value = saved.assignedRole;
        loadChoices();
      } else roleSelect.value = selectedAgent.assignedRole;
      roleSaving = false;
      updateControls();
    });
    save.addEventListener("click", async () => {
      const provider = harnessSelect.value;
      const model = modelSelect.value === "__role_model__" ? null : modelSelect.value;
      const effort = effortSelect.value || null;
      const base = `/api/agents/${encodeURIComponent(selectedAgent.id)}`;
      const switching = provider !== selectedAgent.provider;
      saving = true;
      updateControls();
      try {
        const saved = await request<AgentRecord>(`${base}/${switching ? "runtime" : "preferences"}`, { method: "POST",
          body: JSON.stringify(switching ? { provider, model } : { model, effort }) });
        if (switching && effort) await request<AgentRecord>(`${base}/preferences`, { method: "POST", body: JSON.stringify({ effort }) });
        if (!switching) {
          selectedAgent = applyAgentPreferenceResult(selectedAgent, saved);
          modelSelect.value = "__current_model__";
          const currentModel = modelSelect.querySelector<HTMLOptionElement>('option[value="__current_model__"]');
          if (currentModel) currentModel.textContent = modelLabel(selectedAgent);
          loadChoices();
        }
        notice(switching ? "Harness and model saved." : selectedAgent.status === "working"
          ? "Model saved. It will take effect after the seat goes idle." : "Model saved. It will take effect on the next turn.");
      } catch (error) {
        notice(error instanceof Error ? error.message : "The harness or model could not be saved.");
      } finally { saving = false; updateControls(); }
    });
    // "Startup turn on restart": a seat's own choice overrides its role's; "Use role's setting" clears the seat value.
    const startupField = node("label"); startupField.className = "field"; startupField.append(node("span", "Startup turn on restart"));
    const startupSelect = node("select"); startupSelect.setAttribute("aria-label", "Startup turn on restart");
    const roleStartup = current.roles.find(role => role.key === agent.assignedRole)?.startupTurn === true;
    for (const [value, label] of [["", `Use role’s setting (${roleStartup ? "on" : "off"})`], ["on", "On: send a startup turn"], ["off", "Off: resume on first message"]] as const) {
      const option = node("option", label); option.value = value; startupSelect.append(option);
    }
    const savedStartup = (): string => agent.startupTurn === null ? "" : agent.startupTurn ? "on" : "off";
    startupSelect.value = savedStartup();
    startupSelect.addEventListener("change", async () => {
      try {
        await request(`/api/agents/${encodeURIComponent(agent.id)}/startup-turn`, { method: "POST", body: JSON.stringify({ enabled: startupSelect.value === "" ? null : startupSelect.value === "on" }) });
        notice("Startup turn setting saved.");
      } catch (error) { notice(error instanceof Error ? error.message : "Startup turn setting could not be saved."); startupSelect.value = savedStartup(); }
    });
    startupField.append(startupSelect);
    workspace.append(harnessField, modelField, effortField, save, hint, startupField,
      inspectorRow("Permissions", permissionProfileLabel(agent.permissionProfile)));
    const workspaceRow = node("div"); workspaceRow.className = "inspector-row overview-workspace-row";
    workspaceRow.append(node("span", "Workspace"));
    const workspaceControls = node("div"); workspaceControls.className = "overview-workspace-controls";
    const workspaceValue = node("span", agent.workspace); workspaceValue.className = "inspector-value";
    const browse = node("button", "Browse"); browse.type = "button"; browse.className = "button overview-inline-button";
    const updateBrowseState = (): void => {
      const working = selectedAgent.status === "working";
      browse.disabled = working || workspaceBusy;
      browse.title = working ? "Stop the agent's current turn first" : "";
    };
    let workspaceBusy = false;
    browse.addEventListener("click", async () => {
      if (browse.disabled) return;
      workspaceBusy = true; updateBrowseState();
      try {
        const selected = await request<{ workspace: string | null }>("/api/pick-folder", { method: "POST", body: "{}" });
        if (!selected.workspace) return;
        const saved = await request<{ workspace: string; reportedModel: string | null }>(`/api/agents/${encodeURIComponent(selectedAgent.id)}/workspace`, {
          method: "POST", body: JSON.stringify({ workspace: selected.workspace }),
        });
        selectedAgent = { ...selectedAgent, workspace: saved.workspace, reportedModel: saved.reportedModel };
        if (state) {
          state = { ...state, agents: state.agents.map(agent => agent.id === selectedAgent.id ? selectedAgent : agent) };
          renderTree(state); renderHeader(selectedAgent);
        }
        workspaceValue.textContent = selectedAgent.workspace;
        loadChoices();
      } catch (error) { notice(error instanceof Error ? error.message : "Workspace could not be changed."); }
      finally { workspaceBusy = false; updateBrowseState(); }
    });
    updateBrowseState();
    workspaceControls.append(workspaceValue, browse); workspaceRow.append(workspaceControls); workspace.append(workspaceRow);
    const decommission = node("button", "Decommission agent"); decommission.type = "button"; decommission.className = "button settings-danger overview-spaced-action";
    decommission.addEventListener("click", async () => {
      decommission.disabled = true; decommission.setAttribute("aria-busy", "true");
      try {
        await request(`/api/agents/${encodeURIComponent(agent.id)}/stop`, { method: "POST", body: "{}" });
        notice(`${agent.name} decommissioned.`);
      } catch (error) {
        notice(error instanceof Error ? error.message : "Could not decommission agent.");
      } finally { decommission.disabled = false; decommission.setAttribute("aria-busy", "false"); }
    });
    workspace.append(decommission);
    if (activePanel === "overview") loadChoices();
    else updateControls();
  }
  else workspace.append(node("p", "No agent is selected."));
}

function agentInspectorValues(agent: DashboardAgent | undefined): unknown {
  return agent ? [agent.id, agent.name, agent.provider, agent.role, agent.assignedRole, agent.model,
    agent.modelOverride, agent.effort, agent.effortOverride, agent.autoEffort, agent.effortMode, agent.effectiveEffort, agent.effortCap, agent.effortAboveCapByUser,
    agent.reportedModel, agent.permissionProfile, agent.workspace, agent.status, agent.lastError, agent.startupTurn, agent.effectiveStartupTurn] : null;
}

function renderInspectorPart(key: string, root: HTMLElement, values: unknown, draw: () => void, preserveFocus = false): void {
  const signature = JSON.stringify(values);
  if (inspectorSignatures.get(key) === signature || (preserveFocus && root.contains(document.activeElement))) return;
  draw();
  inspectorSignatures.set(key, signature);
}

function renderActiveInspector(current: DashboardState): void {
  const agent = current.agents.find(value => value.id === selectedAgentId);
  if (activePanel === "overview") renderOverview(current, agent);
  else if (activePanel === "artifacts") renderInspectorPart("artifacts", byId("artifacts"), current.artifacts, () => renderArtifacts(current.artifacts));
  else if (activePanel === "usage") renderInspectorPart("usage", byId("usage"), [current.usage, current.plans, current.providerHolds], () => renderUsage(current));
  else if (activePanel === "settings") settingsPanel.render(current);
}

/** Shows the usage-limit banner for a held provider with the user's "Mark available" override. A hold past its end time is not shown. */
function renderProviderHold(card: HTMLElement, provider: Provider, hold: DashboardState["providerHolds"][Provider]): void {
  if (!hold || Date.parse(hold.expiresAt) <= Date.now()) return;
  const name = providerMetadata(provider)?.displayName ?? provider;
  const ends = hold.resetsAt ? new Date(hold.resetsAt).toLocaleString() : `unknown (rechecks at ${new Date(hold.expiresAt).toLocaleString()})`;
  const banner = node("p", `${name} usage limit reached, resets ${ends}. Agent messages to its seats are held; your own messages still go through. Nemo will not switch provider.`);
  banner.className = "usage-held"; banner.setAttribute("role", "status");
  const button = node("button", "Mark available"); button.className = "button";
  button.addEventListener("click", () => { void request(`/api/providers/${encodeURIComponent(provider)}/available`, { method: "POST", body: "{}" })
    .then(() => notice(`${name} marked available.`)).catch(error => notice(error instanceof Error ? error.message : String(error))); });
  card.append(banner, button);
}

function renderUsage(current: DashboardState): void {
  const usage = byId("usage"); usage.replaceChildren(node("h3", "Provider usage"));
  for (const provider of RUNTIME_PROVIDER_IDS) {
    const values = current.usage[provider]; const card = node("div"); card.className = "usage-provider";
    card.append(node("h4", providerMetadata(provider)?.displayName ?? provider));
    if (values) card.append(node("p", `Input ${values.input.toLocaleString()} · output ${values.output.toLocaleString()}`), node("p", `Cache read ${values.cacheRead.toLocaleString()} · cache write ${values.cacheWrite.toLocaleString()}`));
    else card.append(node("p", "No usage reported."));
    renderProviderHold(card, provider, current.providerHolds?.[provider]);
    renderPlan(card, provider, current.plans[provider]); usage.append(card);
  }
}

async function updateAgentPreferences(agent: DashboardAgent, update: { assignedRole?: string; model?: string | null; effort?: string | null }): Promise<DashboardAgent | null> {
  try {
    const saved = await request<AgentRecord>(`/api/agents/${encodeURIComponent(agent.id)}/preferences`, { method: "POST", body: JSON.stringify(update) });
    notice("Agent preferences saved.");
    return applyAgentPreferenceResult(agent, saved);
  } catch (error) { notice(error instanceof Error ? error.message : "Agent preferences could not be saved."); return null; }
}

function applyAgentPreferenceResult(previous: DashboardAgent, saved: AgentRecord): DashboardAgent {
  const updated: DashboardAgent = { ...previous, ...saved, modelOverride: Boolean(saved.modelOverride) };
  if (state) {
    state = { ...state, agents: state.agents.map(agent => agent.id === updated.id ? updated : agent) };
    renderTree(state);
    renderHeader(updated);
  }
  return updated;
}

function artifactSymbol(artifact: ArtifactRecord): string {
  if (artifact.category === "image") return "IMG";
  if (artifact.category === "audio") return "AUD";
  if (artifact.category === "video") return "VID";
  if (artifact.category === "model") return "3D";
  if (artifact.category === "pdf") return "PDF";
  if (artifact.category === "table") return "CSV";
  if (artifact.category === "office") return "DOC";
  return artifact.extension.replace(/^\./, "").slice(0, 3).toUpperCase() || "FILE";
}

function artifactDownloadUrl(id: string): string {
  return `/api/artifacts/${encodeURIComponent(id)}/download`;
}

function artifactPreviewDownloadLink(artifact: ArtifactRecord): HTMLAnchorElement {
  const link = node("a", `Download ${artifact.name}`);
  link.className = "preview-link";
  link.href = artifactDownloadUrl(artifact.id);
  link.download = artifact.name;
  return link;
}

function renderArtifacts(artifacts: ArtifactRecord[]): void {
  const root = byId("artifacts"); root.replaceChildren();
  if (!artifacts.length) { root.append(node("p", "No artefacts have been published yet.")); root.className = "artifact-list empty"; return; }
  root.className = "artifact-list";
  for (const artifact of artifacts) {
    const row = node("div"); row.className = "artifact-row"; row.tabIndex = 0; row.setAttribute("role", "button");
    const badge = node("span", artifactSymbol(artifact)); badge.className = "artifact-icon";
    const copy = node("span"); copy.className = "artifact-copy"; copy.append(node("span", artifact.name), node("span", `${artifact.category} · ${(artifact.sizeBytes / 1024).toFixed(1)} KiB`));
    copy.children[0]!.className = "artifact-name"; copy.children[1]!.className = "artifact-meta";
    const download = node("a"); download.className = "artifact-download"; download.href = artifactDownloadUrl(artifact.id); download.download = artifact.name; download.title = `Download ${artifact.name}`; download.append(icon("download", "small"));
    row.append(badge, copy, download); row.addEventListener("click", event => { if (!(event.target instanceof HTMLAnchorElement)) void showArtifact(artifact); });
    row.addEventListener("keydown", event => { if (event.key === "Enter" || event.key === " ") { event.preventDefault(); void showArtifact(artifact); } });
    root.append(row);
  }
}

async function showArtifact(artifact: ArtifactRecord): Promise<void> {
  const previewRevision = ++artifactPreviewRevision;
  const isCurrentPreview = (): boolean => previewRevision === artifactPreviewRevision;
  artifactPreviewController?.abort();
  const controller = new AbortController();
  artifactPreviewController = controller;
  const root = byId("preview");
  if (modelPreviewActive) {
    const viewer = await import("./model-viewer.js");
    if (!isCurrentPreview()) return;
    viewer.clearModelViewer(root);
    modelPreviewActive = false;
  }
  else root.replaceChildren();
  if (!isCurrentPreview()) return;
  root.className = "preview";
  const content = `/api/artifacts/${encodeURIComponent(artifact.id)}/content`;
  if (artifact.preview === "image") { const img = node("img"); img.src = content; img.alt = artifact.name; root.append(img); return; }
  if (artifact.preview === "audio" || artifact.preview === "video") {
    const media = node(artifact.preview); media.controls = true; media.src = content; media.preload = "metadata"; root.append(media); return;
  }
  if (artifact.preview === "pdf" || artifact.preview === "html") {
    const frame = node("iframe"); frame.title = artifact.name; frame.setAttribute("sandbox", ""); frame.src = content; root.append(frame); return;
  }
  if (artifact.preview === "table" || artifact.preview === "text") {
    try {
      const response = await fetch(content, { credentials: "same-origin", signal: controller.signal });
      if (!isCurrentPreview()) return;
      if (!response.ok) throw new Error(await response.text());
      const text = await response.text();
      if (!isCurrentPreview()) return;
      if (artifact.preview === "table") renderTable(root, text, artifact.extension === ".tsv" ? "\t" : ",");
      else { const pre = node("pre", text); root.append(pre); }
    } catch (error) { if (isCurrentPreview()) root.textContent = error instanceof Error ? error.message : "Could not open artefact."; }
    return;
  }
  if (artifact.category === "model") {
    try {
      const viewer = await import("./model-viewer.js");
      if (!isCurrentPreview()) return;
      modelPreviewActive = true;
      await viewer.showModel(root, content, artifact.extension, artifact.name, isCurrentPreview);
    } catch (error) { if (isCurrentPreview()) root.append(node("p", error instanceof Error ? error.message : "3D preview is unavailable.")); }
    if (!isCurrentPreview()) return;
    root.append(artifactPreviewDownloadLink(artifact)); return;
  }
  root.append(node("p", "Inline preview is not available for this file type."));
  root.append(artifactPreviewDownloadLink(artifact));
}

function renderTable(root: HTMLElement, source: string, delimiter: string): void {
  const rows = parseDelimited(source, delimiter); const table = node("table");
  for (const [index, row] of rows.entries()) { const tr = node("tr"); for (const value of row) tr.append(index === 0 ? node("th", value) : node("td", value)); table.append(tr); }
  root.append(table);
}

function parseDelimited(source: string, delimiter: string): string[][] {
  const rows: string[][] = []; let row: string[] = []; let cell = ""; let quoted = false;
  for (let index = 0; index < source.length; index++) {
    const character = source[index]!;
    if (character === '"') { if (quoted && source[index + 1] === '"') { cell += '"'; index++; } else quoted = !quoted; }
    else if (character === delimiter && !quoted) { row.push(cell); cell = ""; }
    else if ((character === "\n" || character === "\r") && !quoted) { if (character === "\r" && source[index + 1] === "\n") index++; row.push(cell); if (row.some(value => value.length)) rows.push(row); row = []; cell = ""; }
    else cell += character;
  }
  if (cell.length || row.length) { row.push(cell); rows.push(row); }
  return rows;
}

function render(current: DashboardState): void {
  state = current;
  settingsPanel.syncAccent(current.accent);
  seatHealth = current.health ?? {};
  if (!current.agents.some(agent => agent.id === selectedAgentId)) {
    selectedAgentId = current.agents.find(agent => agent.role === "master")?.id ?? current.agents[0]?.id ?? null;
  }
  const agent = current.agents.find(value => value.id === selectedAgentId);
  const oldAgent = byId("conversation").dataset.agentId;
  renderTree(current); renderHeader(agent);
  const timeline = agent ? chronologicalConversationTimeline(conversations.get(agent.id) ?? []) : [];
  if (oldAgent !== (agent?.id ?? "__welcome__") || conversationChanged(current, agent, timeline)) renderConversation(current, agent, timeline);
  syncRestartCard(current, agent);
  renderActiveInspector(current);
  for (const tab of document.querySelectorAll<HTMLButtonElement>(".inspector-tab")) {
    const active = tab.dataset.panel === activePanel; tab.classList.toggle("active", active); tab.setAttribute("aria-selected", String(active));
  }
  for (const section of document.querySelectorAll<HTMLElement>(".inspector-section")) section.hidden = section.dataset.section !== activePanel;
}

let restartCardSignature = "";
const restartCardDismissed = (restartedAt: string): boolean => { try { return localStorage.getItem(RESTART_CARD_DISMISSED_KEY) === restartedAt; } catch { return false; } };
/**
 * Keeps the zero-token "Nemo restarted at HH:MM" card as the last child of Nemo Control's conversation. It is drawn from
 * the state snapshot only (nothing is sent to a model), stays until the next restart, and can be dismissed for this restart in this browser.
 */
function syncRestartCard(current: DashboardState, agent: DashboardAgent | undefined): void {
  const root = byId("conversation");
  const card = current.restartCard;
  const existing = root.querySelector<HTMLElement>(":scope > .restart-card");
  if (!card || agent?.role !== "master" || root.dataset.agentId !== agent.id || restartCardDismissed(card.restartedAt)) {
    existing?.remove(); restartCardSignature = ""; return;
  }
  const cardSignature = JSON.stringify(card);
  if (existing && existing === root.lastElementChild && restartCardSignature === cardSignature) return;
  existing?.remove();
  root.append(buildRestartCard(card, () => {
    try { localStorage.setItem(RESTART_CARD_DISMISSED_KEY, card.restartedAt); } catch { /* storage unavailable: dismissed until the page reloads */ }
    root.querySelector(":scope > .restart-card")?.remove(); restartCardSignature = "";
  }, node));
  restartCardSignature = cardSignature;
  const scroll = byId("conversation-scroll");
  if (scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight < 200) requestAnimationFrame(() => { scroll.scrollTop = scroll.scrollHeight; });
}

function conversationChanged(current: DashboardState, agent: DashboardAgent | undefined, timeline: ConversationTimelineItem[]): boolean {
  if (!agent) return false;
  return conversationSignatures.get(agent.id) !== signature(timeline);
}

function signature(items: ConversationTimelineItem[]): string {
  return JSON.stringify([
    items.map(item => item.kind === "entry"
      ? [item.kind, item.entry.nativeId ?? item.entry.id, item.entry.status, item.entry.attachments ?? []]
      : [item.kind, item.message.nativeId ?? item.message.id, item.message.text, item.message.createdAt, item.message.attachments ?? []]),
  ]);
}

function conversationPageUrl(agentId: string, cursor: string | null): string {
  const suffix = cursor ? `?cursor=${encodeURIComponent(cursor)}` : "";
  return `/api/agents/${encodeURIComponent(agentId)}/talk${suffix}`;
}

async function refreshConversation(agentId: string): Promise<boolean> {
  try {
    await conversationRequests.refresh(agentId, async () => {
      const priorPages = conversations.get(agentId) ?? [];
      const pages: ConversationTimelinePage[] = [];
      const pageCount = Math.max(1, priorPages.length);
      let cursor: string | null = null;
      for (let index = 0; index < pageCount; index++) {
        const timelinePage: ConversationTimelinePage = await request<ConversationTimelinePage>(conversationPageUrl(agentId, cursor));
        pages.push(timelinePage);
        cursor = timelinePage.nextCursor;
        if (!cursor) break;
      }
      conversations.set(agentId, pages);
      const agent = state?.agents.find(value => value.id === agentId);
      if (state && selectedAgentId === agentId) renderConversation(state, agent);
    });
    return true;
  } catch (error) {
    if (selectedAgentId === agentId) notice(error instanceof Error ? error.message : "Conversation could not be loaded.");
    return false;
  }
}

async function loadOlderConversation(agentId: string): Promise<void> {
  const button = byId<HTMLButtonElement>("load-older");
  if (!(conversations.get(agentId) ?? []).at(-1)?.nextCursor || conversationRequests.isPending(agentId, "older")) return;
  if (selectedAgentId === agentId) { button.disabled = true; button.setAttribute("aria-busy", "true"); button.textContent = "Loading history…"; }
  try {
    await conversationRequests.loadOlder(agentId, async () => {
      const pages = conversations.get(agentId) ?? [];
      const cursor = pages.at(-1)?.nextCursor;
      if (!cursor) return;
      const selectedAtRequest = selectedAgentId === agentId;
      const scroll = selectedAtRequest ? byId("conversation-scroll") : null;
      const anchor = scroll?.querySelector<HTMLElement>("#conversation > *") ?? null;
      const previousAnchorTop = anchor?.getBoundingClientRect().top ?? null;
      const previousOverflowAnchor = scroll?.style.overflowAnchor ?? "";
      let restoreOverflowAnchor = false;
      try {
        const page = await request<ConversationTimelinePage>(conversationPageUrl(agentId, cursor));
        const latest = conversations.get(agentId) ?? [];
        if (latest.at(-1)?.nextCursor !== cursor) return;
        conversations.set(agentId, [...latest, page]);
        const agent = state?.agents.find(value => value.id === agentId);
        if (state && selectedAgentId === agentId && scroll) {
          scroll.style.overflowAnchor = "none";
          restoreOverflowAnchor = true;
          renderConversation(state, agent);
          if (anchor && previousAnchorTop !== null) {
            await new Promise<void>(resolve => requestAnimationFrame(() => {
              if (anchor.isConnected) scroll.scrollTop += anchor.getBoundingClientRect().top - previousAnchorTop;
              scroll.style.overflowAnchor = previousOverflowAnchor;
              restoreOverflowAnchor = false;
              resolve();
            }));
          }
        }
      } finally {
        if (restoreOverflowAnchor && scroll) scroll.style.overflowAnchor = previousOverflowAnchor;
      }
    });
  } catch (error) {
    if (isExpiredHistoryCursor(error)) {
      const refreshed = await refreshConversation(agentId);
      if (refreshed) {
        if (selectedAgentId === agentId) notice("History continuation expired. Loaded history was refreshed; try Load older again.");
      } else {
        const pages = conversations.get(agentId) ?? [];
        const last = pages.at(-1);
        if (last?.nextCursor) {
          conversations.set(agentId, [...pages.slice(0, -1), { ...last, nextCursor: null }]);
          const agent = state?.agents.find(value => value.id === agentId);
          if (state && selectedAgentId === agentId) renderConversation(state, agent);
        }
        if (selectedAgentId === agentId) notice("History continuation expired and refresh failed. Reload this conversation to try again.");
      }
    } else if (selectedAgentId === agentId) notice(error instanceof Error ? error.message : "Older conversation history could not be loaded.");
  } finally {
    if (selectedAgentId === agentId) {
      button.disabled = conversationRequests.isPending(agentId, "older");
      button.setAttribute("aria-busy", String(button.disabled));
      button.textContent = button.disabled ? "Loading history…" : "Load older history";
    }
  }
}

function isExpiredHistoryCursor(error: unknown): boolean {
  return error instanceof Error && /continuation cursor is invalid or expired/i.test(error.message);
}

function timelineItemKey(item: ConversationTimelineItem): string {
  return item.kind === "entry" ? `entry:${item.entry.nativeId ?? item.entry.id}` : `message:${item.message.nativeId ?? item.message.id}`;
}

function openSheet(id: string): void { byId(id).hidden = false; byId<HTMLElement>(id).querySelector<HTMLInputElement>("input")?.focus(); }
function closeSheets(): void { for (const sheet of document.querySelectorAll<HTMLElement>(".sheet-backdrop")) sheet.hidden = true; }

byId<HTMLButtonElement>("theme-toggle").addEventListener("click", () => {
  const light = document.body.dataset.theme !== "light"; document.body.dataset.theme = light ? "light" : "dark";
  byId("theme-toggle").replaceChildren(icon(light ? "moon" : "sun"));
  byId("theme-toggle").setAttribute("aria-label", `Switch to ${light ? "dark" : "light"} appearance`);
});
byId("inspector-toggle").addEventListener("click", () => {
  const app = byId("app");
  app.classList.remove("sidebar-open");
  app.classList.toggle("inspector-open");
  byId("inspector-toggle").classList.toggle("active", app.classList.contains("inspector-open"));
  syncMobileBackdrop();
});
byId("inspector-close").addEventListener("click", closeMobileOverlays);
byId<HTMLButtonElement>("remote-session-disconnect").addEventListener("click", async event => {
  const button = event.currentTarget as HTMLButtonElement;
  if (!isDesktopClient()) return;
  button.disabled = true; button.setAttribute("aria-busy", "true");
  try { await request("/api/remote/disable", { method: "POST", body: "{}" }); settingsPanel.refreshRemoteAccess(); }
  catch (error) { notice(error instanceof Error ? error.message : "Remote session could not be disconnected."); }
  finally { button.disabled = false; button.setAttribute("aria-busy", "false"); }
});
for (const tab of document.querySelectorAll<HTMLButtonElement>(".inspector-tab")) tab.addEventListener("click", () => {
  activePanel = tab.dataset.panel ?? "overview";
  if (!byId("app").classList.contains("inspector-open")) {
    byId("app").classList.remove("sidebar-open");
    byId("app").classList.add("inspector-open");
    byId("inspector-toggle").classList.add("active");
    syncMobileBackdrop();
  }
  if (state) render(state);
});
for (const panel of ["overview", "settings"] as const) {
  const root = document.querySelector<HTMLElement>(`[data-section="${panel}"]`)!;
  root.addEventListener("focusout", () => requestAnimationFrame(() => {
    if (activePanel === panel && !root.contains(document.activeElement) && state) renderActiveInspector(state);
  }));
}
byId("new-agent").addEventListener("click", () => { if (!state?.teams.length) { notice("Create a team before adding a lead or worker."); openSheet("team-sheet-backdrop"); return; } const select = byId<HTMLSelectElement>("team-choice"); select.replaceChildren(); for (const team of state.teams) { const option = node("option", team.name); option.value = team.id; select.append(option); } const roles = byId<HTMLSelectElement>("worker-role-choice"); roles.replaceChildren(); for (const role of state.roles.filter(item => ["default-worker", "custom-worker"].includes(item.kind))) { const option = node("option", role.name); option.value = role.key; roles.append(option); } byId<HTMLFormElement>("agent-form").querySelector<HTMLSelectElement>("[name=teamRole]")!.value = "worker"; roles.disabled = false; roles.value = "default-worker"; byId<HTMLInputElement>("agent-workspace").value = defaultProjectWorkspace(); openSheet("agent-sheet-backdrop"); });
byId<HTMLFormElement>("agent-form").querySelector<HTMLSelectElement>("[name=teamRole]")!.addEventListener("change", event => { const value = (event.currentTarget as HTMLSelectElement).value; const roles = byId<HTMLSelectElement>("worker-role-choice"); roles.disabled = value === "lead"; if (value === "worker") roles.value = "default-worker"; });
byId("new-team").addEventListener("click", () => openSheet("team-sheet-backdrop"));
for (const close of document.querySelectorAll<HTMLButtonElement>(".sheet-close")) close.addEventListener("click", closeSheets);
for (const backdrop of document.querySelectorAll<HTMLElement>(".sheet-backdrop")) backdrop.addEventListener("click", event => { if (event.target === backdrop) closeSheets(); });

byId<HTMLFormElement>("team-form").addEventListener("submit", async event => {
  event.preventDefault(); const form = event.currentTarget as HTMLFormElement; const data = new FormData(form);
  try { await request("/api/teams", { method: "POST", body: JSON.stringify({ name: data.get("name") }) }); form.reset(); closeSheets(); notice("Team created."); }
  catch (error) { notice(error instanceof Error ? error.message : "Could not create team."); }
});

byId<HTMLFormElement>("agent-form").addEventListener("submit", async event => {
  event.preventDefault(); const form = event.currentTarget as HTMLFormElement; const data = new FormData(form);
  try {
    const teamRole = data.get("teamRole");
    const agent = await request<DashboardAgent>("/api/agents", { method: "POST", body: JSON.stringify({ name: data.get("name"), provider: data.get("provider") || undefined, role: teamRole === "lead" ? "team-lead" : data.get("role"), model: String(data.get("model") ?? "").trim() || undefined, teamRole, teamId: data.get("teamId"), workspace: data.get("workspace"), prompt: data.get("prompt") }) });
    selectedAgentId = agent.id; form.reset(); closeSheets(); notice(`Started ${agent.name}.`); void refreshConversation(agent.id);
  } catch (error) { notice(error instanceof Error ? error.message : "Could not create agent."); }
});

byId<HTMLFormElement>("composer").addEventListener("submit", async event => {
  event.preventDefault(); const agent = state?.agents.find(value => value.id === selectedAgentId); const input = byId<HTMLTextAreaElement>("message-input"); const text = input.value.trim();
  const attachments = agent ? stagedAttachments.get(agent.id) ?? [] : [];
  if (!agent || (!text && !attachments.length)) return;
  if (agent.status === "finished") return;
  const submission = composerDrafts.begin(agent.id, text);
  input.value = "";
  await sendComposerMessage(agent.id, text, undefined, submission, attachments.map(item => item.id));
});

async function sendComposerMessage(agentId: string, text: string, recoveryId?: number, existing?: ReturnType<ComposerDraftState["begin"]>, attachmentIds: string[] = []): Promise<void> {
  const agent = state?.agents.find(value => value.id === agentId);
  if (!agent || agent.status === "finished") return;
  const submission = existing ?? composerDrafts.begin(agentId, text, recoveryId);
  try {
    await request<{ entry: unknown }>(`/api/agents/${encodeURIComponent(agentId)}/talk`, { method: "POST", body: JSON.stringify({ text, attachmentIds }) });
    if (attachmentIds.length) {
      stagedAttachments.set(agentId, (stagedAttachments.get(agentId) ?? []).filter(item => !attachmentIds.includes(item.id)));
      if (selectedAgentId === agentId) renderStagedAttachments(agentId);
    }
    composerDrafts.succeed(submission);
    void refreshConversation(agentId);
    if (selectedAgentId === agentId) {
      renderFailedComposerMessages(agentId);
      notice("");
    }
  }
  catch (error) {
    const message = error instanceof Error ? error.message : "Message could not be sent.";
    const result = composerDrafts.fail(submission, message);
    if (selectedAgentId === agentId) {
      if (result.restored) {
        byId<HTMLTextAreaElement>("message-input").value = text;
        notice(message);
      } else {
        renderFailedComposerMessages(agentId);
        notice("Message failed. Your newer draft was kept; the failed text is available above.");
      }
    }
  }
}

function renderStagedAttachments(agentId: string | null): void {
  const root = byId("attachment-drafts"); root.replaceChildren();
  const attachments = agentId ? stagedAttachments.get(agentId) ?? [] : [];
  root.hidden = attachments.length === 0;
  root.append(renderAttachmentChips(attachments, true, id => {
    if (!agentId) return;
    void request(`/api/agents/${encodeURIComponent(agentId)}/attachments/${encodeURIComponent(id)}`, { method: "DELETE" }).then(() => {
      releaseChatAttachmentUrl(id);
      stagedAttachments.set(agentId, (stagedAttachments.get(agentId) ?? []).filter(item => item.id !== id));
      renderStagedAttachments(agentId);
    }).catch(error => notice(error instanceof Error ? error.message : "Could not remove attachment."));
  }));
}

function renderAttachmentChips(attachments: ChatAttachmentSummary[], draft: boolean, remove?: (id: string) => void): HTMLElement {
  const root = node("div"); root.className = `attachment-chips${draft ? " draft" : ""}`;
  for (const attachment of attachments) {
    const item = node("div"); item.className = "attachment-chip";
    if (attachment.kind === "image") {
      const preview = node("img"); preview.alt = attachment.name; preview.loading = "lazy"; item.append(preview);
      void chatAttachmentObjectUrl(attachment.id).then(url => { if (preview.isConnected) preview.src = url; }).catch(() => { if (preview.isConnected) preview.alt = `${attachment.name} preview unavailable`; });
    }
    const link = node("a", attachment.name); link.href = "#"; link.target = "_blank"; link.rel = "noreferrer";
    link.addEventListener("click", event => {
      event.preventDefault();
      void chatAttachmentObjectUrl(attachment.id).then(url => {
        const download = node("a"); download.href = url; download.target = "_blank"; download.rel = "noreferrer";
        document.body.append(download); download.click(); download.remove();
      }).catch(() => notice("Attachment could not be opened."));
    }); item.append(link);
    if (!draft) {
      const download = node("button", "↓"); download.type = "button"; download.setAttribute("aria-label", `Download ${attachment.name}`);
      download.addEventListener("click", () => { void chatAttachmentObjectUrl(attachment.id).then(url => {
        const anchor = node("a"); anchor.href = url; anchor.download = attachment.name; document.body.append(anchor); anchor.click(); anchor.remove();
      }).catch(() => notice("Attachment could not be downloaded.")); }); item.append(download);
    }
    if (draft && remove) { const button = node("button", "×"); button.type = "button"; button.setAttribute("aria-label", `Remove attachment ${attachment.name}`); button.addEventListener("click", () => remove(attachment.id)); item.append(button); }
    root.append(item);
  }
  return root;
}

function syncMessageAttachmentChips(body: HTMLElement, attachments: ChatAttachmentSummary[]): void {
  const nextSignature = JSON.stringify(attachments.map(({ id, name, mediaType, kind, sizeBytes }) => ({ id, name, mediaType, kind, sizeBytes })));
  if (body.dataset.attachmentsSignature === nextSignature) return;
  body.querySelector(":scope > .attachment-chips:not(.draft)")?.remove();
  if (attachments.length) body.append(renderAttachmentChips(attachments, false));
  body.dataset.attachmentsSignature = nextSignature;
}

function chatAttachmentObjectUrl(id: string): Promise<string> {
  const cached = attachmentObjectUrls.get(id); if (cached) return Promise.resolve(cached);
  const pending = attachmentObjectUrlRequests.get(id); if (pending) return pending;
  const request = fetch(`/api/chat-attachments/${encodeURIComponent(id)}`, { headers: { "X-Nemo-Session": session }, credentials: "same-origin" })
    .then(async response => {
      if (!response.ok) throw new Error("Attachment could not be opened.");
      const url = URL.createObjectURL(await response.blob()); attachmentObjectUrls.set(id, url); return url;
    }).finally(() => { attachmentObjectUrlRequests.delete(id); });
  attachmentObjectUrlRequests.set(id, request);
  return request;
}

function releaseChatAttachmentUrl(id: string): void {
  const url = attachmentObjectUrls.get(id);
  if (url) URL.revokeObjectURL(url);
  attachmentObjectUrls.delete(id);
}

window.addEventListener("pagehide", () => { for (const id of attachmentObjectUrls.keys()) releaseChatAttachmentUrl(id); });

byId<HTMLButtonElement>("attach-files").addEventListener("click", () => byId<HTMLInputElement>("attachment-input").click());
byId<HTMLInputElement>("attachment-input").addEventListener("change", async event => {
  const input = event.currentTarget as HTMLInputElement;
  const files = Array.from(input.files ?? []); input.value = "";
  if (selectedAgentId) void stageBrowserFiles(selectedAgentId, files);
});

async function stageBrowserFiles(agentId: string, files: File[]): Promise<void> {
  if (!files.length) return;
  const existing = stagedAttachments.get(agentId) ?? [];
  if (existing.length + files.length > 10) { notice("You can attach up to 10 files per message. Remove a file and try again."); return; }
  for (const file of files) {
    try {
      const headers = new Headers({ "X-Nemo-Session": session, "X-Nemo-Filename": encodeURIComponent(file.name), "Content-Type": file.type || "application/octet-stream" });
      const response = await fetch(`/api/agents/${encodeURIComponent(agentId)}/attachments`, { method: "POST", headers, body: await file.arrayBuffer(), credentials: "same-origin" });
      if (!response.ok) { const data = await response.json() as { error?: string }; throw new Error(data.error ?? `Upload failed (${response.status}).`); }
      const result = await response.json() as { attachment: ChatAttachmentSummary };
      stagedAttachments.set(agentId, [...(stagedAttachments.get(agentId) ?? []), result.attachment]);
      if (selectedAgentId === agentId) renderStagedAttachments(agentId);
      notice("");
    } catch (error) { notice(error instanceof Error ? error.message : "Could not attach file."); break; }
  }
}

const composerElement = byId<HTMLFormElement>("composer");
composerElement.addEventListener("dragover", event => { if (event.dataTransfer?.types.includes("Files")) event.preventDefault(); });
composerElement.addEventListener("drop", event => {
  if (!event.dataTransfer?.files.length || !selectedAgentId) return;
  event.preventDefault(); void stageBrowserFiles(selectedAgentId, Array.from(event.dataTransfer.files));
});
byId<HTMLTextAreaElement>("message-input").addEventListener("paste", event => {
  const files = Array.from(event.clipboardData?.files ?? []);
  if (!files.length || !selectedAgentId) return;
  const text = event.clipboardData?.getData("text/plain") ?? "";
  if (text) byId<HTMLTextAreaElement>("message-input").setRangeText(text, byId<HTMLTextAreaElement>("message-input").selectionStart,
    byId<HTMLTextAreaElement>("message-input").selectionEnd, "end");
  event.preventDefault();
  if (text) byId<HTMLTextAreaElement>("message-input").dispatchEvent(new Event("input", { bubbles: true }));
  void stageBrowserFiles(selectedAgentId, files);
});

byId<HTMLTextAreaElement>("message-input").addEventListener("input", event => {
  composerDrafts.edit(selectedAgentId, (event.currentTarget as HTMLTextAreaElement).value);
});
byId<HTMLButtonElement>("load-older").addEventListener("click", () => {
  if (selectedAgentId) void loadOlderConversation(selectedAgentId);
});
byId<HTMLTextAreaElement>("message-input").addEventListener("keydown", event => { if (event.key === "Enter" && !event.shiftKey) { event.preventDefault(); byId<HTMLFormElement>("composer").requestSubmit(); } });
byId("setup-wizard-close").addEventListener("click", () => { if (!setupStatus?.needsControl && !setupStatus?.modelsUnset) byId("setup-wizard-backdrop").hidden = true; });

const events = new EventSource("/events");
events.onmessage = event => { try {
  const update = JSON.parse(event.data) as { type: "snapshot"; state: DashboardState } | { type: "patch"; state: Partial<DashboardState>; changedAgentId?: string };
  if (update.type === "snapshot") {
    render(update.state);
    const selected = selectedAgentId;
    if (selected) void refreshConversation(selected);
  } else {
    if (!state) return;
    render({ ...state, ...update.state });
    if (update.changedAgentId && update.changedAgentId === selectedAgentId) void refreshConversation(update.changedAgentId);
  }
} catch { notice("Workspace update could not be read."); } };
events.onerror = () => notice("Reconnecting to Nemo…");
if (isDesktopClient()) {
  settingsPanel.refreshRemoteAccess();
  window.setInterval(() => settingsPanel.refreshRemoteAccess(), 5_000);
}
void request<SetupStatus>("/api/setup").then(setup => {
  setupStatus = setup;
  if (setup.shouldOpen) void openSetupWizard(true);
}).catch(error => notice(error instanceof Error ? error.message : "Workspace unavailable."));

export {};
