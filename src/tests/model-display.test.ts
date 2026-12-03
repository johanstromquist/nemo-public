import assert from "node:assert/strict";
import test from "node:test";
import { providerModelNames, resolveDisplayedModel } from "../model-display.js";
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
