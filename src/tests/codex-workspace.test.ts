import assert from "node:assert/strict";
import { mkdtemp, mkdir, realpath, rm, symlink } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { resolveTrustedCodexWorkspace } from "../provider/codex-workspace.js";

test("Codex automatically trusts folders inside the configured Nemo workspace", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "nemo-codex-workspace-root-"));
  try {
    const child = path.join(root, "project"); await mkdir(child);
    assert.equal(await resolveTrustedCodexWorkspace(child, root), await realpath(child));
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("Codex refuses a workspace outside Nemo's configured root and reports its resolved path", async () => {
  const parent = await mkdtemp(path.join(os.tmpdir(), "nemo-codex-workspace-outside-"));
  const root = path.join(parent, "configured"); const outside = path.join(parent, "other");
  try {
    await mkdir(root); await mkdir(outside);
    const resolved = await realpath(outside);
    await assert.rejects(resolveTrustedCodexWorkspace(outside, root), error => error instanceof Error && error.message.includes(resolved));
  } finally { await rm(parent, { recursive: true, force: true }); }
});

test("Codex resolves an in-root symlink before enforcing the Nemo workspace boundary", async () => {
  const parent = await mkdtemp(path.join(os.tmpdir(), "nemo-codex-workspace-symlink-"));
  const root = path.join(parent, "configured"); const outside = path.join(parent, "outside");
  try {
    await mkdir(root); await mkdir(outside); await symlink(outside, path.join(root, "linked"), process.platform === "win32" ? "junction" : "dir");
    const resolved = await realpath(outside);
    await assert.rejects(resolveTrustedCodexWorkspace(path.join(root, "linked"), root), error => error instanceof Error && error.message.includes(resolved));
  } finally { await rm(parent, { recursive: true, force: true }); }
});
