import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { LocalIpcServer, callLocalService } from "../ipc.js";
import { AgentStore } from "../store.js";
import { NemoRunner } from "../runner.js";
import { markNemoMessage, parseNemoInboundMessage } from "../message-marker.js";
import { decodeAntigravityRecord, decodeCodexRecord } from "../provider/history.js";
import { chronologicalConversationTimeline } from "../conversation-timeline.js";
import type { ConversationTimelinePage, MessageRecord, NativeHistoryItem, Provider, RuntimeAdapter, ToolCallUpdate, TurnOptions, TurnResult } from "../types.js";

test("enforces hierarchical seat permissions for direct native messages and result reports", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "nemo-teams-"));
  const store = new AgentStore(path.join(root, "nemo.sqlite"));
  const master = makeAgent(store, "master", "master", null, root);
  const team = store.createTeam("team-a", "Team A");
  const otherTeam = store.createTeam("team-b", "Team B");
  const service = new LocalIpcServer(store);
  const nativeSends: Array<{ id: number; senderId: string; recipientId: string; text: string; expectsResult: boolean | undefined }> = [];
  service.onSendMessage = async (senderId, recipientId, text, expectsResult) => {
    const sent = { id: nativeSends.length + 1, senderId, recipientId, text, expectsResult };
    nativeSends.push(sent);
    return { id: sent.id, senderId, recipientId, text, createdAt: new Date(sent.id * 1000).toISOString() };
  };
  service.onListMessages = async agentId => {
    const caller = store.getAgent(agentId)!;
    const peers = caller.role === "master"
      ? store.listAgents().filter(agent => agent.role === "lead" && agent.parentId === caller.id).map(agent => agent.id)
      : store.listAgents().filter(agent => agent.id === caller.parentId || (caller.teamId && agent.teamId === caller.teamId)).map(agent => agent.id);
    const messages = nativeSends.filter(message => (message.senderId === agentId && peers.includes(message.recipientId))
      || (message.recipientId === agentId && peers.includes(message.senderId)));
    return { messages: messages.map(({ id, senderId, recipientId, text }) => ({ id, senderId, recipientId, text, createdAt: new Date(id * 1000).toISOString() })), nextCursor: null };
  };
  try {
    await service.start();
    const masterToken = service.registerAgent(master.id);
    const lead = await callLocalService(service.endpoint, masterToken, master.id, "spawn_agent", {
      name: "lead-a", provider: "claude", role: "lead", teamId: team.id, workspace: root,
    }) as { id: string };
    const leadAgent = store.getAgent(lead.id)!;
    assert.equal(store.getTeam(team.id)?.leadId, lead.id);
    const worker = makeAgent(store, "worker-a", "worker", team.id, root);
    const peer = makeAgent(store, "worker-peer", "worker", team.id, root);
    const outsider = makeAgent(store, "worker-b", "worker", otherTeam.id, root);
    const otherLead = makeAgent(store, "lead-b", "lead", otherTeam.id, root);
    const unassigned = makeAgent(store, "unassigned-worker", "worker", null, root);
    const otherUnassigned = makeAgent(store, "other-unassigned-worker", "worker", null, root);
    store.setTeamLead(otherTeam.id, otherLead.id);
    const leadToken = service.registerAgent(lead.id);
    const workerAuth = service.registerAgent(worker.id);
    const unassignedToken = service.registerAgent(unassigned.id);

    const emptyHistory = { items: [], nextCursor: null };
    service.onReadAgentHistory = async (targetId, cursor) => {
      assert.equal(targetId, worker.id);
      assert.equal(cursor, "older-page");
      return emptyHistory;
    };
    for (const [caller, token] of [[master.id, masterToken], [lead.id, leadToken], [worker.id, workerAuth]] as const) {
      assert.deepEqual(await callLocalService(service.endpoint, token, caller, "read_agent_history",
        { agentId: worker.id, cursor: "older-page" }), emptyHistory);
    }
    for (const [caller, token, target] of [
      [lead.id, leadToken, outsider.id], [worker.id, workerAuth, peer.id], [worker.id, workerAuth, lead.id],
    ] as const) {
      await assert.rejects(callLocalService(service.endpoint, token, caller, "read_agent_history", { agentId: target }), /not permitted/);
    }

    assert.deepEqual((await callLocalService(service.endpoint, workerAuth, worker.id, "list_agents") as Array<{ id: string }>).map(a => a.id).sort(), [lead.id, peer.id, worker.id].sort());
    assert.deepEqual((await callLocalService(service.endpoint, leadToken, lead.id, "list_agents") as Array<{ id: string }>).map(a => a.id).sort(),
      [master.id, lead.id, peer.id, worker.id].sort());
    assert.deepEqual((await callLocalService(service.endpoint, masterToken, master.id, "list_agents") as Array<{ id: string }>).map(a => a.id).sort(),
      [master.id, lead.id, worker.id, peer.id, outsider.id, otherLead.id, unassigned.id, otherUnassigned.id].sort());
    assert.deepEqual((await callLocalService(service.endpoint, unassignedToken, unassigned.id, "list_agents") as Array<{ id: string }>).map(a => a.id), [unassigned.id]);
    await assert.rejects(callLocalService(service.endpoint, workerAuth, worker.id, "send_message", { recipientId: outsider.id, text: "no" }), /not permitted/);
    await assert.rejects(callLocalService(service.endpoint, workerAuth, worker.id, "create_team", { name: "No" }), /Only master/);
    await assert.rejects(callLocalService(service.endpoint, masterToken, master.id, "send_message", { recipientId: worker.id, text: "skip lead" }), /not permitted/);
    await assert.rejects(callLocalService(service.endpoint, masterToken, master.id, "send_message", { recipientId: lead.id, text: "not an assignment", expectsResult: true }), /Only a team lead/);
    await assert.rejects(callLocalService(service.endpoint, masterToken, master.id, "spawn_agent", {
      name: "bad-worker", provider: "codex", role: "worker", teamId: team.id, workspace: root,
    }), /master must assign workers/);

    const first = await callLocalService(service.endpoint, workerAuth, worker.id, "send_message", { recipientId: lead.id, text: "result one" }) as Record<string, unknown>;
    assert.equal(first.senderId, worker.id);
    assert.equal(first.recipientId, lead.id);
    assert.equal("status" in first, false);
    assert.deepEqual(nativeSends.map(({ senderId, recipientId, text, expectsResult }) => ({ senderId, recipientId, text, expectsResult })), [{ senderId: worker.id, recipientId: lead.id, text: "result one", expectsResult: false }]);
    const assignment = await callLocalService(service.endpoint, leadToken, lead.id, "send_message", { recipientId: worker.id, text: "assigned task", expectsResult: true }) as Record<string, unknown>;
    assert.equal(assignment.text, "assigned task");
    const { id: _id, ...assignmentSend } = nativeSends.at(-1)!;
    assert.deepEqual(assignmentSend, { senderId: lead.id, recipientId: worker.id, text: "assigned task", expectsResult: true });
    await callLocalService(service.endpoint, masterToken, master.id, "send_message", { recipientId: lead.id, text: "control to lead" });
    await callLocalService(service.endpoint, leadToken, lead.id, "send_message", { recipientId: master.id, text: "lead to control" });
    await callLocalService(service.endpoint, workerAuth, worker.id, "send_message", { recipientId: peer.id, text: "worker to team peer" });
    const masterHistory = await callLocalService(service.endpoint, masterToken, master.id, "list_messages") as { messages: Array<{ text: string }> };
    assert.ok(masterHistory.messages.some(message => message.text === "lead to control"));
    assert.equal(masterHistory.messages.some(message => message.text === "worker to team peer"), false);
    assert.deepEqual(await callLocalService(service.endpoint, unassignedToken, unassigned.id, "list_messages"), { messages: [], nextCursor: null });
    await callLocalService(service.endpoint, unassignedToken, unassigned.id, "send_message", { recipientId: otherUnassigned.id, text: "unassigned send" });
    assert.deepEqual(await callLocalService(service.endpoint, unassignedToken, unassigned.id, "list_messages"), { messages: [], nextCursor: null });
    await assert.rejects(callLocalService(service.endpoint, leadToken, lead.id, "send_to_channel", { teamId: team.id, text: "no broadcast" }), /Unsupported Nemo service method/);
    await assert.rejects(callLocalService(service.endpoint, workerAuth, worker.id, "resend_message", { messageId: 1 }), /Unsupported Nemo service method/);

    await callLocalService(service.endpoint, workerAuth, worker.id, "report_result", { result: "finished" });
    assert.deepEqual(nativeTranscriptWriteCounts(root, worker.id), { messages: 0, entries: 0, usage: 0, plans: 0, results: 0 },
      "native chat and usage are not duplicated into SQLite");
    assert.ok(nativeSends.some(message => message.senderId === worker.id && message.recipientId === lead.id && message.text === "Result: finished"));
    await assert.rejects(callLocalService(service.endpoint, leadToken, lead.id, "send_message", { recipientId: outsider.id, text: "cross team" }), /not permitted/);
    await assert.rejects(callLocalService(service.endpoint, workerAuth, worker.id, "stop_agent", { agentId: peer.id }), /not permitted/);
    assert.equal(leadAgent.id, store.getTeam(team.id)?.leadId);
    assert.equal(store.getAgent(outsider.id)?.teamId, otherTeam.id);
    await assert.rejects(callLocalService(service.endpoint, workerAuth, worker.id, "send_message", { recipientId: otherLead.id, text: "cross-team lead" }), /not permitted/);
    store.updateAgent(worker.id, { status: "finished" });
    assert.ok((await callLocalService(service.endpoint, leadToken, lead.id, "list_agents") as Array<{ id: string }>).some(agent => agent.id === worker.id));
    const leadHistory = await callLocalService(service.endpoint, leadToken, lead.id, "list_messages") as { messages: Array<{ text: string }> };
    assert.ok(leadHistory.messages.some(message => message.text === "result one"));
    await assert.rejects(callLocalService(service.endpoint, leadToken, lead.id, "send_message", { recipientId: worker.id, text: "stopped recipient" }), /Resurrect this agent/);
    await callLocalService(service.endpoint, workerAuth, worker.id, "send_message", { recipientId: lead.id, text: "stopped sender token" });
  } finally {
    await service.close(); store.close(); await rm(root, { recursive: true, force: true });
  }
});

test("native provider acknowledgement records one direct message without a Nemo delivery status", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "nemo-native-send-"));
  const calls: Array<{ agentId: string; text: string; clientMessageId: string | undefined }> = [];
  let acknowledge!: () => void;
  let finish!: (result: TurnResult) => void;
  let nativeHistory: import("../types.js").NativeHistoryItem[] = [];
  const completion = new Promise<TurnResult>(resolve => { finish = resolve; });
  const runtime: RuntimeAdapter = {
    provider: "codex",
    async runTurn(): Promise<TurnResult> { throw new Error("unexpected provider turn"); },
    async submitMessage(agentId, text, _onToolCall, clientMessageId) {
      calls.push({ agentId, text, clientMessageId });
      nativeHistory = decodeCodexRecord("thread-lead", {
        type: "event_msg", payload: { type: "item_completed", item: { id: "user-native", client_id: clientMessageId, type: "UserMessage", content: [{ type: "text", text }] } },
      });
      return await new Promise(resolve => { acknowledge = () => resolve({ clientMessageId: clientMessageId ?? "native-message-1", completion }); });
    },
    async stop() {}, hasLiveSession() { return true; }, async close() {},
    async readHistoryPage() { return { items: nativeHistory, nextCursor: null }; },
  };
  const runner = new NemoRunner({ dataDirectory: root, runtimes: { codex: runtime } });
  try {
    await runner.start();
    const master = runner.store.createAgent({ id: "master", name: "Control", provider: "codex", role: "master", teamId: null, workspace: root, providerConversationId: "thread-control", permissionProfile: "command" });
    const team = runner.store.createTeam("native-team", "Native team");
    const lead = runner.store.createTeamLead({ id: "lead", name: "Lead", provider: "codex", role: "lead", teamId: team.id, workspace: root, providerConversationId: "thread-lead", permissionProfile: "command" });
    runner.store.updateAgent(lead.id, { status: "working" });
    const token = runner.ipc.registerAgent(master.id);
    const sent = callLocalService(runner.endpoint, token, master.id, "send_message", { recipientId: lead.id, text: "inspect the plan" });
    await waitUntil(() => calls.length === 1);
    acknowledge();
    const record = await sent as Record<string, unknown>;
    assert.equal(record.text, "inspect the plan");
    assert.equal("status" in record, false);
    assert.equal(calls[0]!.agentId, lead.id);
    const delivery = parseNemoInboundMessage(calls[0]!.text, calls[0]!.clientMessageId ?? "");
    assert.ok(delivery);
    assert.equal(delivery.text, "Message from Control: inspect the plan");
    assert.equal(delivery.marker.senderId, master.id);
    assert.equal(delivery.marker.recipientId, lead.id);
    assert.equal(delivery.marker.id, calls[0]!.clientMessageId);
    assert.equal(calls[0]!.text.includes("NEMO-MESSAGE"), true);
    assert.equal(record.text, "inspect the plan", "the marker is absent from the returned message record");
    assert.deepEqual(nativeTranscriptWriteCounts(root, lead.id), { messages: 0, entries: 0, usage: 0, plans: 0, results: 0 });
    const sentHistory = await callLocalService(runner.endpoint, token, master.id, "list_messages") as { messages: Array<{ text: string }> };
    assert.deepEqual(sentHistory.messages.map(message => message.text), ["inspect the plan"]);
    const recipientHistory = await callLocalService(runner.endpoint, token, master.id, "read_agent_history",
      { agentId: lead.id }) as ConversationTimelinePage;
    assert.equal(recipientHistory.nextCursor, null);
    assert.deepEqual(recipientHistory.items.map(item => item.kind === "message" ? item.message.text : item.entry.text),
      ["Message from Control: inspect the plan"]);
    finish({ turnId: "turn-native-1", conversationId: "thread-lead", text: "Plan checked.", usage: null,
      plan: { available: false, reason: "test", status: null, utilizationPercent: null, updatedAt: null, windows: [] },
      guardEvidence: { evaluations: 0, denials: 0, failures: 0 }, exitCode: 0 });
    await waitUntil(() => runner.store.getAgent(lead.id)?.status === "idle");
    const leadHistory = await runner.conversationHistoryPage(lead.id);
    assert.ok(leadHistory.items.some(item => item.kind === "message" && item.message.text.includes("inspect the plan")));
    assert.deepEqual(nativeTranscriptWriteCounts(root, lead.id), { messages: 0, entries: 0, usage: 0, plans: 0, results: 0 });
  } finally { await runner.close(); await rm(root, { recursive: true, force: true }); }
});

test("Antigravity repeated direct prompts pair the live overlay with the nearest native input on reload", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "nemo-antigravity-direct-history-"));
  const sessionId = "agy-direct-history-session";
  let liveSession = false;
  const prompt = "synthetic direct prompt";
  const nativeUserContent = (text: string, createdAt: string) => `<USER_REQUEST>\n${text}\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe current local time is: ${createdAt}.\n</ADDITIONAL_METADATA>`;
  const olderCreatedAt = new Date(Date.now() - 60_000).toISOString();
  const history: NativeHistoryItem[] = [
    ...decodeAntigravityRecord(sessionId, { type: "USER_INPUT", status: "DONE", source: "USER_EXPLICIT", step_index: 0,
      created_at: olderCreatedAt, content: nativeUserContent(prompt, olderCreatedAt) }),
    ...decodeAntigravityRecord(sessionId, { type: "PLANNER_RESPONSE", status: "DONE", source: "MODEL", step_index: 1,
      created_at: new Date(Date.parse(olderCreatedAt) + 1).toISOString(), content: "synthetic older assistant reply" }),
  ];
  let finish!: (result: TurnResult) => void;
  const completion = new Promise<TurnResult>(resolve => { finish = resolve; });
  const runtime: RuntimeAdapter = {
    provider: "antigravity",
    async runTurn(): Promise<TurnResult> { throw new Error("unexpected provider turn"); },
    async openSession() { liveSession = true; return "idle"; },
    async submitMessage(_agentId, text, _onToolCall, clientMessageId) {
      const createdAt = new Date().toISOString();
      history.push(
        ...decodeAntigravityRecord(sessionId, { type: "USER_INPUT", status: "DONE", source: "USER_EXPLICIT", step_index: 2, created_at: createdAt,
          content: nativeUserContent(text, createdAt) }),
        ...decodeAntigravityRecord(sessionId, { type: "PLANNER_RESPONSE", status: "DONE", source: "MODEL", step_index: 3,
          created_at: new Date(Date.parse(createdAt) + 1).toISOString(), content: "synthetic assistant reply" }),
      );
      return { clientMessageId: clientMessageId!, nativeSessionId: sessionId, completion };
    },
    async readHistoryPage() { return { items: history, nextCursor: null }; },
    async stop() { liveSession = false; },
    hasLiveSession() { return liveSession; },
    async close() {},
  };
  const runner = new NemoRunner({ dataDirectory: root, runtimes: { antigravity: runtime }, prepareRuntimeConfig: async () => ({
    mcpConfigPath: "mcp", hookConfigPath: "hooks", mcpServerPath: "server", guardHookPath: "guard", ipcEndpoint: "endpoint", agentToken: "token",
    privateConfigRoot: "private", guardEvidencePath: "evidence", codexGuardStatePath: "state",
  }) });
  try {
    await runner.start();
    const agent = runner.store.createAgent({ id: "agy-direct-agent", name: "Antigravity direct", provider: "antigravity", role: "master", teamId: null,
      workspace: root, providerConversationId: sessionId, permissionProfile: "command" });
    const accepted = await runner.talkToAgent(agent.id, prompt);
    finish({ turnId: "agy-direct-turn", conversationId: sessionId, text: "synthetic assistant reply", usage: null,
      plan: { available: false, reason: "not reported", status: null, utilizationPercent: null, updatedAt: null, windows: [] },
      guardEvidence: { evaluations: 0, denials: 0, failures: 0 }, exitCode: 0 });
    await waitUntil(() => runner.store.getAgent(agent.id)?.status === "idle");

    const reloaded = await runner.conversationHistoryPage(agent.id);
    assert.deepEqual(reloaded.items.map(item => item.kind === "entry" ? { role: item.entry.role, text: item.entry.text } : null), [
      { role: "user", text: prompt }, { role: "assistant", text: "synthetic older assistant reply" },
      { role: "user", text: prompt }, { role: "assistant", text: "synthetic assistant reply" },
    ]);
    assert.equal(reloaded.items.filter(item => item.kind === "entry" && item.entry.role === "user" && item.entry.text === prompt).length, 2);
    const olderNative = reloaded.items.find(item => item.kind === "entry" && item.entry.nativeId === `antigravity:user:${sessionId}:0`);
    const currentNative = reloaded.items.find(item => item.kind === "entry" && item.entry.nativeId === `antigravity:user:${sessionId}:2`);
    assert.equal(olderNative?.kind, "entry");
    assert.equal(currentNative?.kind, "entry");
    assert.notEqual(olderNative?.entry.nativeClientMessageId, accepted.nativeClientMessageId);
    assert.equal(currentNative?.entry.nativeClientMessageId, accepted.nativeClientMessageId);
    assert.equal(reloaded.items.filter(item => item.kind === "entry" && item.entry.role === "assistant" && item.entry.text === "synthetic assistant reply").length, 1);
    assert.equal(reloaded.items.filter(item => item.kind === "entry" && item.entry.role === "assistant" && item.entry.text === "synthetic older assistant reply").length, 1);
  } finally { await runner.close(); await rm(root, { recursive: true, force: true }); }
});

test("Antigravity startup and direct USER_INPUT framing reloads once in chronological order", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "nemo-antigravity-startup-history-"));
  const sessionId = "agy-startup-history-session";
  const history: NativeHistoryItem[] = [];
  let liveSession = false;
  let submissions = 0;
  const runtime: RuntimeAdapter = {
    provider: "antigravity",
    async runTurn(): Promise<TurnResult> { throw new Error("unexpected provider turn"); },
    async openSession() { liveSession = true; return "idle"; },
    async submitMessage(_agentId, text, _onToolCall, clientMessageId) {
      const createdAt = new Date(Date.now() + submissions).toISOString();
      const step = submissions * 2;
      const userContent = `<USER_REQUEST>\n${text}\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe current local time is: ${createdAt}.\n</ADDITIONAL_METADATA>`
        + (submissions === 0 ? "\n<USER_SETTINGS_CHANGE>\nA model selection changed.\n</USER_SETTINGS_CHANGE>" : "");
      history.push(
        ...decodeAntigravityRecord(sessionId, { type: "USER_INPUT", status: "DONE", source: "USER_EXPLICIT", step_index: step,
          created_at: createdAt, content: userContent }),
        ...decodeAntigravityRecord(sessionId, { type: "PLANNER_RESPONSE", status: "DONE", source: "MODEL", step_index: step + 1,
          created_at: new Date(Date.parse(createdAt) + 1).toISOString(), content: submissions === 0 ? "READY" : "AGY-NEMO-OK" }),
      );
      submissions++;
      return { clientMessageId: clientMessageId!, nativeSessionId: sessionId, completion: Promise.resolve({
        turnId: `agy-turn-${submissions}`, conversationId: sessionId, text: submissions === 1 ? "READY" : "AGY-NEMO-OK", usage: null,
        plan: { available: false, reason: "not reported", status: null, utilizationPercent: null, updatedAt: null, windows: [] },
        guardEvidence: { evaluations: 0, denials: 0, failures: 0 }, exitCode: 0,
      }) };
    },
    async readHistoryPage() { return { items: history, nextCursor: null }; },
    async stop() { liveSession = false; },
    hasLiveSession() { return liveSession; },
    async close() {},
  };
  const runner = new NemoRunner({ dataDirectory: root, runtimes: { antigravity: runtime }, prepareRuntimeConfig: async () => ({
    mcpConfigPath: "mcp", hookConfigPath: "hooks", mcpServerPath: "server", guardHookPath: "guard", ipcEndpoint: "endpoint", agentToken: "token",
    privateConfigRoot: "private", guardEvidencePath: "evidence", codexGuardStatePath: "state",
  }) });
  try {
    await runner.start();
    const agent = await runner.startMaster("antigravity", root, "Reply with AGY-NEMO-OK only.");
    await waitUntil(() => submissions === 2 && runner.store.getAgent(agent.id)?.status === "idle");

    const reloaded = await runner.conversationHistoryPage(agent.id);
    assert.deepEqual(reloaded.items.map(item => item.kind === "entry" ? `${item.entry.role}: ${item.entry.text}` : "delivery"), [
      "user: Reply with AGY-NEMO-OK only.",
      "assistant: AGY-NEMO-OK",
    ]);
    assert.equal(reloaded.items.filter(item => item.kind === "entry" && item.entry.role === "user").length, 1);
  } finally { await runner.close(); await rm(root, { recursive: true, force: true }); }
});

test("conversation history pages preserve session order across overlapping timestamps and continuations", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "nemo-native-session-history-"));
  const transcripts = new Map<string, NativeHistoryItem[]>([
    ["session-old", [{ index: 1, time: 9000 }, { index: 2, time: 500 }, { index: 3, time: 100 }].map(({ index, time }) => ({ id: `old-${index}`, sessionId: "session-old",
      role: "assistant" as const, kind: "message" as const, text: `old-${index}`, createdAtMs: time, toolCall: null }))],
    ["session-new", [{ index: 3, time: 50 }, { index: 4, time: 20 }].map(({ index, time }) => ({ id: `new-${index}`, sessionId: "session-new", role: "assistant" as const, kind: "message" as const,
      text: `new-${index}`, createdAtMs: time, toolCall: null }))],
  ]);
  let pageReads = 0;
  const runtime: RuntimeAdapter = {
    provider: "claude",
    async runTurn(): Promise<TurnResult> { throw new Error("unexpected provider turn"); },
    async readHistoryPage(sessionId, _workspace, cursor = null, pageSize = 100) {
      pageReads++;
      const history = transcripts.get(sessionId) ?? [];
      const end = cursor === null ? history.length : Number(cursor);
      const start = Math.max(0, end - pageSize);
      return { items: history.slice(start, end), nextCursor: start > 0 ? String(start) : null };
    },
    async stop() {}, hasLiveSession() { return false; }, async close() {},
  };
  const runner = new NemoRunner({ dataDirectory: root, runtimes: { claude: runtime } });
  try {
    const agent = runner.store.createAgent({ id: "history-agent", name: "History agent", provider: "claude", role: "master", teamId: null,
      workspace: root, providerConversationId: "session-old", permissionProfile: "command" });
    runner.store.updateAgent(agent.id, { providerConversationId: "session-new" });

    const newest = await runner.conversationHistoryPage(agent.id, null, 2);
    assert.equal(newest.items.length, 2);
    assert.ok(newest.nextCursor);
    const pages = [newest];
    let nextCursor: string | null = newest.nextCursor;
    while (nextCursor) {
      const before = pageReads;
      const page = await runner.conversationHistoryPage(agent.id, nextCursor, 2);
      assert.ok(pageReads - before <= 4, "each continuation shares the four-read budget across sessions");
      pages.push(page);
      nextCursor = page.nextCursor;
      assert.ok(pages.length <= 5, `ordered source traversal advances across every session page: ${JSON.stringify(nextCursor ? JSON.parse(Buffer.from(nextCursor, "base64url").toString("utf8")) : null)}`);
    }
    const combined = chronologicalConversationTimeline(pages);
    assert.deepEqual(combined.map(item => item.kind === "entry" ? item.entry.text : item.message.text),
      ["old-1", "old-2", "old-3", "new-3", "new-4"]);
    assert.deepEqual(newest.items.map(item => item.kind === "entry" ? item.entry.nativeId : item.message.nativeId),
      combined.slice(-newest.items.length).map(item => item.kind === "entry" ? item.entry.nativeId : item.message.nativeId));
    assert.deepEqual(combined.map(item => item.kind === "entry" ? item.entry.createdAt : item.message.createdAt),
      ["1970-01-01T00:00:09.000Z", "1970-01-01T00:00:00.500Z", "1970-01-01T00:00:00.100Z", "1970-01-01T00:00:00.050Z", "1970-01-01T00:00:00.020Z"]);
    assert.equal(new Set(combined.map(item => item.kind === "entry" ? item.entry.nativeId : item.message.nativeId)).size, 5);
  } finally { await runner.close(); await rm(root, { recursive: true, force: true }); }
});

test("cold multi-session history reads share the per-request provider page budget", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "nemo-many-native-sessions-"));
  const histories = new Map<string, NativeHistoryItem[]>();
  let pageReads = 0;
  const runtime: RuntimeAdapter = {
    provider: "claude",
    async runTurn(): Promise<TurnResult> { throw new Error("unexpected provider turn"); },
    async readHistoryPage(sessionId, _workspace, cursor = null, pageSize = 100) {
      pageReads++;
      const history = histories.get(sessionId) ?? [];
      const end = cursor === null ? history.length : Number(cursor);
      const start = Math.max(0, end - pageSize);
      return { items: history.slice(start, end), nextCursor: start > 0 ? String(start) : null };
    },
    async stop() {}, hasLiveSession() { return false; }, async close() {},
  };
  const runner = new NemoRunner({ dataDirectory: root, runtimes: { claude: runtime } });
  try {
    await runner.start();
    const agent = runner.store.createAgent({ id: "history-agent", name: "History agent", provider: "claude", role: "master", teamId: null,
      workspace: root, providerConversationId: null, permissionProfile: "command" });
    for (let index = 0; index < 12; index++) {
      const sessionId = `history-session-${index}`;
      histories.set(sessionId, [{ id: `item-${index}`, sessionId, role: "assistant", kind: "message", text: `session-${index}`,
        createdAtMs: index + 1, toolCall: null }]);
      runner.store.updateAgent(agent.id, { providerConversationId: sessionId });
    }
    const team = runner.store.createTeam("history-team", "History team");
    const recipientSession = "history-recipient-session";
    const recipient = runner.store.createAgent({ id: "history-recipient", name: "History recipient", provider: "claude", role: "lead",
      teamId: team.id, workspace: root, providerConversationId: recipientSession, permissionProfile: "command" });
    runner.store.setTeamLead(team.id, recipient.id);
    const deliveryIds = Array.from({ length: 8 }, (_, index) => `history-delivery-${index}`);
    histories.set(recipientSession, deliveryIds.map((id, index) => ({ id: `native-${id}`, sessionId: recipientSession, role: "user" as const,
      kind: "message" as const, text: `Message from History agent: delivery-${index}`, createdAtMs: 100 + index, toolCall: null,
      delivery: { id, senderId: agent.id, recipientId: recipient.id }, clientMessageId: id })));
    for (const [index, id] of deliveryIds.entries()) runner.store.recordNativeMessageLocator({ messageId: id, senderId: agent.id,
      recipientId: recipient.id, sessionId: recipientSession, createdAt: new Date(100 + index).toISOString() });
    let cursor: string | null = null;
    const pages = [];
    let calls = 0;
    const delivered = new Set<string>();
    const continuations = new Set<string>();
    do {
      const before = pageReads;
      const page = await runner.conversationHistoryPage(agent.id, cursor, 100);
      assert.ok(pageReads - before <= 4, "session and outgoing-locator reads share one request budget");
      for (const item of page.items) if (item.kind === "message" && item.message.nativeId) delivered.add(item.message.nativeId);
      pages.push(page);
      cursor = page.nextCursor;
      calls++;
      assert.ok(calls <= 16, "continuations traverse the remaining sessions and outgoing locators");
      if (cursor) {
        assert.ok(!continuations.has(cursor), "each continuation advances session or outgoing progress");
        continuations.add(cursor);
      }
    } while (cursor);
    const combined = chronologicalConversationTimeline(pages);
    assert.deepEqual(combined.filter(item => item.kind === "entry").map(item => item.entry.text),
      Array.from({ length: 12 }, (_, index) => `session-${index}`));
    assert.equal(delivered.size, deliveryIds.length, "older outgoing deliveries remain reachable after cold restart");
    assert.equal(combined.filter(item => item.kind === "message").length, deliveryIds.length);
    assert.equal(calls, 5, "outgoing locators are resolved before ordered session traversal");
    assert.equal(pageReads, 20, "each request reads at most four provider pages across delivery lookup and session history");
  } finally { await runner.close(); await rm(root, { recursive: true, force: true }); }
});

test("overlapping session timestamps keep session order and delivery sequence across bounded pages", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "nemo-skewed-native-sources-"));
  const latestSession = "latest-session";
  const olderSession = "older-session";
  const recipientSession = "recipient-session";
  const histories = new Map<string, NativeHistoryItem[]>([
    [latestSession, Array.from({ length: 10 }, (_, index) => ({ id: `recent-${index}`, sessionId: latestSession, role: "assistant" as const,
      kind: "message" as const, text: `recent-${index}`, createdAtMs: 100 - index, toolCall: null }))],
    [olderSession, [{ id: "old-only", sessionId: olderSession, role: "assistant", kind: "message", text: "much-older", createdAtMs: 50_000, toolCall: null }]],
    [recipientSession, ["delivery-a", "delivery-b"].map((id, index) => ({ id: `native-${id}`, sessionId: recipientSession, role: "user" as const,
      kind: "message" as const, text: `Message from master: ${id}`, createdAtMs: 1_000 - index, toolCall: null,
      delivery: { id, senderId: "master", recipientId: "lead" }, clientMessageId: id }))],
  ]);
  let pageReads = 0;
  const runtime: RuntimeAdapter = {
    provider: "claude",
    async runTurn(): Promise<TurnResult> { throw new Error("unexpected provider turn"); },
    async readHistoryPage(sessionId, _workspace, cursor = null, pageSize = 100) {
      pageReads++;
      const history = histories.get(sessionId) ?? [];
      const end = cursor === null ? history.length : Number(cursor);
      const start = Math.max(0, end - pageSize);
      return { items: history.slice(start, end), nextCursor: start > 0 ? String(start) : null };
    },
    async stop() {}, hasLiveSession() { return false; }, async close() {},
  };
  const runner = new NemoRunner({ dataDirectory: root, runtimes: { claude: runtime } });
  try {
    await runner.start();
    const master = runner.store.createAgent({ id: "master", name: "master", provider: "claude", role: "master", teamId: null, workspace: root, providerConversationId: null, permissionProfile: "command" });
    runner.store.updateAgent(master.id, { providerConversationId: olderSession });
    runner.store.updateAgent(master.id, { providerConversationId: latestSession });
    const team = runner.store.createTeam("team", "Team");
    const lead = runner.store.createAgent({ id: "lead", name: "lead", provider: "claude", role: "lead", teamId: team.id, workspace: root, providerConversationId: recipientSession, permissionProfile: "command" });
    runner.store.setTeamLead(team.id, lead.id);
    for (const [index, id] of ["delivery-a", "delivery-b"].entries()) runner.store.recordNativeMessageLocator({ messageId: id,
      senderId: master.id, recipientId: lead.id, sessionId: recipientSession, createdAt: new Date(20_000 - index).toISOString() });

    const pages = [];
    let cursor: string | null = null;
    let calls = 0;
    const ids = new Set<string>();
    do {
      const before = pageReads;
      const page = await runner.conversationHistoryPage(master.id, cursor, 4);
      assert.ok(pageReads - before <= 4, "outgoing lookups and native pages share the four-read request cap");
      for (const item of page.items) {
        const id = item.kind === "entry" ? item.entry.nativeId : item.message.nativeId;
        if (id) assert.ok(!ids.has(id), `no duplicate timeline item ${id}`);
        if (id) ids.add(id);
      }
      pages.push(page);
      cursor = page.nextCursor;
      calls++;
      assert.ok(calls <= 8, "the continuation advances across the session and delivery sources");
    } while (cursor);

    const all = chronologicalConversationTimeline(pages);
    assert.deepEqual(all.map(item => item.kind === "entry" ? item.entry.text : item.message.text),
      ["much-older", ...Array.from({ length: 10 }, (_, index) => `recent-${index}`), "delivery-a", "delivery-b"]);
    assert.equal(ids.size, 13, "all native records and both outgoing deliveries appear once");
    assert.equal(all.filter(item => item.kind === "message").map(item => item.kind === "message" ? item.message.nativeId : "" ).join(","),
      "delivery-a,delivery-b", "outgoing messages use persisted index order, not transcript timestamps");
  } finally { await runner.close(); await rm(root, { recursive: true, force: true }); }
});

test("deep marked delivery survives restart through bounded dashboard and IPC history pages", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "nemo-deep-native-delivery-"));
  const sessionId = "recipient-native-session";
  const deliveryIds = Array.from({ length: 12 }, (_, index) => `deep-delivery-${index + 1}`);
  const history: NativeHistoryItem[] = Array.from({ length: 2_205 }, (_, index) => ({ id: `native-${index}`, sessionId,
    role: "assistant" as const, kind: "message" as const, text: `history-${index}`, createdAtMs: index + 10, toolCall: null }));
  for (const [index, deliveryId] of deliveryIds.entries()) {
    const historyIndex = index === 0 ? 0 : history.length - 90 + index;
    history[historyIndex] = { id: `native-${deliveryId}`, sessionId, role: "user", kind: "message", text: `Message from master: retained deep message ${index + 1}`,
      createdAtMs: historyIndex + 10, toolCall: null, delivery: { id: deliveryId, senderId: "master", recipientId: "lead" }, clientMessageId: deliveryId };
  }
  let pageReads = 0;
  const runtime: RuntimeAdapter = {
    provider: "claude",
    async runTurn(): Promise<TurnResult> { throw new Error("unexpected provider turn"); },
    async readHistoryPage(_session, _workspace, cursor = null, pageSize = 100) {
      pageReads++;
      const end = cursor === null ? history.length : Number(cursor);
      const start = Math.max(0, end - pageSize);
      return { items: history.slice(start, end), nextCursor: start > 0 ? String(start) : null };
    },
    async stop() {}, hasLiveSession() { return false; }, async close() {},
  };
  const options = { dataDirectory: root, runtimes: { claude: runtime } };
  let runner = new NemoRunner(options);
  try {
    await runner.start();
    const master = makeAgent(runner.store, "master", "master", null, root);
    const team = runner.store.createTeam("team", "Team");
    const lead = runner.store.createAgent({ id: "lead", name: "lead", provider: "claude", role: "lead", teamId: team.id, workspace: root, providerConversationId: sessionId, permissionProfile: "command" });
    runner.store.setTeamLead(team.id, lead.id);
    for (const [index, deliveryId] of deliveryIds.entries()) {
      const historyIndex = index === 0 ? 0 : history.length - 90 + index;
      runner.store.recordNativeMessageLocator({ messageId: deliveryId, senderId: master.id, recipientId: lead.id, sessionId,
        createdAt: new Date(historyIndex + 10).toISOString() });
    }
    await runner.close();

    runner = new NemoRunner(options);
    await runner.start();
    let cursor: string | null = null;
    const found = new Map<string, MessageRecord>();
    const dashboardItems: MessageRecord[] = [];
    let requests = 0;
    while (requests++ < 10 && found.size < deliveryIds.length) {
      const before = pageReads;
      const page = await runner.conversationHistoryPage(master.id, cursor, 20);
      assert.ok(pageReads - before <= 4, "each dashboard request has a bounded native lookup read budget");
      for (const item of page.items) if (item.kind === "message" && item.message.nativeId) {
        found.set(item.message.nativeId, item.message);
        dashboardItems.push(item.message);
      }
      cursor = page.nextCursor;
      assert.ok(cursor || found.size === deliveryIds.length, "deep deliveries remain reachable through a continuation");
    }
    assert.equal(requests > 10, false, `bounded continuations eventually reach old deliveries (requests=${requests}, reads=${pageReads}, cursor=${String(cursor)})`);
    assert.equal(found.size, deliveryIds.length);
    assert.equal(dashboardItems.length, deliveryIds.length, "dashboard continuations display each durable delivery once");
    for (const [index, deliveryId] of deliveryIds.entries()) assert.equal(found.get(deliveryId)?.text, `retained deep message ${index + 1}`);
    const locatorDb = new Database(path.join(root, "nemo.sqlite"), { readonly: true });
    assert.equal((locatorDb.prepare("SELECT COUNT(*) AS count FROM native_message_index WHERE history_located = 1").get() as { count: number }).count,
      deliveryIds.length, "the native page cursor is persisted for every resolved delivery");
    locatorDb.close();

    await runner.close();
    runner = new NemoRunner(options);
    await runner.start();
    const token = (runner as unknown as { tokenFor(id: string): string }).tokenFor(master.id);
    let ipcCursor = 0;
    const ipcFound = new Map<string, MessageRecord>();
    const ipcItems: MessageRecord[] = [];
    while (ipcCursor >= 0) {
      const beforeIpc = pageReads;
      const ipcPage = await callLocalService(runner.endpoint, token, master.id, "list_messages", { cursor: ipcCursor }) as { messages: MessageRecord[]; nextCursor: number | null };
      assert.ok(pageReads - beforeIpc <= 4, "each IPC request has a bounded aggregate native lookup read budget");
      for (const message of ipcPage.messages) if (message.nativeId) {
        ipcFound.set(message.nativeId, message);
        ipcItems.push(message);
      }
      if (ipcPage.nextCursor === null) break;
      ipcCursor = ipcPage.nextCursor;
    }
    assert.equal(ipcFound.size, deliveryIds.length);
    assert.equal(ipcItems.length, deliveryIds.length, "IPC continuations return each durable delivery once");
    for (const deliveryId of deliveryIds) assert.equal(ipcFound.get(deliveryId)?.nativeId, deliveryId);
  } finally { await runner.close(); await rm(root, { recursive: true, force: true }); }
});

test("sender history resolves a Codex persisted client_id marker after restart", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "nemo-codex-marked-sender-history-"));
  const sessionId = "codex-recipient-session";
  const marker = { id: "codex-client-message", senderId: "codex-master", recipientId: "codex-lead" };
  const markedText = markNemoMessage("Please inspect the migration notes.", marker);
  const nativeItems = decodeCodexRecord(sessionId, { type: "event_msg", timestamp: "2026-12-02T09:00:00.000Z",
    payload: { type: "item_completed", item: { id: "different-provider-item-id", type: "UserMessage", client_id: marker.id,
      content: [{ type: "text", text: markedText }] } } });
  let pageReads = 0;
  const runtime: RuntimeAdapter = {
    provider: "codex",
    async runTurn(): Promise<TurnResult> { throw new Error("unexpected provider turn"); },
    async readHistoryPage(_session, _workspace, cursor = null, pageSize = 100) {
      pageReads++;
      const end = cursor === null ? nativeItems.length : Number(cursor);
      const start = Math.max(0, end - pageSize);
      return { items: nativeItems.slice(start, end), nextCursor: start > 0 ? String(start) : null };
    },
    async stop() {}, hasLiveSession() { return false; }, async close() {},
  };
  const options = { dataDirectory: root, runtimes: { codex: runtime } };
  let runner = new NemoRunner(options);
  try {
    await runner.start();
    const master = makeAgent(runner.store, marker.senderId, "master", null, root);
    const team = runner.store.createTeam("codex-team", "Codex team");
    const lead = runner.store.createAgent({ id: marker.recipientId, name: "Codex lead", provider: "codex", role: "lead", teamId: team.id,
      workspace: root, providerConversationId: sessionId, permissionProfile: "command" });
    runner.store.setTeamLead(team.id, lead.id);
    runner.store.recordNativeMessageLocator({ messageId: marker.id, senderId: master.id, recipientId: lead.id, sessionId,
      createdAt: "2026-12-02T09:00:00.000Z" });
    await runner.close();

    runner = new NemoRunner(options);
    await runner.start();
    const page = await runner.conversationHistoryPage(master.id, null, 20);
    assert.equal(page.items.length, 1);
    assert.equal(page.items[0]?.kind, "message");
    if (page.items[0]?.kind !== "message") throw new Error("expected a resolved outbound message");
    assert.equal(page.items[0].message.nativeId, marker.id);
    assert.equal(page.items[0].message.text, "Please inspect the migration notes.");
    assert.equal(page.nextCursor, null);
    assert.equal(pageReads, 1);
  } finally { await runner.close(); await rm(root, { recursive: true, force: true }); }
});

test("outgoing native messages page newest-first and interleave chronologically across page boundaries", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "nemo-outgoing-history-order-"));
  const sessionId = "ordered-recipient-session";
  const history: NativeHistoryItem[] = [];
  let pageReads = 0;
  const runtime: RuntimeAdapter = {
    provider: "claude",
    async runTurn(): Promise<TurnResult> { throw new Error("unexpected provider turn"); },
    async readHistoryPage(_session, _workspace, cursor = null, pageSize = 100) {
      pageReads++;
      const end = cursor === null ? history.length : Number(cursor);
      const start = Math.max(0, end - pageSize);
      return { items: history.slice(start, end), nextCursor: start > 0 ? String(start) : null };
    },
    async stop() {}, hasLiveSession() { return false; }, async close() {},
  };
  const runner = new NemoRunner({ dataDirectory: root, runtimes: { claude: runtime } });
  try {
    await runner.start();
    const master = makeAgent(runner.store, "master", "master", null, root);
    const team = runner.store.createTeam("team", "Team");
    const lead = runner.store.createAgent({ id: "lead", name: "lead", provider: "claude", role: "lead", teamId: team.id, workspace: root, providerConversationId: sessionId, permissionProfile: "command" });
    runner.store.setTeamLead(team.id, lead.id);
    for (let index = 1; index <= 6; index++) {
      const messageId = `ordered-${index}`;
      runner.store.recordNativeMessageLocator({ messageId, senderId: master.id, recipientId: lead.id, sessionId,
        createdAt: new Date(index * 1000).toISOString() });
      history.push({ id: `native-${index}`, sessionId, role: "user", kind: "message", text: `Message from master: message ${index}`,
        createdAtMs: index * 1000, toolCall: null, delivery: { id: messageId, senderId: master.id, recipientId: lead.id }, clientMessageId: messageId });
    }
    const newest = await runner.conversationHistoryPage(master.id, null, 2);
    assert.deepEqual(newest.items.map(item => item.kind === "message" ? item.message.text : item.entry.text), ["message 5", "message 6"]);
    assert.ok(newest.nextCursor);
    const older = await runner.conversationHistoryPage(master.id, newest.nextCursor, 2);
    assert.deepEqual(older.items.map(item => item.kind === "message" ? item.message.text : item.entry.text), ["message 3", "message 4"]);
    assert.ok(older.nextCursor);
    const oldest = await runner.conversationHistoryPage(master.id, older.nextCursor, 2);
    assert.deepEqual(oldest.items.map(item => item.kind === "message" ? item.message.text : item.entry.text), ["message 1", "message 2"]);
    assert.equal(oldest.nextCursor, null);
    const combined = chronologicalConversationTimeline([newest, older, oldest]);
    assert.deepEqual(combined.map(item => item.kind === "message" ? item.message.text : item.entry.text),
      ["message 1", "message 2", "message 3", "message 4", "message 5", "message 6"]);
    assert.equal(new Set(combined.map(item => item.kind === "message" ? item.message.nativeId : item.entry.nativeId)).size, 6);
    assert.ok(pageReads <= 6, "six locators resolve in bounded per-request groups");
  } finally { await runner.close(); await rm(root, { recursive: true, force: true }); }
});

test("failed native turns show sanitized conversation errors and fail only their running tools", async () => {
  for (const provider of ["claude", "codex"] as const) {
    const root = await mkdtemp(path.join(os.tmpdir(), `nemo-failed-turn-${provider}-`));
    type Submission = { text: string; onToolCall: ((tool: ToolCallUpdate) => void) | undefined; reject(error: Error): void };
    const submissions: Submission[] = [];
    const runtime: RuntimeAdapter = {
      provider,
      async runTurn(): Promise<TurnResult> { throw new Error("unexpected provider turn"); },
      async submitMessage(_agentId, text, onToolCall) {
        let reject!: (error: Error) => void;
        const completion = new Promise<TurnResult>((_resolve, rejectCompletion) => { reject = rejectCompletion; });
        submissions.push({ text, onToolCall, reject });
        return { clientMessageId: `native-${submissions.length}`, completion };
      },
      async stop() {}, hasLiveSession() { return true; }, async close() {},
      async readHistoryPage() { return { items: [], nextCursor: null }; },
    };
    const runner = new NemoRunner({ dataDirectory: root, runtimes: { [provider]: runtime },
      prepareRuntimeConfig: async () => ({ mcpConfigPath: "mcp", hookConfigPath: "hooks", mcpServerPath: "server", guardHookPath: "guard",
        ipcEndpoint: "endpoint", agentToken: "token", privateConfigRoot: "private", guardEvidencePath: "evidence", codexGuardStatePath: "state" }) });
    try {
      await runner.start();
      const agent = runner.store.createAgent({ id: `agent-${provider}`, name: `${provider} agent`, provider, role: "master", teamId: null, workspace: root, providerConversationId: "native-conversation", permissionProfile: "command" });
      const firstSend = runner.talkToAgent(agent.id, "first input");
      const secondSend = runner.talkToAgent(agent.id, "second input");
      await Promise.all([firstSend, secondSend]);
      assert.equal(submissions.length, 2);
      const getEntries = async () => (await runner.conversationHistoryPage(agent.id)).items
        .flatMap(item => item.kind === "entry" ? [item.entry] : []);

      submissions[0]!.onToolCall?.({ callId: "first-running", name: "Read", arguments: { path: "a" }, result: null, status: "running" });
      submissions[0]!.onToolCall?.({ callId: "first-complete", name: "Read", arguments: { path: "b" }, result: "done", status: "running" });
      submissions[0]!.onToolCall?.({ callId: "first-complete", name: "", arguments: null, result: "done", status: "done" });
      submissions[1]!.onToolCall?.({ callId: "second-running", name: "Write", arguments: { path: "c" }, result: null, status: "running" });

      const sharedFailure = new Error("Synthetic provider failure; token=do-not-show-this-value");
      submissions[0]!.reject(sharedFailure);
      await waitUntil(async () => (await getEntries()).some(entry => entry.status === "failed"));
      let entries = await getEntries();
      assert.equal(entries.filter(entry => entry.kind === "message" && entry.role === "assistant" && entry.status === "failed").length, 1,
        "one rejected submission creates one failed-turn entry");
      const firstFailure = entries.find(entry => entry.role === "assistant" && entry.status === "failed" && entry.kind === "message")!;
      assert.match(firstFailure.text, /Turn failed: Synthetic provider failure/);
      assert.equal([...firstFailure.text.matchAll(/Turn failed:/g)].length, 1);
      assert.match(firstFailure.text, /token=\[redacted\]/);
      assert.equal(firstFailure.text.includes("do-not-show-this-value"), false);
      assert.equal(runner.dashboardLastErrors[agent.id]?.includes("do-not-show-this-value") ?? false, false);
      assert.equal(runner.dashboardLastErrors[agent.id], undefined, "the same turn diagnostic is not repeated in inspector state");
      assert.equal(entries.find(entry => entry.toolCall?.callId === "first-running")?.toolCall?.status, "failed");
      assert.equal(entries.find(entry => entry.toolCall?.callId === "first-running")?.toolCall?.result, null,
        "the failed chip does not repeat the inline turn diagnostic");
      assert.equal(entries.find(entry => entry.toolCall?.callId === "first-complete")?.toolCall?.status, "done");
      assert.equal(entries.find(entry => entry.toolCall?.callId === "second-running")?.toolCall?.status, "running");
      assert.equal(runner.store.getAgent(agent.id)?.status, "working", "another active turn keeps the agent working");

      submissions[1]!.reject(sharedFailure);
      await waitUntil(async () => {
        const current = await getEntries();
        return current.filter(entry => entry.kind === "message" && entry.role === "assistant" && entry.status === "failed").length === 2
          && current.find(entry => entry.toolCall?.callId === "second-running")?.toolCall?.status === "failed";
      });
      entries = await getEntries();
      assert.equal(entries.find(entry => entry.toolCall?.callId === "second-running")?.toolCall?.status, "failed");
      assert.equal(runner.store.getAgent(agent.id)?.status, "idle");
    } finally {
      for (const submission of submissions) submission.reject(new Error("test cleanup"));
      await Promise.resolve();
      await runner.close();
      await rm(root, { recursive: true, force: true });
    }
  }
});

test("successful native turns store one usage row per provider turn without duplicating transcript, plan or result rows", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "nemo-result-persistence-"));
  const pending: Array<{ resolve(result: TurnResult): void }> = [];
  let live = false;
  const runtime: RuntimeAdapter = {
    provider: "claude",
    async runTurn(): Promise<TurnResult> { throw new Error("unexpected provider turn"); },
    async openSession() { live = true; return "idle"; },
    async submitMessage() {
      let resolve!: (result: TurnResult) => void;
      const completion = new Promise<TurnResult>(res => { resolve = res; });
      pending.push({ resolve });
      return { clientMessageId: `native-${pending.length}`, completion };
    },
    async stop() { live = false; }, hasLiveSession() { return live; }, async close() { live = false; },
  };
  const errors: string[] = [];
  const runner = new NemoRunner({ dataDirectory: root, runtimes: { claude: runtime },
    onError: (_agent, error) => errors.push(error.message),
    prepareRuntimeConfig: async () => ({ mcpConfigPath: "mcp", hookConfigPath: "hooks", mcpServerPath: "server", guardHookPath: "guard",
      ipcEndpoint: "endpoint", agentToken: "token", privateConfigRoot: "private", guardEvidencePath: "evidence", codexGuardStatePath: "state" }) });
  try {
    await runner.start();
    const agent = runner.store.createAgent({ id: "persistence-agent", name: "Persistence agent", provider: "claude", role: "master", teamId: null, workspace: root, providerConversationId: "persistence-thread", permissionProfile: "command" });
    await Promise.all([runner.talkToAgent(agent.id, "first input"), runner.talkToAgent(agent.id, "second input")]);
    const plan: TurnResult["plan"] = { available: false, reason: "test", status: null, utilizationPercent: null, updatedAt: null, windows: [] };
    pending[0]!.resolve({ turnId: "recording-failure", conversationId: "persistence-thread", text: "provider succeeded", usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 },
      plan, guardEvidence: { evaluations: 0, denials: 0, failures: 0 }, exitCode: 0 });
    await waitUntil(() => runner.dashboardUsage.claude?.input === 1);
    assert.deepEqual(errors, []);
    assert.equal(runner.store.getAgent(agent.id)?.status, "working", "the other accepted submission remains active");
    assert.deepEqual(nativeTranscriptWriteCounts(root, agent.id), { messages: 0, entries: 0, usage: 1, plans: 0, results: 0 });

    pending[1]!.resolve({ turnId: "recorded", conversationId: "persistence-thread", text: "second result", usage: { input: 2, output: 3, cacheRead: 4, cacheWrite: 5 },
      plan, guardEvidence: { evaluations: 0, denials: 0, failures: 0 }, exitCode: 0 });
    await waitUntil(() => runner.store.getAgent(agent.id)?.status === "idle" && runner.dashboardUsage.claude?.input === 3);
    assert.deepEqual(runner.dashboardUsage.claude, { input: 3, output: 4, cacheRead: 4, cacheWrite: 5 });
    assert.deepEqual(runner.dashboardPlans.claude, plan);
    assert.deepEqual(nativeTranscriptWriteCounts(root, agent.id), { messages: 0, entries: 0, usage: 2, plans: 0, results: 0 });
  } finally { await runner.close(); await rm(root, { recursive: true, force: true }); }
});

test("post-turn model cleanup failure does not reclassify a successful provider result", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "nemo-post-turn-cleanup-"));
  let live = false;
  const runtime: RuntimeAdapter = {
    provider: "claude",
    async runTurn(): Promise<TurnResult> { throw new Error("unexpected provider turn"); },
    async openSession() { live = true; return "idle"; },
    async submitMessage() {
      return { clientMessageId: "cleanup-message", completion: Promise.resolve({ turnId: "cleanup-turn", conversationId: "cleanup-thread", text: "provider succeeded", usage: null,
        plan: { available: false, reason: "test", status: null, utilizationPercent: null, updatedAt: null, windows: [] },
        guardEvidence: { evaluations: 0, denials: 0, failures: 0 }, exitCode: 0, reportedModel: "reported-model" }) };
    },
    async stop() { throw new Error("synthetic model cleanup failure"); }, hasLiveSession() { return live; }, async close() { live = false; },
  };
  const errors: string[] = [];
  const runner = new NemoRunner({ dataDirectory: root, runtimes: { claude: runtime }, onError: (_agent, error) => errors.push(error.message),
    prepareRuntimeConfig: async () => ({ mcpConfigPath: "mcp", hookConfigPath: "hooks", mcpServerPath: "server", guardHookPath: "guard",
      ipcEndpoint: "endpoint", agentToken: "token", privateConfigRoot: "private", guardEvidencePath: "evidence", codexGuardStatePath: "state" }) });
  try {
    await runner.start();
    const agent = runner.store.createAgent({ id: "cleanup-agent", name: "Cleanup agent", provider: "claude", role: "master", teamId: null, workspace: root, providerConversationId: "cleanup-thread", permissionProfile: "command" });
    await runner.talkToAgent(agent.id, "complete this turn");
    await waitUntil(() => runner.store.getAgent(agent.id)?.status === "idle" && errors.length === 1);
    assert.match(runner.dashboardLastErrors[agent.id] ?? "", /post-turn cleanup failed/);
    assert.equal(runner.store.getAgent(agent.id)?.status, "idle");
    assert.deepEqual(nativeTranscriptWriteCounts(root, agent.id), { messages: 0, entries: 0, usage: 0, plans: 0, results: 0 });
  } finally { await runner.close(); await rm(root, { recursive: true, force: true }); }
});

test("legacy pending and uncertain messages remain history and are not replayed on restart", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "nemo-legacy-message-history-"));
  let runner: NemoRunner | undefined;
  try {
    const workspace = path.join(root, "workspace");
    await mkdir(workspace);
    const seed = new AgentStore(path.join(root, "nemo.sqlite"));
    let masterId: string; let workerId: string;
    try {
      const master = makeAgent(seed, "master", "master", null, workspace);
      const worker = makeAgent(seed, "worker", "worker", null, workspace);
      masterId = master.id; workerId = worker.id;
      seed.updateAgent(worker.id, { status: "working", providerConversationId: "legacy-worker-session" });
    } finally { seed.close(); }
    const legacyDb = new Database(path.join(root, "nemo.sqlite"));
    try {
      legacyDb.exec("ALTER TABLE messages ADD COLUMN status TEXT NOT NULL DEFAULT 'pending'; ALTER TABLE messages ADD COLUMN delivered_at TEXT;");
      legacyDb.prepare("INSERT INTO messages (sender_id, recipient_id, text, status) VALUES (?, ?, ?, ?)").run(masterId!, workerId!, "legacy pending text", "pending");
      legacyDb.prepare("INSERT INTO messages (sender_id, recipient_id, text, status) VALUES (?, ?, ?, ?)").run(masterId!, workerId!, "legacy uncertain text", "uncertain");
    } finally { legacyDb.close(); }
    const calls: Array<{ provider: Provider; agentId: string; prompt: string }> = [];
    const codex = fakeRuntime("codex", calls);
    runner = new NemoRunner({ dataDirectory: root, runtimes: { claude: fakeRuntime("claude", calls), codex } });
    await runner.start();
    await waitUntil(() => runner!.store.getAgent(workerId)?.status === "idle");
    assert.equal(codex.hasLiveSession(workerId!), true, "Codex restoration opened the worker's native session");
    assert.equal(runner.dashboardLastErrors[workerId!], undefined, "workspace/session restoration completed without an error");
    assert.notEqual(runner.store.getAgent(workerId!)?.status, "finished");
    const inspectDb = new Database(path.join(root, "nemo.sqlite"), { readonly: true });
    try {
      assert.deepEqual((inspectDb.prepare("SELECT text, status FROM messages WHERE recipient_id = ? ORDER BY id").all(workerId!) as Array<{ text: string; status: string }>),
        [{ text: "legacy pending text", status: "pending" }, { text: "legacy uncertain text", status: "uncertain" }]);
      const columns = (inspectDb.prepare("PRAGMA table_info(messages)").all() as Array<{ name: string }>).map(column => column.name);
      assert.equal(columns.includes("status"), true);
      assert.equal(calls.some(call => call.prompt.includes("legacy pending text") || call.prompt.includes("legacy uncertain text")), false);
    } finally { inspectDb.close(); }
  } finally {
    try { await runner?.close(); } finally { await rm(root, { recursive: true, force: true }); }
  }
});

test("startup restores a persisted working seat from the provider session state", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "nemo-restore-provider-state-"));
  const seed = new AgentStore(path.join(root, "nemo.sqlite"));
  const agent = seed.createAgent({ id: "restored", name: "Restored", provider: "claude", role: "worker", teamId: null, workspace: root, providerConversationId: "claude-conversation", permissionProfile: "command" });
  seed.updateAgent(agent.id, { status: "working" });
  seed.close();

  let reportStatus!: (status: "idle" | "working") => void;
  let opened!: () => void;
  const sessionOpened = new Promise<void>(resolve => { opened = resolve; });
  const runtime: RuntimeAdapter = {
    provider: "claude",
    async runTurn(): Promise<TurnResult> { throw new Error("unexpected turn"); },
    async openSession(options, onStatus) {
      assert.equal(options.conversationId, "claude-conversation");
      reportStatus = onStatus!;
      opened();
      return "working";
    },
    async stop() {}, hasLiveSession() { return true; }, async close() {},
  };
  const runner = new NemoRunner({ dataDirectory: root, runtimes: { claude: runtime } });
  try {
    await runner.start();
    await sessionOpened;
    await waitUntil(() => runner.store.getAgent(agent.id)?.status === "working");
    assert.equal(runner.store.getAgent(agent.id)?.status, "working");
    reportStatus("idle");
    await waitUntil(() => runner.store.getAgent(agent.id)?.status === "idle");
    assert.notEqual(runner.store.getAgent(agent.id)?.status, "finished");
  } finally { await runner.close(); await rm(root, { recursive: true, force: true }); }
});

test("failed native restore projects a persisted working seat idle and keeps retry available", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "nemo-restore-rejected-"));
  const seed = new AgentStore(path.join(root, "nemo.sqlite"));
  const agent = seed.createAgent({ id: "restore-rejected", name: "Restore rejected", provider: "claude", role: "worker", teamId: null, workspace: root, providerConversationId: "claude-conversation", permissionProfile: "command" });
  seed.updateAgent(agent.id, { status: "working" });
  seed.close();

  let opens = 0;
  let live = false;
  const runtime: RuntimeAdapter = {
    provider: "claude",
    async runTurn(): Promise<TurnResult> { throw new Error("unexpected provider turn"); },
    async openSession() {
      opens++;
      if (opens === 1) throw new Error("native session unavailable");
      live = true;
      return "idle";
    },
    async submitMessage(_id, text) {
      return { clientMessageId: "retry-message", completion: Promise.resolve({ turnId: "retry-turn", conversationId: "claude-conversation", text: "accepted", usage: null,
        plan: { available: false, reason: "test", status: null, utilizationPercent: null, updatedAt: null, windows: [] },
        guardEvidence: { evaluations: 0, denials: 0, failures: 0 }, exitCode: 0 }) };
    },
    async stop() { live = false; }, hasLiveSession() { return live; }, async close() { live = false; },
  };
  const failures: string[] = [];
  const runner = new NemoRunner({ dataDirectory: root, runtimes: { claude: runtime }, onError: (_agent, error) => failures.push(error.message) });
  try {
    await runner.start();
    await waitUntil(() => runner.store.getAgent(agent.id)?.status === "idle" && failures.length === 1);
    assert.equal(runner.dashboardLastErrors[agent.id], "native session unavailable");
    assert.equal(opens, 1);

    await runner.talkToAgent(agent.id, "retry after restore failure");
    await waitUntil(() => runner.store.getAgent(agent.id)?.status === "idle");
    assert.equal(opens, 2, "the next send retries opening the provider session");
    assert.equal(runner.dashboardLastErrors[agent.id], undefined);
    assert.deepEqual(nativeTranscriptWriteCounts(root, agent.id), { messages: 0, entries: 0, usage: 0, plans: 0, results: 0 });
  } finally { await runner.close(); await rm(root, { recursive: true, force: true }); }
});

test("a null native restore state projects a persisted working seat idle", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "nemo-restore-null-"));
  const seed = new AgentStore(path.join(root, "nemo.sqlite"));
  const working = seed.createAgent({ id: "restore-null", name: "Restore null", provider: "claude", role: "worker", teamId: null, workspace: root, providerConversationId: "closed-conversation", permissionProfile: "command" });
  seed.updateAgent(working.id, { status: "working" });
  seed.close();

  let opens = 0;
  const runtime: RuntimeAdapter = {
    provider: "claude",
    async runTurn(): Promise<TurnResult> { throw new Error("unexpected provider turn"); },
    async openSession() {
      opens++;
      return null;
    },
    async submitMessage() { throw new Error("unexpected message"); },
    async stop() {}, hasLiveSession() { return false; }, async close() {},
  };
  const runner = new NemoRunner({ dataDirectory: root, runtimes: { claude: runtime } });
  try {
    await runner.start();
    await waitUntil(() => runner.store.getAgent(working.id)?.status === "idle");
    assert.equal(opens, 1);
    assert.equal(runner.dashboardLastErrors[working.id], undefined);
  } finally { await runner.close(); await rm(root, { recursive: true, force: true }); }
});

test("saved idle provider conversations are opened lazily", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "nemo-restore-lazy-idle-"));
  const seed = new AgentStore(path.join(root, "nemo.sqlite"));
  const agent = seed.createAgent({ id: "saved-idle", name: "Saved idle", provider: "claude", role: "worker", teamId: null, workspace: root, providerConversationId: "idle-conversation", permissionProfile: "command" });
  seed.close();
  let opens = 0;
  const runtime: RuntimeAdapter = {
    provider: "claude",
    async runTurn(): Promise<TurnResult> { throw new Error("unexpected provider turn"); },
    async openSession() { opens++; return "idle"; },
    async submitMessage() { throw new Error("unexpected message"); },
    async stop() {}, hasLiveSession() { return false; }, async close() {},
  };
  const runner = new NemoRunner({ dataDirectory: root, runtimes: { claude: runtime } });
  try {
    await runner.start();
    assert.equal(opens, 0, "an idle saved conversation does not start a provider process at boot");
    assert.equal(runner.store.getAgent(agent.id)?.status, "idle");
  } finally { await runner.close(); await rm(root, { recursive: true, force: true }); }
});

for (const preference of ["role model", "seat override"] as const) test(`${preference} changes apply after the active turn`, async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "nemo-role-model-restart-"));
  let live = false;
  let stopCount = 0;
  let releaseFirst!: () => void;
  const firstGate = new Promise<void>(resolve => { releaseFirst = resolve; });
  const models: Array<string | null | undefined> = [];
  let latestOptions: TurnOptions | null = null;
  const runtime: RuntimeAdapter = {
    provider: "codex",
    async openSession(options) { latestOptions = options; live = true; return "idle"; },
    async submitMessage(agentId, text) {
      const clientMessageId = `message-${models.length + 1}`;
      const completion = this.runTurn({ ...latestOptions!, agentId, prompt: text }).then(result => ({ ...result, clientMessageIds: [clientMessageId] }));
      return { clientMessageId, completion };
    },
    async runTurn(options, _onText, _onToolCall, onModel): Promise<TurnResult> {
      models.push(options.model);
      live = true;
      onModel?.(options.model ?? "codex-old");
      if (models.length === 1) await firstGate;
      return { turnId: `turn-${models.length}`, conversationId: "thread-1", text: "ack", usage: null,
        plan: { available: false, reason: "offline test", status: null, utilizationPercent: null, updatedAt: null, windows: [] },
        guardEvidence: { evaluations: 0, denials: 0, failures: 0 }, exitCode: 0, reportedModel: options.model ?? null };
    },
    async stop() { stopCount++; live = false; },
    hasLiveSession() { return live; },
    async close() { live = false; },
  };
  const runner = new NemoRunner({ dataDirectory: root, runtimes: { codex: runtime },
    prepareRuntimeConfig: async () => ({ mcpConfigPath: "mcp", hookConfigPath: "hook", mcpServerPath: "server", guardHookPath: "guard",
      ipcEndpoint: "endpoint", agentToken: "token", privateConfigRoot: "private", guardEvidencePath: "evidence", codexGuardStatePath: "state" }) });
  try {
    await runner.start();
    runner.store.updateBuiltinRole({ key: "default-worker", claudeModel: "claude-old", codexModel: "codex-old", instructions: "" });
    const agent = runner.store.createAgent({ id: "role-worker", name: "Role worker", provider: "codex", role: "worker", teamId: null, workspace: root, providerConversationId: "thread-1", permissionProfile: "command", assignedRole: "default-worker",
      model: "codex-old", modelOverride: false, reportedModel: "codex-old" });
    const currentTurn = runner.runAgent(agent, "finish this turn");
    await waitUntil(() => models.length === 1);
    if (preference === "seat override") await runner.updateAgentPreferences(agent.id, { model: "codex-new" });
    else runner.store.updateBuiltinRole({ key: "default-worker", claudeModel: "claude-new", codexModel: "codex-new", instructions: "" });
    assert.equal(stopCount, 0, "a role save must not stop a provider during its active turn");
    releaseFirst();
    await currentTurn;
    assert.equal(stopCount, 1, "the old provider process is stopped only after its turn ends");

    await runner.runAgent(runner.store.getAgent(agent.id)!, "start with new role model");
    assert.deepEqual(models, ["codex-old", "codex-new"]);
  } finally {
    releaseFirst();
    await runner.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("read-only agents can message and report but cannot manage agents", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "nemo-readonly-"));
  const store = new AgentStore(path.join(root, "nemo.sqlite"));
  const master = store.createAgent({ id: "master", name: "master", provider: "claude", role: "master", teamId: null, workspace: root, providerConversationId: null, permissionProfile: "read-only" });
  const team = store.createTeam("team", "Team");
  const lead = makeAgent(store, "lead", "lead", team.id, root);
  store.setTeamLead(team.id, lead.id);
  const service = new LocalIpcServer(store);
  try {
    await service.start();
    const token = service.registerAgent(master.id);
    await assert.rejects(callLocalService(service.endpoint, token, master.id, "create_team", { name: "blocked" }), /read-only/);
    await assert.rejects(callLocalService(service.endpoint, token, master.id, "spawn_agent", {
      name: "blocked", provider: "codex", role: "lead", teamId: team.id, workspace: root,
    }), /read-only/);
    service.onSendMessage = async (senderId, recipientId, text) => ({ id: 1, senderId, recipientId, text, createdAt: new Date(0).toISOString() });
    const message = await callLocalService(service.endpoint, token, master.id, "send_message", { recipientId: lead.id, text: "allowed" }) as Record<string, unknown>;
    assert.equal("status" in message, false);
    assert.deepEqual(await callLocalService(service.endpoint, token, master.id, "report_result", { result: "done" }), { recorded: true });
  } finally { await service.close(); store.close(); await rm(root, { recursive: true, force: true }); }
});

test("persistent runner completes a master, lead and cross-provider worker result chain", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "nemo-runner-"));
  const calls: Array<{ provider: Provider; agentId: string; prompt: string }> = [];
  const roles = new Map<string, "master" | "lead" | "worker">();
  let claudeWorkerId = ""; let codexWorkerId = "";
  const handler = async (provider: Provider, options: TurnOptions): Promise<void> => {
    const role = roles.get(options.agentId);
    if (role === "lead" && !options.prompt.includes("Result:")) {
      await callLocalService(options.ipcEndpoint, options.agentToken, options.agentId, "send_message", { recipientId: claudeWorkerId, text: "claude task", expectsResult: true });
      await callLocalService(options.ipcEndpoint, options.agentToken, options.agentId, "send_message", { recipientId: codexWorkerId, text: "codex task", expectsResult: true });
    } else if (role === "worker" && options.prompt.includes("assigned task turn is complete")) {
      await callLocalService(options.ipcEndpoint, options.agentToken, options.agentId, "report_result", { result: `${provider} completed` });
    } else if (role === "lead" && options.prompt.includes("Result:")) {
      await callLocalService(options.ipcEndpoint, options.agentToken, options.agentId, "report_result", { result: "both workers completed" });
    }
  };
  const runner = new NemoRunner({ dataDirectory: root,
    runtimes: { claude: fakeRuntime("claude", calls, handler), codex: fakeRuntime("codex", calls, handler) },
  });
  try {
    await runner.start();
    const master = runner.store.createAgent({ id: "master", name: "master", provider: "claude", role: "master", teamId: null, workspace: root, providerConversationId: null, permissionProfile: "command" });
    roles.set(master.id, "master");
    const team = runner.store.createTeam("team", "Team");
    const lead = runner.store.createAgent({ id: "lead", name: "lead", provider: "claude", role: "lead", teamId: team.id, workspace: root, providerConversationId: null, permissionProfile: "command" });
    roles.set(lead.id, "lead");
    runner.store.setTeamLead(team.id, lead.id);
    const claudeWorker = runner.store.createAgent({ id: "claude-worker", name: "claude-worker", provider: "claude", role: "worker", teamId: team.id, workspace: root, providerConversationId: null, permissionProfile: "command" });
    const codexWorker = runner.store.createAgent({ id: "codex-worker", name: "codex-worker", provider: "codex", role: "worker", teamId: team.id, workspace: root, providerConversationId: null, permissionProfile: "command" });
    roles.set(claudeWorker.id, "worker"); roles.set(codexWorker.id, "worker");
    claudeWorkerId = claudeWorker.id; codexWorkerId = codexWorker.id;
    await runner.runAgent(runner.store.getAgent(lead.id)!, "Delegate both tasks.");
    const messagesFor = async (agentId: string) => (await runner.conversationHistoryPage(agentId)).items
      .flatMap(item => item.kind === "message" ? [item.message.text] : []);
    await waitUntil(async () => {
      const masterMessages = await messagesFor(master.id);
      const leadMessages = await messagesFor(lead.id);
      return masterMessages.some(text => text.includes("Result: both workers completed"))
        && leadMessages.filter(text => text.startsWith("Message from claude-worker:") || text.startsWith("Message from codex-worker:")).length === 2;
    });
    assert.deepEqual(new Set(calls.map(call => call.provider)), new Set(["claude", "codex"]));
    assert.ok(calls.some(call => call.agentId === claudeWorker.id && call.prompt.includes("claude task")));
    assert.ok(calls.some(call => call.agentId === codexWorker.id && call.prompt.includes("codex task")));
    assert.equal(calls.filter(call => call.prompt.includes("assigned task turn is complete")).length, 2, "each explicit task arm nudges once after its relevant worker turn idles");
    assert.equal((await messagesFor(lead.id)).filter(text => text.startsWith("Message from claude-worker:") || text.startsWith("Message from codex-worker:")).length, 2);
  } finally {
    await runner.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("runner attempts IPC and store cleanup after a provider close rejects", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "nemo-runner-close-"));
  let claudeClosed = false; let codexClosed = false;
  let started!: () => void; let releaseTurn!: () => void;
  const turnStarted = new Promise<void>(resolve => { started = resolve; });
  const turnGate = new Promise<void>(resolve => { releaseTurn = resolve; });
  const claude = fakeRuntime("claude", [], async () => { started(); await turnGate; });
  const codex = fakeRuntime("codex", []);
  claude.close = async () => { claudeClosed = true; throw new Error("claude close failed"); };
  codex.close = async () => { codexClosed = true; };
  const runner = new NemoRunner({ dataDirectory: root, runtimes: { claude, codex } });
  try {
    await runner.start();
    const master = runner.store.createAgent({ id: "master", name: "master", provider: "claude", role: "master", teamId: null, workspace: root, providerConversationId: null, permissionProfile: "command" });
    const team = runner.store.createTeam("team", "Team");
    const lead = runner.store.createAgent({ id: "lead", name: "lead", provider: "claude", role: "lead", teamId: team.id, workspace: root, providerConversationId: null, permissionProfile: "command" });
    runner.store.setTeamLead(team.id, lead.id);
    runner.talkToAgent(lead.id, "start turn");
    await turnStarted;
    let closeSettled = false;
    const closing = runner.close().finally(() => { closeSettled = true; });
    await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(closeSettled, false, "runner close must wait for the active agent drain");
    releaseTurn();
    await assert.rejects(closing, /cleanup errors/);
    assert.equal(claudeClosed, true);
    assert.equal(codexClosed, true);
    assert.throws(() => runner.store.listAgents());
    assert.throws(() => runner.endpoint, /not started/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

function makeAgent(store: AgentStore, id: string, role: "master" | "lead" | "worker", teamId: string | null, workspace: string) {
  return store.createAgent({ id, name: id, provider: "codex", role, teamId, workspace,
    providerConversationId: null, permissionProfile: "command" });
}

function nativeTranscriptWriteCounts(dataDirectory: string, agentId: string) {
  const db = new Database(path.join(dataDirectory, "nemo.sqlite"), { readonly: true });
  try {
    const count = (sql: string, ...args: string[]) => (db.prepare(sql).get(...args) as { count: number }).count;
    return {
      messages: count("SELECT COUNT(*) AS count FROM messages WHERE sender_id = ? OR recipient_id = ?", agentId, agentId),
      entries: count("SELECT COUNT(*) AS count FROM conversation_entries WHERE agent_id = ?", agentId),
      usage: count("SELECT COUNT(*) AS count FROM usage WHERE agent_id = ?", agentId),
      plans: count("SELECT COUNT(*) AS count FROM provider_plans"),
      results: count("SELECT COUNT(*) AS count FROM results WHERE agent_id = ?", agentId),
    };
  } finally { db.close(); }
}

function fakeRuntime(provider: Provider, calls: Array<{ provider: Provider; agentId: string; prompt: string }>, handler?: (provider: Provider, options: TurnOptions) => Promise<void>): RuntimeAdapter {
  const sessions = new Map<string, TurnOptions>();
  const histories = new Map<string, NativeHistoryItem[]>();
  let turnNumber = 0;
  return {
    provider,
    async runTurn(options: TurnOptions): Promise<TurnResult> {
      calls.push({ provider, agentId: options.agentId, prompt: options.prompt });
      await handler?.(provider, options);
      const conversationId = options.conversationId ?? `conversation-${options.agentId}`;
      sessions.set(options.agentId, { ...options, conversationId });
      return { turnId: `turn-${++turnNumber}`, conversationId, text: "ack", usage: null,
        plan: { available: false, reason: "offline test", status: null, utilizationPercent: null, updatedAt: null, windows: [] },
        guardEvidence: { evaluations: 0, denials: 0, failures: 0 }, exitCode: 0 };
    },
    async openSession(options, onStatus) {
      const conversationId = options.conversationId ?? `conversation-${options.agentId}`;
      sessions.set(options.agentId, { ...options, conversationId }); onStatus?.("idle"); return "idle";
    },
    async submitMessage(agentId, text, _onToolCall, suppliedClientMessageId) {
      const options = sessions.get(agentId);
      if (!options) throw new Error("no fake native session");
      const clientMessageId = suppliedClientMessageId ?? `fake-${calls.length + 1}`;
      const completion = this.runTurn({ ...options, prompt: text }).then(result => {
        const history = histories.get(result.conversationId) ?? [];
        const delivered = parseNemoInboundMessage(text, clientMessageId);
        history.push({ id: `${result.turnId}:user`, sessionId: result.conversationId, role: "user", kind: "message",
          text: delivered?.text ?? text, createdAtMs: Date.now(), toolCall: null, clientMessageId,
          ...(delivered ? { delivery: delivered.marker } : {}) });
        history.push({ id: `${result.turnId}:assistant`, sessionId: result.conversationId, role: "assistant", kind: "message",
          text: result.text, createdAtMs: Date.now() + 1, toolCall: null });
        histories.set(result.conversationId, history);
        return { ...result, clientMessageIds: [clientMessageId] };
      });
      return { clientMessageId, nativeSessionId: options.conversationId ?? `conversation-${agentId}`, completion };
    },
    async readHistoryPage(sessionId, _workspace, cursor = null, pageSize = 100) {
      const history = histories.get(sessionId) ?? [];
      const end = cursor === null ? history.length : Number(cursor);
      const start = Math.max(0, end - pageSize);
      return { items: history.slice(start, end), nextCursor: start > 0 ? String(start) : null };
    },
    async stop(agentId) { sessions.delete(agentId); },
    hasLiveSession(agentId) { return sessions.has(agentId); },
    async close() {},
  };
}

async function waitUntil(predicate: () => boolean | Promise<boolean>): Promise<void> {
  const deadline = Date.now() + 3000;
  while (!(await predicate())) {
    if (Date.now() >= deadline) throw new Error("Timed out waiting for the offline Nemo runner chain.");
    await new Promise(resolve => setTimeout(resolve, 5));
  }
}
