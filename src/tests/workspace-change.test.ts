import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { NemoDashboard } from "../dashboard.js";
import { NemoRunner } from "../runner.js";
import type { NativeHistoryItem, RuntimeAdapter, TurnOptions, TurnResult } from "../types.js";

test("workspace change stops an idle session, preserves its history locator and starts fresh next turn", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "nemo-workspace-change-"));
  const oldWorkspace = path.join(root, "old-project");
  const newWorkspace = path.join(root, "new-project");
  await Promise.all([mkdir(oldWorkspace), mkdir(newWorkspace)]);
  const runtime = workspaceRuntime();
  const runner = new NemoRunner({ dataDirectory: path.join(root, "data"), runtimes: { claude: runtime.adapter } });
  const dashboard = new NemoDashboard(runner, 0, undefined, undefined, async () => newWorkspace);
  try {
    await runner.start();
    runner.store.createAgent({ id: "worker", name: "Worker", provider: "claude", role: "worker", teamId: null,
      workspace: oldWorkspace, providerConversationId: "old-session", permissionProfile: "command" });
    await dashboard.start();
    const token = await dashboardToken(dashboard);

    await runner.talkToAgent("worker", "Initial turn");
    await waitUntil(() => runner.store.getAgent("worker")?.status === "idle");
    assert.equal(runtime.adapter.hasLiveSession("worker"), true);

    const picker = await fetch(new URL("api/pick-folder", dashboard.url), { method: "POST", headers: dashboardHeaders(dashboard, token), body: "{}" });
    assert.equal(picker.status, 200);
    assert.deepEqual(await picker.json(), { workspace: newWorkspace });
    const changed = await fetch(new URL("api/agents/worker/workspace", dashboard.url), { method: "POST",
      headers: dashboardHeaders(dashboard, token), body: JSON.stringify({ workspace: newWorkspace }) });
    assert.equal(changed.status, 200, await changed.clone().text());
    assert.deepEqual(await changed.json(), { workspace: await realpath(newWorkspace), reportedModel: null });
    assert.equal(runtime.stopCount(), 1);
    assert.equal(runtime.adapter.hasLiveSession("worker"), false);

    const updated = runner.store.getAgent("worker")!;
    assert.equal(updated.workspace, await realpath(newWorkspace));
    assert.equal(updated.providerConversationId, null);
    assert.deepEqual(runner.store.nativeSessionsFor("worker").map(session => [session.sessionId, session.workspace]), [["old-session", oldWorkspace]]);

    await runner.talkToAgent("worker", "Turn in the new workspace");
    await waitUntil(() => runner.store.getAgent("worker")?.status === "idle" && runner.store.getAgent("worker")?.providerConversationId === "session-1");
    assert.equal(runtime.openedOptions.at(-1)?.workspace, await realpath(newWorkspace));
    assert.equal(runtime.openedOptions.at(-1)?.conversationId, null);
    assert.deepEqual(runner.store.nativeSessionsFor("worker").map(session => [session.sessionId, session.workspace]), [
      ["old-session", oldWorkspace], ["session-1", await realpath(newWorkspace)],
    ]);
  } finally { await dashboard.close(); await runner.close(); await rm(root, { recursive: true, force: true }); }
});

test("workspace change returns 409 while the agent is working", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "nemo-workspace-working-"));
  const workspace = path.join(root, "project"); await mkdir(workspace);
  const runtime = workspaceRuntime();
  const runner = new NemoRunner({ dataDirectory: path.join(root, "data"), runtimes: { claude: runtime.adapter } });
  const dashboard = new NemoDashboard(runner, 0, undefined, undefined, async () => workspace);
  try {
    await runner.start();
    runner.store.createAgent({ id: "worker", name: "Worker", provider: "claude", role: "worker", teamId: null,
      workspace, providerConversationId: null, permissionProfile: "command" });
    runner.store.updateAgent("worker", { status: "working" });
    await dashboard.start();
    const response = await fetch(new URL("api/agents/worker/workspace", dashboard.url), { method: "POST",
      headers: dashboardHeaders(dashboard, await dashboardToken(dashboard)), body: JSON.stringify({ workspace }) });
    assert.equal(response.status, 409);
    assert.deepEqual(await response.json(), { error: "Stop the agent's current turn first" });
    assert.equal(runtime.stopCount(), 0);
    assert.equal(runner.store.getAgent("worker")?.workspace, workspace);
  } finally { await dashboard.close(); await runner.close(); await rm(root, { recursive: true, force: true }); }
});

test("workspace change rejects missing paths and non-directories", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "nemo-workspace-invalid-"));
  const workspace = path.join(root, "project"); await mkdir(workspace);
  const file = path.join(root, "not-a-directory"); await writeFile(file, "file");
  const runtime = workspaceRuntime();
  const runner = new NemoRunner({ dataDirectory: path.join(root, "data"), runtimes: { claude: runtime.adapter } });
  const dashboard = new NemoDashboard(runner);
  try {
    await runner.start();
    runner.store.createAgent({ id: "worker", name: "Worker", provider: "claude", role: "worker", teamId: null,
      workspace, providerConversationId: null, permissionProfile: "command" });
    await dashboard.start();
    const token = await dashboardToken(dashboard);
    for (const invalid of [path.join(root, "missing"), file]) {
      const response = await fetch(new URL("api/agents/worker/workspace", dashboard.url), { method: "POST",
        headers: dashboardHeaders(dashboard, token), body: JSON.stringify({ workspace: invalid }) });
      assert.equal(response.status, 400);
      assert.deepEqual(await response.json(), { error: "Workspace must be an existing directory." });
      assert.equal(runner.store.getAgent("worker")?.workspace, workspace);
    }
  } finally { await dashboard.close(); await runner.close(); await rm(root, { recursive: true, force: true }); }
});

test("Codex workspace change outside the master root returns 400 without stopping or clearing the session", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "nemo-codex-workspace-boundary-"));
  const trustedWorkspace = path.join(root, "trusted");
  const outsideWorkspace = path.join(root, "outside");
  await Promise.all([mkdir(trustedWorkspace), mkdir(outsideWorkspace)]);
  const runtime = workspaceRuntime("codex");
  const runner = new NemoRunner({ dataDirectory: path.join(root, "data"), runtimes: { claude: workspaceRuntime().adapter, codex: runtime.adapter } });
  const dashboard = new NemoDashboard(runner, 0, undefined, undefined, async () => outsideWorkspace);
  try {
    await runner.start();
    runner.store.createAgent({ id: "master", name: "Nemo Control", provider: "claude", role: "master", teamId: null,
      workspace: trustedWorkspace, providerConversationId: null, permissionProfile: "command" });
    runner.store.createAgent({ id: "worker", name: "Codex worker", provider: "codex", role: "worker", teamId: null,
      workspace: trustedWorkspace, providerConversationId: "codex-existing-session", permissionProfile: "command" });
    await dashboard.start();
    const token = await dashboardToken(dashboard);
    await runner.talkToAgent("worker", "Initial turn");
    await waitUntil(() => runner.store.getAgent("worker")?.status === "idle");
    assert.equal(runtime.adapter.hasLiveSession("worker"), true);

    const picker = await fetch(new URL("api/pick-folder", dashboard.url), { method: "POST",
      headers: dashboardHeaders(dashboard, token), body: "{}" });
    assert.equal(picker.status, 200);
    const selected = await picker.json() as { workspace: string };
    const changed = await fetch(new URL("api/agents/worker/workspace", dashboard.url), { method: "POST",
      headers: dashboardHeaders(dashboard, token), body: JSON.stringify({ workspace: selected.workspace }) });
    assert.equal(changed.status, 400);
    assert.match((await changed.json() as { error: string }).error, /outside Nemo's workspace/);
    assert.equal(runtime.stopCount(), 0);
    assert.equal(runtime.adapter.hasLiveSession("worker"), true);
    assert.equal(runner.store.getAgent("worker")?.workspace, trustedWorkspace);
    assert.equal(runner.store.getAgent("worker")?.providerConversationId, "codex-existing-session");
    assert.deepEqual(runner.store.nativeSessionsFor("worker").map(session => [session.sessionId, session.workspace]), [
      ["codex-existing-session", trustedWorkspace],
    ]);
  } finally { await dashboard.close(); await runner.close(); await rm(root, { recursive: true, force: true }); }
});

test("master workspace change is refused when it would strand an active Codex child", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "nemo-master-workspace-boundary-"));
  const currentRoot = path.join(root, "current-root");
  const childWorkspace = path.join(currentRoot, "child");
  const proposedRoot = path.join(root, "proposed-root");
  await Promise.all([mkdir(childWorkspace, { recursive: true }), mkdir(proposedRoot)]);
  const runtime = workspaceRuntime();
  const codexRuntime = workspaceRuntime("codex");
  const runner = new NemoRunner({ dataDirectory: path.join(root, "data"), runtimes: { claude: runtime.adapter, codex: codexRuntime.adapter } });
  const dashboard = new NemoDashboard(runner, 0, undefined, undefined, async () => proposedRoot);
  try {
    await runner.start();
    runner.store.createAgent({ id: "master", name: "Nemo Control", provider: "claude", role: "master", teamId: null,
      workspace: currentRoot, providerConversationId: "master-existing-session", permissionProfile: "command" });
    runner.store.createAgent({ id: "child", name: "Codex child", provider: "codex", role: "worker", teamId: null,
      workspace: childWorkspace, providerConversationId: "child-existing-session", permissionProfile: "command" });
    await dashboard.start();
    const token = await dashboardToken(dashboard);
    await runner.talkToAgent("master", "Initial turn");
    await waitUntil(() => runner.store.getAgent("master")?.status === "idle");
    assert.equal(runtime.adapter.hasLiveSession("master"), true);

    const response = await fetch(new URL("api/agents/master/workspace", dashboard.url), { method: "POST",
      headers: dashboardHeaders(dashboard, token), body: JSON.stringify({ workspace: proposedRoot }) });
    assert.equal(response.status, 400);
    assert.match((await response.json() as { error: string }).error, /outside Nemo's workspace/);
    assert.equal(runtime.stopCount(), 0);
    assert.equal(runtime.adapter.hasLiveSession("master"), true);
    const master = runner.store.getAgent("master")!;
    assert.equal(master.workspace, currentRoot);
    assert.equal(master.providerConversationId, "master-existing-session");
    assert.deepEqual(runner.store.nativeSessionsFor("master").map(session => [session.sessionId, session.workspace]), [
      ["master-existing-session", currentRoot],
    ]);
  } finally { await dashboard.close(); await runner.close(); await rm(root, { recursive: true, force: true }); }
});

test("Overview assets serve permissions, spaced actions and workspace Browse markup", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "nemo-overview-workspace-markup-"));
  const runner = new NemoRunner({ dataDirectory: root, runtimes: { claude: workspaceRuntime().adapter } });
  const dashboard = new NemoDashboard(runner);
  try {
    await runner.start(); await dashboard.start();
    const page = await (await fetch(dashboard.url)).text();
    assert.match(page, /\.overview-spaced-action\{display:block;margin-top:12px\}/);
    const client = await (await fetch(new URL("dashboard.js", dashboard.url))).text();
    assert.match(client, /permissionProfileLabel/);
    assert.match(client, /inspectorRow\("Permissions"/);
    const modelDisplay = await (await fetch(new URL("model-display.js", dashboard.url))).text();
    assert.match(modelDisplay, /profile === "command" \? "Full access" : "Read-only"/);
    assert.match(client, /node\("button", "Browse"\)/);
    assert.match(client, /Stop the agent's current turn first/);
    assert.match(client, /overview-spaced-action/);
    assert.match(client, /\/api\/pick-folder/);
    assert.match(client, /\/workspace/);
  } finally { await dashboard.close(); await runner.close(); await rm(root, { recursive: true, force: true }); }
});

function workspaceRuntime(provider: "claude" | "codex" = "claude"): { adapter: RuntimeAdapter; openedOptions: TurnOptions[]; stopCount(): number } {
  const sessions = new Map<string, TurnOptions>();
  const openedOptions: TurnOptions[] = [];
  let stops = 0;
  let sessionSequence = 0;
  let turnSequence = 0;
  const adapter: RuntimeAdapter = {
    provider,
    async runTurn(options): Promise<TurnResult> {
      const conversationId = options.conversationId ?? `session-${++sessionSequence}`;
      return { turnId: `turn-${++turnSequence}`, conversationId, text: "offline turn", usage: null,
        plan: { available: false, reason: "offline test", status: null, utilizationPercent: null, updatedAt: null, windows: [] },
        guardEvidence: { evaluations: 0, denials: 0, failures: 0 }, exitCode: 0 };
    },
    async openSession(options, onStatus) {
      openedOptions.push(options);
      const conversationId = options.conversationId ?? `session-${++sessionSequence}`;
      sessions.set(options.agentId, { ...options, conversationId }); onStatus?.("idle"); return "idle";
    },
    async submitMessage(agentId, text, _onToolCall, clientMessageId) {
      const options = sessions.get(agentId);
      if (!options) throw new Error("No fake session is open.");
      const completion = this.runTurn({ ...options, prompt: text });
      return { clientMessageId: clientMessageId ?? "message", nativeSessionId: options.conversationId!, completion };
    },
    async readHistoryPage(_sessionId, _workspace, _cursor, _pageSize): Promise<{ items: NativeHistoryItem[]; nextCursor: string | null }> {
      return { items: [], nextCursor: null };
    },
    async stop(agentId) { stops++; sessions.delete(agentId); },
    hasLiveSession(agentId) { return sessions.has(agentId); },
    async close() {},
  };
  return { adapter, openedOptions, stopCount: () => stops };
}

async function dashboardToken(dashboard: NemoDashboard): Promise<string> {
  const page = await (await fetch(dashboard.url)).text();
  const token = /<meta name="nemo-session" content="([A-Za-z0-9_-]+)">/.exec(page)?.[1];
  assert.ok(token);
  return token;
}

function dashboardHeaders(dashboard: NemoDashboard, token: string): HeadersInit {
  return { "Content-Type": "application/json", Origin: new URL(dashboard.url).origin, "X-Nemo-Session": token };
}

async function waitUntil(predicate: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  assert.fail("Timed out waiting for workspace test state.");
}
