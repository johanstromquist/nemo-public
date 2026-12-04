import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { AgentStore } from "../store.js";
import { parseClaudeInitModel, parseCodexModelEvent, parseCodexThreadModel } from "../provider/reported-model.js";
import { parseClaudeModelCatalog, parseCodexModelCatalog } from "../provider/model-catalog.js";

test("provider startup payloads expose their reported model", () => {
  assert.equal(parseClaudeInitModel({ type: "system", subtype: "init", model: "claude-opus-4-5" }), "claude-opus-4-5");
  assert.equal(parseClaudeInitModel({ type: "assistant", model: "not-startup-metadata" }), null);
  assert.equal(parseCodexThreadModel({ thread: { id: "thread-1", model: "gpt-5-codex" } }), "gpt-5-codex");
  assert.equal(parseCodexModelEvent("thread/started", { thread: { id: "thread-1", model: "gpt-5-codex-mini" } }), "gpt-5-codex-mini");
  assert.equal(parseCodexModelEvent("sessionConfigured", { model: "gpt-5.1-codex" }), "gpt-5.1-codex");
  assert.equal(parseCodexModelEvent("turn/completed", { model: "not-a-model-event" }), null);
});

test("provider model catalogs retain harness order and resolved defaults", () => {
  assert.deepEqual(parseClaudeModelCatalog([
    { value: "default", displayName: "Default", resolvedModel: "claude-opus-current" },
    { value: "opus", displayName: "Opus", resolvedModel: "claude-opus-current" },
    { value: "sonnet", displayName: "Sonnet", resolvedModel: "claude-sonnet-current", supportsEffort: true, supportedEffortLevels: ["low", "medium", "high"] },
    { value: "haiku", displayName: "Haiku", resolvedModel: "claude-haiku-current" },
  ]), {
    models: [
      { value: "opus", displayName: "Opus", resolvedModel: "claude-opus-current" },
      { value: "sonnet", displayName: "Sonnet", resolvedModel: "claude-sonnet-current", supportedEffortLevels: ["low", "medium", "high"] },
      { value: "haiku", displayName: "Haiku", resolvedModel: "claude-haiku-current" },
    ],
    defaultModel: "claude-opus-current",
  });
  assert.deepEqual(parseCodexModelCatalog({ data: [
    { id: "codex-strong", model: "codex-strong", displayName: "Codex Strong", hidden: false, isDefault: true,
      supportedReasoningEfforts: [{ reasoningEffort: "low" }, { reasoningEffort: "high" }], defaultReasoningEffort: "high" },
    { id: "codex-small", model: "codex-small", displayName: "Codex Small", hidden: false, isDefault: false },
    { id: "codex-hidden", model: "codex-hidden", hidden: true, isDefault: false },
  ], nextCursor: null }), {
    models: [
      { value: "codex-strong", displayName: "Codex Strong", isDefault: true, supportedEffortLevels: ["low", "high"], defaultEffortLevel: "high" },
      { value: "codex-small", displayName: "Codex Small" },
    ],
    defaultModel: "codex-strong",
  });
});

test("reported harness model is stored and survives reopening the agent database", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "nemo-reported-model-"));
  const databasePath = path.join(root, "data", "nemo.sqlite");
  try {
    const store = new AgentStore(databasePath);
    const agent = store.createAgent({ id: "agent-1", name: "Model test", provider: "claude", role: "master",
      teamId: null, workspace: root, providerConversationId: null, permissionProfile: "command" });
    assert.equal(agent.reportedModel, null);
    store.updateAgent(agent.id, { reportedModel: "claude-opus-4-5" });
    assert.equal(store.getAgent(agent.id)?.reportedModel, "claude-opus-4-5");
    store.close();

    const reopened = new AgentStore(databasePath);
    try { assert.equal(reopened.getAgent(agent.id)?.reportedModel, "claude-opus-4-5"); }
    finally { reopened.close(); }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
