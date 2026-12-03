import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createWindowsCodexGuardShimContent, resolveWindowsShortPath, windowsCodexGuardShim } from "../provider/codex-guard-shim.js";

const scriptHash = "a1".repeat(32);

test("Windows guard shim quotes fixed executable paths and forwards streams and exit status", () => {
  const content = createWindowsCodexGuardShimContent(
    "C:\\Program Files\\Node 22\\node.exe",
    "C:\\Program Files\\Nemo\\dist\\guard-hook.js",
    scriptHash,
  );
  assert.match(content, /^@echo off\r\nsetlocal DisableDelayedExpansion\r\n/);
  assert.ok(content.includes("if not defined NEMO_GUARD_LAUNCH_CAPTURE_PATH goto direct_launch"));
  assert.ok(content.includes(":choose_capture_directory"));
  assert.ok(content.includes("2>nul md \"%NEMO_GUARD_LAUNCH_CAPTURE_DIRECTORY%\""));
  assert.ok(content.includes("if errorlevel 1 if %NEMO_GUARD_LAUNCH_CAPTURE_ATTEMPTS% LSS 32 goto choose_capture_directory"));
  assert.ok(content.includes('"C:\\Program Files\\Node 22\\node.exe" "C:\\Program Files\\Nemo\\dist\\guard-hook.js" --definition-sha256'));
  assert.ok(content.includes('2>"%NEMO_GUARD_LAUNCH_CAPTURE_DIRECTORY%\\stderr"'));
  assert.ok(content.includes('type "%NEMO_GUARD_LAUNCH_CAPTURE_DIRECTORY%\\stderr" 1>&2'));
  assert.ok(content.includes('>"%NEMO_GUARD_LAUNCH_CAPTURE_DIRECTORY%\\exit" echo %NEMO_GUARD_LAUNCH_EXIT%'));
  assert.ok(content.endsWith("exit /b %ERRORLEVEL%\r\n"));
  assert.ok(!content.includes("NEMO_GUARD_WORKSPACE"));
  assert.ok(!content.includes("NEMO_GUARD_EVIDENCE_PATH"));
  assert.ok(!content.toLowerCase().includes("stdin"));
});

test("Windows guard shim refuses literal paths that cmd cannot safely quote", () => {
  assert.throws(() => createWindowsCodexGuardShimContent("C:\\Node%PATH%\\node.exe", "C:\\Nemo\\guard-hook.js", scriptHash), /safely quoted/);
  assert.throws(() => createWindowsCodexGuardShimContent("relative\\node.exe", "C:\\Nemo\\guard-hook.js", scriptHash), /safely quoted/);
  assert.throws(() => createWindowsCodexGuardShimContent("C:\\Node\\node.exe", "C:\\Nemo\\guard-hook.js", "bad-hash"), /hash is invalid/);
});

test("Windows default hook command uses a verified no-space launcher path", { skip: process.platform !== "win32" }, async () => {
  const definition = await windowsCodexGuardShim.describe(fileURLToPath(new URL("../guard-hook.js", import.meta.url)));
  assert.ok(/^[A-Za-z]:\\/.test(definition.command));
  assert.ok(!/[\s&|<>^()%!"\r\n]/.test(definition.command));
  assert.ok(definition.command.toLowerCase().endsWith("\\nemo\\bin\\nemo-guard.cmd"));
  assert.ok(definition.content.includes(`"${definition.nodePath}"`));
  assert.ok(definition.content.includes(`"${definition.scriptPath}"`));
});

test("Windows 8.3 resolution either returns the same no-space directory or fails clearly", { skip: process.platform !== "win32" }, async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "Nemo guard alias test "));
  try {
    const systemRoot = process.env.SystemRoot ?? process.env.WINDIR;
    assert.ok(systemRoot, "SystemRoot must be set on Windows");
    try {
      const alias = await resolveWindowsShortPath(root, systemRoot);
      assert.ok(path.win32.isAbsolute(alias));
      assert.ok(!/[\s&|<>^()%!"\r\n]/.test(alias));
      const { realpath } = await import("node:fs/promises");
      assert.equal((await realpath(alias)).toLowerCase(), (await realpath(root)).toLowerCase());
    } catch (error) {
      assert.match(String(error), /8\.3 alias|no valid no-space/);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
