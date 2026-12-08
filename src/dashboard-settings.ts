import type { DashboardState } from "./dashboard-state.js";
import type { Provider, ProviderModelCatalog } from "./types.js";
import { modelForSelection } from "./dashboard-model-options.js";
import { providerMetadata, RUNTIME_PROVIDER_IDS } from "./provider/metadata.js";
import { ACCENTS, DEFAULT_ACCENT, isAccent } from "./accent.js";
import { applyHelmetIcon } from "./helmet-mark.js";
import { AUTO_EFFORT } from "./roles.js";
import { EFFORT_LEVELS } from "./effort-levels.js";

interface DashboardSettingsOptions {
  getState(): DashboardState | null;
  isActive(): boolean;
  byId<T extends HTMLElement>(id: string): T;
  node<K extends keyof HTMLElementTagNameMap>(tag: K, text?: string): HTMLElementTagNameMap[K];
  request<T>(url: string, init?: RequestInit): Promise<T>;
  notice(message: string): void;
  modelSelect(label: string, provider: Provider, value: string, loadCatalog: boolean): HTMLSelectElement;
  loadModelCatalog(provider: Provider): Promise<ProviderModelCatalog>;
  openSetupWizard(): void;
  isDesktop(): boolean;
  onRemoteStatus(status: DashboardRemoteStatus | null): void;
}

export interface DashboardRemoteStatus {
  enabled: boolean;
  listening: boolean;
  devices: Array<{ deviceId: string; label: string; createdAt: string }>;
  sessions: Array<{ deviceId: string; label: string; active: boolean; lastActivity: number }>;
}
interface TailscaleSettings { controlUrl: string; hubUrl: string; stateDir: string; status: { state: string; detail?: string }; }
interface PendingPairingRequest { deviceId: string; ownerSub: string; label: string; sas: string; createdAt: number; }

export class DashboardSettings {
  private readonly drafts = new Map<string, { value: string; revision: number; preserveEqual: boolean }>();
  private readonly savingForms = new Set<string>();
  private draftRevision = 0;
  private signature = "";
  private remoteStatus: DashboardRemoteStatus | null = null;
  private remoteLoading = false;
  private remoteStatusLoaded = false;
  private tailscaleSettings: TailscaleSettings | null = null;
  private pendingPairings: PendingPairingRequest[] = [];
  private activePairingCode = "";

  constructor(private readonly options: DashboardSettingsOptions) {}

  render(current: DashboardState): void {
    const signature = JSON.stringify([current.roles, current.providerDefaults, current.providerModelNames, current.globalEffortCap]);
    const root = this.options.byId("settings");
    if (this.signature === signature || root.contains(document.activeElement)) return;
    this.renderSettings();
    this.signature = signature;
  }

  refreshRemoteAccess(): void { void this.loadRemoteStatus(); }

  /**
   * Applies the saved accent from dashboard state, so a change made in another window shows here too. The page already
   * arrives with the saved accent on <html>; this only acts when the saved value differs from what is shown.
   */
  syncAccent(saved: string | null): void {
    const root = document.documentElement;
    if (isAccent(saved) && root.dataset.accent !== saved) {
      root.dataset.accent = saved;
      for (const swatch of document.querySelectorAll<HTMLElement>(".accent-picker .swatch")) swatch.setAttribute("aria-checked", String(swatch.dataset.accent === saved));
    }
    applyHelmetIcon(root.dataset.accent);
  }

  /** Posts the chosen accent. The page has already applied it, so a failure only needs to tell the user it was not saved. */
  private async saveAccent(accent: string): Promise<void> {
    try { await this.options.request("/api/settings/accent", { method: "POST", body: JSON.stringify({ accent }) }); }
    catch (error) { this.options.notice(error instanceof Error ? error.message : "Accent could not be saved."); }
  }

  /** Accent swatches. Choosing one sets html[data-accent] at once and saves it in Nemo's app settings. */
  private accentPicker(): HTMLElement {
    const field = this.options.node("div"); field.className = "field"; field.append(this.options.node("span", "Accent"));
    const group = this.options.node("div"); group.className = "accent-picker"; group.setAttribute("role", "radiogroup"); group.setAttribute("aria-label", "Accent colour");
    const current = document.documentElement.dataset.accent || DEFAULT_ACCENT;
    for (const accent of ACCENTS) {
      const swatch = this.options.node("button"); swatch.type = "button"; swatch.className = "swatch"; swatch.dataset.accent = accent;
      swatch.setAttribute("role", "radio"); swatch.title = accent[0]!.toUpperCase() + accent.slice(1); swatch.setAttribute("aria-label", swatch.title);
      swatch.setAttribute("aria-checked", String(accent === current));
      swatch.addEventListener("click", () => {
        document.documentElement.dataset.accent = accent;
        applyHelmetIcon(accent);
        void this.saveAccent(accent);
        for (const other of group.querySelectorAll<HTMLElement>(".swatch")) other.setAttribute("aria-checked", String(other === swatch));
      });
      group.append(swatch);
    }
    field.append(group); return field;
  }

  private async loadRemoteStatus(): Promise<void> {
    if (!this.options.isDesktop() || this.remoteLoading) return;
    this.remoteLoading = true;
    try { this.remoteStatus = await this.options.request<DashboardRemoteStatus>("/api/remote/status"); }
    catch { this.remoteStatus = null; }
    try { this.tailscaleSettings = await this.options.request<TailscaleSettings>("/api/remote/tailscale"); }
    catch { this.tailscaleSettings = null; }
    try { this.pendingPairings = (await this.options.request<{ requests: PendingPairingRequest[] }>("/api/remote/tailscale/pair/pending")).requests; }
    catch { this.pendingPairings = []; }
    finally { this.remoteLoading = false; this.remoteStatusLoaded = true; this.options.onRemoteStatus(this.remoteStatus); this.renderRemoteAccess(); }
  }

  private renderRemoteAccess(): void {
    if (!this.options.isDesktop()) return;
    const root = this.options.byId("settings");
    let section = root.querySelector<HTMLElement>("#remote-access-settings");
    if (!section) { section = this.options.node("section"); section.id = "remote-access-settings"; root.append(section); }
    section.replaceChildren(this.options.node("h3", "Remote access"));
    if (!this.remoteStatus) {
      section.append(this.options.node("p", this.remoteStatusLoaded ? "Remote access status is unavailable." : "Checking remote access status…"));
      if (!this.remoteStatusLoaded && !this.remoteLoading) void this.loadRemoteStatus();
      return;
    }
    section.append(this.options.node("p", this.remoteStatus.enabled
      ? `Remote access is on${this.remoteStatus.listening ? " and listening" : " (not listening)"}`
      : "Remote access is off"));
    const toggle = this.options.node("button", this.remoteStatus.enabled ? "Disable remote access" : "Enable remote access"); toggle.type = "button"; toggle.className = "button";
    toggle.addEventListener("click", () => { void this.runRemoteAction(this.remoteStatus!.enabled ? "/api/remote/disable" : "/api/remote/enable"); });
    const kill = this.options.node("button", "Kill remote access"); kill.type = "button"; kill.className = "button settings-danger";
    kill.addEventListener("click", () => { void this.runRemoteAction("/api/remote/kill"); });
    const actions = this.options.node("div"); actions.className = "remote-access-actions"; actions.append(toggle, kill); section.append(actions);
    const devices = this.options.node("div");
    for (const device of this.remoteStatus.devices) {
      const row = this.options.node("div"); row.className = "inspector-row";
      row.append(this.options.node("span", `${device.label} · ${new Date(device.createdAt).toLocaleString()}`));
      const revoke = this.options.node("button", "Revoke"); revoke.type = "button"; revoke.className = "button";
      revoke.addEventListener("click", async () => { try { await this.options.request(`/api/remote/devices/${encodeURIComponent(device.deviceId)}`, { method: "DELETE" }); await this.loadRemoteStatus(); } catch (error) { this.options.notice(error instanceof Error ? error.message : "Device could not be revoked."); } });
      row.append(revoke); devices.append(row);
    }
    if (!this.remoteStatus.devices.length) devices.append(this.options.node("p", "No paired devices."));
    section.append(devices);
    this.renderTailscaleSettings(section);
  }

  private renderTailscaleSettings(section: HTMLElement): void {
    section.append(this.options.node("h4", "Tailscale connection"));
    if (!this.tailscaleSettings) { section.append(this.options.node("p", "Tailscale settings are unavailable.")); return; }
    section.append(this.options.node("p", `Helper: ${this.tailscaleSettings.status.state}${this.tailscaleSettings.status.detail ? ` · ${this.tailscaleSettings.status.detail}` : ""}`));
    const form = this.options.node("form"); form.className = "remote-access-actions";
    const control = this.options.node("input"); control.type = "url"; control.required = true; control.value = this.tailscaleSettings.controlUrl;
    const controlField = this.options.node("label"); controlField.className = "field"; controlField.append(this.options.node("span", "Control URL"), control);
    const hub = this.options.node("input"); hub.type = "url"; hub.required = true; hub.value = this.tailscaleSettings.hubUrl;
    const hubField = this.options.node("label"); hubField.className = "field"; hubField.append(this.options.node("span", "Hub URL"), hub);
    const save = this.options.node("button", "Save Tailscale settings"); save.type = "submit"; save.className = "button";
    form.append(controlField, hubField, save);
    form.addEventListener("submit", async event => {
      event.preventDefault();
      const changed = control.value !== this.tailscaleSettings!.controlUrl;
      if (changed && !window.confirm("Changing the control server clears this installation's Tailscale state and revokes paired devices. Continue?")) return;
      try {
        await this.options.request("/api/remote/tailscale/config", { method: "POST", body: JSON.stringify({ controlUrl: control.value, hubUrl: hub.value, confirmControlUrlChange: changed }) });
        await this.loadRemoteStatus();
      } catch (error) { this.options.notice(error instanceof Error ? error.message : "Tailscale settings could not be saved."); }
    });
    section.append(form);
    const pair = this.options.node("button", "Start device pairing"); pair.type = "button"; pair.className = "button";
    pair.addEventListener("click", async () => {
      try {
        const result = await this.options.request<{ pairingCode: string; expiresAt: number }>("/api/remote/tailscale/pair/start", { method: "POST", body: "{}" });
        this.activePairingCode = result.pairingCode;
        this.options.notice(`Pairing code ${result.pairingCode} expires in five minutes.`);
        await this.loadRemoteStatus();
      } catch (error) { this.options.notice(error instanceof Error ? error.message : "Pairing could not be started."); }
    });
    section.append(pair);
    if (this.activePairingCode) section.append(this.options.node("p", `Pairing code: ${this.activePairingCode}`));
    for (const request of this.pendingPairings) {
      const row = this.options.node("div"); row.className = "inspector-row";
      row.append(this.options.node("span", `${request.label} · Confirm code ${request.sas}`));
      for (const decision of ["approve", "reject"] as const) {
        const button = this.options.node("button", decision === "approve" ? "Approve" : "Reject"); button.type = "button"; button.className = "button";
        button.addEventListener("click", async () => {
          try { await this.options.request(`/api/remote/tailscale/pair/${decision}`, { method: "POST", body: JSON.stringify({ deviceId: request.deviceId }) }); await this.loadRemoteStatus(); }
          catch (error) { this.options.notice(error instanceof Error ? error.message : "Pairing decision could not be saved."); }
        });
        row.append(button);
      }
      section.append(row);
    }
  }

  private async runRemoteAction(endpoint: string): Promise<void> {
    try { await this.options.request(endpoint, { method: "POST", body: "{}" }); await this.loadRemoteStatus(); }
    catch (error) { this.options.notice(error instanceof Error ? error.message : "Remote access could not be updated."); }
  }

  private bindDraft(control: HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement, key: string, savedValue: string, saveContext: string): void {
    const draft = this.drafts.get(key);
    if (draft !== undefined && draft.value !== savedValue) {
      if (control instanceof HTMLSelectElement && !Array.from(control.options).some(option => option.value === draft.value)) {
        const option = this.options.node("option", draft.value);
        option.value = draft.value;
        control.append(option);
      }
      control.value = draft.value;
    } else if (draft?.value === savedValue && !draft.preserveEqual && !this.savingForms.has(saveContext)) this.drafts.delete(key);
    const remember = (): void => {
      const equalToSaved = control.value === savedValue;
      if (equalToSaved && !this.savingForms.has(saveContext)) this.drafts.delete(key);
      else this.drafts.set(key, { value: control.value, revision: ++this.draftRevision, preserveEqual: equalToSaved });
    };
    control.addEventListener("input", remember);
    control.addEventListener("change", remember);
  }

  private draftRevisions(prefix: string, fields: string[]): Record<string, number | undefined> {
    return Object.fromEntries(fields.map(field => [field, this.drafts.get(`${prefix}${field}`)?.revision]));
  }

  private clearUnchangedDrafts(prefix: string, revisions: Record<string, number | undefined>): void {
    for (const [field, revision] of Object.entries(revisions)) {
      const key = `${prefix}${field}`;
      if (revision !== undefined && this.drafts.get(key)?.revision === revision) this.drafts.delete(key);
    }
  }

  private clearDraftsMatchingValues(prefix: string, saved: Record<string, string>): void {
    for (const [field, value] of Object.entries(saved)) {
      const key = `${prefix}${field}`;
      if (this.drafts.get(key)?.value === value) this.drafts.delete(key);
    }
  }

  private clearDrafts(prefix: string): void {
    for (const key of this.drafts.keys()) if (key.startsWith(prefix)) this.drafts.delete(key);
  }

  private mergeSavedRole(updated: DashboardState["roles"][number], baseline: DashboardState["roles"][number], submitted: DashboardState["roles"][number]): void {
    const state = this.options.getState();
    if (!state) return;
    const current = state.roles.find(item => item.key === updated.key);
    if (!current) return;
    const merged = { ...updated };
    for (const field of ["name", "instructions", "defaultProvider"] as const) {
      if (current[field] !== baseline[field] && current[field] !== submitted[field]) Object.assign(merged, { [field]: current[field] });
    }
    for (const field of ["providerModels", "providerEfforts"] as const) {
      const currentValues = current[field] ?? {};
      const baselineValues = baseline[field] ?? {};
      const submittedValues = submitted[field] ?? {};
      Object.assign(merged, { [field]: { ...updated[field], ...Object.fromEntries(RUNTIME_PROVIDER_IDS.filter(provider =>
        currentValues[provider] !== baselineValues[provider] && currentValues[provider] !== submittedValues[provider])
        .map(provider => [provider, currentValues[provider]])) } });
    }
    state.roles = state.roles.map(item => item.key === updated.key ? merged : item);
  }

  private effortSelect(provider: Provider, modelSelect: HTMLSelectElement, value: string, key: string, saveContext: string): HTMLLabelElement {
    const field = this.options.node("label"); field.className = "field"; field.hidden = true;
    field.append(this.options.node("span", `${providerMetadata(provider)?.chipLabel ?? provider} · Effort`));
    const select = this.options.node("select");
    const render = async (): Promise<void> => {
      try {
        const catalog = await this.options.loadModelCatalog(provider);
        const model = modelForSelection(provider, catalog, modelSelect.value);
        const levels = model?.supportedEffortLevels ?? [];
        field.hidden = levels.length === 0;
        if (!levels.length) { select.replaceChildren(); this.drafts.delete(key); return; }
        const choices = [{ value: "", label: "Use model default" }, { value: AUTO_EFFORT, label: "Auto (agent decides)" }, ...levels.map(level => ({ value: level, label: level }))];
        if (value && value !== AUTO_EFFORT && !levels.includes(value)) choices.push({ value, label: `${value} (saved)` });
        select.replaceChildren(...choices.map(choice => { const option = this.options.node("option", choice.label); option.value = choice.value; return option; }));
        select.value = this.drafts.get(key)?.value ?? value;
      } catch { field.hidden = true; }
    };
    select.value = value;
    this.bindDraft(select, key, value, saveContext);
    modelSelect.addEventListener("change", () => { void render(); });
    field.append(select);
    if (this.options.isActive()) void render();
    return field;
  }

  /** A select of the effort ladder with a "No cap" choice, shared by the installation-wide and per-role cap settings. */
  private capSelect(label: string, value: string): HTMLSelectElement {
    const select = this.options.node("select"); select.setAttribute("aria-label", label);
    for (const level of ["", ...EFFORT_LEVELS]) { const option = this.options.node("option", level || "No cap"); option.value = level; select.append(option); }
    select.value = value;
    return select;
  }

  private globalCapSection(state: DashboardState | null): HTMLElement {
    const section = this.options.node("section"); section.className = "role-editor";
    section.append(this.options.node("h3", "Effort cap"));
    section.append(this.options.node("p", "Limits the effort that agents choose for themselves (Auto mode, set_effort, send_message and spawn_agent). The stricter of this and a role's own cap applies. A level you set yourself is never lowered; it is flagged in Overview instead."));
    const field = this.options.node("label"); field.className = "field"; field.append(this.options.node("span", "Global maximum agent-selected effort"));
    const select = this.capSelect("Global maximum agent-selected effort", state?.globalEffortCap ?? "");
    select.addEventListener("change", async () => {
      const previous = this.options.getState()?.globalEffortCap ?? "";
      select.disabled = true;
      try {
        const saved = await this.options.request<{ effortCap: string | null }>("/api/settings/effort-cap", { method: "POST", body: JSON.stringify({ effortCap: select.value || null }) });
        const current = this.options.getState(); if (current) current.globalEffortCap = saved.effortCap;
        this.options.notice(saved.effortCap ? `Effort capped at ${saved.effortCap}.` : "Effort cap removed.");
      } catch (error) { select.value = previous; this.options.notice(error instanceof Error ? error.message : "Effort cap could not be saved."); }
      finally { select.disabled = false; }
    });
    field.append(select); section.append(field);
    return section;
  }

  private roleEditor(role: DashboardState["roles"][number]): HTMLElement {
    const saveContext = `role-save:${role.key}`;
    const card = this.options.node("section"); card.className = "role-editor";
    const heading = this.options.node("div"); heading.className = "role-editor-heading";
    heading.append(this.options.node("strong", role.name), this.options.node("span", role.kind === "custom-worker" ? "Custom worker" : role.kind.replaceAll("-", " ")));
    card.append(heading);
    const fields = this.options.node("div"); fields.className = "role-editor-fields";
    const nameInput = this.options.node("input"); nameInput.value = role.name; nameInput.maxLength = 80;
    if (role.kind === "custom-worker") {
      this.bindDraft(nameInput, `role:${role.key}:name`, role.name, saveContext);
      const nameField = this.options.node("label"); nameField.className = "field role-instructions"; nameField.append(this.options.node("span", "Role name"), nameInput); fields.append(nameField);
    }
    const controls = RUNTIME_PROVIDER_IDS.map(provider => {
      const modelValue = role.providerModels?.[provider] ?? (provider === "claude" ? role.claudeModel : provider === "codex" ? role.codexModel : "");
      const effortValue = role.providerEfforts?.[provider] ?? (provider === "claude" ? role.claudeEffort : provider === "codex" ? role.codexEffort : "") ?? "";
      const model = this.options.modelSelect(`${providerMetadata(provider)?.chipLabel ?? provider} · ${providerMetadata(provider)?.displayName ?? provider} model`, provider, modelValue, this.options.isActive());
      const effort = this.effortSelect(provider, model, effortValue, `role:${role.key}:${provider}Effort`, saveContext);
      this.bindDraft(model, `role:${role.key}:${provider}Model`, modelValue, saveContext);
      fields.append(model.parentElement!, effort);
      return { provider, model, effort };
    });
    const capField = this.options.node("label"); capField.className = "field";
    capField.append(this.options.node("span", "Maximum agent-selected effort"));
    const capInput = this.capSelect(`${role.name} maximum agent-selected effort`, role.effortCap ?? "");
    this.bindDraft(capInput, `role:${role.key}:effortCap`, role.effortCap ?? "", saveContext);
    capField.append(capInput); fields.append(capField);
    const instructionField = this.options.node("label"); instructionField.className = "field role-instructions"; instructionField.append(this.options.node("span", "Custom instructions"));
    const instructionInput = this.options.node("textarea"); instructionInput.value = role.instructions; instructionInput.rows = 2; instructionInput.maxLength = 20_000; instructionInput.placeholder = "Optional role-specific instructions"; instructionField.append(instructionInput); fields.append(instructionField);
    this.bindDraft(instructionInput, `role:${role.key}:instructions`, role.instructions, saveContext);
    // "Startup turn on restart" role default (off): saved immediately through its own endpoint, apart from the model and instruction save.
    const startupField = this.options.node("label"); startupField.className = "field"; startupField.append(this.options.node("span", "Startup turn on restart (default for seats with this role)"));
    const startupSelect = this.options.node("select"); startupSelect.setAttribute("aria-label", `${role.name} startup turn on restart`);
    for (const [value, label] of [["off", "Off: seats resume on their first message"], ["on", "On: send each seat a startup turn"]] as const) {
      const option = this.options.node("option", label); option.value = value; startupSelect.append(option);
    }
    startupSelect.value = role.startupTurn ? "on" : "off";
    startupSelect.addEventListener("change", async () => {
      try {
        const updated = await this.options.request<DashboardState["roles"][number]>(`/api/roles/${encodeURIComponent(role.key)}/startup-turn`, { method: "POST", body: JSON.stringify({ enabled: startupSelect.value === "on" }) });
        const state = this.options.getState();
        if (state) state.roles = state.roles.map(item => item.key === role.key ? { ...item, startupTurn: updated.startupTurn === true } : item);
        this.options.notice(`${role.name} startup turn saved.`);
      } catch (error) { this.options.notice(error instanceof Error ? error.message : "Startup turn could not be saved."); startupSelect.value = role.startupTurn ? "on" : "off"; }
    });
    startupField.append(startupSelect); fields.append(startupField);
    card.append(fields);
    const actions = this.options.node("div"); actions.className = "role-editor-actions";
    const save = this.options.node("button", "Save role"); save.type = "button"; save.className = "button";
    save.disabled = this.savingForms.has(saveContext); save.setAttribute("aria-busy", String(save.disabled));
    save.addEventListener("click", async () => {
      if (this.savingForms.has(saveContext)) return;
      const state = this.options.getState();
      const baseline = state?.roles.find(item => item.key === role.key) ?? role;
      const submitted = { name: nameInput.value, instructions: instructionInput.value, effortCap: capInput.value || null,
        providerModels: Object.fromEntries(controls.map(({ provider, model }) => [provider, model.value])),
        providerEfforts: Object.fromEntries(controls.map(({ provider, effort }) => [provider, effort.querySelector("select")!.value])) };
      const submittedDraftRevisions = this.draftRevisions(`role:${role.key}:`, ["name", "instructions", "effortCap", ...controls.flatMap(({ provider }) => [`${provider}Model`, `${provider}Effort`])]);
      const submittedRole = { ...baseline, name: submitted.name.trim(), providerModels: submitted.providerModels,
        providerEfforts: submitted.providerEfforts, instructions: submitted.instructions, effortCap: submitted.effortCap };
      this.savingForms.add(saveContext);
      save.disabled = true; save.setAttribute("aria-busy", "true");
      try {
        const updated = await this.options.request<DashboardState["roles"][number]>(`/api/roles/${encodeURIComponent(role.key)}`, { method: "POST", body: JSON.stringify({ name: submittedRole.name,
          providerModels: submitted.providerModels, providerEfforts: submitted.providerEfforts, instructions: submitted.instructions, effortCap: submitted.effortCap }) });
        this.clearUnchangedDrafts(`role:${role.key}:`, submittedDraftRevisions);
        this.clearDraftsMatchingValues(`role:${role.key}:`, { name: updated.name, instructions: updated.instructions, effortCap: updated.effortCap ?? "",
          ...Object.fromEntries(controls.flatMap(({ provider }) => [[`${provider}Model`, updated.providerModels?.[provider] ?? ""], [`${provider}Effort`, updated.providerEfforts?.[provider] ?? ""]])) });
        this.mergeSavedRole(updated, baseline, submittedRole);
        this.options.notice(`${role.name} settings saved.`);
      } catch (error) { this.options.notice(error instanceof Error ? error.message : "Role could not be saved."); }
      finally {
        this.savingForms.delete(saveContext);
        if (save.isConnected) { save.disabled = false; save.setAttribute("aria-busy", "false"); }
        const current = this.options.getState();
        if (current && this.options.isActive()) this.renderSettings();
      }
    });
    actions.append(save);
    if (role.kind === "custom-worker") {
      const remove = this.options.node("button", "Remove"); remove.type = "button"; remove.className = "button settings-danger";
      remove.addEventListener("click", async () => {
        try {
          await this.options.request(`/api/roles/${encodeURIComponent(role.key)}`, { method: "DELETE" });
          this.clearDrafts(`role:${role.key}:`);
          const state = this.options.getState();
          if (state) { state.roles = state.roles.filter(item => item.key !== role.key); this.renderSettings(); }
        } catch (error) { this.options.notice(error instanceof Error ? error.message : "Role could not be removed."); }
      });
      actions.append(remove);
    }
    card.append(actions); return card;
  }

  private renderSettings(): void {
    const options = this.options;
    const state = options.getState();
    const root = options.byId("settings"); root.replaceChildren(options.node("h3", "Nemo settings"));
    const setupButton = options.node("button", "Open setup wizard"); setupButton.type = "button"; setupButton.className = "button";
    setupButton.addEventListener("click", () => { options.openSetupWizard(); }); root.append(setupButton);
    root.append(options.node("h3", "Appearance"), this.accentPicker());
    root.append(this.globalCapSection(state));
    root.append(options.node("h3", "Roles")); root.append(options.node("p", "Models are set independently for each supported harness. A blank selection uses the model shown in its selector."));
    const roles = state?.roles ?? [];
    for (const kind of ["nemo-control", "team-lead", "default-worker"] as const) {
      const role = roles.find(item => item.kind === kind); if (role) root.append(this.roleEditor(role));
    }
    for (const role of roles.filter(item => item.kind === "custom-worker")) root.append(this.roleEditor(role));
    const add = options.node("form"); add.className = "role-add-form";
    const addDraftPrefix = "new-role:global:";
    const addContext = `add-role:${addDraftPrefix}`;
    const nameField = options.node("label"); nameField.className = "field"; nameField.append(options.node("span", "Add custom worker role"));
    const nameInput = options.node("input"); nameInput.name = "name"; nameInput.required = true; nameInput.maxLength = 80; nameInput.placeholder = "e.g. Research analyst"; nameField.append(nameInput);
    const controls = RUNTIME_PROVIDER_IDS.map(provider => {
      const model = options.modelSelect(`${providerMetadata(provider)?.chipLabel ?? provider} · ${providerMetadata(provider)?.displayName ?? provider} model`, provider, "", options.isActive());
      model.name = `providerModels.${provider}`;
      const effort = this.effortSelect(provider, model, "", `${addDraftPrefix}${provider}Effort`, addContext);
      this.bindDraft(model, `${addDraftPrefix}${provider}Model`, "", addContext);
      return { provider, model, effort };
    });
    const instructions = options.node("textarea"); instructions.name = "instructions"; instructions.rows = 2; instructions.maxLength = 20_000; instructions.placeholder = "Optional instructions";
    this.bindDraft(nameInput, `${addDraftPrefix}name`, "", addContext);
    this.bindDraft(instructions, `${addDraftPrefix}instructions`, "", addContext);
    const create = options.node("button", "Add role"); create.type = "submit"; create.className = "button primary";
    create.disabled = this.savingForms.has(addContext); create.setAttribute("aria-busy", String(create.disabled));
    add.append(nameField, ...controls.flatMap(({ model, effort }) => [model.parentElement!, effort]), instructions, create);
    add.addEventListener("submit", async event => {
      event.preventDefault();
      if (this.savingForms.has(addContext)) return;
      const submitted = { name: nameInput.value, instructions: instructions.value,
        providerModels: Object.fromEntries(controls.map(({ provider, model }) => [provider, model.value])),
        providerEfforts: Object.fromEntries(controls.map(({ provider, effort }) => [provider, effort.querySelector("select")!.value])) };
      const submittedDraftRevisions = this.draftRevisions(addDraftPrefix, ["name", "instructions", ...controls.flatMap(({ provider }) => [`${provider}Model`, `${provider}Effort`])]);
      const name = submitted.name.trim();
      const key = name.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 64);
      this.savingForms.add(addContext);
      create.disabled = true; create.setAttribute("aria-busy", "true");
      try {
        const created = await options.request<DashboardState["roles"][number]>("/api/roles", { method: "POST", body: JSON.stringify({ key, name,
          providerModels: submitted.providerModels, providerEfforts: submitted.providerEfforts, instructions: submitted.instructions }) });
        this.clearUnchangedDrafts(addDraftPrefix, submittedDraftRevisions);
        const state = options.getState();
        if (state && !state.roles.some(item => item.key === created.key)) state.roles = [...state.roles, created];
        options.notice(`${created.name} role added.`);
      } catch (error) { options.notice(error instanceof Error ? error.message : "Role could not be added."); }
      finally {
        this.savingForms.delete(addContext);
        if (create.isConnected) { create.disabled = false; create.setAttribute("aria-busy", "false"); }
        const current = options.getState();
        if (current && options.isActive()) this.renderSettings();
      }
    });
    root.append(add);
    if (state) this.signature = JSON.stringify([state.roles, state.providerDefaults, state.providerModelNames, state.globalEffortCap]);
    this.renderRemoteAccess();
  }
}
