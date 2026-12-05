import { spawnOwned, stopProcessTree, type SpawnSpec } from "../process.js";
import { findProviderExecutable } from "../paths.js";
import type { ChatAttachmentInput, NativeHistoryPage, NativeMessageSubmission, ProviderAccountStatus, ProviderPlanStatus, ProviderSessionStatus, ProviderModelCatalog, RuntimeAdapter, TokenUsage, TurnOptions, TurnResult, ToolCallUpdate } from "../types.js";
import type { ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { readGuardEvidence } from "./guard-evidence.js";
import { providerFailure, redactSecretShaped, StderrTail } from "./diagnostics.js";
import { parseAntigravityInitModel } from "./reported-model.js";
import { parseAntigravityModelCatalog } from "./model-catalog.js";
import { readAntigravityHistoryPage, antigravityTranscriptPath } from "./history.js";
import { codexDocumentInputSuffix } from "./native-message.js";
import { ProviderStartFailureError, STARTUP_TIMEOUT_MS } from "../supervision/start-breaker.js";

interface AntigravityEvent { type?: string; [key: string]: unknown; }
interface AntigravityProcess {
  child: ChildProcess;
  stderr: StderrTail;
  conversationId: string | null;
  reportedModel: string | null;
  response: string;
  result: Record<string, unknown> | null;
  outputBuffer: string;
  reject(error: Error): void;
}
interface AntigravitySession { options: TurnOptions; conversationId: string | null; process?: AntigravityProcess; }

export interface AntigravityRuntimeDependencies {
  findExecutable(): Promise<string>;
  spawn(spec: SpawnSpec): ChildProcess;
}

const unavailablePlan: ProviderPlanStatus = { available: false, reason: "Antigravity CLI does not report account limits in this adapter.", status: null, utilizationPercent: null, updatedAt: null, windows: [] };

/** Runs Antigravity CLI stream-json turns and reads its bounded native transcript. */
export class AntigravityRuntime implements RuntimeAdapter {
  readonly provider = "antigravity" as const;
  private readonly sessions = new Map<string, AntigravitySession>();
  private readonly children = new Set<ChildProcess>();
  private closing = false;

  constructor(private readonly dependencies: AntigravityRuntimeDependencies = {
    findExecutable: () => findProviderExecutable("antigravity"), spawn: spawnOwned,
  }) {}

  hasLiveSession(agentId: string): boolean { return this.sessions.has(agentId); }

  async readHistoryPage(sessionId: string, workspace: string, cursor: string | null = null, pageSize = 100): Promise<NativeHistoryPage> {
    return readAntigravityHistoryPage(sessionId, workspace, cursor, pageSize);
  }

  async transcriptPath(_agentId: string, sessionId: string): Promise<string> { return antigravityTranscriptPath(sessionId); }

  async listModels(): Promise<ProviderModelCatalog> {
    const executable = await this.dependencies.findExecutable();
    const result = await runCommand(this.dependencies.spawn({ executable, args: ["models"], cwd: process.cwd() }));
    if (result.code !== 0) throw new Error(redactSecretShaped(`Antigravity model listing failed.${result.stderr ? ` ${result.stderr.trim()}` : ""}`));
    const catalog = parseAntigravityModelCatalog(result.stdout);
    if (!catalog.models.length) throw new Error("Antigravity returned no available models.");
    return catalog;
  }

  async accountStatus(): Promise<ProviderAccountStatus> {
    try { await this.listModels(); return { installed: true, signedIn: true }; }
    catch (error) {
      try { await this.dependencies.findExecutable(); }
      catch { return { installed: false, signedIn: null, diagnostic: "Antigravity CLI executable was not found." }; }
      return { installed: true, signedIn: false, diagnostic: error instanceof Error ? error.message : "Antigravity model readiness check failed." };
    }
  }

  async openSession(options: TurnOptions, _onStatus?: (status: "idle" | "working") => void, onModel?: (model: string) => void): Promise<ProviderSessionStatus> {
    if (this.closing) throw new Error("Antigravity runtime is closing.");
    const session: AntigravitySession = { options, conversationId: options.conversationId };
    this.sessions.set(options.agentId, session);
    return session.conversationId ? "idle" : null;
  }

  async runTurn(options: TurnOptions, onText?: (text: string) => void, onToolCall?: (tool: ToolCallUpdate) => void, onModel?: (model: string) => void): Promise<TurnResult> {
    const submission = this.startTurn(options, options.prompt, onText, onToolCall, onModel);
    return submission.completion;
  }

  async submitMessage(agentId: string, text: string, onToolCall?: (tool: ToolCallUpdate) => void, clientMessageId?: string,
    attachments: ChatAttachmentInput[] = [], options?: TurnOptions): Promise<NativeMessageSubmission> {
    const session = this.sessions.get(agentId);
    const turnOptions = options ?? session?.options;
    if (!turnOptions) throw new Error("Antigravity has no session context for this agent.");
    if (attachments.some(item => item.kind === "image")) throw new Error("Antigravity image input is not supported by this adapter.");
    const prompt = `${text}${attachments.filter(item => item.kind === "document" && item.extractedText)
      .map(codexDocumentInputSuffix).join("")}`;
    const messageId = clientMessageId ?? randomUUID();
    const submission = this.startTurn(turnOptions, prompt, undefined, onToolCall);
    const conversation = await submission.accepted;
    return { clientMessageId: messageId, nativeSessionId: conversation, completion: submission.completion };
  }

  async stop(agentId: string): Promise<void> {
    const session = this.sessions.get(agentId);
    if (!session) return;
    this.sessions.delete(agentId);
    const child = session.process?.child;
    if (child) await stopProcessTree(child);
  }

  async close(): Promise<void> {
    this.closing = true;
    const failures = await Promise.allSettled([...this.sessions.keys()].map(id => this.stop(id)));
    this.sessions.clear();
    const failure = failures.find(item => item.status === "rejected");
    if (failure?.status === "rejected") throw failure.reason;
  }

  private startTurn(options: TurnOptions, prompt: string, onText?: (text: string) => void, onToolCall?: (tool: ToolCallUpdate) => void,
    onModel?: (model: string) => void): { accepted: Promise<string>; completion: Promise<TurnResult> } {
    if (this.closing) throw new Error("Antigravity runtime is closing.");
    const existing = this.sessions.get(options.agentId);
    if (existing?.process) throw new Error("This Antigravity agent already has an active turn.");
    const session: AntigravitySession = existing ?? { options, conversationId: options.conversationId };
    session.options = options;
    this.sessions.set(options.agentId, session);
    let accept!: (id: string) => void;
    let rejectAccept!: (error: Error) => void;
    let resolve!: (value: TurnResult) => void;
    let reject!: (error: Error) => void;
    const accepted = new Promise<string>((yes, no) => { accept = yes; rejectAccept = no; });
    const completion = new Promise<TurnResult>((yes, no) => { resolve = yes; reject = no; });
    void accepted.catch(() => {});
    void completion.catch(() => {});
    void this.launch(options, prompt, session, accept, rejectAccept, resolve, reject, onText, onToolCall, onModel);
    return { accepted, completion };
  }

  private async launch(options: TurnOptions, prompt: string, session: AntigravitySession, accept: (id: string) => void,
    rejectAccept: (error: Error) => void, resolve: (value: TurnResult) => void, reject: (error: Error) => void,
    onText?: (text: string) => void, onToolCall?: (tool: ToolCallUpdate) => void, onModel?: (model: string) => void): Promise<void> {
    let processState: AntigravityProcess | undefined;
    let accepted = false;
    let startupTimedOut = false;
    let spawnAttempted = false;
    let startupTimer: NodeJS.Timeout | undefined;
    const fail = (error: Error, explicitStartFailure = false): void => {
      clearTimeout(startupTimer);
      const failure = explicitStartFailure && !startupTimedOut
        ? new ProviderStartFailureError(providerFailure(error, processState?.stderr ?? new StderrTail()).message, { cause: error })
        : error;
      if (!accepted) rejectAccept(failure);
      reject(failure);
    };
    const markAccepted = (): void => { accepted = true; clearTimeout(startupTimer); };
    // Let cold provider startup finish before timing out, and never count this timeout as an explicit start failure.
    startupTimer = setTimeout(() => {
      startupTimedOut = true;
      fail(new Error(`Antigravity did not initialize a session within ${STARTUP_TIMEOUT_MS / 1000} seconds.`));
      if (processState) void stopProcessTree(processState.child).catch(() => {});
    }, STARTUP_TIMEOUT_MS);
    try {
      const executable = await this.dependencies.findExecutable();
      if (startupTimedOut) return;
      await mkdir(options.privateConfigRoot, { recursive: true });
      if (startupTimedOut) return;
      const args = ["--output-format", "stream-json"];
      if (options.model) args.push("--model", options.model);
      if (options.effort) args.push("--effort", options.effort);
      if (session.conversationId) args.push("--conversation", session.conversationId);
      if (options.permissionProfile === "command") args.push("--dangerously-skip-permissions");
      else args.push("--sandbox", "--mode", "plan");
      args.push(`--print=${prompt}`);
      spawnAttempted = true;
      const child = this.dependencies.spawn({ executable, args, cwd: options.workspace });
      this.children.add(child);
      const stderr = new StderrTail();
      processState = { child, stderr, conversationId: null, reportedModel: null, response: "", result: null, outputBuffer: "", reject: fail };
      session.process = processState;
      child.stderr?.on("data", chunk => stderr.append(chunk as Buffer));
      child.stdout?.setEncoding("utf8");
      child.stdout?.on("data", chunk => {
        try { this.consumeOutput(typeof chunk === "string" ? chunk : chunk.toString("utf8"), processState!, session, accept, markAccepted, onText, onToolCall, onModel); }
        catch (error) { fail(error instanceof Error ? error : new Error(String(error))); void stopProcessTree(child).catch(() => {}); }
      });
      child.stdin?.end();
      child.once("error", error => fail(providerFailure(error, stderr), !accepted));
      child.once("close", (code, signal) => {
        this.children.delete(child);
        delete session.process;
        const state = processState!;
        void this.finishProcess(options, session, state, code, signal, accept, markAccepted, () => accepted, resolve,
          (error, explicitStartFailure) => fail(error, explicitStartFailure), onModel);
      });
    } catch (error) {
      fail(providerFailure(error, processState?.stderr ?? new StderrTail()), spawnAttempted && !accepted);
    }
  }

  private consumeOutput(chunk: string, state: AntigravityProcess, session: AntigravitySession, accept: (id: string) => void,
    markAccepted: () => void, onText?: (text: string) => void, onToolCall?: (tool: ToolCallUpdate) => void, onModel?: (model: string) => void): void {
    state.outputBuffer += chunk;
    const lines = state.outputBuffer.split(/\r?\n/);
    state.outputBuffer = lines.pop() ?? "";
    for (const line of lines) this.consumeEvent(line, state, session, accept, markAccepted, onText, onToolCall, onModel);
  }

  private consumeEvent(line: string, state: AntigravityProcess, session: AntigravitySession, accept: (id: string) => void,
    markAccepted: () => void, onText?: (text: string) => void, onToolCall?: (tool: ToolCallUpdate) => void, onModel?: (model: string) => void): void {
    if (!line.trim()) return;
    let event: AntigravityEvent;
    try { event = JSON.parse(line) as AntigravityEvent; }
    catch { throw new Error("Antigravity returned malformed stream-json output."); }
    const type = typeof event.type === "string" ? event.type : typeof event.event === "string" ? event.event : "";
    const payload = asRecord(event[type]);
    if (type === "init") {
      const id = stringField(event.conversation_id) ?? stringField(payload.conversation_id) ?? "";
      if (!id) throw new Error("Antigravity did not report a conversation id.");
      state.conversationId = id;
      session.conversationId = id;
      const model = parseAntigravityInitModel(event);
      if (model) { state.reportedModel = model; onModel?.(model); }
      accept(id); markAccepted();
    } else if (type === "step_update") {
      const delta = stringField(event.text_delta) ?? stringField(payload.text_delta);
      if (delta) { state.response += delta; onText?.(delta); }
      const stepType = stringField(event.step_type) ?? stringField(payload.step_type);
      const toolInfo = asRecord(event.tool_info ?? payload.tool_info);
      if (stepType === "tool" && Object.keys(toolInfo).length) {
        const index = event.step_index ?? payload.step_index;
        const callId = `agy:${session.conversationId ?? "pending"}:${String(index ?? "unknown")}`;
        const error = asRecord(toolInfo.error);
        const failed = Object.keys(error).length > 0;
        const result = failed ? error : stringField(toolInfo.output);
        onToolCall?.({ callId, name: stringField(toolInfo.name) ?? stringField(event.tool_name) ?? stringField(payload.tool_name) ?? "Antigravity tool",
          arguments: toolInfo.parameters ?? {}, result: result ?? null,
          status: failed ? "failed" : stringField(event.state ?? payload.state)?.toUpperCase() === "ACTIVE" ? "running" : "done" });
      }
    } else if (type === "result") {
      state.result = Object.keys(payload).length ? payload : event;
      const id = stringField(event.conversation_id) ?? stringField(payload.conversation_id) ?? state.conversationId;
      if (id) {
        const needsAcceptance = !session.conversationId;
        state.conversationId = id; session.conversationId = id;
        if (needsAcceptance) { accept(id); markAccepted(); }
      }
    }
  }

  private async finishProcess(options: TurnOptions, session: AntigravitySession, state: AntigravityProcess, code: number | null, signal: NodeJS.Signals | null,
    accept: (id: string) => void, markAccepted: () => void, hasAccepted: () => boolean, resolve: (value: TurnResult) => void,
    fail: (error: Error, explicitStartFailure?: boolean) => void,
    onModel?: (model: string) => void): Promise<void> {
    try {
      if (state.outputBuffer.trim()) this.consumeEvent(state.outputBuffer, state, session, accept, markAccepted, undefined, undefined, onModel);
      const result = state.result;
      if (code !== 0 || !result || stringField(result.status)?.toLowerCase() !== "success") {
        const diagnostic = typeof result?.error === "string" ? result.error : state.stderr.diagnostic() || `Antigravity exited with code ${code ?? signal ?? "unknown"}.`;
        const error = providerFailure(new Error(diagnostic), state.stderr);
        fail(error, code !== null && code !== 0 && !hasAccepted());
        return;
      }
      const usage = antigravityUsage(result.usage);
      const conversationId = typeof result.conversation_id === "string" ? result.conversation_id : state.conversationId;
      if (!conversationId) throw new Error("Antigravity completed without a conversation id.");
      resolve({ turnId: `agy-${randomUUID()}`, conversationId, text: stringField(result.response) ?? state.response,
        usage, plan: unavailablePlan, guardEvidence: await readGuardEvidence(options.guardEvidencePath), exitCode: 0,
        reportedModel: state.reportedModel });
    } catch (error) { fail(error instanceof Error ? error : new Error(String(error))); }
  }
}

function stringField(value: unknown): string | null { return typeof value === "string" ? value : null; }
function asRecord(value: unknown): Record<string, unknown> { return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {}; }

function antigravityUsage(value: unknown): TokenUsage | null {
  if (!value || typeof value !== "object") return null;
  const usage = value as Record<string, unknown>;
  if (typeof usage.input_tokens !== "number" || typeof usage.output_tokens !== "number") return null;
  return { input: usage.input_tokens, output: usage.output_tokens,
    cacheRead: typeof usage.cache_read_tokens === "number" ? usage.cache_read_tokens : 0, cacheWrite: 0 };
}

function runCommand(spawn: (spec: SpawnSpec) => ChildProcess, spec: SpawnSpec): Promise<{ code: number | null; stdout: string; stderr: string }>;
function runCommand(result: ChildProcess): Promise<{ code: number | null; stdout: string; stderr: string }>;
function runCommand(value: ((spec: SpawnSpec) => ChildProcess) | ChildProcess, spec?: SpawnSpec): Promise<{ code: number | null; stdout: string; stderr: string }> {
  const child = typeof value === "function" ? value(spec!) : value;
  return new Promise((resolve, reject) => {
    let stdout = ""; let stderr = "";
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", chunk => { stdout += String(chunk); });
    child.stderr?.on("data", chunk => { stderr += String(chunk); });
    child.once("error", reject);
    child.once("close", code => resolve({ code, stdout, stderr }));
  });
}
