import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { AgentStore } from "../store.js";

test("stores an agent", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "nemo-store-"));
  const store = new AgentStore(path.join(root, "nemo.sqlite"));
  try {
    const agent = store.createAgent({ id: "a1", name: "worker", provider: "claude", role: "worker", teamId: null,
      workspace: root, providerConversationId: null, permissionProfile: "command" });
    assert.equal(store.getAgent(agent.id)?.status, "idle");
  } finally {
    store.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("persists WebAuthn credential IDs and monotonic nonzero signature counters", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "nemo-remote-device-store-"));
  const file = path.join(root, "nemo.sqlite");
  let store = new AgentStore(file);
  try {
    store.saveRemoteDevice({ deviceId: "phone", ownerSub: "owner", publicKey: "{}", credentialId: "credential", label: "Phone" });
    store.updateRemoteDeviceSignCount("phone", 8);
    assert.equal(store.getRemoteDevice("phone")?.signCount, 8);
    assert.throws(() => store.updateRemoteDeviceSignCount("phone", 7), /counter did not advance/);
    store.close(); store = new AgentStore(file);
    assert.deepEqual(store.getRemoteDevice("phone"), { deviceId: "phone", ownerSub: "owner", publicKey: "{}", credentialId: "credential", signCount: 8, label: "Phone" });
  } finally { store.close(); await rm(root, { recursive: true, force: true }); }
});

test("adds passkey columns to an existing remote device table without dropping devices", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "nemo-remote-device-migration-"));
  const file = path.join(root, "nemo.sqlite");
  const old = new Database(file);
  old.exec("CREATE TABLE remote_devices (device_id TEXT PRIMARY KEY, owner_sub TEXT NOT NULL, device_public_key TEXT NOT NULL, label TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)");
  old.prepare("INSERT INTO remote_devices (device_id, owner_sub, device_public_key, label) VALUES (?, ?, ?, ?)").run("old-phone", "owner", "{}", "Old phone");
  old.close();
  const store = new AgentStore(file);
  try {
    assert.deepEqual(store.getRemoteDevice("old-phone"), { deviceId: "old-phone", ownerSub: "owner", publicKey: "{}", credentialId: "", signCount: 0, label: "Old phone" });
  } finally { store.close(); await rm(root, { recursive: true, force: true }); }
});

test("claims attachments before provider submission and distinguishes release from accepted association", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "nemo-chat-attachment-claim-"));
  const store = new AgentStore(path.join(root, "nemo.sqlite"));
  try {
    const agent = store.createAgent({ id: "attachment-agent", name: "Attachment agent", provider: "claude", role: "master", teamId: null,
      workspace: root, providerConversationId: null, permissionProfile: "command" });
    const attachment = { id: "attachment-1", agentId: agent.id, name: "notes.txt", mediaType: "text/plain", kind: "document" as const,
      sizeBytes: 4, storagePath: path.join(root, "attachment.bin"), extractedText: "text" };
    store.stageChatAttachment(attachment);

    assert.equal(store.reserveChatAttachments(agent.id, [attachment.id], "message-1").length, 1);
    assert.throws(() => store.reserveChatAttachments(agent.id, [attachment.id], "message-2"), /already being sent/);
    assert.equal(store.chatAttachmentsForAgent(agent.id, [attachment.id]).length, 0);
    assert.equal(store.deleteUnsentChatAttachment(agent.id, attachment.id), null);
    assert.deepEqual(store.discardUnsentChatAttachments(), []);

    store.releaseChatAttachmentReservation(agent.id, [attachment.id], "message-1");
    assert.equal(store.chatAttachmentsForAgent(agent.id, [attachment.id]).length, 1);
    store.reserveChatAttachments(agent.id, [attachment.id], "message-3");
    store.associateChatAttachments(agent.id, [attachment.id], "message-3");
    assert.deepEqual(store.chatAttachmentsForMessage(agent.id, "message-3").map(item => item.id), [attachment.id]);
    assert.deepEqual(store.discardUnsentChatAttachments(), []);
  } finally {
    store.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("keeps ordered native session references when a seat replaces its session", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "nemo-native-sessions-"));
  const store = new AgentStore(path.join(root, "nemo.sqlite"));
  try {
    const agent = store.createAgent({ id: "history-agent", name: "History agent", provider: "codex", role: "master", teamId: null,
      workspace: root, providerConversationId: "thread-first", permissionProfile: "command" });
    store.updateAgent(agent.id, { providerConversationId: "thread-second" });
    store.updateAgent(agent.id, { providerConversationId: "thread-first" });
    assert.deepEqual(store.nativeSessionsFor(agent.id).map(session => session.sessionId), ["thread-first", "thread-second"]);
  } finally { store.close(); await rm(root, { recursive: true, force: true }); }
});

test("scoped agent visibility preserves membership, parent access and one ordered agent read", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "nemo-visible-agents-"));
  const store = new AgentStore(path.join(root, "nemo.sqlite"));
  try {
    const master = store.createAgent({ id: "master", name: "master", provider: "claude", role: "master", teamId: null, workspace: root, providerConversationId: null, permissionProfile: "command" });
    const team = store.createTeam("team", "Team");
    const lead = store.createAgent({ id: "lead", name: "lead", provider: "claude", role: "lead", teamId: team.id, workspace: root, providerConversationId: null, permissionProfile: "command" });
    const worker = store.createAgent({ id: "worker", name: "worker", provider: "claude", role: "worker", teamId: team.id, workspace: root, providerConversationId: null, permissionProfile: "command" });
    const peer = store.createAgent({ id: "peer", name: "peer", provider: "codex", role: "worker", teamId: team.id, workspace: root, providerConversationId: null, permissionProfile: "command" });
    store.createAgent({ id: "outsider", name: "outsider", provider: "codex", role: "worker", teamId: null, workspace: root, providerConversationId: null, permissionProfile: "command" });
    const ordered = store.listAgents().map(agent => agent.id);
    const originalListAgents = store.listAgents.bind(store);
    let reads = 0;
    store.listAgents = () => { reads++; return originalListAgents(); };

    assert.deepEqual(store.listVisibleAgents(worker.id).map(agent => agent.id), ordered.filter(id => [worker.id, lead.id, peer.id].includes(id)));
    assert.equal(reads, 1);
    reads = 0;
    assert.deepEqual(store.listVisibleAgents(lead.id).map(agent => agent.id), ordered.filter(id => [lead.id, master.id, worker.id, peer.id].includes(id)));
    assert.equal(reads, 1);
    reads = 0;
    assert.deepEqual(store.listVisibleAgents(master.id).map(agent => agent.id), ordered);
    assert.equal(reads, 1);
  } finally { store.close(); await rm(root, { recursive: true, force: true }); }
});

test("lists member ids for multiple teams and keeps empty teams", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "nemo-team-members-"));
  const store = new AgentStore(path.join(root, "nemo.sqlite"));
  try {
    const firstTeam = store.createTeam("first", "First");
    const secondTeam = store.createTeam("second", "Second");
    store.createTeam("empty", "Empty");
    store.createAgent({ id: "first-worker", name: "First worker", provider: "claude", role: "worker", teamId: firstTeam.id, workspace: root, providerConversationId: null, permissionProfile: "command" });
    store.createAgent({ id: "second-worker", name: "Second worker", provider: "codex", role: "worker", teamId: secondTeam.id, workspace: root, providerConversationId: null, permissionProfile: "command" });

    const teams = store.listTeamsWithMembers();
    assert.deepEqual(teams.find(team => team.id === firstTeam.id)?.memberIds, ["first-worker"]);
    assert.deepEqual(teams.find(team => team.id === secondTeam.id)?.memberIds, ["second-worker"]);
    assert.deepEqual(teams.find(team => team.id === "empty")?.memberIds, []);
  } finally { store.close(); await rm(root, { recursive: true, force: true }); }
});

test("role model changes propagate to role-only agents and preserve explicit model overrides", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "nemo-role-propagation-"));
  const store = new AgentStore(path.join(root, "nemo.sqlite"));
  try {
    store.updateBuiltinRole({ key: "nemo-control", claudeModel: "claude-old", codexModel: "codex-old", instructions: "" });
    const roleOnly = store.createAgent({ id: "role-only", name: "role-only", provider: "claude", role: "master", teamId: null,
      workspace: root, providerConversationId: null, permissionProfile: "command", assignedRole: "nemo-control",
      model: "claude-old", modelOverride: false });
    const explicit = store.createAgent({ id: "explicit", name: "explicit", provider: "claude", role: "worker", teamId: null,
      workspace: root, providerConversationId: null, permissionProfile: "command", assignedRole: "nemo-control",
      model: "claude-pinned", modelOverride: true });

    store.updateBuiltinRole({ key: "nemo-control", claudeModel: "claude-new", codexModel: "codex-new", instructions: "" });

    assert.equal(store.getAgent(roleOnly.id)?.model, "claude-new");
    assert.equal(store.getAgent(roleOnly.id)?.modelOverride, false);
    assert.equal(store.getAgent(explicit.id)?.model, "claude-pinned");
    assert.equal(store.getAgent(explicit.id)?.modelOverride, true);
  } finally {
    store.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("Codex role model changes propagate and keep explicit overrides", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "nemo-codex-role-propagation-"));
  const store = new AgentStore(path.join(root, "nemo.sqlite"));
  try {
    store.updateBuiltinRole({ key: "default-worker", claudeModel: "claude-old", codexModel: "codex-old", instructions: "" });
    const roleOnly = store.createAgent({ id: "codex-role-only", name: "role-only", provider: "codex", role: "worker", teamId: null,
      workspace: root, providerConversationId: null, permissionProfile: "command", assignedRole: "default-worker",
      model: "codex-old", modelOverride: false });
    const explicit = store.createAgent({ id: "codex-explicit", name: "explicit", provider: "codex", role: "worker", teamId: null,
      workspace: root, providerConversationId: null, permissionProfile: "command", assignedRole: "default-worker",
      model: "codex-pinned", modelOverride: true });
    store.updateBuiltinRole({ key: "default-worker", claudeModel: "claude-new", codexModel: "codex-new", instructions: "" });
    assert.equal(store.getAgent(roleOnly.id)?.model, "codex-new");
    assert.equal(store.getAgent(roleOnly.id)?.modelOverride, false);
    assert.equal(store.getAgent(explicit.id)?.model, "codex-pinned");
    assert.equal(store.getAgent(explicit.id)?.modelOverride, true);
  } finally {
    store.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("role efforts propagate to inherited agents while explicit agent effort overrides persist", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "nemo-role-effort-propagation-"));
  const store = new AgentStore(path.join(root, "nemo.sqlite"));
  try {
    store.updateBuiltinRole({ key: "default-worker", claudeModel: "claude-sonnet", codexModel: "codex-strong",
      claudeEffort: "medium", codexEffort: "high", instructions: "" });
    const inherited = store.createAgent({ id: "effort-inherited", name: "Effort inherited", provider: "codex", role: "worker", teamId: null,
      workspace: root, providerConversationId: null, permissionProfile: "command", assignedRole: "default-worker", model: "codex-strong" });
    const explicit = store.createAgent({ id: "effort-explicit", name: "Effort explicit", provider: "codex", role: "worker", teamId: null,
      workspace: root, providerConversationId: null, permissionProfile: "command", assignedRole: "default-worker", model: "codex-strong" });
    store.updateAgentPreferences(explicit.id, { effort: "low" });
    assert.deepEqual([store.getAgent(inherited.id)?.effort, store.getAgent(inherited.id)?.effortOverride], [null, false]);
    assert.deepEqual([store.getAgent(explicit.id)?.effort, store.getAgent(explicit.id)?.effortOverride], ["low", true]);

    store.updateBuiltinRole({ key: "default-worker", claudeModel: "claude-sonnet", codexModel: "codex-strong",
      claudeEffort: "low", codexEffort: "medium", instructions: "" });
    assert.deepEqual([store.getAgent(inherited.id)?.effort, store.getAgent(inherited.id)?.effortOverride], ["medium", false]);
    assert.deepEqual([store.getAgent(explicit.id)?.effort, store.getAgent(explicit.id)?.effortOverride], ["low", true]);
    store.updateAgentPreferences(explicit.id, { effort: null });
    assert.deepEqual([store.getAgent(explicit.id)?.effort, store.getAgent(explicit.id)?.effortOverride], ["medium", false]);
    store.saveCustomRole({ key: "research-worker", name: "Research worker", claudeModel: "claude-sonnet", codexModel: "codex-strong",
      claudeEffort: "high", codexEffort: "low", instructions: "" });
    assert.equal(store.getRoleDefinition("research-worker")?.codexEffort, "low");
  } finally { store.close(); await rm(root, { recursive: true, force: true }); }
});

test("role-only agents without a requested model inherit role settings when the store opens", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "nemo-role-inherit-"));
  const store = new AgentStore(path.join(root, "nemo.sqlite"));
  try {
    const agent = store.createAgent({ id: "inherit", name: "inherit", provider: "codex", role: "worker", teamId: null,
      workspace: root, providerConversationId: null, permissionProfile: "command", assignedRole: "default-worker" });
    store.updateBuiltinRole({ key: "default-worker", claudeModel: "claude-role", codexModel: "codex-role", instructions: "" });
    const reopened = new AgentStore(path.join(root, "nemo.sqlite"));
    try {
      const loaded = reopened.getAgent(agent.id);
      assert.equal(loaded?.model, "codex-role");
      assert.equal(loaded?.modelOverride, false);
    } finally { reopened.close(); }
  } finally {
    store.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("agent model preferences set explicit models and clear back to the assigned role model for both providers", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "nemo-agent-model-preferences-"));
  const store = new AgentStore(path.join(root, "nemo.sqlite"));
  try {
    for (const provider of ["claude", "codex"] as const) {
      store.updateBuiltinRole({ key: "default-worker", claudeModel: "claude-role-v1", codexModel: "codex-role-v1", instructions: "" });
      const agent = store.createAgent({ id: `${provider}-preferences`, name: provider, provider, role: "worker", teamId: null,
        workspace: root, providerConversationId: null, permissionProfile: "command", assignedRole: "default-worker",
        model: provider === "claude" ? "claude-role-v1" : "codex-role-v1", modelOverride: false });
      const chosen = provider === "claude" ? "claude-picked" : "codex-picked";
      store.updateAgentPreferences(agent.id, { model: chosen });
      assert.equal(store.getAgent(agent.id)?.model, chosen);
      assert.equal(store.getAgent(agent.id)?.modelOverride, true);
      store.updateBuiltinRole({ key: "default-worker", claudeModel: "claude-role-v2", codexModel: "codex-role-v2", instructions: "" });
      assert.equal(store.getAgent(agent.id)?.model, chosen);
      store.updateAgentPreferences(agent.id, { model: null });
      assert.equal(store.getAgent(agent.id)?.model, provider === "claude" ? "claude-role-v2" : "codex-role-v2");
      assert.equal(store.getAgent(agent.id)?.modelOverride, false);
    }
  } finally {
    store.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("agent Overview role and explicit model preferences persist across store reopen", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "nemo-overview-preferences-persist-"));
  const database = path.join(root, "nemo.sqlite");
  const store = new AgentStore(database);
  let storeClosed = false;
  try {
    const agent = store.createAgent({ id: "overview-worker", name: "Overview worker", provider: "codex", role: "worker", teamId: null,
      workspace: root, providerConversationId: null, permissionProfile: "command", assignedRole: "default-worker", model: "codex-worker", modelOverride: false });
    store.saveCustomRole({ key: "research-worker", name: "Research worker", claudeModel: "claude-research", codexModel: "codex-research", instructions: "" });
    store.updateAgentPreferences(agent.id, { assignedRole: "research-worker" });
    store.updateAgentPreferences(agent.id, { model: "codex-pinned" });
    store.close();
    storeClosed = true;

    const reopened = new AgentStore(database);
    try {
      const saved = reopened.getAgent(agent.id);
      assert.deepEqual([saved?.assignedRole, saved?.model, saved?.modelOverride], ["research-worker", "codex-pinned", true]);
    } finally { reopened.close(); }
  } finally {
    if (!storeClosed) store.close();
    await rm(root, { recursive: true, force: true });
  }
});
