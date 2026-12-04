import assert from "node:assert/strict";
import test from "node:test";
import { fullModelId, hasUnsetBuiltinRoleModels, preselectedModels, setupConfirmationsMatch, setupRolesReady, setupSelectionsReady, type SetupChoiceConfirmations, type SetupRoleSelections } from "../setup-wizard.js";
import type { ProviderModelCatalog, RoleDefinition } from "../types.js";

const roles = (): RoleDefinition[] => [
  { key: "nemo-control", name: "Nemo Control", kind: "nemo-control", claudeModel: "", codexModel: "", instructions: "" },
  { key: "team-lead", name: "Team lead", kind: "team-lead", claudeModel: "", codexModel: "", instructions: "" },
  { key: "default-worker", name: "Default Worker", kind: "default-worker", claudeModel: "", codexModel: "", instructions: "" },
];

const status = (claude: boolean, codex: boolean) => ({
  claude: { installed: claude, signedIn: claude ? true : false },
  codex: { installed: codex, signedIn: codex ? true : false },
});

test("setup requires signed-in provider models and an explicit default harness for each role", () => {
  const current = roles();
  assert.equal(hasUnsetBuiltinRoleModels(current, status(true, false)), true);
  current[0]!.claudeModel = "claude-sonnet-5-5";
  current[1]!.claudeModel = "claude-opus-5-5";
  current[2]!.claudeModel = "claude-haiku-5-5";
  assert.equal(hasUnsetBuiltinRoleModels(current, status(true, false)), true);
  current.forEach(role => { role.defaultProvider = "claude"; });
  assert.equal(hasUnsetBuiltinRoleModels(current, status(true, false)), false);
  assert.equal(hasUnsetBuiltinRoleModels(current, status(true, true)), true);
  current.forEach(role => { role.codexModel = "gpt-6.2-sol"; });
  assert.equal(hasUnsetBuiltinRoleModels(current, status(true, true)), false);
  current[2]!.codexModel = " ";
  assert.equal(hasUnsetBuiltinRoleModels(current, status(true, false)), false);
  assert.equal(hasUnsetBuiltinRoleModels(current, status(true, true)), true);
  assert.equal(hasUnsetBuiltinRoleModels(current, status(false, false)), false);
});

test("wizard readiness requires a default provider and every active provider model", () => {
  const providers = status(true, true);
  const selections: SetupRoleSelections = {
    "nemo-control": { claude: "claude-one", codex: "codex-one", defaultProvider: "claude" as const },
    "team-lead": { claude: "claude-two", codex: "codex-two", defaultProvider: "codex" as const },
    "default-worker": { claude: "claude-three", codex: "codex-three", defaultProvider: undefined },
  };
  const confirmed = {
    "nemo-control": { claude: true, codex: true },
    "team-lead": { claude: true, codex: true },
    "default-worker": { claude: true, codex: true },
  };
  const confirmedDefaults = { "nemo-control": true, "team-lead": true, "default-worker": false };
  assert.equal(setupSelectionsReady(selections, providers, confirmed, confirmedDefaults), false);
  selections["default-worker"].defaultProvider = "claude";
  confirmedDefaults["default-worker"] = true;
  assert.equal(setupSelectionsReady(selections, providers, confirmed, confirmedDefaults), true);
  confirmed["default-worker"].codex = false;
  assert.equal(setupSelectionsReady(selections, providers, confirmed, confirmedDefaults), false, "preselected suggestions do not count without affirmative confirmation");
  confirmed["default-worker"].codex = true;
  selections["team-lead"].codex = "";
  assert.equal(setupSelectionsReady(selections, providers, confirmed, confirmedDefaults), false);

  const saved = roles();
  saved.forEach((role, index) => {
    role.claudeModel = `claude-${index}`;
    role.codexModel = `codex-${index}`;
    role.defaultProvider = "claude";
  });
  assert.equal(setupRolesReady(saved, providers), true);
  delete saved[1]!.defaultProvider;
  assert.equal(setupRolesReady(saved, providers), false);
});

test("server confirmation must match saved models and explicit default harness choices", () => {
  const saved = roles();
  saved.forEach((role, index) => {
    role.claudeModel = `claude-${index}`;
    role.codexModel = `codex-${index}`;
    role.defaultProvider = "claude";
  });
  const confirmations: SetupChoiceConfirmations = {
    "nemo-control": { models: { claude: "claude-0", codex: "codex-0" }, confirmedProviders: { claude: true, codex: true }, defaultProvider: "claude", confirmedDefault: true },
    "team-lead": { models: { claude: "claude-1", codex: "codex-1" }, confirmedProviders: { claude: true, codex: true }, defaultProvider: "claude", confirmedDefault: true },
    "default-worker": { models: { claude: "claude-2", codex: "codex-2" }, confirmedProviders: { claude: true, codex: true }, defaultProvider: "claude", confirmedDefault: true },
  };
  assert.equal(setupConfirmationsMatch(saved, status(true, true), undefined), false, "saved complete settings do not replace missing confirmation payload");
  assert.equal(setupConfirmationsMatch(saved, status(true, true), confirmations), true);
  confirmations["team-lead"].models.codex = "different-model";
  assert.equal(setupConfirmationsMatch(saved, status(true, true), confirmations), false, "confirmation must match the current saved role model");
});

test("suggestions use catalogue order and put the harness-reported default first", () => {
  const claude: ProviderModelCatalog = { defaultModel: "sonnet", models: [
    { value: "sonnet", displayName: "Sonnet", resolvedModel: "claude-sonnet-5-5" },
    { value: "fable", displayName: "Fable", resolvedModel: "claude-fable-5-2" },
    { value: "opus", displayName: "Opus", resolvedModel: "claude-opus-5-5" },
    { value: "haiku", displayName: "Haiku", resolvedModel: "claude-haiku-5-5" },
  ] };
  const codex: ProviderModelCatalog = { defaultModel: "gpt-6.2-sol", models: [
    { value: "gpt-6.1-terra", displayName: "GPT Terra" },
    { value: "gpt-6.2-astra", displayName: "GPT Astra" },
    { value: "gpt-6.2-sol", displayName: "GPT Sol", isDefault: true },
    { value: "gpt-6-luna", displayName: "GPT Luna" },
  ] };
  assert.deepEqual(preselectedModels({ claude, codex }), {
    "nemo-control": { claude: "claude-sonnet-5-5", codex: "gpt-6.2-sol", antigravity: "" },
    "team-lead": { claude: "claude-fable-5-2", codex: "gpt-6.1-terra", antigravity: "" },
    "default-worker": { claude: "claude-haiku-5-5", codex: "gpt-6-luna", antigravity: "" },
  });
});

test("model identifiers are harness-resolved and Claude context suffixes are preserved", () => {
  const saved = preselectedModels({ claude: { defaultModel: "fable", models: [
    { value: "fable", displayName: "Fable", resolvedModel: "claude-fable-5-2[1m]" },
    { value: "opus", displayName: "Opus", resolvedModel: "claude-opus-5-5" },
  ] } });
  assert.deepEqual(Object.values(saved).map(value => value.claude), ["claude-fable-5-2[1m]", "claude-opus-5-5", "claude-opus-5-5"]);
  assert.equal(fullModelId("claude", { value: "opus", displayName: "Opus" }), null);
  assert.equal(fullModelId("claude", { value: "opus", displayName: "Opus", resolvedModel: "claude-opus-5-5" }), "claude-opus-5-5");
});

test("catalogue order supplies suggestions when the harness reports no default", () => {
  const saved = preselectedModels({ codex: { defaultModel: null, models: [
    { value: "model-a", displayName: "Model A" },
    { value: "model-b", displayName: "Model B" },
  ] } });
  assert.deepEqual(Object.values(saved).map(value => value.codex), ["model-a", "model-b", "model-b"]);
});
