import type { DashboardAgent, DashboardState } from "./dashboard-state.js";
import type { Provider, ProviderModelCatalog } from "./types.js";
import { fullModelId } from "./setup-wizard.js";

interface DashboardSettingsOptions {
  getState(): DashboardState | null;
  getSelectedAgentId(): string | null;
  isActive(): boolean;
  byId<T extends HTMLElement>(id: string): T;
  node<K extends keyof HTMLElementTagNameMap>(tag: K, text?: string): HTMLElementTagNameMap[K];
  request<T>(url: string, init?: RequestInit): Promise<T>;
  notice(message: string): void;
  modelLabel(agent: DashboardAgent): string;
  modelSelect(label: string, provider: Provider, value: string, loadCatalog: boolean): HTMLSelectElement;
  loadModelCatalog(provider: Provider): Promise<ProviderModelCatalog>;
  inspectorRow(label: string, value: string): HTMLElement;
  openSetupWizard(): void;
}

export class DashboardSettings {
  private readonly drafts = new Map<string, { value: string; revision: number; preserveEqual: boolean }>();
  private readonly savingForms = new Set<string>();
  private draftRevision = 0;
  private signature = "";

  constructor(private readonly options: DashboardSettingsOptions) {}

  render(current: DashboardState, agent: DashboardAgent | undefined): void {
    const signature = JSON.stringify([agentInspectorValues(agent), current.roles, current.providerDefaults, current.providerModelNames]);
    const root = this.options.byId("settings");
    if (this.signature === signature || root.contains(document.activeElement)) return;
    this.renderSettings(agent);
    this.signature = signature;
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
    for (const field of ["name", "claudeModel", "codexModel", "claudeEffort", "codexEffort", "instructions", "defaultProvider"] as const) {
      if (current[field] !== baseline[field] && current[field] !== submitted[field]) Object.assign(merged, { [field]: current[field] });
    }
    state.roles = state.roles.map(item => item.key === updated.key ? merged : item);
  }

  private effortSelect(provider: Provider, modelSelect: HTMLSelectElement, value: string, key: string, saveContext: string): HTMLLabelElement {
    const field = this.options.node("label"); field.className = "field"; field.hidden = true;
    field.append(this.options.node("span", `${provider === "claude" ? "CC" : "CX"} · Effort`));
    const select = this.options.node("select");
    const render = async (): Promise<void> => {
      try {
        const catalog = await this.options.loadModelCatalog(provider);
        const model = catalog.models.find(item => item.value === modelSelect.value || item.resolvedModel === modelSelect.value
          || fullModelId(provider, item) === modelSelect.value);
        const levels = model?.supportedEffortLevels ?? [];
        field.hidden = levels.length === 0;
        if (!levels.length) { select.replaceChildren(); this.drafts.delete(key); return; }
        const choices = [{ value: "", label: "Use model default" }, ...levels.map(level => ({ value: level, label: level }))];
        if (value && !levels.includes(value)) choices.push({ value, label: `${value} (saved)` });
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
    const claudeInput = this.options.modelSelect("CC · Claude model", "claude", role.claudeModel, this.options.isActive());
    const codexInput = this.options.modelSelect("CX · Codex model", "codex", role.codexModel, this.options.isActive());
    const claudeEffort = this.effortSelect("claude", claudeInput, role.claudeEffort ?? "", `role:${role.key}:claudeEffort`, saveContext);
    const codexEffort = this.effortSelect("codex", codexInput, role.codexEffort ?? "", `role:${role.key}:codexEffort`, saveContext);
    this.bindDraft(claudeInput, `role:${role.key}:claudeModel`, role.claudeModel, saveContext);
    this.bindDraft(codexInput, `role:${role.key}:codexModel`, role.codexModel, saveContext);
    fields.append(claudeInput.parentElement!, claudeEffort, codexInput.parentElement!, codexEffort);
    const instructionField = this.options.node("label"); instructionField.className = "field role-instructions"; instructionField.append(this.options.node("span", "Custom instructions"));
    const instructionInput = this.options.node("textarea"); instructionInput.value = role.instructions; instructionInput.rows = 2; instructionInput.maxLength = 20_000; instructionInput.placeholder = "Optional role-specific instructions"; instructionField.append(instructionInput); fields.append(instructionField);
    this.bindDraft(instructionInput, `role:${role.key}:instructions`, role.instructions, saveContext);
    card.append(fields);
    const actions = this.options.node("div"); actions.className = "role-editor-actions";
    const save = this.options.node("button", "Save role"); save.type = "button"; save.className = "button";
    save.disabled = this.savingForms.has(saveContext);
    save.addEventListener("click", async () => {
      if (this.savingForms.has(saveContext)) return;
      const state = this.options.getState();
      const baseline = state?.roles.find(item => item.key === role.key) ?? role;
      const submitted = { name: nameInput.value, claudeModel: claudeInput.value, codexModel: codexInput.value,
        claudeEffort: claudeEffort.querySelector("select")!.value, codexEffort: codexEffort.querySelector("select")!.value, instructions: instructionInput.value };
      const submittedDraftRevisions = this.draftRevisions(`role:${role.key}:`, Object.keys(submitted));
      const submittedRole = { ...baseline, name: submitted.name.trim(), claudeModel: submitted.claudeModel, codexModel: submitted.codexModel,
        claudeEffort: submitted.claudeEffort, codexEffort: submitted.codexEffort, instructions: submitted.instructions };
      this.savingForms.add(saveContext);
      save.disabled = true;
      try {
        const updated = await this.options.request<DashboardState["roles"][number]>(`/api/roles/${encodeURIComponent(role.key)}`, { method: "POST", body: JSON.stringify({ name: submittedRole.name, claudeModel: submitted.claudeModel,
          codexModel: submitted.codexModel, claudeEffort: submitted.claudeEffort, codexEffort: submitted.codexEffort, instructions: submitted.instructions }) });
        this.clearUnchangedDrafts(`role:${role.key}:`, submittedDraftRevisions);
        this.clearDraftsMatchingValues(`role:${role.key}:`, { name: updated.name, claudeModel: updated.claudeModel, codexModel: updated.codexModel,
          claudeEffort: updated.claudeEffort ?? "", codexEffort: updated.codexEffort ?? "", instructions: updated.instructions });
        this.mergeSavedRole(updated, baseline, submittedRole);
        this.options.notice(`${role.name} settings saved.`);
      } catch (error) { this.options.notice(error instanceof Error ? error.message : "Role could not be saved."); }
      finally {
        this.savingForms.delete(saveContext);
        if (save.isConnected) save.disabled = false;
        const current = this.options.getState();
        if (current && this.options.isActive()) this.renderSettings(current.agents.find(item => item.id === this.options.getSelectedAgentId()));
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
          if (state) { state.roles = state.roles.filter(item => item.key !== role.key); this.renderSettings(state.agents.find(item => item.id === this.options.getSelectedAgentId())); }
        } catch (error) { this.options.notice(error instanceof Error ? error.message : "Role could not be removed."); }
      });
      actions.append(remove);
    }
    card.append(actions); return card;
  }

  private renderSettings(agent: DashboardAgent | undefined): void {
    const options = this.options;
    const state = options.getState();
    const root = options.byId("settings"); root.replaceChildren(options.node("h3", "Agent settings"));
    const setupButton = options.node("button", "Open setup wizard"); setupButton.type = "button"; setupButton.className = "button";
    setupButton.addEventListener("click", () => { options.openSetupWizard(); }); root.append(setupButton);
    if (agent) {
      root.append(options.inspectorRow("Agent", agent.name), options.inspectorRow("Provider", agent.provider),
        options.inspectorRow("Role", state?.roles.find(role => role.key === agent.assignedRole)?.name ?? agent.assignedRole),
        options.inspectorRow("Model", options.modelLabel(agent)), options.inspectorRow("Profile", agent.permissionProfile), options.inspectorRow("Workspace", agent.workspace));
      const action = options.node("button", "Decommission agent");
      action.className = "button settings-danger";
      action.addEventListener("click", async () => {
        action.disabled = true;
        try {
          await options.request(`/api/agents/${encodeURIComponent(agent.id)}/stop`, { method: "POST", body: "{}" });
          options.notice(`${agent.name} decommissioned.`);
        } catch (error) {
          options.notice(error instanceof Error ? error.message : "Could not decommission agent.");
        } finally {
          action.disabled = false;
        }
      });
      root.append(action);
    } else root.append(options.node("p", "Select an agent to see its settings."));
    root.append(options.node("h3", "Roles")); root.append(options.node("p", "Models are set independently for Claude Code and Codex. A blank selection uses the model shown in its selector."));
    const roles = state?.roles ?? [];
    for (const kind of ["nemo-control", "team-lead", "default-worker"] as const) {
      const role = roles.find(item => item.kind === kind); if (role) root.append(this.roleEditor(role));
    }
    for (const role of roles.filter(item => item.kind === "custom-worker")) root.append(this.roleEditor(role));
    const add = options.node("form"); add.className = "role-add-form";
    const addDraftPrefix = `new-role:${options.getSelectedAgentId() ?? "__none__"}:`;
    const addContext = `add-role:${addDraftPrefix}`;
    const nameField = options.node("label"); nameField.className = "field"; nameField.append(options.node("span", "Add custom worker role"));
    const nameInput = options.node("input"); nameInput.name = "name"; nameInput.required = true; nameInput.maxLength = 80; nameInput.placeholder = "e.g. Research analyst"; nameField.append(nameInput);
    const claudeInput = options.modelSelect("CC · Claude model", "claude", "", options.isActive()); claudeInput.name = "claudeModel";
    const codexInput = options.modelSelect("CX · Codex model", "codex", "", options.isActive()); codexInput.name = "codexModel";
    const claudeEffort = this.effortSelect("claude", claudeInput, "", `${addDraftPrefix}claudeEffort`, addContext);
    const codexEffort = this.effortSelect("codex", codexInput, "", `${addDraftPrefix}codexEffort`, addContext);
    const instructions = options.node("textarea"); instructions.name = "instructions"; instructions.rows = 2; instructions.maxLength = 20_000; instructions.placeholder = "Optional instructions";
    this.bindDraft(nameInput, `${addDraftPrefix}name`, "", addContext);
    this.bindDraft(claudeInput, `${addDraftPrefix}claudeModel`, "", addContext);
    this.bindDraft(codexInput, `${addDraftPrefix}codexModel`, "", addContext);
    this.bindDraft(instructions, `${addDraftPrefix}instructions`, "", addContext);
    const create = options.node("button", "Add role"); create.type = "submit"; create.className = "button primary";
    create.disabled = this.savingForms.has(addContext);
    add.append(nameField, claudeInput.parentElement!, claudeEffort, codexInput.parentElement!, codexEffort, instructions, create);
    add.addEventListener("submit", async event => {
      event.preventDefault();
      if (this.savingForms.has(addContext)) return;
      const submitted = { name: nameInput.value, claudeModel: claudeInput.value, codexModel: codexInput.value,
        claudeEffort: claudeEffort.querySelector("select")!.value, codexEffort: codexEffort.querySelector("select")!.value, instructions: instructions.value };
      const submittedDraftRevisions = this.draftRevisions(addDraftPrefix, Object.keys(submitted));
      const name = submitted.name.trim();
      const key = name.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 64);
      this.savingForms.add(addContext);
      create.disabled = true;
      try {
        const created = await options.request<DashboardState["roles"][number]>("/api/roles", { method: "POST", body: JSON.stringify({ key, name, claudeModel: submitted.claudeModel,
          codexModel: submitted.codexModel, claudeEffort: submitted.claudeEffort, codexEffort: submitted.codexEffort, instructions: submitted.instructions }) });
        this.clearUnchangedDrafts(addDraftPrefix, submittedDraftRevisions);
        const state = options.getState();
        if (state && !state.roles.some(item => item.key === created.key)) state.roles = [...state.roles, created];
        options.notice(`${created.name} role added.`);
      } catch (error) { options.notice(error instanceof Error ? error.message : "Role could not be added."); }
      finally {
        this.savingForms.delete(addContext);
        if (create.isConnected) create.disabled = false;
        const current = options.getState();
        if (current && options.isActive()) this.renderSettings(current.agents.find(item => item.id === options.getSelectedAgentId()));
      }
    });
    root.append(add);
    if (state) this.signature = JSON.stringify([agentInspectorValues(agent), state.roles, state.providerDefaults, state.providerModelNames]);
  }
}

function agentInspectorValues(agent: DashboardAgent | undefined): unknown {
  return agent ? [agent.id, agent.name, agent.provider, agent.role, agent.assignedRole, agent.model,
    agent.modelOverride, agent.reportedModel, agent.permissionProfile, agent.workspace, agent.lastError] : null;
}
