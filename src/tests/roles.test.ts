import assert from "node:assert/strict";
import test from "node:test";
import { canAssignRoleToAgent, configuredModelForAgent, effortForRole, modelForRole, resolveSpawnRole, rolesAvailableForAgent } from "../roles.js";
import type { RoleDefinition } from "../types.js";

const roles: RoleDefinition[] = [
  { key: "nemo-control", name: "Nemo Control", kind: "nemo-control", claudeModel: "claude-control", codexModel: "codex-control", instructions: "" },
  { key: "team-lead", name: "Team lead", kind: "team-lead", claudeModel: "claude-lead", codexModel: "codex-lead", instructions: "" },
  { key: "default-worker", name: "Default Worker", kind: "default-worker", claudeModel: "claude-worker", codexModel: "codex-worker", instructions: "" },
  { key: "research", name: "Research", kind: "custom-worker", claudeModel: "claude-research", codexModel: "codex-research", instructions: "" },
];

test("spawn requires a role or model, and model alone selects the Default Worker", () => {
  assert.throws(() => resolveSpawnRole("claude", {}, roles), /Set a role or model/);
  assert.deepEqual(resolveSpawnRole("claude", { model: "claude-explicit" }, roles), {
    provider: "claude", teamRole: "worker", assignedRole: "default-worker", model: "claude-explicit",
  });
});

test("spawn role selects the harness model unless an explicit model overrides it", () => {
  assert.deepEqual(resolveSpawnRole("codex", { role: "research" }, roles), {
    provider: "codex", teamRole: "worker", assignedRole: "research", model: "codex-research",
  });
  assert.deepEqual(resolveSpawnRole("codex", { role: "research", model: "codex-explicit" }, roles), {
    provider: "codex", teamRole: "worker", assignedRole: "research", model: "codex-explicit",
  });
  assert.deepEqual(resolveSpawnRole("claude", { role: "lead" }, roles), {
    provider: "claude", teamRole: "lead", assignedRole: "team-lead", model: "claude-lead",
  });
});

test("spawn rejects malformed or unavailable role and model selections", () => {
  assert.throws(() => resolveSpawnRole("claude", { model: "  " }, roles), /Model must be/);
  assert.throws(() => resolveSpawnRole("claude", { role: "missing" }, roles), /role was not found/);
  assert.throws(() => resolveSpawnRole("claude", { role: "research", teamRole: "lead" }, roles), /automatically/);
});

test("Overview role choices are limited to the matching chain position and custom roles", () => {
  assert.deepEqual(rolesAvailableForAgent("master", roles).map(role => role.key), ["nemo-control", "research"]);
  assert.deepEqual(rolesAvailableForAgent("lead", roles).map(role => role.key), ["team-lead", "research"]);
  assert.deepEqual(rolesAvailableForAgent("worker", roles).map(role => role.key), ["default-worker", "research"]);
  assert.equal(canAssignRoleToAgent("master", roles.find(role => role.key === "team-lead")), false);
  assert.equal(canAssignRoleToAgent("master", roles.find(role => role.key === "research")), true);
});


test("spawns use the tier default unless the caller explicitly overrides the harness", () => {
  const configured = roles.map(role => role.key === "default-worker" ? { ...role, defaultProvider: "codex" as const } : role);
  assert.equal(resolveSpawnRole(undefined, { role: "research" }, configured).model, "codex-research");
  assert.equal(resolveSpawnRole("claude", { role: "research" }, configured).model, "claude-research");
  assert.throws(() => resolveSpawnRole(undefined, { role: "lead" }, configured), /Choose a default provider for Team lead/);
});

test("configured model uses the assigned role unless an explicit model override is saved", () => {
  const configured = { provider: "claude" as const, assignedRole: "research", model: "stale-role-model", modelOverride: false };
  assert.equal(configuredModelForAgent(configured, roles.find(role => role.key === "research")), "claude-research");
  assert.equal(configuredModelForAgent({ ...configured, model: "claude-pinned", modelOverride: true },
    roles.find(role => role.key === "research")), "claude-pinned");
  const running = { ...configured, reportedModel: "claude-running" };
  assert.equal(configuredModelForAgent(running, roles.find(role => role.key === "research")), "claude-research");
  assert.equal(configuredModelForAgent(configured, undefined), null);
});

test("provider-keyed role values support new providers without treating them as Codex", () => {
  const controlRole = roles[0]!;
  const role = { ...controlRole, providerModels: { antigravity: "agy-model" }, providerEfforts: { antigravity: "high" } };
  assert.equal(modelForRole("antigravity", role), "agy-model");
  assert.equal(effortForRole("antigravity", role), "high");
  assert.equal(modelForRole("antigravity", controlRole), null);
  assert.equal(modelForRole("codex", controlRole), "codex-control");
});
