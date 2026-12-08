import assert from "node:assert/strict";
import test from "node:test";
import { effortBadgeLabel, providerModelNames, resolveDisplayedModel, seatEffortLevel, shortModelName } from "../model-display.js";
import type { ProviderModelCatalog } from "../types.js";

test("Claude catalogue names include versions and resolve by value or full model ID", () => {
  const catalog: ProviderModelCatalog = {
    defaultModel: "claude-sonnet-5-5",
    models: [
      { value: "sonnet", displayName: "Sonnet", resolvedModel: "claude-sonnet-5-5" },
      { value: "fable", displayName: "Fable", resolvedModel: "claude-fable-5-2" },
      { value: "opus", displayName: "Opus", resolvedModel: "claude-opus-5-5" },
      { value: "haiku", displayName: "Haiku", resolvedModel: "claude-haiku-5-5" },
    ],
  };
  const names = providerModelNames("claude", catalog);
  assert.deepEqual(names, {
    sonnet: "Sonnet 5.5", "claude-sonnet-5-5": "Sonnet 5.5",
    fable: "Fable 5.2", "claude-fable-5-2": "Fable 5.2",
    opus: "Opus 5.5", "claude-opus-5-5": "Opus 5.5",
    haiku: "Haiku 5.5", "claude-haiku-5-5": "Haiku 5.5",
  });
  assert.equal(resolveDisplayedModel({ reportedModel: "claude-sonnet-5-5", model: null }, catalog.defaultModel, names), "Sonnet 5.5");
  assert.equal(resolveDisplayedModel({ reportedModel: "claude-fable-5-2", model: null }, catalog.defaultModel, names), "Fable 5.2");
  assert.equal(resolveDisplayedModel({ reportedModel: "claude-unknown-9-9", model: null }, catalog.defaultModel, names), "claude-unknown-9-9");
});

test("Codex catalogue display names are unchanged", () => {
  assert.deepEqual(providerModelNames("codex", {
    defaultModel: "gpt-6.2-sol", models: [{ value: "gpt-6.2-sol", displayName: "GPT-6.2 Sol" }],
  }), { "gpt-6.2-sol": "GPT-6.2 Sol" });
});

test("seat list badges shorten Claude models and resolve the effort a seat runs at", () => {
  assert.equal(shortModelName("Sonnet 5.5"), "sonnet-5.5");
  assert.equal(shortModelName("claude-opus-5-5"), "opus-5.5");
  assert.equal(shortModelName("GPT-6.2 Sol"), "GPT-6.2 Sol", "names that are not family and version stay as they are");
  assert.equal(shortModelName("Unknown model"), "Unknown model");
  const role = { claudeEffort: "medium", codexEffort: "low", providerEfforts: { claude: "high" } };
  assert.equal(seatEffortLevel({ provider: "claude", effort: "low", effortOverride: true }, role), "low", "an override wins over the role");
  assert.equal(seatEffortLevel({ provider: "claude", effort: null, effortOverride: false }, role), "high", "the role's per-harness effort applies");
  assert.equal(seatEffortLevel({ provider: "codex", effort: null, effortOverride: false }, role), "low", "legacy role fields apply when no per-harness effort is saved");
  assert.equal(seatEffortLevel({ provider: "claude", effort: null, effortOverride: true }, role), null, "an override to the model default has no level");
  assert.equal(effortBadgeLabel(null), "default");
  assert.equal(effortBadgeLabel("high"), "high");
});
