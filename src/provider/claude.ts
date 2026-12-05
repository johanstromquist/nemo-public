import { spawnOwned, stopProcessTree, type SpawnSpec } from "../process.js";
import { findProviderExecutable } from "../paths.js";
import type { NativeMessageSubmission, ProviderPlanStatus, ProviderSessionStatus, RuntimeAdapter, TokenUsage, TurnOptions, TurnResult, ToolCallUpdate } from "../types.js";
import type { ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readGuardEvidence } from "./guard-evidence.js";
import { appendRedactedDiagnostic, providerFailure, StderrTail } from "./diagnostics.js";
import { parseClaudeInitModel } from "./reported-model.js";
import { query, type SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import type { MessageContentParam } from "@anthropic-ai/sdk/resources";
import { readFile } from "node:fs/promises";
import type { ChatAttachmentInput } from "../types.js";
import { parseClaudeModelCatalog } from "./model-catalog.js";
import type { ProviderModelCatalog } from "../types.js";
import { claudeDocumentInputBlock } from "./native-message.js";
import { renderToolCallUpdate } from "../tool-call.js";
import { claudeTranscriptPath, readClaudeHistoryPage, type NativeHistoryPage } from "./history.js";
import { ProviderStartFailureError, STARTUP_TIMEOUT_MS } from "../supervision/start-breaker.js";

const unavailablePlan: ProviderPlanStatus = { available: false, reason: "Claude print-mode stream did not report account limits.", status: null, utilizationPercent: null, updatedAt: null, windows: [] };

interface ClaudePendingTurn {
  id: string;
  output: string;
  usage: TokenUsage | null;
  turnId: string;
  resolve(value: TurnResult): void;
  reject(error: Error): void;
  acknowledge(): void;
  rejectAck(error: Error): void;
  ackTimer: NodeJS.Timeout;
  onText?: ((text: string) => void) | undefined;
  onToolCall?: ((tool: ToolCallUpdate) => void) | undefined;
  onModel?: ((model: string) => void) | undefined;
}

interface ClaudeSession {
  child: ChildProcess;
  options: TurnOptions;
  launchedEffort: string | null | undefined;
  stderr: StderrTail;
  buffer: string;
  conversationId: string;
  reportedModel: string | null;
  plan: ProviderPlanStatus;
  pending: Map<string, ClaudePendingTurn>;
  toolUseOwners: Map<string, ClaudePendingTurn[]>;
  status: ProviderSessionStatus;
  ready: boolean;
  onStatusChange?: ((status: "idle" | "working") => void) | undefined;
  onModelChange?: ((model: string) => void) | undefined;
}

export interface ClaudeRuntimeDependencies {
  findExecutable: (provider: "claude") => Promise<string>;
  spawn: (spec: SpawnSpec) => ChildProcess;
  query?: typeof query;
  modelListTimeoutMs?: number;
}

/** Runs Claude Code sessions with streaming native input and transcript-backed history. */
export class ClaudeRuntime implements RuntimeAdapter {
  readonly provider = "claude" as const;
  private readonly active = new Map<string, ClaudeSession>();
  private readonly starting = new Map<string, Promise<ClaudeSession>>();
  private closing = false;

  constructor(private readonly dependencies: ClaudeRuntimeDependencies = {
    findExecutable: findProviderExecutable,
    spawn: spawnOwned,
  }) {}

  hasLiveSession(agentId: string): boolean { return this.active.has(agentId); }

  async readHistoryPage(sessionId: string, workspace: string, cursor: string | null = null, pageSize = 100): Promise<NativeHistoryPage> {
    return readClaudeHistoryPage(sessionId, workspace, cursor, pageSize);
  }

  async transcriptPath(_agentId: string, sessionId: string, workspace: string): Promise<string> {
    return claudeTranscriptPath(sessionId, workspace);
  }

  async openSession(options: TurnOptions, onStatus?: (status: "idle" | "working") => void, onModel?: (model: string) => void): Promise<ProviderSessionStatus> {
    const session = await this.getSession(options);
    session.onStatusChange = onStatus;
    session.onModelChange = onModel;
    if (session.status) onStatus?.(session.status);
    if (session.reportedModel) onModel?.(session.reportedModel);
    return session.status;
  }

  async listModels(): Promise<ProviderModelCatalog> {
    const executable = await this.dependencies.findExecutable("claude");
    const session = (this.dependencies.query ?? query)({
      prompt: waitForModelLookup(),
      options: { cwd: process.cwd(), pathToClaudeCodeExecutable: executable, permissionMode: "dontAsk", settingSources: [] },
    });
    // Claude Code emits no message until it receives a user message, so do not wait for one:
    // supportedModels() is answered by the initialize handshake alone.
    const timeoutMs = this.dependencies.modelListTimeoutMs ?? 15_000;
    let timer: NodeJS.Timeout | undefined;
    try {
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`Claude did not report its available models within ${timeoutMs / 1000} seconds.`)), timeoutMs);
      });
      return parseClaudeModelCatalog(await Promise.race([session.supportedModels(), timeout]));
    } finally {
      clearTimeout(timer);
      session.close();
    }
  }

  async accountStatus(): Promise<{ installed: boolean; signedIn: boolean | null }> {
    let executable: string;
    try { executable = await this.dependencies.findExecutable("claude"); }
    catch { return { installed: false, signedIn: null }; }
    return { installed: true, signedIn: await readClaudeAuthStatus(this.dependencies.spawn, executable) };
  }

  async runTurn(options: TurnOptions, onText?: (text: string) => void, onToolCall?: (tool: ToolCallUpdate) => void, onModel?: (model: string) => void): Promise<TurnResult> {
    const session = await this.getSession(options);
    const submission = await this.submit(session, options.prompt, onText, onToolCall, onModel);
    return submission.completion;
  }

  async submitMessage(agentId: string, text: string, onToolCall?: (tool: ToolCallUpdate) => void, clientMessageId?: string, attachments: ChatAttachmentInput[] = [], options?: TurnOptions): Promise<NativeMessageSubmission> {
    let session = options ? await this.getSession(options) : this.active.get(agentId);
    if (!session) session = await this.starting.get(agentId);
    if (!session) throw new Error("Claude has no live session for this agent; start or resume the agent before messaging it.");
    return this.submit(session, text, undefined, onToolCall, undefined, clientMessageId, attachments);
  }

  async stop(agentId: string): Promise<void> {
    let session = this.active.get(agentId);
    if (!session) session = await this.starting.get(agentId);
    if (!session) return;
    const pending = [...session.pending.values()];
    for (const turn of pending) this.rejectPending(turn, new Error("Claude session was stopped."));
    this.removePendingTurns(session, pending);
    await stopProcessTree(session.child);
    if (this.active.get(agentId) === session) this.active.delete(agentId);
  }

  async close(): Promise<void> {
    this.closing = true;
    await Promise.all([...this.active.keys()].map(agentId => this.stop(agentId)));
    await Promise.all([...this.starting.values()].map(start => start.catch(() => undefined)));
    this.active.clear();
  }

  private async getSession(options: TurnOptions): Promise<ClaudeSession> {
    if (this.closing) throw new Error("Claude runtime is closing.");
    const current = this.active.get(options.agentId);
    if (current) {
      if (current.status === "idle" && current.launchedEffort !== options.effort) {
        const conversationId = current.conversationId || current.options.conversationId;
        await this.stop(options.agentId);
        return this.getSession({ ...options, conversationId });
      }
      current.options = options;
      return current;
    }
    let start = this.starting.get(options.agentId);
    if (!start) {
      start = this.createSession(options);
      this.starting.set(options.agentId, start);
    }
    try { return await start; }
    finally { if (this.starting.get(options.agentId) === start) this.starting.delete(options.agentId); }
  }

  private async createSession(options: TurnOptions): Promise<ClaudeSession> {
    const executable = await this.dependencies.findExecutable("claude");
    const args = ["--print", "--input-format", "stream-json", "--replay-user-messages", "--output-format", "stream-json", "--verbose", "--include-partial-messages",
      "--strict-mcp-config", "--mcp-config", options.mcpConfigPath, "--settings", options.hookConfigPath,
      "--disallowedTools", "Agent,Task,SendMessage,TeamCreate,TeamDelete"];
    if (options.model) args.push("--model", options.model);
    if (options.effort) args.push("--effort", options.effort);
    if (options.roleInstruction?.trim()) args.push("--append-system-prompt", options.roleInstruction.trim());
    args.push(...(options.permissionProfile === "command" ? ["--dangerously-skip-permissions"] : ["--permission-mode", "dontAsk"]));
    if (options.conversationId) args.push("--resume", options.conversationId);
    let child: ChildProcess;
    try { child = this.dependencies.spawn({ executable, args, cwd: options.workspace }); }
    catch (error) {
      const failure = providerFailure(error, new StderrTail(), "Claude provider diagnostics");
      throw new ProviderStartFailureError(failure.message, { cause: error });
    }
    const session: ClaudeSession = { child, options, launchedEffort: options.effort, stderr: new StderrTail(), buffer: "", conversationId: options.conversationId ?? "",
      reportedModel: null, plan: unavailablePlan, pending: new Map(), toolUseOwners: new Map(), status: null, ready: false };
    this.active.set(options.agentId, session);
    child.stdout?.setEncoding("utf8"); child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      session.buffer += chunk;
      const lines = session.buffer.split(/\r?\n/); session.buffer = lines.pop() ?? "";
      for (const line of lines) {
        if (!line.trim()) continue;
        try { this.handleEvent(session, JSON.parse(line) as Record<string, unknown>); }
        catch { appendRedactedDiagnostic(session.stderr, "stdout", line); }
      }
    });
    child.stderr?.on("data", (chunk: Buffer | string) => session.stderr.append(chunk));
    child.once("error", error => this.failSession(options.agentId, session, error, !session.ready));
    child.once("close", code => this.failSession(options.agentId, session, new Error(`Claude turn failed (${code ?? 1})`), !session.ready && code !== null && code !== 0));
    return session;
  }

  private async submit(session: ClaudeSession, text: string, onText?: (text: string) => void,
    onToolCall?: (tool: ToolCallUpdate) => void, onModel?: (model: string) => void, clientMessageId?: string, attachments: ChatAttachmentInput[] = []): Promise<NativeMessageSubmission> {
    const id = (clientMessageId ?? randomUUID()) as ReturnType<typeof randomUUID>;
    let resolve!: (value: TurnResult) => void; let reject!: (error: Error) => void;
    let acknowledge!: () => void; let rejectAck!: (error: Error) => void;
    const completion = new Promise<TurnResult>((res, rej) => { resolve = res; reject = rej; }); void completion.catch(() => {});
    const ack = new Promise<void>((res, rej) => { acknowledge = res; rejectAck = rej; });
    const pending: ClaudePendingTurn = { id, output: "", usage: null, turnId: randomUUID(), resolve, reject, acknowledge, rejectAck,
      // The first acknowledgement can be delayed by a cold CLI start or machine scanning.
      ackTimer: setTimeout(() => rejectAck(new Error(`Claude did not acknowledge the streamed user message within ${STARTUP_TIMEOUT_MS / 1000} seconds.`)), STARTUP_TIMEOUT_MS), onText, onToolCall, onModel };
    session.pending.set(id, pending);
    const content: Exclude<MessageContentParam, string> = [];
    if (text) content.push({ type: "text", text });
    for (const attachment of attachments) {
      if (attachment.kind === "image") {
        const data = (await readFile(attachment.storagePath)).toString("base64");
        content.push({ type: "image", source: { type: "base64", media_type: attachment.mediaType as "image/jpeg" | "image/png", data } });
      } else if (attachment.mediaType === "application/pdf") {
        const data = (await readFile(attachment.storagePath)).toString("base64");
        content.push({ type: "document", source: { type: "base64", media_type: "application/pdf", data } });
      } else if (attachment.extractedText) {
        content.push({ type: "text", text: claudeDocumentInputBlock(attachment) });
      }
    }
    const input: SDKUserMessage = { type: "user", message: { role: "user", content }, parent_tool_use_id: null, uuid: id };
    session.child.stdin?.write(`${JSON.stringify(input)}\n`, error => { if (error) this.rejectPending(pending, error); });
    try { await ack; }
    catch (error) {
      const failure = error instanceof Error ? error : new Error(String(error));
      this.rejectPending(pending, failure); this.removePendingTurns(session, [pending]); throw failure;
    }
    return { clientMessageId: id, ...(session.conversationId ? { nativeSessionId: session.conversationId } : {}), completion };
  }

  private handleEvent(session: ClaudeSession, event: Record<string, unknown>): void {
    const type = typeof event.type === "string" ? event.type : "";
    const model = parseClaudeInitModel(event);
    if (model) {
      session.reportedModel = model;
      session.onModelChange?.(model);
      for (const pending of session.pending.values()) pending.onModel?.(model);
    }
    if (type === "system" && typeof event.session_id === "string") session.conversationId = event.session_id;
    if (type === "system" && event.subtype === "init") this.setStatus(session, "idle");
    const messageIds = claudeMessageIds(event);
    if (type === "user" && typeof event.uuid === "string") {
      const acknowledged = session.pending.get(event.uuid);
      if (acknowledged) {
        clearTimeout(acknowledged.ackTimer);
        session.ready = true;
        acknowledged.acknowledge();
        this.setStatus(session, "working");
      }
    }
    const correlated = messageIds.map(id => session.pending.get(id)).filter((pending): pending is ClaudePendingTurn => Boolean(pending));
    if (type === "rate_limit_event") session.plan = parseClaudePlan(event) ?? session.plan;
    if (type === "assistant") this.setStatus(session, "working");
    if (type === "stream_event") {
      const delta = asRecord(asRecord(event.event).delta);
      if (typeof delta.text === "string") for (const pending of correlated) { pending.output += delta.text; pending.onText?.(delta.text); }
    }
    if (type === "assistant") {
      const message = asRecord(event.message);
      for (const block of Array.isArray(message.content) ? message.content : []) {
        const content = asRecord(block);
        if (content.type === "tool_use" && typeof content.id === "string" && typeof content.name === "string") {
          session.toolUseOwners.set(content.id, correlated);
          const update = renderToolCallUpdate({ provider: "claude", callId: content.id, name: content.name, arguments: content.input ?? {}, result: null, status: "running" });
          for (const pending of correlated) pending.onToolCall?.(update);
        }
        if (typeof content.text === "string") for (const pending of correlated) {
          if (!pending.output.endsWith(content.text)) { pending.output += content.text; pending.onText?.(content.text); }
        }
      }
    }
    if (type === "user") {
      const message = asRecord(event.message);
      for (const block of Array.isArray(message.content) ? message.content : []) {
        const content = asRecord(block);
        if (content.type === "tool_result") this.handleToolResult(session, content);
      }
    }
    if (type === "result") {
      this.handleFinalResult(session, event, correlated, messageIds);
    }
  }

  private handleToolResult(session: ClaudeSession, content: Record<string, unknown>): void {
    if (typeof content.tool_use_id !== "string") return;
    const result = Array.isArray(content.content)
      ? content.content.map(value => { const item = asRecord(value); return typeof item.text === "string" ? item.text : ""; }).filter(Boolean).join("\n")
      : content.content ?? null;
    const owners = session.toolUseOwners.get(content.tool_use_id) ?? [];
    session.toolUseOwners.delete(content.tool_use_id);
    const update = renderToolCallUpdate({ provider: "claude", callId: content.tool_use_id, name: "", arguments: null, result, status: content.is_error === true ? "failed" : "done" });
    for (const pending of owners) pending.onToolCall?.(update);
  }

  private handleFinalResult(session: ClaudeSession, event: Record<string, unknown>, matched: ClaudePendingTurn[], messageIds: string[]): void {
    this.setStatus(session, "idle");
    if (typeof event.session_id === "string") session.conversationId = event.session_id;
    session.plan = parseClaudePlan(event) ?? session.plan;
    if (matched.length === 0 && session.pending.size > 0) {
      const error = new Error("Claude result omitted user_message_uuids; Nemo cannot safely correlate the completed turn.");
      const pending = [...session.pending.values()];
      for (const turn of pending) turn.reject(error);
      this.removePendingTurns(session, pending);
      return;
    }
    const turnId = typeof event.uuid === "string" ? event.uuid : randomUUID();
    if (event.is_error === true) {
      const detail = typeof event.result === "string" ? event.result : "Claude stream turn failed.";
      let error: Error;
      if (isExpiredOAuthSession(detail)) error = new Error("Claude login expired: run claude /login");
      else {
        appendRedactedDiagnostic(session.stderr, "stream-json result", detail);
        error = providerFailure(new Error("Claude result indicated error (is_error=true)"), session.stderr, "Claude provider diagnostics");
      }
      for (const pending of matched) pending.reject(error);
    } else if (!session.conversationId) {
      if (typeof event.result === "string") appendRedactedDiagnostic(session.stderr, "stream-json result", event.result);
      const error = providerFailure(new Error("Claude completed without reporting a resumable session ID"), session.stderr, "Claude provider diagnostics");
      for (const pending of matched) pending.reject(error);
    } else {
      const resultText = typeof event.result === "string" ? event.result : "";
      const usage = parseClaudeUsage(event.usage);
      void readGuardEvidence(session.options.guardEvidencePath).then(guardEvidence => {
        const result: TurnResult = { turnId, conversationId: session.conversationId, text: resultText, usage, plan: session.plan,
          guardEvidence, exitCode: 0, reportedModel: session.reportedModel, clientMessageIds: messageIds };
        for (const pending of matched) pending.resolve(result);
      }, error => { for (const pending of matched) pending.reject(error); });
    }
    this.removePendingTurns(session, matched);
  }

  private removePendingTurns(session: ClaudeSession, pending: ClaudePendingTurn[]): void {
    if (pending.length === 0) return;
    const removed = new Set(pending);
    for (const turn of pending) {
      clearTimeout(turn.ackTimer);
      session.pending.delete(turn.id);
    }
    for (const [toolUseId, owners] of session.toolUseOwners) {
      const remaining = owners.filter(owner => !removed.has(owner));
      if (remaining.length === owners.length) continue;
      if (remaining.length === 0) session.toolUseOwners.delete(toolUseId);
      else session.toolUseOwners.set(toolUseId, remaining);
    }
  }

  private setStatus(session: ClaudeSession, status: "idle" | "working"): void {
    session.status = status;
    session.onStatusChange?.(status);
  }

  private rejectPending(pending: ClaudePendingTurn, error: Error): void {
    clearTimeout(pending.ackTimer); pending.rejectAck(error); pending.reject(error);
  }

  private failSession(agentId: string, session: ClaudeSession, error: Error, explicitStartFailure = false): void {
    const pending = [...session.pending.values()];
    const failure = providerFailure(error, session.stderr, "Claude provider diagnostics");
    const beforeReady = explicitStartFailure && !session.ready && pending.length > 0;
    const reported = beforeReady ? new ProviderStartFailureError(failure.message, { cause: error }) : failure;
    for (const turn of pending) this.rejectPending(turn, reported);
    this.removePendingTurns(session, pending);
    this.setStatus(session, "idle");
    if (this.active.get(agentId) === session) this.active.delete(agentId);
  }
}

function readClaudeAuthStatus(spawn: ClaudeRuntimeDependencies["spawn"], executable: string): Promise<boolean | null> {
  const child = spawn({ executable, args: ["auth", "status", "--json"], cwd: process.cwd() });
  let output = "";
  child.stdout?.setEncoding("utf8");
  child.stdout?.on("data", (chunk: string | Buffer) => { output += String(chunk); });
  return new Promise(resolve => {
    child.once("error", () => resolve(null));
    child.once("close", () => {
      try {
        const status = JSON.parse(output) as Record<string, unknown>;
        resolve(typeof status.loggedIn === "boolean" ? status.loggedIn : null);
      } catch { resolve(null); }
    });
    child.stdin?.end();
  });
}

async function* waitForModelLookup(): AsyncGenerator<SDKUserMessage> {
  await new Promise<void>(() => {});
}

function parseClaudeUsage(value: unknown): TokenUsage | null {
  const usage = asRecord(value);
  if (typeof usage.input_tokens !== "number" && typeof usage.output_tokens !== "number") return null;
  const cache = asRecord(usage.cache_creation);
  return { input: number(usage.input_tokens), output: number(usage.output_tokens), cacheRead: number(usage.cache_read_input_tokens), cacheWrite: number(cache.ephemeral_5m_input_tokens) + number(cache.ephemeral_1h_input_tokens) };
}

function parseClaudePlan(event: Record<string, unknown>): ProviderPlanStatus | null {
  const info = asRecord(event.rate_limit_info ?? event.rateLimitInfo);
  const rawUtilization = info.utilization ?? event.utilization;
  const utilization = typeof rawUtilization === "number" && rawUtilization >= 0 && rawUtilization <= 1 ? rawUtilization * 100 : null;
  const status = String(info.status ?? event.status ?? "");
  if (!["allowed", "warning", "rejected"].includes(status)) return null;
  const updatedAt = new Date().toISOString();
  const label = info.window ?? info.rate_limit_type ?? info.rateLimitType ?? info.window_type;
  const windows = typeof label === "string" && utilization !== null ? [{ label, usedPercent: utilization, resetsAt: typeof (info.resets_at ?? info.resetsAt) === "string" ? String(info.resets_at ?? info.resetsAt) : null, updatedAt, cap: null }] : [];
  return { available: true, reason: null, status: status as "allowed" | "warning" | "rejected", utilizationPercent: utilization, updatedAt, windows };
}
function asRecord(value: unknown): Record<string, unknown> { return typeof value === "object" && value !== null ? value as Record<string, unknown> : {}; }
function claudeMessageIds(event: Record<string, unknown>): string[] {
  const values = Array.isArray(event.user_message_uuids) ? event.user_message_uuids : [event.user_message_uuid];
  return [...new Set(values.filter((value): value is string => typeof value === "string"))];
}
function number(value: unknown): number { return typeof value === "number" && Number.isFinite(value) ? value : 0; }
function isExpiredOAuthSession(message: string): boolean {
  return /OAuth session expired and could not be refreshed/i.test(message);
}
