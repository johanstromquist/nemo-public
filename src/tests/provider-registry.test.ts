import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { PROVIDER_METADATA, providerMetadata, isRuntimeProvider, RUNTIME_PROVIDER_IDS } from "../provider/metadata.js";
import { createRuntimeRegistry, runtimeProviderDefinition } from "../provider/registry.js";
import { providerGuardResponse, unsupportedProviderGuardResponse } from "../provider/guard-response.js";

test("provider registry keeps runtime dispatch and browser metadata separate", () => {
  assert.deepEqual(RUNTIME_PROVIDER_IDS, ["claude", "codex", "antigravity"]);
  assert.deepEqual(Object.keys(PROVIDER_METADATA), ["claude", "codex", "antigravity"]);
  assert.equal(providerMetadata("antigravity")?.capabilities.history, true);
  assert.equal(providerMetadata("antigravity")?.capabilities.archive, false);
  assert.equal(providerMetadata("antigravity")?.capabilities.switch, false);
  assert.equal(providerMetadata("unknown"), undefined);
  assert.equal(isRuntimeProvider("antigravity"), true);

  const runtimes = createRuntimeRegistry({ dataDirectory: "/tmp/nemo-registry-test" });
  assert.deepEqual(Object.keys(runtimes), ["claude", "codex", "antigravity"]);
  assert.equal(runtimes.claude.provider, "claude");
  assert.equal(runtimes.codex.provider, "codex");
  assert.deepEqual(runtimeProviderDefinition("codex").parseModelCatalog({ data: [{ id: "cx", displayName: "CX", isDefault: true }] }), {
    models: [{ value: "cx", displayName: "CX", isDefault: true }], defaultModel: "cx",
  });
  assert.equal(runtimeProviderDefinition("claude").parseReportedModel({ type: "system", subtype: "init", model: "claude-model" }), "claude-model");
  assert.equal(runtimeProviderDefinition("antigravity").parseReportedModel({ event: "init", model: "agy-model" }), "agy-model");
});

test("guard response dispatch fails closed for unknown or unsupported provider IDs", () => {
  assert.equal(providerGuardResponse("unknown", "denied"), null);
  assert.deepEqual(unsupportedProviderGuardResponse(), { decision: "block", reason: "Nemo could not evaluate this tool call safely." });
  assert.deepEqual(providerGuardResponse("claude", "denied"), {
    hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: "denied" },
  });
  assert.deepEqual(providerGuardResponse("codex", "denied"), { decision: "block", reason: "denied" });
  assert.deepEqual(providerGuardResponse("antigravity", "denied"), { decision: "deny", reason: "denied" });
});

test("guard-hook blocks an unsupported provider before parsing or evaluating a tool call", () => {
  const hookPath = fileURLToPath(new URL("../guard-hook.js", import.meta.url));
  const result = spawnSync(process.execPath, [hookPath, "--provider", "unknown"], { input: "not-json", encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), unsupportedProviderGuardResponse());
});

test("guard-hook denies malformed Antigravity events using its native response shape", () => {
  const hookPath = fileURLToPath(new URL("../guard-hook.js", import.meta.url));
  const result = spawnSync(process.execPath, [hookPath, "--provider", "antigravity"], { input: "{}", encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), { decision: "deny", reason: "Nemo could not parse this Antigravity tool call safely." });
});

test("guard-hook emits exact Antigravity allow and deny stdout JSON shapes", () => {
  const hookPath = fileURLToPath(new URL("../guard-hook.js", import.meta.url));
  const allowed = spawnSync(process.execPath, [hookPath, "--provider", "antigravity", "--workspace", "/workspace"], {
    input: JSON.stringify({ hookEventName: "PreToolUse", cwd: "/workspace", toolCall: { id: "call-1", name: "Read", args: { filePath: "/workspace/file.txt" } } }), encoding: "utf8",
  });
  assert.equal(allowed.status, 0, allowed.stderr);
  assert.deepEqual(JSON.parse(allowed.stdout), { decision: "allow", reason: "Allowed within workspace." });

  const denied = spawnSync(process.execPath, [hookPath, "--provider", "antigravity", "--workspace", "/workspace"], {
    input: JSON.stringify({ hookEventName: "PreToolUse", cwd: "/workspace", toolCall: { id: "call-2", name: "run_command", args: { CommandLine: "env" } } }), encoding: "utf8",
  });
  assert.equal(denied.status, 0, denied.stderr);
  assert.deepEqual(JSON.parse(denied.stdout), { decision: "deny", reason: "Bulk environment, process, or credential-store output is blocked by Nemo." });
});

test("guard-hook applies shell-output restrictions to Antigravity RunCommand calls", () => {
  const hookPath = fileURLToPath(new URL("../guard-hook.js", import.meta.url));
  const result = spawnSync(process.execPath, [hookPath, "--provider", "antigravity", "--workspace", "/workspace"], {
    input: JSON.stringify({ hookEventName: "PreToolUse", cwd: "/workspace", toolCall: { id: "call-1", name: "run_command", args: { CommandLine: "env" } } }), encoding: "utf8",
  });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), { decision: "deny", reason: "Bulk environment, process, or credential-store output is blocked by Nemo." });
});
