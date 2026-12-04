import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { NemoDashboard } from "../dashboard.js";
import { NemoRunner } from "../runner.js";
import type { SetupChoiceConfirmations } from "../setup-wizard.js";
import type { Provider, RuntimeAdapter, TurnOptions, TurnResult } from "../types.js";

test("setup routes report status, start native Codex login, save through role route and finish for this run", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "nemo-setup-routes-"));
  let claudeChecks = 0; let codexChecks = 0; let loginStarts = 0;
  let browserFails = false; const openedUrls: string[] = [];
  const claude = fakeRuntime("claude");
  Object.assign(claude, { accountStatus: async () => { claudeChecks++; return { installed: true, signedIn: true }; } });
  const codex = fakeRuntime("codex");
  Object.assign(codex, {
    accountStatus: async () => { codexChecks++; return { installed: true, signedIn: false }; },
    startAccountLogin: async () => { loginStarts++; return { authUrl: "https://auth.openai.com/start", status: "pending" as const }; },
    getAccountLoginState: () => ({ status: "pending", authUrl: "https://auth.openai.com/start" }),
  });
  const runner = new NemoRunner({ dataDirectory: root, runtimes: { antigravity: fakeRuntime("antigravity"), claude, codex } });
  const dashboard = new NemoDashboard(runner, 0, { workspace: root, permissionProfile: "command", prompt: "" }, async url => {
    if (browserFails) throw new Error("browser launch failed");
    openedUrls.push(url);
  });
  let nextDashboard: NemoDashboard | undefined;
  try {
    await runner.start(); await dashboard.start();
    const initial = await fetch(new URL("api/setup", dashboard.url));
    assert.equal(initial.status, 200);
    const initialStatus = await initial.json() as { modelsUnset: boolean; shouldOpen: boolean; projectRoot: string; roles: Array<{ key: string }> };
    assert.equal(initialStatus.modelsUnset, true); assert.equal(initialStatus.shouldOpen, true);
    assert.equal(initialStatus.projectRoot, "");
    assert.deepEqual(initialStatus.roles.map(role => role.key), ["nemo-control", "team-lead", "default-worker"]);
    assert.equal(runner.store.getMaster(), undefined);
    const wizardModule = await fetch(new URL("setup-wizard.js", dashboard.url));
    assert.equal(wizardModule.status, 200);
    assert.match(await wizardModule.text(), /preselectedModels/);

    const providers = await fetch(new URL("api/setup?providers=1", dashboard.url));
    assert.deepEqual((await providers.json() as { providers: unknown }).providers, {
      claude: { installed: true, signedIn: true }, codex: { installed: true, signedIn: false },
      antigravity: { installed: false, signedIn: null },
    });
    assert.ok(claudeChecks >= 2); assert.ok(codexChecks >= 2);

    const page = await (await fetch(dashboard.url)).text();
    const token = /<meta name="nemo-session" content="([A-Za-z0-9_-]+)">/.exec(page)?.[1]; assert.ok(token);
    const headers = { "Content-Type": "application/json", Origin: new URL(dashboard.url).origin, "X-Nemo-Session": token };
    const unauthorized = await fetch(new URL("api/setup/codex-login", dashboard.url), { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
    assert.equal(unauthorized.status, 403);
    const login = await fetch(new URL("api/setup/codex-login", dashboard.url), { method: "POST", headers, body: "{}" });
    assert.deepEqual(await login.json(), { authUrl: "https://auth.openai.com/start", status: "pending", browserOpened: true });
    assert.deepEqual(openedUrls, ["https://auth.openai.com/start"]);
    assert.equal(loginStarts, 1);
    const loginState = await fetch(new URL("api/setup/codex-login", dashboard.url));
    assert.deepEqual(await loginState.json(), { status: "pending", authUrl: "https://auth.openai.com/start", browserOpened: true });
    browserFails = true;
    const loginFallback = await fetch(new URL("api/setup/codex-login", dashboard.url), { method: "POST", headers, body: "{}" });
    assert.deepEqual(await loginFallback.json(), { authUrl: "https://auth.openai.com/start", status: "pending", browserOpened: false, browserError: "browser launch failed" });

    const projectRoot = path.join(root, "configured-project"); await mkdir(projectRoot);
    const resolvedProjectRoot = await realpath(projectRoot);
    const invalidProjectRoot = await fetch(new URL("api/setup/project-root", dashboard.url), { method: "POST", headers, body: JSON.stringify({ projectRoot: path.join(root, "missing") }) });
    assert.equal(invalidProjectRoot.status, 400);

    const save = await fetch(new URL("api/roles/nemo-control", dashboard.url), { method: "POST", headers,
      body: JSON.stringify({ name: "Nemo Control", claudeModel: "claude-fable-5-2[1m]", codexModel: "gpt-6.2-astra", defaultProvider: "claude", instructions: "" }) });
    assert.equal(save.status, 200);
    assert.equal(runner.store.getRoleDefinition("nemo-control")?.claudeModel, "claude-fable-5-2[1m]");
    assert.equal(runner.store.getRoleDefinition("nemo-control")?.codexModel, "gpt-6.2-astra");
    assert.equal(runner.store.getRoleDefinition("nemo-control")?.defaultProvider, "claude");
    const finishSetup = (body: object) => fetch(new URL("api/setup/finish", dashboard.url), { method: "POST", headers, body: JSON.stringify(body) });
    const bypass = await finishSetup({});
    assert.equal(bypass.status, 400, "posting finish directly cannot bypass the other role models");
    assert.equal(runner.store.getMaster(), undefined);
    for (const [key, name] of [["team-lead", "Team lead"], ["default-worker", "Default Worker"]] as const) {
      const saved = await fetch(new URL(`api/roles/${key}`, dashboard.url), { method: "POST", headers,
        body: JSON.stringify({ name, claudeModel: `claude-${key}`, codexModel: "", defaultProvider: "claude", instructions: "" }) });
      assert.equal(saved.status, 200);
    }
    const confirmedChoices = {} as SetupChoiceConfirmations;
    for (const key of ["nemo-control", "team-lead", "default-worker"] as const) {
      const saved = runner.store.getRoleDefinition(key)!;
      confirmedChoices[key] = { models: { claude: saved.claudeModel, codex: saved.codexModel },
        confirmedProviders: { claude: true, codex: false }, defaultProvider: "claude", confirmedDefault: true };
    }
    const finishWithoutRoot = await finishSetup({ confirmedChoices });
    assert.equal(finishWithoutRoot.status, 400, "server refuses setup without a separately saved project root");
    const saveProjectRoot = await fetch(new URL("api/setup/project-root", dashboard.url), { method: "POST", headers, body: JSON.stringify({ projectRoot }) });
    assert.deepEqual(await saveProjectRoot.json(), { projectRoot: resolvedProjectRoot });
    const finishWithoutConfirmation = await finishSetup({});
    assert.equal(finishWithoutConfirmation.status, 400, "complete saved role values alone cannot bypass explicit confirmation");
    const finish = await finishSetup({ confirmedChoices });
    assert.deepEqual(await finish.json(), { finished: true });
    assert.equal((await (await fetch(new URL("api/setup", dashboard.url))).json() as { shouldOpen: boolean }).shouldOpen, false);
    const master = runner.store.getMaster();
    assert.equal(master?.name, "Nemo Control");
    assert.equal(master?.provider, "claude");
    assert.equal(master?.model, "claude-fable-5-2[1m]");
    assert.equal(master?.workspace, resolvedProjectRoot, "Nemo Control starts in the independently saved project root");
    assert.equal(runner.store.getProjectRoot(), resolvedProjectRoot);
    assert.equal((await runner.setupStatus()).modelsUnset, false);
    await dashboard.close();
    nextDashboard = new NemoDashboard(runner, 0); await nextDashboard.start();
    const persisted = await (await fetch(new URL("api/setup", nextDashboard.url))).json() as { shouldOpen: boolean; projectRoot: string };
    assert.equal(persisted.shouldOpen, false);
    assert.equal(persisted.projectRoot, resolvedProjectRoot, "saved project root survives dashboard restart");
  } finally { await dashboard.close(); await nextDashboard?.close(); await runner.close(); await rm(root, { recursive: true, force: true }); }
});

test("an existing configured install keeps its master workspace without reopening setup", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "nemo-existing-install-"));
  const projectRoot = path.join(root, "existing-project"); await mkdir(projectRoot);
  const claude = fakeRuntime("claude");
  Object.assign(claude, { accountStatus: async () => ({ installed: true, signedIn: true }) });
  const runner = new NemoRunner({ dataDirectory: path.join(root, "data"), runtimes: { antigravity: fakeRuntime("antigravity"), claude, codex: fakeRuntime("codex") } });
  const dashboard = new NemoDashboard(runner, 0);
  try {
    for (const [key, model] of [["nemo-control", "claude-master"], ["team-lead", "claude-lead"], ["default-worker", "claude-worker"]] as const) {
      runner.store.updateBuiltinRole({ key, claudeModel: model, codexModel: "", instructions: "", defaultProvider: "claude" });
    }
    runner.store.createAgent({ id: "legacy-master", name: "Nemo Control", provider: "claude", role: "master", teamId: null,
      workspace: projectRoot, providerConversationId: null, permissionProfile: "command" });
    await runner.start(); await dashboard.start();
    const setup = await (await fetch(new URL("api/setup", dashboard.url))).json() as { shouldOpen: boolean; projectRoot: string };
    assert.equal(setup.shouldOpen, false, "absence of the new setting alone does not force the wizard open");
    assert.equal(setup.projectRoot, projectRoot, "legacy Nemo Control workspace remains the effective project root");
    assert.equal(runner.store.getProjectRoot(), undefined, "legacy installation remains unmodified");
  } finally { await dashboard.close(); await runner.close(); await rm(root, { recursive: true, force: true }); }
});

function fakeRuntime(provider: Provider): RuntimeAdapter {
  return {
    provider,
    runTurn: async (options: TurnOptions): Promise<TurnResult> => ({ turnId: "turn", conversationId: "conversation", text: "offline", usage: null,
      plan: { available: false, reason: "offline", status: null, utilizationPercent: null, updatedAt: null, windows: [] }, guardEvidence: { evaluations: 0, denials: 0, failures: 0 }, exitCode: 0, reportedModel: null }),
    stop: async () => {}, hasLiveSession: () => false, close: async () => {},
    listModels: async () => ({ models: [], defaultModel: null }),
  };
}
