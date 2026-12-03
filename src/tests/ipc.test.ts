import test from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";
import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { LocalIpcServer, callLocalService } from "../ipc.js";
import { AgentStore } from "../store.js";
import { publishWorkspaceArtifact } from "../artifacts.js";

test("authenticates local MCP requests and binds each token to one agent", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "nemo-ipc-"));
  const store = new AgentStore(path.join(root, "nemo.sqlite"));
  const workspace = path.join(root, "workspace");
  await mkdir(workspace);
  await writeFile(path.join(root, "outside.txt"), "outside workspace");
  store.createAgent({ id: "ipc-agent", name: "worker", provider: "codex", role: "worker", teamId: null,
    workspace, providerConversationId: null, permissionProfile: "command" });
  store.createAgent({ id: "readonly-agent", name: "readonly", provider: "claude", role: "worker", teamId: null,
    workspace, providerConversationId: null, permissionProfile: "read-only" });
  const service = new LocalIpcServer(store);
  service.onPublishArtifact = (agent, fileName) => publishWorkspaceArtifact(agent, fileName, root, store);
  try {
    await service.start();
    if (process.platform !== "win32") {
      const directory = service.privateDirectory;
      assert.ok(directory);
      assert.equal((await stat(directory)).mode & 0o777, 0o700);
      assert.ok(service.endpoint.startsWith(`${directory}${path.sep}`));
    }
    const token = service.registerAgent("ipc-agent");
    const agents = await callLocalService(service.endpoint, token, "ipc-agent", "list_agents") as Array<{ id: string }>;
    assert.deepEqual(agents.map(agent => agent.id), ["ipc-agent"]);
    await assert.rejects(callLocalService(service.endpoint, `${token}invalid`, "ipc-agent", "list_agents"), /authentication failed/);
    assert.deepEqual(await callLocalService(service.endpoint, token, "ipc-agent", "report_result", { result: "completed" }), { recorded: true });
    const persistedResults = new Database(path.join(root, "nemo.sqlite"), { readonly: true });
    try { assert.equal((persistedResults.prepare("SELECT COUNT(*) AS count FROM results").get() as { count: number }).count, 0); }
    finally { persistedResults.close(); }
    await writeFile(path.join(workspace, "answer.txt"), "MCP artifact");
    const artifact = await callLocalService(service.endpoint, token, "ipc-agent", "publish_artefact", { path: "answer.txt" }) as { id: string; name: string; category: string };
    assert.equal(artifact.name, "answer.txt");
    assert.equal(artifact.category, "text");
    assert.ok(store.getArtifact(artifact.id));
    await assert.rejects(callLocalService(service.endpoint, token, "ipc-agent", "publish_artefact", { path: "../outside.txt" }), /inside the agent workspace/);
    const readOnlyToken = service.registerAgent("readonly-agent");
    await assert.rejects(callLocalService(service.endpoint, readOnlyToken, "readonly-agent", "publish_artefact", { path: "answer.txt" }), /read-only/);
  } finally {
    await service.close();
    store.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("list_messages delegates to native history and validates its cursor", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "nemo-message-pages-"));
  const store = new AgentStore(path.join(root, "nemo.sqlite"));
  const workspace = path.join(root, "workspace");
  await mkdir(workspace);
  store.createAgent({ id: "master", name: "master", provider: "codex", role: "master", teamId: null,
    workspace, providerConversationId: null, permissionProfile: "command" });
  const service = new LocalIpcServer(store);
  try {
    await service.start();
    const token = service.registerAgent("master");
    await assert.rejects(callLocalService(service.endpoint, token, "master", "list_messages"), /Native message history is unavailable/);
    let receivedCursor = -1;
    service.onListMessages = async (agentId, cursor) => {
      assert.equal(agentId, "master");
      receivedCursor = cursor;
      return { messages: [{ id: 17, senderId: "worker", recipientId: "master", text: "native result", createdAt: "2026-12-01T00:00:00.000Z" }], nextCursor: null };
    };
    const page = await callLocalService(service.endpoint, token, "master", "list_messages", { cursor: 9 }) as { messages: Array<{ text: string }>; nextCursor: number | null };
    assert.deepEqual(page, { messages: [{ id: 17, senderId: "worker", recipientId: "master", text: "native result", createdAt: "2026-12-01T00:00:00.000Z" }], nextCursor: null });
    assert.equal(receivedCursor, 9);
    await assert.rejects(callLocalService(service.endpoint, token, "master", "list_messages", { cursor: -1 }), /cursor must be a non-negative integer/);
  } finally {
    await service.close();
    store.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("spawn_agent defaults to the saved Nemo Control project root and honors an explicit workspace", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "nemo-ipc-workspace-default-"));
  const projectRoot = path.join(root, "project");
  const configuredRoot = path.join(root, "configured-project-root");
  const explicitWorkspace = path.join(root, "specialist-workspace");
  const store = new AgentStore(path.join(root, "nemo.sqlite"));
  store.createAgent({ id: "master", name: "Nemo Control", provider: "claude", role: "master", teamId: null,
    workspace: projectRoot, providerConversationId: null, permissionProfile: "command" });
  store.setProjectRoot(configuredRoot);
  store.updateBuiltinRole({ key: "team-lead", claudeModel: "claude-lead", codexModel: "", instructions: "", defaultProvider: "claude" });
  store.updateBuiltinRole({ key: "default-worker", claudeModel: "claude-worker", codexModel: "", instructions: "", defaultProvider: "claude" });
  const team = store.createTeam("team", "Team");
  const service = new LocalIpcServer(store);
  try {
    await service.start();
    const masterToken = service.registerAgent("master");
    const lead = await callLocalService(service.endpoint, masterToken, "master", "spawn_agent",
      { name: "Lead", role: "lead", teamId: team.id }) as { id: string; workspace: string };
    assert.equal(lead.workspace, configuredRoot);
    const leadToken = service.registerAgent(lead.id);
    const worker = await callLocalService(service.endpoint, leadToken, lead.id, "spawn_agent",
      { name: "Worker", role: "worker", teamId: team.id, workspace: explicitWorkspace }) as { workspace: string };
    assert.equal(worker.workspace, explicitWorkspace);
    await assert.rejects(callLocalService(service.endpoint, leadToken, lead.id, "spawn_agent",
      { name: "Bad workspace", role: "worker", teamId: team.id, workspace: " " }), /Workspace is required/);
  } finally {
    await service.close();
    store.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("archive_history is master-only, command-only, and delegates a fixed agent identity", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "nemo-ipc-archive-"));
  const store = new AgentStore(path.join(root, "nemo.sqlite"));
  const workspace = path.join(root, "workspace");
  await mkdir(workspace);
  store.createAgent({ id: "archive-master", name: "master", provider: "claude", role: "master", teamId: null,
    workspace, providerConversationId: "master-session", permissionProfile: "command" });
  store.createAgent({ id: "archive-worker", name: "worker", provider: "codex", role: "worker", teamId: null,
    workspace, providerConversationId: "worker-session", permissionProfile: "command" });
  store.createAgent({ id: "readonly-master", name: "readonly master", provider: "claude", role: "master", teamId: null,
    workspace, providerConversationId: "readonly-session", permissionProfile: "read-only" });
  const service = new LocalIpcServer(store);
  const calls: string[] = [];
  service.onArchiveHistory = async (callerId, agentId) => {
    calls.push(`${callerId}:${agentId}`);
    return { rotated: true, archivedBytes: 123, retainedBytes: 456 };
  };
  try {
    await service.start();
    const masterToken = service.registerAgent("archive-master");
    const workerToken = service.registerAgent("archive-worker");
    const readonlyToken = service.registerAgent("readonly-master");
    const result = await callLocalService(service.endpoint, masterToken, "archive-master", "archive_history", { agentId: "archive-worker" });
    assert.deepEqual(result, { rotated: true, archivedBytes: 123, retainedBytes: 456 });
    assert.deepEqual(calls, ["archive-master:archive-worker"]);
    await assert.rejects(callLocalService(service.endpoint, workerToken, "archive-worker", "archive_history", { agentId: "archive-master" }), /Only master agents/);
    await assert.rejects(callLocalService(service.endpoint, readonlyToken, "readonly-master", "archive_history", { agentId: "archive-worker" }), /read-only/);
    await assert.rejects(callLocalService(service.endpoint, masterToken, "archive-master", "archive_history", { agentId: "archive-master" }), /cannot archive its own/);
    assert.deepEqual(calls, ["archive-master:archive-worker"]);
  } finally {
    await service.close();
    store.close();
    await rm(root, { recursive: true, force: true });
  }
});
