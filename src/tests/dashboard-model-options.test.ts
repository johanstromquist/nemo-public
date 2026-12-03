import test from "node:test";
import assert from "node:assert/strict";
import { modelCatalogChoices } from "../dashboard-model-options.js";

const claudeCatalog = {
  defaultModel: "claude-sonnet-5-5",
  models: [
    { value: "sonnet", displayName: "Sonnet", resolvedModel: "claude-sonnet-5-5", isDefault: true },
    { value: "claude-opus-5-5", displayName: "Opus" },
    { value: "alias-without-id", displayName: "Unresolved alias" },
  ],
};

test("model catalog choices preserve order, resolve aliases, and retain saved models", () => {
  const result = modelCatalogChoices("claude", claudeCatalog, "sonnet", [{ value: "", label: "Provider default" }]);

  assert.equal(result.selectedValue, "claude-sonnet-5-5");
  assert.deepEqual(result.choices, [
    { value: "", label: "Provider default" },
    { value: "claude-sonnet-5-5", label: "Sonnet" },
    { value: "claude-opus-5-5", label: "Opus" },
  ]);

  const saved = modelCatalogChoices("claude", claudeCatalog, "claude-legacy-model", [{ value: "", label: "Provider default" }]);
  assert.equal(saved.selectedValue, "claude-legacy-model");
  assert.equal(saved.choices.at(-1)?.label, "claude-legacy-model (saved)");
});

test("model catalog choices keep special selections and optional saved-option placement", () => {
  const specials = [
    { value: "__role_model__", label: "Use role’s model" },
    { value: "__current_model__", label: "Current running model" },
  ];
  const current = modelCatalogChoices("codex", { defaultModel: "codex-current", models: [
    { value: "codex-current", displayName: "Current" }, { value: "codex-next", displayName: "Next" },
  ] }, "__current_model__", specials);
  assert.equal(current.selectedValue, "__current_model__");
  assert.deepEqual(current.choices.slice(0, 2), specials);
  assert.equal(current.choices.some(choice => choice.label === "__current_model__ (saved)"), false);

  const wizard = modelCatalogChoices("claude", claudeCatalog, "claude-legacy-model", [{ value: "", label: "Leave model unset" }], true);
  assert.equal(wizard.choices[1]?.label, "claude-legacy-model (saved)");
});
