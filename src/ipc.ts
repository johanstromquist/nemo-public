import { resolveSpawnRole } from "./roles.js";
import { DeliveryOutcomeUnknownError, UNCERTAIN_DELIVERY_NOTE } from "./supervision/delivery-outcome.js";
import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { createConnection, createServer, type Server, type Socket } from "node:net";
import { chmod, mkdtemp, rm, unlink } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { AgentStore } from "./store.js";
import { MAX_SCHEDULED_PROMPTS_PER_CREATOR, MIN_SCHEDULE_INTERVAL_SECONDS } from "./supervision/scheduled-prompts.js";
import type { AgentRecord, ArtifactRecord, ConversationTimelinePage, MessageRecord, Provider } from "./types.js";

interface ServiceRequest { token: string; agentId: string; method: string; params?: Record<string, unknown>; }
interface ServiceResponse { id?: string; ok: boolean; result?: unknown; error?: string; }

/** Serves authenticated per-agent local requests over a private Unix socket or Windows named pipe. */
export class LocalIpcServer {
  onAgentSpawned?: (agent: ReturnType<AgentStore["createAgent"]>) => void;
  onSendMessage?: (senderId: string, recipientId: string, text: string, expectsResult?: boolean) => Promise<MessageRecord>;
  onListMessages?: (agentId: string, cursor: number) => Promise<{ messages: MessageRecord[]; nextCursor: number | null }>;
  onReadAgentHistory?: (agentId: string, cursor: string | null) => Promise<ConversationTimelinePage>;
  onArchiveHistory?: (callerId: string, agentId: string) => Promise<{ rotated: boolean; archivedBytes: number; retainedBytes: number }>;
  onResultReported?: (reporterId: string, assignerId: string) => void;
  onResurrectAgent?: (agentId: string) => ReturnType<AgentStore["createAgent"]>;
  onStopAgent?: (agentId: string) => Promise<void>;
  onRuntimeSwitch?: (agentId: string, to: Provider, dryRun: boolean) => Promise<Record<string, unknown>>;
  onPublishArtifact?: (agent: AgentRecord, fileName: string) => Promise<ArtifactRecord>;
  private endpointValue: string | null = null;
  private directoryValue: string | null = null;
  private readonly server: Server;
  private readonly agentTokens = new Map<string, string>();

  constructor(private readonly store: AgentStore) {
    if (process.platform === "win32") this.endpointValue = `\\\\.\\pipe\\nemo-${process.pid}-${randomBytes(8).toString("hex")}`;
    this.server = createServer(socket => this.handleSocket(socket));
  }

  get endpoint(): string {
    if (!this.endpointValue) throw new Error("Nemo local IPC has not started.");
    return this.endpointValue;
  }

  get privateDirectory(): string | null { return this.directoryValue; }

  async start(): Promise<void> {
    if (this.server.listening) return;
    if (process.platform !== "win32") {
      let directory = await mkdtemp(path.join(os.tmpdir(), "ni-"));
      if (path.join(directory, "s.sock").length >= 96) {
        await rm(directory, { recursive: true });
        directory = await mkdtemp(path.join("/tmp", "ni-"));
      }
      await chmod(directory, 0o700);
      this.directoryValue = directory;
      this.endpointValue = path.join(directory, "s.sock");
    }
    await new Promise<void>((resolve, reject) => {
      this.server.once("error", reject);
      this.server.listen(this.endpoint, () => { this.server.off("error", reject); resolve(); });
    });
  }

  registerAgent(agentId: string): string {
    if (!this.store.getAgent(agentId)) throw new Error("Cannot bind IPC identity to an unknown Nemo agent.");
    const token = randomBytes(32).toString("base64url");
    this.agentTokens.set(agentId, token);
    return token;
  }

  async close(): Promise<void> {
    if (this.server.listening) await new Promise<void>(resolve => this.server.close(() => resolve()));
    if (process.platform !== "win32" && this.endpointValue) await unlink(this.endpointValue).catch(() => {});
    if (this.directoryValue) await rm(this.directoryValue, { recursive: true });
    this.directoryValue = null;
    this.endpointValue = null;
    this.agentTokens.clear();
  }

  private handleSocket(socket: Socket): void {
    socket.setEncoding("utf8");
    socket.setTimeout(5000, () => socket.destroy());
    let buffer = "";
    socket.on("data", (chunk: string) => {
      buffer += chunk;
      if (buffer.length > 1024 * 1024) { socket.destroy(); return; }
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() ?? "";
      for (const line of lines) {
        if (!line.trim()) continue;
        void this.respond(socket, line);
      }
    });
  }

  private async respond(socket: Socket, line: string): Promise<void> {
    let request: ServiceRequest;
    try { request = JSON.parse(line) as ServiceRequest; } catch {
      socket.write(`${JSON.stringify({ ok: false, error: "Invalid local service request." } satisfies ServiceResponse)}\n`);
      return;
    }
    socket.setTimeout(requestTimeout(request.method), () => socket.destroy());
    const expected = this.agentTokens.get(request.agentId);
    if (!expected || !constantTimeEqual(expected, request.token)) {
      socket.write(`${JSON.stringify({ id: request.agentId, ok: false, error: "Local service authentication failed." } satisfies ServiceResponse)}\n`);
      return;
    }
    try {
      const result = await this.dispatch(request.agentId, request.method, request.params ?? {});
      socket.write(`${JSON.stringify({ id: request.agentId, ok: true, result } satisfies ServiceResponse)}\n`);
    } catch (error) {
      socket.write(`${JSON.stringify({ id: request.agentId, ok: false, error: error instanceof Error ? error.message : "Local service request failed." } satisfies ServiceResponse)}\n`);
    }
  }

  private async dispatch(agentId: string, method: string, params: Record<string, unknown>): Promise<unknown> {
    if (method === "list_agents") {
      return this.store.listVisibleAgents(agentId);
    }
    if (method === "report_result") {
      const result = params.result;
      if (typeof result !== "string" || result.trim().length === 0) throw new Error("Result text is required.");
      if (result.length > 1_000_000) throw new Error("Result exceeds the local service size limit.");
      const caller = this.requireAgent(agentId);
      if (caller.parentId) {
        await this.sendMessage(agentId, caller.parentId, `Result: ${result}`);
        this.onResultReported?.(agentId, caller.parentId);
      }
      return { recorded: true };
    }
    if (method === "publish_artefact") {
      this.requireCommandAccess(agentId);
      const caller = this.requireAgent(agentId);
      const fileName = requireString(params.path, "Artifact path");
      if (!this.onPublishArtifact) throw new Error("Artifact publishing is unavailable.");
      return await this.onPublishArtifact(caller, fileName);
    }
    if (method === "list_channels") return this.store.listTeamsWithMembers().filter(team => this.canSeeTeam(agentId, team.id));
    if (method === "create_team") {
      this.requireRole(agentId, "master");
      this.requireCommandAccess(agentId);
      const name = requireString(params.name, "Team name");
      const team = this.store.createTeam(randomUUID(), name);
      return team;
    }
    if (method === "set_team_lead") {
      this.requireRole(agentId, "master");
      this.requireCommandAccess(agentId);
      return this.store.setTeamLeadRole(requireString(params.teamId, "Team id"), requireString(params.agentId, "Agent id"));
    }
    if (method === "set_agent_team") {
      const master = this.requireRole(agentId, "master");
      this.requireCommandAccess(agentId);
      const targetId = requireString(params.agentId, "Agent id");
      const teamId = params.teamId === null ? null : requireString(params.teamId, "Team id");
      const target = this.requireAgent(targetId);
      if (target.id === master.id) throw new Error("The master cannot be moved between teams.");
      if (target.teamId && this.store.getTeam(target.teamId)?.leadId === target.id) throw new Error("Set another team lead before moving the current lead.");
      if (teamId && !this.store.getTeam(teamId)) throw new Error("Team was not found.");
      return this.store.setAgentTeam(targetId, teamId);
    }
    if (method === "spawn_agent") {
      const caller = this.requireAgent(agentId);
      this.requireCommandAccess(agentId);
      const role = requireRoleValue(params.role);
      const teamId = params.teamId === null ? null : requireString(params.teamId, "Team id");
      this.authorizeSpawn(caller, role, teamId);
      const selection = resolveSpawnRole(params.provider === undefined ? undefined : requireProvider(params.provider), { role }, this.store.listRoleDefinitions());
      const workspace = params.workspace === undefined ? this.store.getProjectRoot() ?? this.store.getMaster()?.workspace : requireString(params.workspace, "Workspace");
      if (!workspace) throw new Error("Workspace is required and no Nemo Control project root is saved.");
      const name = requireString(params.name, "Agent name");
      const id = randomUUID();
      const agent = this.store.createSpawnedAgent({ id, name, provider: selection.provider, model: selection.model, role, teamId, workspace,
        providerConversationId: null, permissionProfile: "command" });
      this.onAgentSpawned?.(agent);
      return agent;
    }
    if (method === "send_message") {
      const recipientId = requireString(params.recipientId, "Recipient id");
      this.authorizeMessage(agentId, recipientId);
      const recipient = this.requireAgent(recipientId);
      if (params.expectsResult !== undefined && typeof params.expectsResult !== "boolean") throw new Error("expectsResult must be a boolean.");
      const expectsResult = params.expectsResult === true;
      if (expectsResult) {
        const sender = this.requireAgent(agentId); const recipient = this.requireAgent(recipientId);
        if (sender.role !== "lead" || recipient.role !== "worker" || recipient.parentId !== sender.id) {
          throw new Error("Only a team lead can assign work that expects a result to its worker.");
        }
      }
      const text = requireString(params.text, "Message text");
      const clientKey = params.clientKey;
      if (clientKey !== undefined && (typeof clientKey !== "string" || !/^[A-Za-z0-9._:-]{1,128}$/.test(clientKey))) {
        throw new Error("clientKey must be 1-128 characters from A-Z, a-z, 0-9, '.', '_', ':' or '-'.");
      }
      if (clientKey === undefined) {
        if (recipient.status === "finished") throw new Error("Resurrect this agent before sending new work.");
        return await this.sendMessage(agentId, recipientId, text, expectsResult);
      }
      // Dedupe before any side effect: a retried send must not deliver again or arm a second result expectation.
      const reservation = this.store.reserveMessageKey(agentId, clientKey, recipientId, Date.now());
      if (reservation.state === "delivered") return { ...(reservation.result as Record<string, unknown> ?? {}), duplicate: true };
      if (reservation.state === "pending") return { duplicate: true, pending: true };
      if (reservation.state === "uncertain") return { duplicate: true, uncertain: true, note: UNCERTAIN_DELIVERY_NOTE };
      if (recipient.status === "finished") {
        this.store.releaseMessageKey(agentId, clientKey);
        throw new Error("Resurrect this agent before sending new work.");
      }
      try {
        const reply = await this.sendMessage(agentId, recipientId, text, expectsResult);
        this.store.completeMessageKey(agentId, clientKey, reply);
        return reply;
      } catch (error) {
        // Release only when the message definitely was not accepted; a failure after the provider may have accepted it keeps the key as uncertain.
        if (error instanceof DeliveryOutcomeUnknownError) this.store.markMessageKeyUncertain(agentId, clientKey); else this.store.releaseMessageKey(agentId, clientKey);
        throw error;
      }
    }
    if (method === "schedule_prompt") {
      const caller = this.requireAgent(agentId);
      this.requireCommandAccess(agentId);
      const hasDelay = params.delaySeconds !== undefined;
      const hasInterval = params.intervalSeconds !== undefined;
      if (hasDelay === hasInterval) throw new Error("Provide exactly one of delaySeconds or intervalSeconds.");
      const secondsValue = hasDelay ? params.delaySeconds : params.intervalSeconds;
      if (typeof secondsValue !== "number" || !Number.isSafeInteger(secondsValue) || secondsValue < 1 || secondsValue > 31_536_000) {
        throw new Error("Schedule seconds must be a positive integer no greater than one year.");
      }
      if (hasInterval && secondsValue < MIN_SCHEDULE_INTERVAL_SECONDS) {
        throw new Error(`intervalSeconds must be at least ${MIN_SCHEDULE_INTERVAL_SECONDS} seconds.`);
      }
      const prompt = requireString(params.prompt, "Prompt");
      if (prompt.length > 1_000_000) throw new Error("Prompt exceeds the local service size limit.");
      if (this.store.countEnabledScheduledPrompts(caller.id) >= MAX_SCHEDULED_PROMPTS_PER_CREATOR) {
        throw new Error(`An agent may have at most ${MAX_SCHEDULED_PROMPTS_PER_CREATOR} enabled scheduled prompts; cancel one first.`);
      }
      const targetId = params.targetAgentId === undefined ? caller.id : requireString(params.targetAgentId, "Target agent id");
      const target = this.requireAgent(targetId);
      if (target.status === "finished") throw new Error("Resurrect the target agent before scheduling a prompt.");
      if (target.id !== caller.id) this.authorizeMessage(caller.id, target.id);
      const now = Date.now();
      const intervalMs = hasInterval ? secondsValue * 1000 : null;
      return this.store.createScheduledPrompt({ id: randomUUID(), targetAgentId: target.id, createdByAgentId: caller.id, prompt,
        scheduleKind: hasInterval ? "interval" : "once", intervalMs, nextRunAt: now + secondsValue * 1000, createdAt: now });
    }
    if (method === "list_scheduled_prompts") {
      this.requireAgent(agentId);
      return this.store.listScheduledPrompts(agentId);
    }
    if (method === "cancel_scheduled_prompt") {
      this.requireCommandAccess(agentId);
      const id = requireString(params.id, "Scheduled prompt id");
      const prompt = this.store.cancelScheduledPrompt(agentId, id);
      if (!prompt) throw new Error("Scheduled prompt was not found or is not owned by this agent.");
      return prompt;
    }
    if (method === "list_messages") {
      const cursor = params.cursor === undefined ? 0 : params.cursor;
      if (!Number.isSafeInteger(cursor) || typeof cursor !== "number" || cursor < 0) throw new Error("Message cursor must be a non-negative integer.");
      if (!this.onListMessages) throw new Error("Native message history is unavailable.");
      return await this.onListMessages(agentId, cursor);
    }
    if (method === "read_agent_history") {
      const targetId = requireString(params.agentId, "Agent id");
      const cursor = params.cursor === undefined ? null : requireString(params.cursor, "History cursor");
      this.authorizeHistoryRead(agentId, targetId);
      if (!this.onReadAgentHistory) throw new Error("Agent transcript history is unavailable.");
      const page = await this.onReadAgentHistory(targetId, cursor);
      // A lead may lose supervision while a provider read is in flight.
      this.authorizeHistoryRead(agentId, targetId);
      return page;
    }
    if (method === "archive_history") {
      this.requireRole(agentId, "master");
      this.requireCommandAccess(agentId);
      const targetId = requireString(params.agentId, "Agent id");
      this.requireAgent(targetId);
      if (targetId === agentId) throw new Error("Nemo Control cannot archive its own active conversation.");
      if (!this.onArchiveHistory) throw new Error("Transcript archive rotation is unavailable.");
      return await this.onArchiveHistory(agentId, targetId);
    }
    if (method === "resurrect_agent") {
      const targetId = requireString(params.agentId, "Agent id");
      this.requireCommandAccess(agentId);
      this.authorizeControl(agentId, targetId);
      if (!this.onResurrectAgent) throw new Error("Resurrection requires the Nemo runner.");
      return this.onResurrectAgent(targetId);
    }
    if (method === "stop_agent") {
      const targetId = requireString(params.agentId, "Agent id");
      this.requireCommandAccess(agentId);
      this.authorizeControl(agentId, targetId);
      const target = this.store.getAgent(targetId)!;
      if (this.onStopAgent) await this.onStopAgent(targetId);
      else {
        if (target.status === "working") throw new Error("Cannot stop an agent while its provider turn is active through this service.");
        this.store.updateAgent(targetId, { status: "finished", finishedReason: "Stopped by Nemo agent" });
      }
      return { stopped: true };
    }
    if (method === "change_runtime") {
      const targetId = requireString(params.agentId, "Agent id");
      this.requireCommandAccess(agentId);
      const to = requireProvider(params.to);
      const dryRun = params.dry_run === undefined ? true : params.dry_run;
      if (typeof dryRun !== "boolean") throw new Error("dry_run must be a boolean.");
      const allowSelfSwitch = params.allow_self_switch === undefined ? false : params.allow_self_switch;
      if (typeof allowSelfSwitch !== "boolean") throw new Error("allow_self_switch must be a boolean.");
      if (targetId === agentId) {
        if (!allowSelfSwitch) throw new Error("Switching the calling agent requires allow_self_switch=true.");
      } else this.authorizeControl(agentId, targetId);
      if (!this.onRuntimeSwitch) throw new Error("Runtime switching requires the Nemo runner.");
      return await this.onRuntimeSwitch(targetId, to, dryRun);
    }
    throw new Error(`Unsupported Nemo service method: ${method}`);
  }

  private async sendMessage(senderId: string, recipientId: string, text: string, expectsResult = false): Promise<MessageRecord> {
    if (!this.onSendMessage) throw new Error("Native provider messaging is unavailable.");
    return await this.onSendMessage(senderId, recipientId, text, expectsResult);
  }

  private requireAgent(id: string) { const agent = this.store.getAgent(id); if (!agent) throw new Error("Nemo agent identity is unavailable."); return agent; }
  private requireRole(id: string, role: "master" | "lead" | "worker") { const caller = this.requireAgent(id); if (caller.role !== role) throw new Error(`Only ${role} agents can perform this action.`); return caller; }
  private requireCommandAccess(id: string): void { if (this.requireAgent(id).permissionProfile !== "command") throw new Error("This agent's read-only profile does not allow management actions."); }
  private canSeeTeam(id: string, teamId: string): boolean { const caller = this.requireAgent(id); return caller.role === "master" || caller.teamId === teamId; }
  private authorizeSpawn(caller: ReturnType<LocalIpcServer["requireAgent"]>, role: "master" | "lead" | "worker", teamId: string | null): void {
    if (role === "master") throw new Error("A master agent cannot be spawned by an agent.");
    if (role === "lead") {
      if (caller.role !== "master" || !teamId || !this.store.getTeam(teamId) || this.store.getTeam(teamId)?.leadId) throw new Error("Only the master can create one team lead for an existing team.");
      return;
    }
    if (caller.role === "master") throw new Error("The master must assign workers through a team lead.");
    if (caller.role !== "lead" || !teamId || caller.teamId !== teamId || this.store.getTeam(teamId)?.leadId !== caller.id) throw new Error("Only a team lead can spawn workers in its own team.");
  }
  private authorizeMessage(senderId: string, recipientId: string): void {
    const sender = this.requireAgent(senderId); const recipient = this.requireAgent(recipientId);
    const allowed = sender.id !== recipient.id && (sender.role === "master" ? recipient.role === "lead" && recipient.parentId === sender.id :
      sender.role === "lead" ? (recipient.id === sender.parentId || recipient.teamId === sender.teamId) :
      (recipient.id === sender.parentId || recipient.teamId === sender.teamId));
    if (!allowed) throw new Error("Agent is not permitted to message this recipient.");
  }
  private authorizeHistoryRead(callerId: string, targetId: string): void {
    const caller = this.requireAgent(callerId);
    const target = this.store.getAgent(targetId);
    if (!target || !(caller.id === target.id || caller.role === "master" ||
      (caller.role === "lead" && target.role === "worker" && target.parentId === caller.id && caller.teamId && target.teamId === caller.teamId))) {
      throw new Error("Agent is not permitted to read this transcript.");
    }
  }

  private authorizeControl(callerId: string, targetId: string): void {
    const caller = this.requireAgent(callerId); const target = this.requireAgent(targetId);
    const allowed = caller.role === "master" ? target.role === "lead" && target.parentId === caller.id : caller.role === "lead" && target.teamId === caller.teamId && target.id !== caller.id;
    if (!allowed) throw new Error("Agent is not permitted to manage this agent.");
  }
}

function requireString(value: unknown, label: string): string { if (typeof value !== "string" || !value.trim()) throw new Error(`${label} is required.`); return value; }
function requireRoleValue(value: unknown): "master" | "lead" | "worker" { if (value === "lead" || value === "worker") return value; throw new Error("Spawned role must be lead or worker."); }
function requireProvider(value: unknown): Provider { if (value === "claude" || value === "codex" || value === "antigravity") return value; throw new Error("Provider must be a supported harness."); }

/** Calls the local agent service with its seat token and method-specific bounded deadline. */
export async function callLocalService(endpoint: string, token: string, agentId: string, method: string, params: Record<string, unknown> = {}, timeoutMs = requestTimeout(method)): Promise<unknown> {
  return await new Promise((resolve, reject) => {
    const connection = createConnection(endpoint);
    let buffer = "";
    const timeout = setTimeout(() => { connection.destroy(); reject(new Error("Nemo local service timed out.")); }, timeoutMs);
    connection.setEncoding("utf8");
    connection.once("connect", () => connection.write(`${JSON.stringify({ token, agentId, method, params } satisfies ServiceRequest)}\n`));
    connection.on("data", (chunk: string) => {
      buffer += chunk;
      const newline = buffer.indexOf("\n");
      if (newline < 0) return;
      clearTimeout(timeout);
      connection.end();
      let response: ServiceResponse;
      try { response = JSON.parse(buffer.slice(0, newline)) as ServiceResponse; } catch { reject(new Error("Nemo local service returned an invalid response.")); return; }
      if (!response.ok) reject(new Error(response.error ?? "Nemo local service rejected the request."));
      else resolve(response.result);
    });
    connection.once("error", error => { clearTimeout(timeout); reject(error); });
  });
}

function requestTimeout(method: string): number {
  if (method === "archive_history") return 600_000;
  if (method === "change_runtime" || method === "read_agent_history") return 120_000;
  return method === "send_message" || method === "report_result" ? 45_000 : 5000;
}

function constantTimeEqual(expected: string, actual: string): boolean {
  const expectedBytes = Buffer.from(expected);
  const actualBytes = Buffer.from(actual);
  return expectedBytes.length === actualBytes.length && timingSafeEqual(expectedBytes, actualBytes);
}
