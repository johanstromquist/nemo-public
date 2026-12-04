import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { PROVIDER_METADATA, providerMetadata, isRuntimeProvider, RUNTIME_PROVIDER_IDS } from "../provider/metadata.js";
import { createRuntimeRegistry, runtimeProviderDefinition } from "../provider/registry.js";
import { providerGuardResponse, unsupportedProviderGuardResponse } from "../provider/guard-response.js";

test("provider registry keeps runtime dispatch and browser metadata separate", () => {
  assert.deepEqual(RUNTIME_PROVIDER_IDS, ["claude", "codex"]);
  assert.deepEqual(Object.keys(PROVIDER_METADATA), ["claude", "codex", "antigravity"]);
  assert.equal(providerMetadata("antigravity")?.capabilities.history, false);
  assert.equal(providerMetadata("unknown"), undefined);
  assert.equal(isRuntimeProvider("antigravity"), false);

  const runtimes = createRuntimeRegistry({ dataDirectory: "/tmp/nemo-registry-test" });
  assert.deepEqual(Object.keys(runtimes), ["claude", "codex"]);
  assert.equal(runtimes.claude.provider, "claude");
  assert.equal(runtimes.codex.provider, "codex");
  assert.deepEqual(runtimeProviderDefinition("codex").parseModelCatalog({ data: [{ id: "cx", displayName: "CX", isDefault: true }] }), {
    models: [{ value: "cx", displayName: "CX", isDefault: true }], defaultModel: "cx",
  });
  assert.equal(runtimeProviderDefinition("claude").parseReportedModel({ type: "system", subtype: "init", model: "claude-model" }), "claude-model");
});

test("guard response dispatch fails closed for unknown or unsupported provider IDs", () => {
  assert.equal(providerGuardResponse("antigravity", "denied"), null);
  assert.equal(providerGuardResponse("unknown", "denied"), null);
  assert.deepEqual(unsupportedProviderGuardResponse(), { decision: "block", reason: "Nemo could not evaluate this tool call safely." });
  assert.deepEqual(providerGuardResponse("claude", "denied"), {
    hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: "denied" },
  });
  assert.deepEqual(providerGuardResponse("codex", "denied"), { decision: "block", reason: "denied" });
});

test("guard-hook blocks an unsupported provider before parsing or evaluating a tool call", () => {
  const hookPath = fileURLToPath(new URL("../guard-hook.js", import.meta.url));
  const result = spawnSync(process.execPath, [hookPath, "--provider", "antigravity"], { input: "not-json", encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), unsupportedProviderGuardResponse());
});
