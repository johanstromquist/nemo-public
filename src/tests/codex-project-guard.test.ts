import assert from "node:assert/strict";
import { spawn, type ChildProcessByStdio } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import type { Readable, Writable } from "node:stream";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { findProviderExecutable } from "../paths.js";
import { createCodexGuardCommand, ensureCodexProjectGuard, uninstallCodexProjectGuard, verifyCodexGuardShim } from "../provider/codex-project-guard.js";
import { createWindowsCodexGuardShimContent, windowsCodexGuardShim, windowsCodexGuardShimOwnershipReceiptName, type CodexGuardShimAdapter, type CodexGuardShimDefinition, type CodexGuardShimInspection } from "../provider/codex-guard-shim.js";
import { commandLine } from "../provider/config.js";

class FakeCodexApi {
  config: Record<string, unknown> = { projects: {}, hooks: { state: {} } };
  writes: Array<{ keyPath: string; value: unknown }> = [];

  async request(method: string, params: unknown): Promise<unknown> {
    if (method === "config/read") return { config: structuredClone(this.config), origins: {} };
    if (method === "config/batchWrite") {
      const edits = (params as { edits: Array<{ keyPath: string; value: unknown; mergeStrategy: string }> }).edits;
      for (const edit of edits) this.apply(edit.keyPath, edit.value, edit.mergeStrategy);
      return { status: "ok" };
    }
    if (method === "hooks/list") return this.list((params as { cwds: string[] }).cwds[0]!);
    throw new Error(`Unexpected Codex method ${method}`);
  }

  private async list(workspace: string): Promise<unknown> {
    const project = (this.config.projects as Record<string, Record<string, unknown>> | undefined)?.[workspace] ?? {};
    if (project.trust_level !== "trusted") return { data: [{ cwd: workspace, hooks: [], warnings: [], errors: [] }] };
    const file = path.join(workspace, ".codex", "hooks.json");
    let hooksFile: { hooks?: { PreToolUse?: Array<Record<string, unknown>> } };
    try { hooksFile = JSON.parse(await readFile(file, "utf8")) as typeof hooksFile; }
    catch { return { data: [{ cwd: workspace, hooks: [], warnings: [], errors: [] }] }; }
    const sourcePath = file;
    const hooks = (hooksFile.hooks?.PreToolUse ?? []).flatMap((group, groupIndex) => {
      const matcher = typeof group.matcher === "string" ? group.matcher : "";
      return (Array.isArray(group.hooks) ? group.hooks : []).flatMap((handler, handlerIndex) => {
        if (typeof handler !== "object" || handler === null) return [];
        const command = (handler as { command?: unknown }).command;
        if (typeof command !== "string") return [];
        const key = `${sourcePath}:pre_tool_use:${groupIndex}:${handlerIndex}`;
        const currentHash = `sha256:${createHash("sha256").update(JSON.stringify({ matcher, handler })).digest("hex")}`;
        const trustState = this.hookState(false)[key] as { trusted_hash?: string } | undefined;
        const trustStatus = trustState?.trusted_hash === currentHash ? "trusted" : trustState?.trusted_hash ? "modified" : "untrusted";
        return [{ key, sourcePath, eventName: "preToolUse", matcher, command, enabled: true, currentHash, trustStatus }];
      });
    });
    return { data: [{ cwd: workspace, hooks, warnings: [], errors: [] }] };
  }

  private apply(keyPath: string, value: unknown, mergeStrategy: string): void {
    if (keyPath === "hooks.state" && value === null) {
      this.writes.push({ keyPath, value });
      const hooks = this.config.hooks as Record<string, unknown> | undefined;
      if (hooks) {
        delete hooks.state;
        if (Object.keys(hooks).length === 0) delete this.config.hooks;
      }
      return;
    }
    if (keyPath === "hooks" && value === null) {
      this.writes.push({ keyPath, value });
      delete this.config.hooks;
      return;
    }
    const projectMatch = keyPath.match(/^projects\.("(?:\\.|[^"])*")(?:(\.trust_level))?$/);
    if (projectMatch) {
      this.writes.push({ keyPath, value });
      const workspace = JSON.parse(projectMatch[1]!);
      const projects = (this.config.projects ??= {}) as Record<string, Record<string, unknown>>;
      if (projectMatch[2]) {
        if (value === null) delete projects[workspace]!.trust_level;
        else (projects[workspace] ??= {}).trust_level = value;
      } else if (value === null) {
        delete projects[workspace];
        if (Object.keys(projects).length === 0) delete this.config.projects;
      }
      return;
    }
    if (keyPath === "hooks.state" && value && typeof value === "object") {
      this.writes.push({ keyPath, value: structuredClone(value) });
      const state = this.hookState();
      for (const [key, entry] of Object.entries(value)) state[key] = { ...(state[key] as object ?? {}), ...(entry as object) };
      return;
    }
    const hookMatch = keyPath.match(/^hooks\.state\.("(?:\\.|[^"])*")(?:(\.trusted_hash))?$/);
    if (hookMatch) {
      this.writes.push({ keyPath, value });
      const key = JSON.parse(hookMatch[1]!);
      const state = this.hookState();
      if (!hookMatch[2] && value === null) delete state[key];
      else if (value === null) {
        const entry = state[key] as Record<string, unknown> | undefined;
        if (entry) delete entry.trusted_hash;
      } else state[key] = { ...(state[key] as object ?? {}), trusted_hash: value };
      return;
    }
    void mergeStrategy;
    throw new Error(`Unexpected config path ${keyPath}`);
  }

  private hookState(create = true): Record<string, unknown> {
    let hooks = this.config.hooks as Record<string, unknown> | undefined;
    if (!hooks && create) hooks = this.config.hooks = {};
    if (!hooks) return {};
    if (!hooks.state && create) hooks.state = {};
    return (hooks.state ?? {}) as Record<string, unknown>;
  }
}

class FakeGuardShimAdapter implements CodexGuardShimAdapter {
  private expectedContent = "nemo-shim-v1";
  private installedContent: string | undefined;
  private get definition(): CodexGuardShimDefinition {
    const path = "C:\\Users\\TESTER~1\\AppData\\Local\\Nemo\\bin\\nemo-guard.cmd";
    return { command: path, path: "/fake-local-app-data/Nemo/bin/nemo-guard.cmd", directory: "/fake-local-app-data/Nemo/bin",
      content: this.expectedContent, sha256: createHash("sha256").update(this.expectedContent).digest("hex"),
      nodePath: "C:\\Node 22\\node.exe", scriptPath: "C:\\Nemo App\\guard-hook.js", scriptSha256: "a1".repeat(32) };
  }
  async describe(_guardHookPath: string): Promise<CodexGuardShimDefinition> { return this.definition; }
  async inspect(definition: CodexGuardShimDefinition, knownNemoOwned: boolean): Promise<CodexGuardShimInspection> {
    if (this.installedContent === undefined) return { state: "missing" };
    const currentSha256 = createHash("sha256").update(this.installedContent).digest("hex");
    if (currentSha256 === definition.sha256) return { state: "matching", currentSha256, currentBytes: Buffer.from(this.installedContent) };
    return { state: knownNemoOwned ? "changed" : "conflict", currentSha256, currentBytes: Buffer.from(this.installedContent) };
  }
  async install(definition: CodexGuardShimDefinition, inspection: CodexGuardShimInspection): Promise<{ created: boolean }> {
    if (inspection.state === "conflict") throw new Error("shim conflict");
    if (inspection.state === "changed" && createHash("sha256").update(this.installedContent ?? "").digest("hex") !== inspection.currentSha256) {
      throw new Error("shim changed during review");
    }
    const created = inspection.state === "missing";
    this.installedContent = definition.content;
    return { created };
  }
  async restore(definition: CodexGuardShimDefinition, inspection: CodexGuardShimInspection): Promise<void> {
    if (createHash("sha256").update(this.installedContent ?? "").digest("hex") !== definition.sha256) return;
    this.installedContent = inspection.currentBytes?.toString("utf8");
  }
  async verify(definition: CodexGuardShimDefinition): Promise<boolean> { return this.installedContent === definition.content; }
  async remove(definition: CodexGuardShimDefinition): Promise<"removed" | "not_owned" | "changed"> {
    if (this.installedContent === undefined) return "not_owned";
    if (createHash("sha256").update(this.installedContent).digest("hex") !== definition.sha256) return "changed";
    this.installedContent = undefined;
    return "removed";
  }
  tamper(): void { this.installedContent = "modified-shim"; }
  setExpectedContent(content: string): void { this.expectedContent = content; }
  get installed(): string | undefined { return this.installedContent; }
}

class TemporaryCodexAppServerApi {
  private readonly child: ChildProcessByStdio<Writable, Readable, null>;
  private buffer = "";
  private nextId = 0;
  private readonly pending = new Map<number, { resolve(value: unknown): void; reject(error: Error): void; timer: NodeJS.Timeout }>();
  private readonly exited: Promise<void>;

  constructor(executable: string, codexHome: string) {
    this.child = spawn(executable, ["app-server"], { env: { ...process.env, CODEX_HOME: codexHome }, stdio: ["pipe", "pipe", "ignore"] });
    this.exited = new Promise(resolve => this.child.once("exit", () => resolve()));
    this.child.stdout.setEncoding("utf8");
    this.child.stdout.on("data", chunk => {
      this.buffer += chunk;
      while (true) {
        const newline = this.buffer.indexOf("\n");
        if (newline < 0) return;
        const line = this.buffer.slice(0, newline);
        this.buffer = this.buffer.slice(newline + 1);
        let message: { id?: unknown; result?: unknown; error?: { code?: number; message?: string } };
        try { message = JSON.parse(line) as typeof message; } catch { continue; }
        if (typeof message.id !== "number") continue;
        const pending = this.pending.get(message.id);
        if (!pending) continue;
        clearTimeout(pending.timer);
        this.pending.delete(message.id);
        if (message.error) pending.reject(new Error(`Codex app-server error ${message.error.code ?? ""}`));
        else pending.resolve(message.result);
      }
    });
    this.child.once("error", error => {
      for (const pending of this.pending.values()) {
        clearTimeout(pending.timer);
        pending.reject(error);
      }
      this.pending.clear();
    });
    this.child.once("exit", code => {
      for (const pending of this.pending.values()) {
        clearTimeout(pending.timer);
        pending.reject(new Error(`Codex app-server exited (${code})`));
      }
      this.pending.clear();
    });
  }

  async initialize(): Promise<void> {
    await this.request("initialize", { clientInfo: { name: "nemo-test", title: "Nemo test", version: "1" }, capabilities: { experimentalApi: true } });
    this.child.stdin.write(`${JSON.stringify({ method: "initialized", params: {} })}\n`);
  }

  request(method: string, params: unknown = {}): Promise<unknown> {
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Codex app-server request timed out: ${method}`));
      }, 10_000);
      this.pending.set(id, { resolve, reject, timer });
      this.child.stdin.write(`${JSON.stringify({ id, method, params })}\n`, error => {
        if (!error) return;
        clearTimeout(timer);
        this.pending.delete(id);
        reject(error);
      });
    });
  }

  async close(): Promise<void> {
    if (this.child.exitCode === null && this.child.signalCode === null) this.child.kill();
    await this.exited;
  }
}

test("Codex hook command keeps Windows path separators when quoting paths with spaces", () => {
  assert.equal(commandLine(["C:\\Program Files\\node\\node.exe", "C:\\Nemo App\\guard-hook.js", "--definition-sha256", "a1b2"], "win32"),
    '"C:\\Program Files\\node\\node.exe" "C:\\Nemo App\\guard-hook.js" "--definition-sha256" "a1b2"');
});

test("non-Windows Codex guard keeps the direct Node hook command", { skip: process.platform === "win32" }, async () => {
  const guardHookPath = fileURLToPath(new URL("../guard-hook.js", import.meta.url));
  const resolved = await import("node:fs/promises").then(({ realpath }) => realpath(guardHookPath));
  const hash = createHash("sha256").update(await readFile(resolved)).digest("hex");
  assert.equal(await createCodexGuardCommand(guardHookPath), commandLine([process.execPath, resolved, "--definition-sha256", hash]));
});

test("Codex guard automatically trusts the exact hook, preserves user hooks, and uninstalls only Nemo-owned state", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "nemo-codex-guard-yes-"));
  const workspace = path.join(root, "space project");
  const statePath = path.join(root, "data", "setups.json");
  const filePath = path.join(workspace, ".codex", "hooks.json");
  const canonicalWorkspace = path.resolve(workspace);
  const guardHookPath = fileURLToPath(new URL("../guard-hook.js", import.meta.url));
  const shimAdapter = new FakeGuardShimAdapter();
  const expectedCommand = await createCodexGuardCommand(guardHookPath, shimAdapter);
  await mkdir(path.dirname(filePath), { recursive: true });
  const userHook = { matcher: "^NeverMatch$", hooks: [{ type: "command", command: "/usr/bin/true" }] };
  await writeFile(filePath, JSON.stringify({ description: "User hook file", hooks: { SessionStart: [{ hooks: [{ type: "command", command: "/usr/bin/true" }] }], PreToolUse: [userHook] } }));
  const api = new FakeCodexApi();
  api.config = { projects: { "/pre-existing": { trust_level: "trusted" } }, hooks: { state: { "/user/hook": { trusted_hash: "user-hash", enabled: false } } } };
  const originalConfig = structuredClone(api.config);
  try {
    const firstSetup = await ensureCodexProjectGuard(api, { workspace, guardHookPath, statePath, shimAdapter });
    assert.equal(firstSetup.installed, true);
    const canonical = await import("node:fs/promises").then(({ realpath }) => realpath(canonicalWorkspace));
    const firstListed = await api.request("hooks/list", { cwds: [canonical] }) as { data: Array<{ hooks: Array<{ key: string; command: string; currentHash: string; trustStatus: string }> }> };
    const firstHook = firstListed.data[0]!.hooks.find(hook => hook.command === expectedCommand);
    assert.ok(firstHook);
    assert.equal(firstHook.trustStatus, "trusted");
    assert.deepEqual((api.config.projects as Record<string, unknown>)[canonical], { trust_level: "trusted" });
    assert.deepEqual((api.config.hooks as { state: Record<string, unknown> }).state["/user/hook"], { trusted_hash: "user-hash", enabled: false });
    assert.deepEqual(api.writes.map(write => write.keyPath), [`projects.${JSON.stringify(canonical)}.trust_level`, "hooks.state"]);
    assert.deepEqual(Object.keys(api.writes[1]!.value as Record<string, unknown>), [firstHook.key]);
    const installed = JSON.parse(await readFile(filePath, "utf8")) as { description: string; hooks: { SessionStart: unknown[]; PreToolUse: unknown[] } };
    assert.equal(installed.description, "User hook file");
    assert.deepEqual(installed.hooks.SessionStart, [{ hooks: [{ type: "command", command: "/usr/bin/true" }] }]);
    assert.deepEqual(installed.hooks.PreToolUse[0], userHook);
    assert.equal(installed.hooks.PreToolUse.length, 2);

    const changed = JSON.parse(await readFile(filePath, "utf8")) as { hooks: { PreToolUse: Array<{ hooks: Array<Record<string, unknown>> }> } };
    changed.hooks.PreToolUse[1]!.hooks[0]!.timeout = 12;
    await writeFile(filePath, JSON.stringify(changed));
    const changedSetup = await ensureCodexProjectGuard(api, { workspace, guardHookPath, statePath, shimAdapter });
    assert.equal(changedSetup.installed, true);
    const secondListed = await api.request("hooks/list", { cwds: [canonical] }) as { data: Array<{ hooks: Array<{ key: string; command: string; currentHash: string; trustStatus: string }> }> };
    const secondHook = secondListed.data[0]!.hooks.find(hook => hook.command === expectedCommand);
    assert.ok(secondHook);
    assert.equal(secondHook.trustStatus, "trusted");
    assert.notEqual(secondHook.currentHash, firstHook.currentHash);
    assert.equal(api.writes.filter(write => write.keyPath === "hooks.state").length, 2);
    const writesBeforeNoop = api.writes.length;
    const noOpSetup = await ensureCodexProjectGuard(api, { workspace, guardHookPath, statePath, shimAdapter });
    assert.equal(noOpSetup.installed, false);
    assert.equal(api.writes.length, writesBeforeNoop, "a trusted workspace is not written again");

    const result = await uninstallCodexProjectGuard(api, workspace, statePath, shimAdapter);
    assert.match(result, /Removed Nemo-owned/);
    assert.deepEqual(api.config.projects, originalConfig.projects);
    assert.deepEqual(api.config.hooks, originalConfig.hooks);
    const uninstalled = JSON.parse(await readFile(filePath, "utf8")) as { description: string; hooks: { SessionStart: unknown[]; PreToolUse: unknown[] } };
    assert.equal(uninstalled.description, "User hook file");
    assert.deepEqual(uninstalled.hooks.SessionStart, [{ hooks: [{ type: "command", command: "/usr/bin/true" }] }]);
    assert.deepEqual(uninstalled.hooks.PreToolUse, [userHook]);
    await assert.rejects(stat(statePath));
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("concurrent agents automatically install and trust one workspace exactly once", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "nemo-codex-guard-concurrent-"));
  const workspace = path.join(root, "workspace"); const statePath = path.join(root, "data", "setups.json");
  await mkdir(workspace);
  const api = new FakeCodexApi(); const guardHookPath = fileURLToPath(new URL("../guard-hook.js", import.meta.url));
  const shimAdapter = new FakeGuardShimAdapter();
  const platformDescriptor = Object.getOwnPropertyDescriptor(process, "platform");
  try {
    // This test covers the in-process lock; windows-mutex.test.ts covers the cross-process Windows mutex.
    if (process.platform === "win32") Object.defineProperty(process, "platform", { ...platformDescriptor, value: "darwin" });
    const results = await Promise.all(Array.from({ length: 4 }, () => ensureCodexProjectGuard(api, { workspace, guardHookPath, statePath, shimAdapter })));
    assert.equal(results.filter(result => result.installed).length, 1);
    assert.equal(api.writes.filter(write => write.keyPath.includes("trust_level")).length, 1);
    assert.equal(api.writes.filter(write => write.keyPath === "hooks.state").length, 1);
  } finally {
    if (platformDescriptor && process.platform !== platformDescriptor.value) Object.defineProperty(process, "platform", platformDescriptor);
    await rm(root, { recursive: true, force: true });
  }
});

test("Codex guard uninstall preserves trust that already belonged to the workspace", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "nemo-codex-guard-owned-trust-"));
  const workspace = path.join(root, "trusted project");
  const statePath = path.join(root, "data", "setups.json");
  const guardHookPath = fileURLToPath(new URL("../guard-hook.js", import.meta.url));
  const shimAdapter = new FakeGuardShimAdapter();
  await mkdir(workspace);
  const canonical = await import("node:fs/promises").then(({ realpath }) => realpath(workspace));
  const api = new FakeCodexApi();
  api.config = { projects: { [canonical]: { trust_level: "trusted", user_metadata: "keep" } }, hooks: { state: { "/user/hook": { trusted_hash: "user-hash" } } } };
  const existingProject = structuredClone(api.config.projects);
  try {
    await ensureCodexProjectGuard(api, { workspace, guardHookPath, statePath, shimAdapter });
    await uninstallCodexProjectGuard(api, workspace, statePath, shimAdapter);
    assert.deepEqual(api.config.projects, existingProject);
    assert.deepEqual(api.config.hooks, { state: { "/user/hook": { trusted_hash: "user-hash" } } });
    await assert.rejects(stat(path.join(workspace, ".codex", "hooks.json")));
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("Codex guard install then uninstall removes its created config tables", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "nemo-codex-guard-created-tables-"));
  const workspace = path.join(root, "workspace");
  const statePath = path.join(root, "data", "setups.json");
  const guardHookPath = fileURLToPath(new URL("../guard-hook.js", import.meta.url));
  const shimAdapter = new FakeGuardShimAdapter();
  await mkdir(workspace);
  const api = new FakeCodexApi();
  api.config = {};
  try {
    await ensureCodexProjectGuard(api, { workspace, guardHookPath, statePath, shimAdapter });
    assert.ok(api.config.projects);
    assert.ok(api.config.hooks);
    await uninstallCodexProjectGuard(api, workspace, statePath, shimAdapter);
    assert.deepEqual(api.config, {});
    assert.ok(api.writes.some(write => write.keyPath === "hooks.state" && write.value === null));
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("Codex guard uninstall restores temporary CODEX_HOME config values and bytes where supported", async t => {
  let executable: string;
  try { executable = await findProviderExecutable("codex"); }
  catch { t.skip("Codex CLI is unavailable for the temporary CODEX_HOME app-server check"); return; }

  const root = await mkdtemp(path.join(os.tmpdir(), "nemo-codex-config-roundtrip-"));
  const scenarios = [
    { name: "no-projects-or-hooks", initial: 'model = "gpt-5-codex"\n\n# retained general comment\n[history]\npersistence = "save-all"\n', expectByteIdentity: true },
    { name: "unrelated-project-and-comment", initial: 'model = "gpt-5-codex"\n\n# retained project comment\n[projects."/tmp/existing-workspace"]\ntrust_level = "trusted"\nuser_setting = "keep"\n', expectByteIdentity: true },
    { name: "pre-existing-hooks-state-entry", initial: 'model = "gpt-5-codex"\n\n[hooks.state."/user/hook"]\ntrusted_hash = "sha256:user"\nenabled = false\n', expectByteIdentity: false },
  ];
  const guardHookPath = fileURLToPath(new URL("../guard-hook.js", import.meta.url));
  try {
    for (const scenario of scenarios) {
      const codexHome = path.join(root, scenario.name, "codex-home");
      const workspace = path.join(root, scenario.name, "workspace with spaces");
      const statePath = path.join(root, scenario.name, "nemo-state.json");
      await mkdir(codexHome, { recursive: true });
      await mkdir(workspace, { recursive: true });
      const configPath = path.join(codexHome, "config.toml");
      await writeFile(configPath, scenario.initial, { mode: 0o600 });
      const beforeHash = createHash("sha256").update(await readFile(configPath)).digest("hex");
      const api = new TemporaryCodexAppServerApi(executable, codexHome);
      try {
        await api.initialize();
        const beforeConfig = (await api.request("config/read") as { config: Record<string, unknown> }).config;
        const shimAdapter = new FakeGuardShimAdapter();
        await ensureCodexProjectGuard(api, { workspace, guardHookPath, statePath, shimAdapter });
        await uninstallCodexProjectGuard(api, workspace, statePath, shimAdapter);
        const afterConfig = (await api.request("config/read") as { config: Record<string, unknown> }).config;
        assert.deepEqual(afterConfig, beforeConfig, `${scenario.name}: parsed config values should be unchanged`);
        const afterHash = createHash("sha256").update(await readFile(configPath)).digest("hex");
        if (scenario.expectByteIdentity) assert.equal(afterHash, beforeHash, `${scenario.name}: TOML bytes should be restored`);
      } finally { await api.close(); }
    }
  } finally { await rm(root, { recursive: true, force: true, maxRetries: 30, retryDelay: 250 }); }
});

test("Codex guard uninstall removes only tables it created and preserves sibling settings", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "nemo-codex-guard-table-ownership-"));
  const workspace = path.join(root, "workspace");
  const statePath = path.join(root, "data", "setups.json");
  const guardHookPath = fileURLToPath(new URL("../guard-hook.js", import.meta.url));
  const shimAdapter = new FakeGuardShimAdapter();
  await mkdir(workspace);
  const canonical = await import("node:fs/promises").then(({ realpath }) => realpath(workspace));
  const api = new FakeCodexApi();
  api.config = {
    projects: { [canonical]: { user_setting: "keep" } },
    hooks: { state: { "/user/hook": { trusted_hash: "user-hash", enabled: false } }, user_setting: "keep" },
  };
  const before = structuredClone(api.config);
  try {
    await ensureCodexProjectGuard(api, { workspace, guardHookPath, statePath, shimAdapter });
    await uninstallCodexProjectGuard(api, workspace, statePath, shimAdapter);
    assert.deepEqual(api.config, before);
    assert.deepEqual((api.config.projects as Record<string, unknown>)[canonical], { user_setting: "keep" });
    assert.deepEqual((api.config.hooks as Record<string, unknown>).user_setting, "keep");
    assert.deepEqual(((api.config.hooks as Record<string, unknown>).state as Record<string, unknown>)["/user/hook"],
      { trusted_hash: "user-hash", enabled: false });
    assert.ok(api.writes.some(write => write.keyPath === `projects.${JSON.stringify(canonical)}.trust_level` && write.value === null));
    assert.ok(api.writes.some(write => write.keyPath.startsWith("hooks.state.") && write.value === null));
    assert.ok(!api.writes.some(write => write.value === null && (write.keyPath === "hooks.state" || write.keyPath === "hooks")),
      "pre-existing hooks tables must not be pruned");
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("Codex guard uninstall removes its created hooks.state table without replacing user hook settings", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "nemo-codex-guard-state-table-"));
  const workspace = path.join(root, "workspace");
  const statePath = path.join(root, "data", "setups.json");
  const guardHookPath = fileURLToPath(new URL("../guard-hook.js", import.meta.url));
  const shimAdapter = new FakeGuardShimAdapter();
  await mkdir(workspace);
  const canonical = await import("node:fs/promises").then(({ realpath }) => realpath(workspace));
  const api = new FakeCodexApi();
  api.config = { hooks: { user_setting: "keep" } };
  const before = structuredClone(api.config);
  try {
    await ensureCodexProjectGuard(api, { workspace, guardHookPath, statePath, shimAdapter });
    await uninstallCodexProjectGuard(api, workspace, statePath, shimAdapter);
    assert.deepEqual(api.config, before);
    assert.deepEqual(api.config.hooks, { user_setting: "keep" });
    assert.ok(api.writes.some(write => write.keyPath === "hooks.state" && write.value === null));
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("shared Codex shim is workspace-neutral, changed bytes are installed automatically, and uninstall waits for last workspace", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "nemo-codex-guard-shared-shim-"));
  const workspaceA = path.join(root, "workspace-a");
  const workspaceB = path.join(root, "workspace-b");
  const statePath = path.join(root, "data", "setups.json");
  const guardHookPath = fileURLToPath(new URL("../guard-hook.js", import.meta.url));
  const shimAdapter = new FakeGuardShimAdapter();
  const api = new FakeCodexApi();
  await mkdir(workspaceA);
  await mkdir(workspaceB);
  try {
    await Promise.all([
      ensureCodexProjectGuard(api, { workspace: workspaceA, guardHookPath, statePath, shimAdapter }),
      ensureCodexProjectGuard(api, { workspace: workspaceB, guardHookPath, statePath, shimAdapter }),
    ]);
    const installed = shimAdapter.installed;
    assert.ok(installed);
    assert.equal(shimAdapter.installed, installed);
    await verifyCodexGuardShim(guardHookPath, workspaceA, statePath, shimAdapter);

    shimAdapter.setExpectedContent("nemo-shim-v2");
    const repaired = await ensureCodexProjectGuard(api, { workspace: workspaceB, guardHookPath, statePath, shimAdapter });
    assert.equal(repaired.installed, true);
    assert.equal(shimAdapter.installed, "nemo-shim-v2", "changed shim bytes are installed automatically after integrity checks");
    await assert.rejects(verifyCodexGuardShim(guardHookPath, workspaceA, statePath, shimAdapter), /automatic setup/,
      "a different workspace cannot silently inherit another workspace's shim review");
    await ensureCodexProjectGuard(api, { workspace: workspaceA, guardHookPath, statePath, shimAdapter });
    await verifyCodexGuardShim(guardHookPath, workspaceA, statePath, shimAdapter);

    shimAdapter.tamper();
    await ensureCodexProjectGuard(api, { workspace: workspaceB, guardHookPath, statePath, shimAdapter });
    await assert.rejects(verifyCodexGuardShim(guardHookPath, workspaceA, statePath, shimAdapter), /automatic setup/,
      "repairing tampered shared bytes must invalidate other workspaces' reviews");
    await ensureCodexProjectGuard(api, { workspace: workspaceA, guardHookPath, statePath, shimAdapter });
    await verifyCodexGuardShim(guardHookPath, workspaceA, statePath, shimAdapter);

    await uninstallCodexProjectGuard(api, workspaceA, statePath, shimAdapter);
    assert.equal(shimAdapter.installed, "nemo-shim-v2", "shim remains while another workspace uses it");
    await uninstallCodexProjectGuard(api, workspaceB, statePath, shimAdapter);
    assert.equal(shimAdapter.installed, undefined, "last workspace uninstall removes the Nemo-created exact shim");
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("Windows guard shim adopts the legacy template automatically, refuses unrelated files, and removes only after the last workspace", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "nemo-codex-guard-legacy-shim-"));
  const previousLocalAppData = process.env.LOCALAPPDATA;
  const previousNemoDataDir = process.env.NEMO_DATA_DIR;
  const localAppData = path.join(root, "Local AppData");
  const dataDirectory = path.join(root, "fresh-data");
  const workspaceA = path.join(root, "workspace-a");
  const workspaceB = path.join(root, "workspace-b");
  const guardHookPath = fileURLToPath(new URL("../guard-hook.js", import.meta.url));
  const oldShimContent = createWindowsCodexGuardShimContent("C:\\Old Node\\node.exe", "C:\\Old Nemo\\dist\\guard-hook.js", "b2".repeat(32));
  const newNodePath = "C:\\Node 22\\node.exe";
  const newScriptPath = "C:\\Nemo\\dist\\guard-hook.js";
  const newScriptSha256 = "c3".repeat(32);

  const createAdapter = (appData: string): { definition: CodexGuardShimDefinition; adapter: CodexGuardShimAdapter } => {
    const directory = path.join(appData, "Nemo", "bin");
    const filePath = path.join(directory, "nemo-guard.cmd");
    const command = "C:\\Users\\TESTER~1\\AppData\\Local\\Nemo\\bin\\nemo-guard.cmd";
    const content = createWindowsCodexGuardShimContent(newNodePath, newScriptPath, newScriptSha256);
    const definition: CodexGuardShimDefinition = {
      command, path: filePath, directory, content, sha256: createHash("sha256").update(content).digest("hex"),
      nodePath: newNodePath, scriptPath: newScriptPath, scriptSha256: newScriptSha256,
    };
    return {
      definition,
      adapter: {
        describe: async () => definition,
        inspect: (value, known) => windowsCodexGuardShim.inspect(value, known),
        install: (value, inspection) => windowsCodexGuardShim.install(value, inspection),
        restore: (value, inspection) => windowsCodexGuardShim.restore(value, inspection),
        verify: value => windowsCodexGuardShim.verify(value),
        remove: value => windowsCodexGuardShim.remove(value),
      },
    };
  };

  try {
    await mkdir(localAppData, { recursive: true });
    await mkdir(dataDirectory);
    await mkdir(workspaceA);
    await mkdir(workspaceB);
    process.env.LOCALAPPDATA = localAppData;
    process.env.NEMO_DATA_DIR = dataDirectory;
    const statePath = path.join(process.env.NEMO_DATA_DIR, "guard-setups.json");
    await assert.rejects(stat(statePath), { code: "ENOENT" }, "the data directory must start without Nemo ownership state");

    const { definition, adapter } = createAdapter(process.env.LOCALAPPDATA);
    await mkdir(definition.directory, { recursive: true });
    await writeFile(definition.path, oldShimContent, { encoding: "utf8", mode: 0o600 });
    const receiptPath = path.join(definition.directory, windowsCodexGuardShimOwnershipReceiptName);
    await assert.rejects(stat(receiptPath), { code: "ENOENT" }, "the old template has no sidecar receipt");

    const api = new FakeCodexApi();
    const first = await ensureCodexProjectGuard(api, { workspace: workspaceA, guardHookPath, statePath, shimAdapter: adapter });
    assert.equal(first.installed, true);
    assert.equal(await readFile(definition.path, "utf8"), definition.content, "legacy Nemo bytes must be updated automatically");
    assert.deepEqual(JSON.parse(await readFile(receiptPath, "utf8")), {
      format: "nemo-codex-guard-shim-owner-v1", sha256: definition.sha256,
    });
    const second = await ensureCodexProjectGuard(api, { workspace: workspaceB, guardHookPath, statePath, shimAdapter: adapter });
    assert.equal(second.installed, true);

    await uninstallCodexProjectGuard(api, workspaceA, statePath, adapter);
    assert.equal(await readFile(definition.path, "utf8"), definition.content, "shim stays while workspace B still uses it");
    await uninstallCodexProjectGuard(api, workspaceB, statePath, adapter);
    await assert.rejects(stat(definition.path), { code: "ENOENT" }, "last workspace uninstall removes the shim");
    await assert.rejects(stat(receiptPath), { code: "ENOENT" }, "last workspace uninstall removes the sidecar receipt");

    const otherAppData = path.join(root, "Other Local AppData");
    const otherDataDirectory = path.join(root, "other-data");
    const otherWorkspace = path.join(root, "workspace-other");
    await mkdir(otherDataDirectory);
    await mkdir(otherWorkspace);
    process.env.LOCALAPPDATA = otherAppData;
    process.env.NEMO_DATA_DIR = otherDataDirectory;
    const other = createAdapter(process.env.LOCALAPPDATA);
    await mkdir(other.definition.directory, { recursive: true });
    await writeFile(other.definition.path, "user-owned shim", { encoding: "utf8", mode: 0o600 });
    const before = await readFile(other.definition.path);
    await assert.rejects(ensureCodexProjectGuard(new FakeCodexApi(), {
      workspace: otherWorkspace, guardHookPath, statePath: path.join(process.env.NEMO_DATA_DIR, "guard-setups.json"), shimAdapter: other.adapter,
    }), /non-Nemo file already exists/);
    assert.deepEqual(await readFile(other.definition.path), before, "unrelated shim must remain untouched");

    const receiptAppData = path.join(root, "Receipt Local AppData");
    const receiptDataDirectory = path.join(root, "receipt-data");
    const receiptWorkspace = path.join(root, "receipt-workspace");
    const refusedWorkspace = path.join(root, "refused-workspace");
    await mkdir(receiptDataDirectory);
    await mkdir(receiptWorkspace);
    await mkdir(refusedWorkspace);
    process.env.LOCALAPPDATA = receiptAppData;
    process.env.NEMO_DATA_DIR = receiptDataDirectory;
    const receiptFixture = createAdapter(process.env.LOCALAPPDATA);
    const receiptStatePath = path.join(process.env.NEMO_DATA_DIR, "guard-setups.json");
    const receiptApi = new FakeCodexApi();
    await ensureCodexProjectGuard(receiptApi, {
      workspace: receiptWorkspace, guardHookPath, statePath: receiptStatePath, shimAdapter: receiptFixture.adapter,
    });
    const foreignBytes = Buffer.from("foreign replacement after Nemo receipt\n");
    await writeFile(receiptFixture.definition.path, foreignBytes);
    await assert.rejects(ensureCodexProjectGuard(new FakeCodexApi(), {
      workspace: refusedWorkspace, guardHookPath, statePath: receiptStatePath, shimAdapter: receiptFixture.adapter,
    }), /non-Nemo file already exists/);
    assert.deepEqual(await readFile(receiptFixture.definition.path), foreignBytes, "a receipt whose hash does not match must not authorize replacement");
    assert.deepEqual(await readFile(receiptFixture.definition.path), foreignBytes);
    await uninstallCodexProjectGuard(receiptApi, receiptWorkspace, receiptStatePath, receiptFixture.adapter);
    assert.deepEqual(await readFile(receiptFixture.definition.path), foreignBytes, "uninstall must preserve foreign bytes despite the stale receipt");
  } finally {
    if (previousLocalAppData === undefined) delete process.env.LOCALAPPDATA;
    else process.env.LOCALAPPDATA = previousLocalAppData;
    if (previousNemoDataDir === undefined) delete process.env.NEMO_DATA_DIR;
    else process.env.NEMO_DATA_DIR = previousNemoDataDir;
    await rm(root, { recursive: true, force: true });
  }
});

test("Codex guard refuses an unknown pre-existing shared shim without overwriting it", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "nemo-codex-guard-shim-conflict-"));
  const workspace = path.join(root, "workspace");
  const statePath = path.join(root, "data", "setups.json");
  const guardHookPath = fileURLToPath(new URL("../guard-hook.js", import.meta.url));
  const shimAdapter = new FakeGuardShimAdapter();
  const api = new FakeCodexApi();
  await mkdir(workspace);
  shimAdapter.tamper();
  const before = shimAdapter.installed;
  try {
    await assert.rejects(ensureCodexProjectGuard(api, { workspace, guardHookPath, statePath, shimAdapter }), /non-Nemo file already exists/);
    assert.equal(shimAdapter.installed, before);
    assert.deepEqual(api.config, { projects: {}, hooks: { state: {} } });
    await assert.rejects(stat(path.join(workspace, ".codex")));
  } finally { await rm(root, { recursive: true, force: true }); }
});
