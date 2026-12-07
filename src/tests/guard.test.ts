import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, symlink } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { checkPreToolUse } from "../guard.js";
import { isWithinPath } from "../paths.js";

test("allows an ordinary command", async () => {
  const result = await checkPreToolUse("Bash", { command: "pwd" }, { workspace: process.cwd(), cwd: process.cwd() });
  assert.deepEqual(result, { allowed: true, reason: null });
});

test("blocks destructive disk commands and credential output", async () => {
  const context = { workspace: process.cwd(), cwd: process.cwd() };
  assert.equal((await checkPreToolUse("Bash", { command: "diskpart /s clean.txt" }, context)).allowed, false);
  assert.equal((await checkPreToolUse("Bash", { command: "printenv" }, context)).allowed, false);
  assert.equal((await checkPreToolUse("Bash", { command: "claude auth logout" }, context)).allowed, false);
  assert.equal((await checkPreToolUse("Bash", { command: "diskpart /s safe-looking.txt" }, context)).allowed, false);
  assert.equal((await checkPreToolUse("Bash", { command: "gh auth token" }, context)).allowed, false);
  assert.equal((await checkPreToolUse("Bash", { command: "ps aux" }, context)).allowed, false);
  assert.equal((await checkPreToolUse("Read", { file_path: "/Users/demo/.claude.json" }, context)).allowed, false);
});

test("fails closed on unresolved recursive-deletion paths and compares Windows paths case-insensitively", async () => {
  const result = await checkPreToolUse("Bash", { command: "rm -rf $NEMO_UNKNOWN_PATH/child" }, {
    workspace: "/Users/demo/project", cwd: "/Users/demo/project", env: { HOME: "/Users/demo" },
  });
  assert.equal(result.allowed, false);
  assert.equal(isWithinPath("c:\\Users\\demo\\Project\\src", "C:\\Users\\Demo\\project", "win32"), true);
  assert.equal(isWithinPath("C:\\Users\\demo\\other", "C:\\Users\\Demo\\project", "win32"), false);
});

test("blocks recursive deletion outside the workspace", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "nemo-guard-"));
  const workspace = path.join(root, "workspace");
  await mkdir(workspace);
  try {
    const decision = await checkPreToolUse("Bash", { command: `rm -rf "${root}"` }, { workspace, cwd: workspace });
    assert.equal(decision.allowed, false);
    assert.match(decision.reason ?? "", /outside the selected workspace/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("resolves symlinked recursive deletion targets", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "nemo-guard-link-"));
  const workspace = path.join(root, "workspace");
  const outside = path.join(root, "outside");
  await Promise.all([mkdir(workspace), mkdir(outside)]);
  await symlink(outside, path.join(workspace, "escape"), process.platform === "win32" ? "junction" : "dir");
  try {
    const decision = await checkPreToolUse("Bash", { command: "rm -r escape" }, { workspace, cwd: workspace });
    assert.equal(decision.allowed, false);
    assert.match(decision.reason ?? "", /outside the selected workspace/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("blocks explicit reads of the agent's private runtime configuration", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "nemo-private-config-"));
  const workspace = path.join(root, "workspace");
  const privateConfigRoot = path.join(root, "runtime", "agent");
  await Promise.all([mkdir(workspace), mkdir(privateConfigRoot, { recursive: true })]);
  try {
    const decision = await checkPreToolUse("Bash", { command: `cat "${path.join(privateConfigRoot, "mcp.json")}"` }, { workspace, cwd: workspace, privateConfigRoot });
    assert.equal(decision.allowed, false);
    assert.match(decision.reason ?? "", /private runtime configuration/);
  } finally { await rm(root, { recursive: true, force: true }); }
});
