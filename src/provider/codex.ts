import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { spawnOwned, stopProcessTree } from "../process.js";
import { abortError as abortReason, throwIfAborted as throwForAbort, waitWithAbort as waitForAbort } from "./abort.js";
import { appDataDirectory, codexHomeDirectory, findProviderExecutable } from "../paths.js";
import type { ChatAttachmentInput, NativeMessageSubmission, NativeSessionRecovery, ProviderAccountStatus, ProviderPlanStatus, ProviderSessionStatus, RuntimeAdapter, TokenUsage, TurnOptions, TurnResult, ToolCallUpdate } from "../types.js";
import type { ChildProcess } from "node:child_process";
import { readGuardEvidence } from "./guard-evidence.js";
import { isAbsolute, join } from "node:path";
import { providerFailure, StderrTail } from "./diagnostics.js";
import { safeDiagnostic } from "./safe-diagnostic.js";
import { clearCodexGuardLaunchArtifacts, clearCodexGuardLaunchCapture, codexGuardLaunchPaths, consumeCodexGuardLaunchCaptures, rootNemoHookStatus, type CodexGuardLaunchPaths, type CodexGuardLaunchTurnDiagnostics } from "./codex-guard-launch-diagnostics.js";
import { canonicalWorkspacePath, CodexGuardUnavailableError, createCodexGuardCommand, ensureCodexProjectGuard, uninstallCodexProjectGuard, verifyCodexGuardShim } from "./codex-project-guard.js";
import { cancelPendingStart, type PendingStart } from "./codex-start-lifecycle.js";
import { parseCodexModelEvent, parseCodexThreadModel } from "./reported-model.js";
import { parseCodexModelCatalog } from "./model-catalog.js";
import type { ProviderModelCatalog } from "../types.js";
import { renderToolCallUpdate } from "../tool-call.js";
import { codexAccountSignedIn, isCodexLoginCompletion, parseCodexLoginStart, codexLoginSucceeded, asRecord as loginRecord } from "./codex-login.js";
import { codexQueueSubmission, confirmedCodexQueueSubmission, NativeMessageSubmissionRejectedError } from "./native-message.js";
import { decodeCodexRecord, readJsonlHistoryPage, type NativeHistoryPage } from "./history.js";
import { ProviderStartFailureError, STARTUP_TIMEOUT_MS } from "../supervision/start-breaker.js";

interface PendingRequest { resolve(value: unknown): void; reject(error: Error): void; timer?: NodeJS.Timeout; }
interface RpcMessage { id?: number; method?: string; params?: unknown; result?: unknown; error?: { message?: string; code?: number }; }
type PendingSessionStart = PendingStart<CodexSession>;
export interface CodexRuntimeDependencies {
  findExecutable(): Promise<string>;
  spawn(spec: { executable: string; args: string[]; cwd: string; env?: NodeJS.ProcessEnv }): ChildProcess;
  loginTimeoutMs?: number;
}
export interface CodexLoginState { status: "idle" | "pending" | "signed-in" | "signed-out" | "failed"; authUrl?: string; error?: string; }
interface CodexSession {
  child: ChildProcess;
  stderr: StderrTail;
  pending: Map<number, PendingRequest>;
  nextId: number;
  threadId: string;
  reportedModel: string | null;
  onModel: ((model: string) => void) | undefined;
  busy: boolean;
  guardLaunchPaths?: CodexGuardLaunchPaths;
  cancelTurn: ((error: Error) => void) | undefined;
  notify(message: RpcMessage): void;
  nativeMessages: Map<string, NativeMessageCorrelation>;
  nativeActiveId: string | null;
  restoredStatus: ProviderSessionStatus;
  historyReset?: NativeSessionRecovery;
  onStatusChange?: ((status: "idle" | "working") => void) | undefined;
  turnOptions?: TurnOptions;
  onToolCall: ((tool: ToolCallUpdate) => void) | undefined;
  stop(): Promise<void>;
}
interface NativeMessageCorrelation {
  turnId: string | null;
  output: string;
  onToolCall?: ((tool: ToolCallUpdate) => void) | undefined;
  resolve(value: TurnResult): void;
  reject(error: Error): void;
}
const unavailablePlan: ProviderPlanStatus = { available: false, reason: "Codex account rate limits have not been reported.", status: null, utilizationPercent: null, updatedAt: null, windows: [] };

/** Runs Codex app-server sessions with native queued input and transcript-backed history. */
export class CodexRuntime implements RuntimeAdapter {
  readonly provider = "codex" as const;
  private readonly sessions = new Map<string, CodexSession>();
  private readonly sessionStarts = new Map<string, PendingSessionStart>();
  private readonly turnUsage = new Map<string, { threadId: string; usage: TokenUsage }>();
  private plan = unavailablePlan;
  private closing = false;
  private readonly guardLaunchRuntimeId = randomUUID();
  private readonly loginSessions = new Set<CodexSession>();
  private loginState: CodexLoginState = { status: "idle" };
  private cancelLoginWait: (() => void) | undefined;

  constructor(private readonly dependencies: CodexRuntimeDependencies = { findExecutable: () => findProviderExecutable("codex"), spawn: spawnOwned },
    private readonly dataDirectory = appDataDirectory()) {}

  async accountStatus(): Promise<ProviderAccountStatus> {
    try { await this.dependencies.findExecutable(); }
    catch (error) { return unavailableCodexAccount(false, "Codex executable discovery failed", error); }
    let session: CodexSession;
    try { session = await this.startAppServer(process.cwd()); }
    catch (error) { return unavailableCodexAccount(true, "Codex app-server could not start", error); }
    try { return { installed: true, signedIn: codexAccountSignedIn(await request(session, "account/read", {}, 15_000)) }; }
    catch (error) { return unavailableCodexAccount(true, "Codex account status could not be read", error); }
    finally { await session.stop(); }
  }

  getAccountLoginState(): CodexLoginState { return { ...this.loginState }; }

  async startAccountLogin(onSignedIn?: () => Promise<void>): Promise<{ authUrl: string; status: "pending" | "signed-in" }> {
    if (this.loginState.status === "pending" && this.loginState.authUrl) return { authUrl: this.loginState.authUrl, status: "pending" };
    const session = await this.startAppServer(process.cwd());
    try {
      // An explicit sign-in can still succeed when the status probe fails.
      const account = await request(session, "account/read", {}, 15_000).catch(() => null);
      if (codexAccountSignedIn(account)) {
        await session.stop();
        this.loginState = { status: "signed-in" };
        return { authUrl: "", status: "signed-in" };
      }
      const earlyNotifications: RpcMessage[] = [];
      const previousNotify = session.notify;
      session.notify = message => { earlyNotifications.push(message); previousNotify(message); };
      const { authUrl, loginId } = parseCodexLoginStart(await request(session, "account/login/start", { type: "chatgpt" }, 15_000));
      this.loginSessions.add(session);
      this.loginState = { status: "pending", authUrl };
      void this.finishAccountLogin(session, loginId, onSignedIn, earlyNotifications);
      return { authUrl, status: "pending" };
    } catch (error) {
      await session.stop();
      throw error;
    }
  }

  async prepareWorkspace(workspace: string, guardHookPath: string, statePath: string): Promise<{ workspace: string; installed: boolean }> {
    let session: CodexSession;
    try { session = await this.startAppServer(workspace); }
    catch (error) { throw new CodexGuardUnavailableError(`Codex guard setup failed for ${workspace}. Start another turn to retry. ${error instanceof Error ? error.message : "Codex could not start."}`); }
    try {
      return await ensureCodexProjectGuard({ request: (method, params) => request(session, method, params) }, { workspace, guardHookPath, statePath });
    } catch (error) {
      if (error instanceof CodexGuardUnavailableError) throw error;
      throw new CodexGuardUnavailableError(`Codex guard setup failed for ${workspace}. Start another turn to retry. ${providerFailure(error, session.stderr).message}`);
    } finally {
      await session.stop();
    }
  }

  async uninstallWorkspaceGuard(workspace: string, statePath: string): Promise<string> {
    const session = await this.startAppServer(process.cwd());
    try {
      return await uninstallCodexProjectGuard({ request: (method, params) => request(session, method, params) }, workspace, statePath);
    } catch (error) {
      throw providerFailure(error, session.stderr);
    } finally {
      await session.stop();
    }
  }

  hasLiveSession(agentId: string): boolean { return this.sessions.has(agentId); }

  async transcriptPath(agentId: string, threadId: string, workspace: string): Promise<string> {
    const active = this.sessions.get(agentId);
    const session = active ?? await this.startAppServer(workspace);
    try {
      const read = asRecord(await request(session, "thread/read", { threadId, includeTurns: false }, 15_000));
      const thread = asRecord(read.thread);
      if (thread.id !== threadId) throw new Error("Codex returned history for a different thread.");
      const transcript = typeof thread.path === "string" ? thread.path : "";
      if (!isAbsolute(transcript) || !transcript.endsWith(".jsonl")) throw new Error("Codex did not return a readable transcript path for this thread.");
      return transcript;
    } finally { if (!active) await session.stop(); }
  }

  async readHistoryPage(threadId: string, workspace: string, cursor: string | null = null, pageSize = 100): Promise<NativeHistoryPage> {
    const session = await this.startAppServer(workspace);
    try {
      const read = asRecord(await request(session, "thread/read", { threadId, includeTurns: false }, 15_000));
      const thread = asRecord(read.thread);
      if (typeof thread.id === "string" && thread.id !== threadId) throw new Error("Codex returned history for a different thread.");
      const transcript = typeof thread.path === "string" ? thread.path : "";
      if (!isAbsolute(transcript) || !transcript.endsWith(".jsonl")) throw new Error("Codex did not return a readable transcript path for this thread.");
      return await readJsonlHistoryPage({ file: transcript, provider: "codex", sessionId: threadId, cursor, pageSize,
        decoderKey: "codex-native-history-v1",
        decode: row => decodeCodexRecord(threadId, row) });
    } finally {
      await session.stop();
    }
  }

  async openSession(options: TurnOptions, onStatus?: (status: "idle" | "working") => void, onModel?: (model: string) => void,
    onSessionRecovery?: (recovery: NativeSessionRecovery) => void): Promise<ProviderSessionStatus> {
    const session = await this.getSession({ ...options, workspace: await canonicalWorkspacePath(options.workspace) });
    session.turnOptions = { ...options, workspace: await canonicalWorkspacePath(options.workspace) };
    session.onStatusChange = onStatus;
    session.onModel = onModel;
    if (session.historyReset && onSessionRecovery) {
      onSessionRecovery(session.historyReset);
      delete session.historyReset;
    }
    if (session.restoredStatus) onStatus?.(session.restoredStatus);
    if (session.reportedModel) onModel?.(session.reportedModel);
    return session.restoredStatus;
  }

  async submitMessage(agentId: string, text: string, onToolCall?: (tool: ToolCallUpdate) => void, clientMessageId?: string, attachments: ChatAttachmentInput[] = [], options?: TurnOptions): Promise<NativeMessageSubmission> {
    const session = this.sessions.get(agentId);
    if (!session) throw new Error("Codex has no live thread for this agent; start or resume the agent before messaging it.");
    const turnOptions = options ?? session.turnOptions;
    if (!turnOptions) throw new Error("Codex thread has no verified Nemo guard configuration.");
    await verifyCodexGuardShim(turnOptions.guardHookPath, turnOptions.workspace, turnOptions.codexGuardStatePath);
    if (session.turnOptions?.effort !== turnOptions.effort) {
      await request(session, "thread/settings/update", { threadId: session.threadId, effort: turnOptions.effort ?? null }, 15_000);
    }
    session.turnOptions = turnOptions;
    const submission = codexQueueSubmission(session.threadId, text, clientMessageId, attachments);
    let resolve!: (value: TurnResult) => void; let reject!: (error: Error) => void;
    const completion = new Promise<TurnResult>((res, rej) => { resolve = res; reject = rej; });
    void completion.catch(() => {});
    session.nativeMessages.set(submission.clientMessageId, { turnId: null, output: "", resolve, reject, onToolCall });
    try {
      const response = await request(session, "thread/queue/add", submission.params, 30_000);
      const ack = confirmedCodexQueueSubmission(response, submission.clientMessageId);
      const sessionRecovery = session.historyReset;
      delete session.historyReset;
      return { ...ack, nativeSessionId: session.threadId, ...(sessionRecovery ? { sessionRecovery } : {}), completion };
    } catch (error) {
      session.nativeMessages.delete(submission.clientMessageId);
      reject(error instanceof Error ? error : new Error(String(error)));
      throw error;
    }
  }

  async listModels(): Promise<ProviderModelCatalog> {
    const session = await this.startAppServer(process.cwd());
    try {
      const models: ProviderModelCatalog["models"] = [];
      let defaultModel: string | null = null;
      let cursor: string | null = null;
      const seenCursors = new Set<string>();
      for (let pageNumber = 0; pageNumber < 20; pageNumber++) {
        const response = await request(session, "model/list", { limit: 100, cursor }, 15_000);
        const page = parseCodexModelCatalog(response);
        models.push(...page.models);
        defaultModel ??= page.defaultModel;
        const nextCursor = asRecord(response).nextCursor;
        if (typeof nextCursor !== "string" || !nextCursor || seenCursors.has(nextCursor)) break;
        seenCursors.add(nextCursor);
        cursor = nextCursor;
      }
      return { models, defaultModel };
    } finally {
      await session.stop();
    }
  }

  async runTurn(options: TurnOptions, onText?: (text: string) => void, onToolCall?: (tool: ToolCallUpdate) => void, onModel?: (model: string) => void,
    onSessionRecovery?: (recovery: NativeSessionRecovery) => void): Promise<TurnResult> {
    options = { ...options, workspace: await canonicalWorkspacePath(options.workspace) };
    const session = await this.getSession(options);
    const sessionRecovery = session.historyReset;
    if (sessionRecovery) {
      onSessionRecovery?.(sessionRecovery);
      delete session.historyReset;
    }
    session.turnOptions = options;
    session.onToolCall = onToolCall;
    session.onModel = onModel;
    if (session.reportedModel) onModel?.(session.reportedModel);
    if (session.busy) throw new Error("This Codex agent already has an active turn.");
    session.stderr.clear();
    // Reserve this session before asynchronous verification/cleanup so a
    // concurrent turn cannot clear the active turn's capture file.
    session.busy = true;
    try {
      // The hook command names a shared Windows shim. Recheck its exact bytes
      // before every turn, including turns that reuse an app-server session.
      await verifyCodexGuardShim(options.guardHookPath, options.workspace, options.codexGuardStatePath);
      await clearCodexGuardLaunchArtifacts(session.guardLaunchPaths);
    } catch (error) {
      session.busy = false;
      throw error;
    }
    let currentTurnId = "";
    let latestText = "";
    let turnEnded = false;
    let turnWasInterrupted = false;
    const guardHookStatuses: CodexGuardLaunchTurnDiagnostics["hookStatuses"] = [];
    let guardLaunchDiagnostics: CodexGuardLaunchTurnDiagnostics | undefined;
    let resolveTurn!: (turn: Record<string, unknown>) => void;
    let rejectTurn!: (error: Error) => void;
    const completed = new Promise<Record<string, unknown>>((resolve, reject) => { resolveTurn = resolve; rejectTurn = reject; });
    void completed.catch(() => {});
    session.cancelTurn = rejectTurn;
    const priorNotify = session.notify;
    session.notify = (event) => {
      priorNotify(event);
      if (session.nativeActiveId && session.nativeMessages.has(session.nativeActiveId) && event.method !== "turn/completed") return;
      if (event.method === "item/agentMessage/delta") {
        const delta = asRecord(event.params).delta;
        if (typeof delta === "string") { latestText += delta; onText?.(delta); }
      } else if (event.method === "item/started" || event.method === "item/completed") {
        const item = asRecord(asRecord(event.params).item);
        const type = typeof item.type === "string" ? item.type : "";
        if (!item.id || !["commandExecution", "mcpToolCall", "toolCall", "webSearch"].includes(type)) return;
        const callId = String(item.id);
        const completed = event.method === "item/completed";
        const update = codexToolUpdate(item, completed, callId);
        if (update) onToolCall?.(update);
      } else if (event.method === "turn/completed") {
        const params = asRecord(event.params);
        if (params.threadId !== session.threadId) return;
        const turn = asRecord(params.turn);
        if (currentTurnId && turn.id !== currentTurnId) return;
        turnEnded = true;
        turnWasInterrupted = turn.status === "interrupted";
        if (session.guardLaunchPaths && guardHookStatuses.length === 0) guardHookStatuses.push("not_observed");
        const failure = codexTurnFailure(turn);
        if (failure) rejectTurn(failure);
        else resolveTurn(turn);
      } else if (event.method === "hook/completed") {
        if (!currentTurnId) return;
        const hookStatus = rootNemoHookStatus(event, session.threadId, currentTurnId);
        if (!hookStatus) return;
        guardHookStatuses.push(hookStatus);
      } else if (event.method === "account/rateLimits/updated") {
        this.plan = parseCodexPlan(asRecord(event.params).rateLimits) ?? this.plan;
      }
    };

    try {
      const response = asRecord(await request(session, "turn/start", {
        threadId: session.threadId,
        effort: options.effort ?? null,
        input: [{ type: "text", text: options.prompt, text_elements: [] }],
        cwd: options.workspace,
        approvalPolicy: "never",
        sandboxPolicy: options.permissionProfile === "command" ? { type: "dangerFullAccess" } : { type: "readOnly", networkAccess: false },
      }));
      const turn = asRecord(response.turn);
      if (typeof turn.id === "string") currentTurnId = turn.id;
      const done = await completed;
      if (session.guardLaunchPaths) {
        guardLaunchDiagnostics = consumeCodexGuardLaunchCaptures(session.guardLaunchPaths, guardHookStatuses);
      }
      const turnId = typeof done.id === "string" ? done.id : currentTurnId;
      const usage = turnId ? this.takeTurnUsage(session.threadId, turnId) : null;
      return { turnId: turnId || `turn-${Date.now()}`, conversationId: session.threadId, text: latestText, usage, plan: this.plan,
        guardEvidence: await readGuardEvidence(options.guardEvidencePath), ...(guardLaunchDiagnostics ? { guardLaunchDiagnostics } : {}), exitCode: 0, reportedModel: session.reportedModel,
        ...(sessionRecovery ? { sessionRecovery } : {}) };
    } catch (error) {
      if (currentTurnId) this.discardTurnUsage(session.threadId, currentTurnId);
      if (turnWasInterrupted) {
        await session.stop().catch(() => {});
        if (this.sessions.get(options.agentId) === session) this.sessions.delete(options.agentId);
      }
      if (session.guardLaunchPaths && turnEnded && !guardLaunchDiagnostics) {
        try { guardLaunchDiagnostics = consumeCodexGuardLaunchCaptures(session.guardLaunchPaths, guardHookStatuses); }
        catch { /* diagnostic failure must not replace the provider error */ }
      }
      const failure = providerFailure(error, session.stderr);
      const detail = guardLaunchDiagnostics?.captures.map(value => value.stderr).filter(Boolean).at(-1);
      if (detail) throw new Error(`${failure.message}; Nemo guard launch stderr: ${detail}`);
      throw failure;
    } finally {
      if (turnEnded && !turnWasInterrupted && session.nativeMessages.size === 0) await clearCodexGuardLaunchCapture(session.guardLaunchPaths).catch(() => {});
      session.stderr.clear();
      session.notify = priorNotify;
      session.onModel = undefined;
      session.cancelTurn = undefined;
      session.busy = false;
    }
  }

  async stop(agentId: string): Promise<void> {
    let session = this.sessions.get(agentId);
    const starting = this.sessionStarts.get(agentId);
    if (!session && starting) {
      await cancelPendingStart(starting);
      session = starting.resource;
    }
    if (!session) return;
    if (session.busy) {
      session.cancelTurn?.(new Error("Codex turn was stopped."));
      try { await request(session, "turn/interrupt", { threadId: session.threadId }, 1000); } catch { /* process shutdown below is authoritative */ }
    }
    await session.stop();
    if (this.sessions.get(agentId) === session) this.sessions.delete(agentId);
  }

  async close(): Promise<void> {
    this.closing = true;
    const starts = [...this.sessionStarts.values()];
    for (const start of starts) start.controller.abort(new Error("Nemo is shutting down."));
    const results = await Promise.allSettled(starts.map(start => cancelPendingStart(start)));
    const startError = results.find(result => result.status === "rejected") as PromiseRejectedResult | undefined;
    await Promise.all(starts.map(start => start.resource?.stop().catch(() => {})));
    for (const session of this.sessions.values()) session.cancelTurn?.(new Error("Nemo is shutting down."));
    await Promise.all([...this.sessions.values()].map(session => session.stop()));
    this.sessions.clear();
    this.cancelLoginWait?.();
    await Promise.all([...this.loginSessions].map(session => session.stop()));
    this.loginSessions.clear();
    if (startError) throw startError.reason instanceof Error ? startError.reason : new Error(String(startError.reason));
  }

  private async getSession(options: TurnOptions): Promise<CodexSession> {
    if (this.closing) throw new Error("Codex runtime is closing.");
    const existing = this.sessions.get(options.agentId);
    if (existing) return existing;
    const starting = this.sessionStarts.get(options.agentId);
    if (starting) return starting.promise;
    const record: PendingSessionStart = { controller: new AbortController(), promise: Promise.resolve(undefined as never) };
    record.promise = this.createSession(options, record.controller.signal, session => { record.resource = session; });
    this.sessionStarts.set(options.agentId, record);
    try { return await record.promise; }
    finally { if (this.sessionStarts.get(options.agentId) === record) this.sessionStarts.delete(options.agentId); }
  }

  private async createSession(options: TurnOptions, signal: AbortSignal, onSession: (session: CodexSession) => void): Promise<CodexSession> {
    const guardLaunchPaths = await codexGuardLaunchPaths(options.privateConfigRoot, options.agentId, this.guardLaunchRuntimeId);
    throwIfAborted(signal);
    await clearCodexGuardLaunchArtifacts(guardLaunchPaths);
    const session = await this.startAppServer(options.workspace, {
      ...process.env,
      NEMO_GUARD_WORKSPACE: options.workspace,
      NEMO_PRIVATE_CONFIG_ROOT: options.privateConfigRoot,
      NEMO_GUARD_PROVIDER: "codex",
      NEMO_GUARD_EVIDENCE_PATH: options.guardEvidencePath,
      NEMO_GUARD_LAUNCH_CAPTURE_PATH: guardLaunchPaths?.captureRoot,
    }, guardLaunchPaths, signal, onSession);
    session.stderr.clear();
    try {
      try {
        await ensureCodexProjectGuard({ request: (method, params) => request(session, method, params, STARTUP_TIMEOUT_MS) }, {
          workspace: options.workspace, guardHookPath: options.guardHookPath, statePath: options.codexGuardStatePath, signal,
        });
      } catch (error) {
        if (error instanceof CodexGuardUnavailableError || error instanceof ProviderStartFailureError) throw error;
        throw new CodexGuardUnavailableError(`Codex guard setup failed for ${options.workspace}. Start another turn to retry. ${providerFailure(error, session.stderr).message}`);
      }
      throwIfAborted(signal);
      if (options.conversationId) {
        const resumed = await resumeCodexThread((method, params, timeoutMs) => request(session, method, params, timeoutMs), options, STARTUP_TIMEOUT_MS);
        session.reportedModel = parseCodexThreadModel(resumed.response) ?? session.reportedModel;
        if (resumed.recovery) session.historyReset = resumed.recovery;
        session.threadId = readThreadId(resumed.response, resumed.recovery ? undefined : options.conversationId);
        session.restoredStatus = parseCodexThreadStatus(resumed.response);
      } else {
        const response = asRecord(await request(session, "thread/start", threadParams(options), STARTUP_TIMEOUT_MS));
        session.reportedModel = parseCodexThreadModel(response) ?? session.reportedModel;
        session.threadId = readThreadId(response);
        session.restoredStatus = parseCodexThreadStatus(response);
      }
      throwIfAborted(signal);
      try { await assertTrustedNemoGuard(session, options); }
      catch (error) {
        if (error instanceof ProviderStartFailureError) throw error;
        throw new CodexGuardUnavailableError(`Codex guard setup failed for ${options.workspace}. Start another turn to retry. ${providerFailure(error, session.stderr).message}`);
      }
      try {
        const rate = await request(session, "account/rateLimits/read", {}, STARTUP_TIMEOUT_MS);
        this.plan = parseCodexPlan(asRecord(rate).rateLimits) ?? this.plan;
      } catch { /* unavailable is displayed until an update is received */ }
      this.sessions.set(options.agentId, session);
      return session;
    } catch (error) {
      if (error instanceof CodexGuardUnavailableError) {
        await session.stop();
        this.sessions.delete(options.agentId);
        throw error;
      }
      const failure = error instanceof ProviderStartFailureError ? error : providerFailure(error, session.stderr);
      await session.stop();
      this.sessions.delete(options.agentId);
      throw failure;
    }
  }

  private async startAppServer(cwd: string, env: NodeJS.ProcessEnv = process.env, guardLaunchPaths?: CodexGuardLaunchPaths,
    signal?: AbortSignal, onSession?: (session: CodexSession) => void): Promise<CodexSession> {
    const executable = await this.dependencies.findExecutable();
    throwIfAborted(signal);
    const codexHome = codexHomeDirectory(this.dataDirectory);
    await mkdir(codexHome, { recursive: true });
    // Codex reads sign-in and rollout state from CODEX_HOME, so each Nemo installation must keep using its own data directory.
    let child: ChildProcess;
    try { child = this.dependencies.spawn({ executable, args: ["app-server"], cwd, env: { ...env, CODEX_HOME: codexHome } }); }
    catch (error) {
      const failure = providerFailure(error, new StderrTail(), "Codex app-server diagnostics");
      throw new ProviderStartFailureError(failure.message, { cause: error });
    }
    const pending = new Map<number, PendingRequest>();
    const stderr = new StderrTail();
    let stopPromise: Promise<void> | undefined;
    const session: CodexSession = {
      child, stderr, pending, nextId: 0, threadId: "", reportedModel: null, onModel: undefined, onToolCall: undefined, busy: false, cancelTurn: undefined, notify: () => {}, nativeMessages: new Map(), nativeActiveId: null, restoredStatus: null, ...(guardLaunchPaths ? { guardLaunchPaths } : {}),
      stop: async () => {
        stopPromise ??= stopProcessTree(child);
        await stopPromise;
        for (const pending of session.nativeMessages.values()) pending.reject(new Error("Codex native turn was stopped."));
        session.nativeMessages.clear(); session.nativeActiveId = null;
        this.clearSessionTurnUsage(session.threadId);
        await clearCodexGuardLaunchCapture(guardLaunchPaths).catch(() => {});
        stderr.clear();
      },
    };
    onSession?.(session);
    let buffer = "";
    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      buffer += chunk;
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() ?? "";
      for (const line of lines) {
        if (!line.trim()) continue;
        let message: RpcMessage;
        try { message = JSON.parse(line) as RpcMessage; } catch { continue; }
        if (typeof message.id === "number") {
          const waiter = pending.get(message.id);
          if (!waiter) continue;
          pending.delete(message.id);
          if (waiter.timer) clearTimeout(waiter.timer);
          if (message.error) waiter.reject(new NativeMessageSubmissionRejectedError(message.error.message ?? `Codex app-server error ${message.error.code ?? ""}`));
          else waiter.resolve(message.result);
        } else if (message.method) {
          const reportedModel = parseCodexModelEvent(message.method, message.params);
          if (reportedModel) { session.reportedModel = reportedModel; session.onModel?.(reportedModel); }
          this.handleNativeQueueEvent(session, message);
          session.notify(message);
        }
      }
    });
    child.stderr?.on("data", (chunk: Buffer | string) => stderr.append(chunk));
    const rejectNative = (error: Error): void => {
      for (const value of session.nativeMessages.values()) value.reject(error);
      session.nativeMessages.clear(); session.nativeActiveId = null;
      this.clearSessionTurnUsage(session.threadId);
    };
    let sessionFailureHandled = false;
    const failSession = (error: Error, explicitStartFailure = false): void => {
      if (sessionFailureHandled) return;
      sessionFailureHandled = true;
      const failure = explicitStartFailure
        ? new ProviderStartFailureError(providerFailure(error, stderr, "Codex app-server diagnostics").message, { cause: error })
        : error;
      rejectPending(pending, failure);
      // Process exit has no turn/completed event, so reject direct turns and report idle before discarding the dead session.
      session.cancelTurn?.(error);
      rejectNative(error);
      session.restoredStatus = "idle";
      session.onStatusChange?.("idle");
      for (const [agentId, current] of this.sessions) if (current === session) this.sessions.delete(agentId);
    };
    child.once("error", error => failSession(error, !session.threadId));
    child.once("exit", code => failSession(new Error(`Codex app-server exited (${code})`), !session.threadId && code !== null && code !== 0));
    const stopOnAbort = (): void => {
      rejectPending(pending, abortReason(signal, "Codex session startup was cancelled."));
      void session.stop().catch(() => {});
    };
    signal?.addEventListener("abort", stopOnAbort, { once: true });

    try {
      // Cold Codex launches can spend minutes in endpoint scanning, so the startup handshake gets a generous fixed budget.
      await waitWithAbort(request(session, "initialize", { clientInfo: { name: "nemo", title: "Nemo", version: "0.1.0" }, capabilities: { experimentalApi: true } }, STARTUP_TIMEOUT_MS), signal);
      throwIfAborted(signal);
      child.stdin?.write(`${JSON.stringify({ method: "initialized", params: {} })}\n`);
      return session;
    } catch (error) {
      const failure = error instanceof ProviderStartFailureError ? error : providerFailure(error, stderr);
      await session.stop();
      throw failure;
    } finally {
      signal?.removeEventListener("abort", stopOnAbort);
    }
  }

  private handleNativeQueueEvent(session: CodexSession, event: RpcMessage): void {
    if (!event.method) return;
    const params = asRecord(event.params);
    if (typeof params.threadId === "string" && params.threadId !== session.threadId) return;
    if (event.method === "thread/tokenUsage/updated") {
      if (params.threadId === session.threadId && typeof params.turnId === "string") {
        // The app-server may report usage for a turn independently of the
        // active queued message. Correlate by the protocol's turnId, never by
        // message arrival order or the cumulative total.
        this.turnUsage.set(codexTurnUsageKey(session.threadId, params.turnId), { threadId: session.threadId, usage: parseCodexUsage(params.tokenUsage) });
      }
      return;
    }
    if (event.method === "thread/status/changed" && (!params.threadId || params.threadId === session.threadId)) {
      const type = asRecord(params.status).type;
      if (type === "active") { session.restoredStatus = "working"; session.onStatusChange?.("working"); }
      else if (type === "idle") { session.restoredStatus = "idle"; session.onStatusChange?.("idle"); }
      return;
    }
    if (event.method === "item/started") {
      const item = asRecord(params.item);
      const clientId = typeof item.clientId === "string" ? item.clientId : null;
      if (item.type === "userMessage" && clientId && session.nativeMessages.has(clientId)) session.nativeActiveId = clientId;
      // Agent messages are ordinary assistant text. In queued-message mode
      // their start/completion events must not be misclassified as tool calls;
      // preserve the fallback chip for genuinely unknown item types.
      if (item.type !== "userMessage" && item.type !== "agentMessage" && session.nativeActiveId && session.nativeMessages.has(session.nativeActiveId)) {
        const active = session.nativeMessages.get(session.nativeActiveId);
        const update = codexToolUpdate(item, false, String(item.id ?? randomUUID()));
        if (active && update) active.onToolCall?.(update);
      }
      return;
    }
    if (event.method === "item/completed") {
      const item = asRecord(params.item);
      if (item.type !== "userMessage" && item.type !== "agentMessage" && session.nativeActiveId && session.nativeMessages.has(session.nativeActiveId)) {
        const active = session.nativeMessages.get(session.nativeActiveId);
        const update = codexToolUpdate(item, true, String(item.id ?? randomUUID()));
        if (active && update) active.onToolCall?.(update);
      }
      return;
    }
    if (event.method === "turn/started") {
      session.restoredStatus = "working";
      session.onStatusChange?.("working");
      const turn = asRecord(params.turn);
      const active = session.nativeActiveId ? session.nativeMessages.get(session.nativeActiveId) : undefined;
      if (active && typeof turn.id === "string") active.turnId = turn.id;
      return;
    }
    if (event.method === "item/agentMessage/delta") {
      const active = session.nativeActiveId ? session.nativeMessages.get(session.nativeActiveId) : undefined;
      const delta = params.delta;
      if (active && typeof delta === "string") active.output += delta;
      return;
    }
    if (event.method !== "turn/completed") return;
    const turn = asRecord(params.turn);
    const turnId = typeof turn.id === "string" ? turn.id : null;
    const clientId = session.nativeActiveId;
    const pending = clientId ? session.nativeMessages.get(clientId) : undefined;
    if (!pending || (pending.turnId && turnId !== pending.turnId)) return;
    session.restoredStatus = "idle";
    session.onStatusChange?.("idle");
    if ((turn.status === "failed" || turn.status === "interrupted") && turnId) this.discardTurnUsage(session.threadId, turnId);
    const options = session.turnOptions;
    const failure = codexTurnFailure(turn);
    if (!options) {
      pending.reject(new Error("Codex native turn completed without its agent configuration."));
    } else if (failure) {
      pending.reject(failure);
    } else {
      const completedId = turnId ?? `turn-${Date.now()}`;
      void readGuardEvidence(options.guardEvidencePath).then(guardEvidence => pending.resolve({ turnId: completedId, conversationId: session.threadId, text: pending.output,
        usage: this.takeTurnUsage(session.threadId, completedId), plan: this.plan, guardEvidence, exitCode: 0, reportedModel: session.reportedModel,
        clientMessageIds: clientId ? [clientId] : [] }), error => {
          this.discardTurnUsage(session.threadId, completedId);
          pending.reject(error);
        });
    }
    session.nativeMessages.delete(clientId!);
    session.nativeActiveId = null;
    if (session.nativeMessages.size === 0) void clearCodexGuardLaunchCapture(session.guardLaunchPaths).catch(() => {});
  }

  private takeTurnUsage(threadId: string, turnId: string): TokenUsage | null {
    const key = codexTurnUsageKey(threadId, turnId);
    const usage = this.turnUsage.get(key)?.usage ?? null;
    this.turnUsage.delete(key);
    return usage;
  }

  private discardTurnUsage(threadId: string, turnId: string): void {
    this.turnUsage.delete(codexTurnUsageKey(threadId, turnId));
  }

  private clearSessionTurnUsage(threadId: string): void {
    for (const [key, value] of this.turnUsage) if (value.threadId === threadId) this.turnUsage.delete(key);
  }

  private async finishAccountLogin(session: CodexSession, loginId: string, onSignedIn?: () => Promise<void>, earlyNotifications: RpcMessage[] = []): Promise<void> {
    let resolveCompletion!: (message: RpcMessage) => void;
    const completed = new Promise<RpcMessage>(resolve => { resolveCompletion = resolve; });
    this.cancelLoginWait = () => resolveCompletion({ method: "account/login/completed", params: { loginId, success: false } });
    const previousNotify = session.notify;
    session.notify = message => {
      previousNotify(message);
      if (isCodexLoginCompletion(message, loginId)) resolveCompletion(message);
    };
    const timeout = setTimeout(() => resolveCompletion({ method: "account/login/completed", params: { loginId, success: false } }),
      this.dependencies.loginTimeoutMs ?? 10 * 60_000);
    try {
      const notification = earlyNotifications.find(message => isCodexLoginCompletion(message, loginId)) ?? await completed;
      if (!codexLoginSucceeded(notification)) { this.loginState = { status: "failed", error: "Codex sign-in did not complete. Try again." }; return; }
      const account = await request(session, "account/read", {}, 15_000);
      if (!codexAccountSignedIn(account)) { this.loginState = { status: "signed-out", error: "Codex still reports that you are signed out." }; return; }
      this.loginState = { status: "signed-in" };
      try { await onSignedIn?.(); }
      catch { this.loginState = { status: "signed-in", error: "Signed in, but the Codex model list could not be refreshed. Retry in Settings." }; }
    } catch {
      this.loginState = { status: "failed", error: "Codex sign-in could not be confirmed. Try again." };
    } finally {
      clearTimeout(timeout);
      this.cancelLoginWait = undefined;
      await session.stop().catch(() => {});
      this.loginSessions.delete(session);
    }
  }
}

function throwIfAborted(signal?: AbortSignal): void { throwForAbort(signal, "Codex session startup was cancelled."); }
function waitWithAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  return waitForAbort(promise, signal, "Codex session startup was cancelled.");
}

function unavailableCodexAccount(installed: boolean, stage: string, error: unknown): ProviderAccountStatus {
  const detail = safeDiagnostic(error instanceof Error ? error.message : String(error));
  return { installed, signedIn: null, diagnostic: `${stage}: ${detail}` };
}

function request(session: CodexSession, method: string, params: unknown, timeoutMs?: number): Promise<unknown> {
  const id = ++session.nextId;
  return new Promise((resolve, reject) => {
    const pending: PendingRequest = { resolve, reject };
    if (timeoutMs) {
      pending.timer = setTimeout(() => {
        session.pending.delete(id);
        reject(new Error(`Codex app-server request timed out: ${method}`));
      }, timeoutMs);
    }
    session.pending.set(id, pending);
    session.child.stdin?.write(`${JSON.stringify({ id, method, params })}\n`, error => {
      if (!error) return;
      if (pending.timer) clearTimeout(pending.timer);
      session.pending.delete(id);
      reject(error);
    });
  });
}

function threadParams(options: TurnOptions): Record<string, unknown> {
  const server = { command: process.execPath, args: [options.mcpServerPath, "--endpoint", options.ipcEndpoint, "--agent", options.agentId], env: { NEMO_AGENT_TOKEN: options.agentToken },
    default_tools_approval_mode: "auto", tools: {
      list_agents: { approval_mode: "auto" }, list_channels: { approval_mode: "auto" }, create_team: { approval_mode: "auto" },
      spawn_agent: { approval_mode: "auto" }, send_message: { approval_mode: "auto" },
      list_messages: { approval_mode: "auto" }, read_agent_history: { approval_mode: "auto" }, archive_history: { approval_mode: "auto" }, stop_agent: { approval_mode: "auto" }, resurrect_agent: { approval_mode: "auto" }, report_result: { approval_mode: "auto" },
    } };
  const params: Record<string, unknown> = {
    cwd: options.workspace,
    approvalPolicy: "never",
    sandbox: options.permissionProfile === "command" ? "danger-full-access" : "read-only",
    config: {
      mcp_servers: { nemo: server },
    },
  };
  if (options.model) params.model = options.model;
  if (options.roleInstruction?.trim()) params.developerInstructions = options.roleInstruction.trim();
  if (options.conversationId) params.threadId = options.conversationId;
  return params;
}

async function assertTrustedNemoGuard(session: CodexSession, options: TurnOptions): Promise<void> {
  await verifyCodexGuardShim(options.guardHookPath, options.workspace, options.codexGuardStatePath);
  const listed = asRecord(await request(session, "hooks/list", { cwds: [options.workspace] }));
  const hooks = (Array.isArray(listed.data) ? listed.data : []).flatMap(entry => Array.isArray(asRecord(entry).hooks) ? asRecord(entry).hooks as unknown[] : []).map(asRecord);
  const expectedCommand = await createCodexGuardCommand(options.guardHookPath);
  const expectedSource = join(options.workspace, ".codex", "hooks.json");
  const hook = hooks.find(candidate => String(candidate.eventName).toLowerCase().replaceAll("_", "") === "pretooluse"
    && candidate.sourcePath === expectedSource && candidate.matcher === ".*" && candidate.command === expectedCommand);
  if (!hook) throw new Error(`Codex did not load Nemo's exact project guard from ${expectedSource}.`);
  if (hook.trustStatus !== "trusted" && hook.trustStatus !== "managed") {
    throw new Error(`Codex reports Nemo's project guard as ${String(hook.trustStatus ?? "untrusted")}; automatic setup did not establish trust for ${options.workspace}.`);
  }
}

function readThreadId(response: Record<string, unknown>, fallback?: string): string {
  const id = asRecord(response.thread).id;
  const result = typeof id === "string" ? id : fallback;
  if (!result) throw new Error("Codex app-server did not return a thread ID.");
  return result;
}

function isMissingCodexRollout(error: unknown): boolean {
  return error instanceof Error && /no rollout found for thread id/i.test(error.message);
}

/** Resumes a saved thread or starts a replacement only when Codex reports that its rollout is missing. */
export async function resumeCodexThread(requestThread: (method: string, params: Record<string, unknown>, timeoutMs?: number) => Promise<unknown>,
  options: TurnOptions, timeoutMs = STARTUP_TIMEOUT_MS): Promise<{ response: Record<string, unknown>; recovery?: NativeSessionRecovery }> {
  try {
    return { response: asRecord(await requestThread("thread/resume", threadParams(options), timeoutMs)) };
  } catch (error) {
    if (!isMissingCodexRollout(error)) throw error;
    const response = asRecord(await requestThread("thread/start", threadParams({ ...options, conversationId: null }), timeoutMs));
    return { response, recovery: { previousSessionId: options.conversationId!, sessionId: readThreadId(response), occurredAt: new Date().toISOString() } };
  }
}

export function parseCodexThreadStatus(response: Record<string, unknown>): ProviderSessionStatus {
  const thread = asRecord(response.thread);
  const status = asRecord(thread.status).type;
  if (status === "active") return "working";
  if (status === "idle") return "idle";
  const turns = Array.isArray(thread.turns) ? thread.turns : [];
  const latest = asRecord(turns.at(-1));
  if (latest.status === "inProgress") return "working";
  if (latest.status === "completed" || latest.status === "interrupted" || latest.status === "failed") return "idle";
  return null;
}

function parseCodexUsage(value: unknown): TokenUsage {
  const last = asRecord(asRecord(value).last);
  return { input: number(last.inputTokens), output: number(last.outputTokens), cacheRead: number(last.cachedInputTokens), cacheWrite: number(last.cacheWriteInputTokens) };
}

function codexTurnUsageKey(threadId: string, turnId: string): string { return `${threadId}\u0000${turnId}`; }

function codexToolUpdate(item: Record<string, unknown>, completed: boolean, callId: string): ToolCallUpdate {
  const name = item.tool ?? item.name ?? item.command ?? (item.type ?? "tool");
  const statusValue = String(item.status ?? "");
  const result = item.result ?? item.aggregatedOutput ?? item.output ?? item.content ?? item.error ?? null;
  return renderToolCallUpdate({ provider: "codex", ...(typeof item.type === "string" ? { eventType: item.type } : {}),
    ...(typeof item.server === "string" ? { server: item.server } : {}), ...(typeof item.command === "string" ? { command: item.command } : {}),
    callId, name: String(name), arguments: item.arguments ?? item.input ?? item.command ?? null,
    result: completed ? result : null, status: !completed ? "running" : statusValue === "failed" || item.error ? "failed" : "done" });
}

function codexTurnFailure(turn: Record<string, unknown>): Error | null {
  if (turn.status !== "failed" && turn.status !== "interrupted") return null;
  const detail = asRecord(turn.error).message;
  return new Error(`Codex turn ${String(turn.status)}${detail ? `: ${String(detail)}` : ""}`);
}

function parseCodexPlan(value: unknown): ProviderPlanStatus | null {
  if (!value || typeof value !== "object") return null;
  const snapshot = asRecord(value);
  const windows = [snapshot.primary, snapshot.secondary].flatMap((entry, index) => {
    if (!entry || typeof entry !== "object") return [];
    const window = asRecord(entry);
    if (typeof window.usedPercent !== "number") return [];
    const resetsAt = typeof window.resetsAt === "number" ? new Date(window.resetsAt * 1000).toISOString() : null;
    const duration = typeof window.windowDurationMins === "number" ? `${window.windowDurationMins}m` : index === 0 ? "primary" : "secondary";
    return [{ label: duration, usedPercent: window.usedPercent, resetsAt, updatedAt: new Date().toISOString(), cap: null }];
  });
  return windows.length ? { available: true, reason: null, status: null, utilizationPercent: null, updatedAt: new Date().toISOString(), windows } : { available: false, reason: "Codex rate-limit snapshot did not include a window.", status: null, utilizationPercent: null, updatedAt: null, windows: [] };
}
function rejectPending(pending: Map<number, PendingRequest>, error: Error): void {
  for (const request of pending.values()) { if (request.timer) clearTimeout(request.timer); request.reject(error); }
  pending.clear();
}
function asRecord(value: unknown): Record<string, unknown> { return typeof value === "object" && value !== null ? value as Record<string, unknown> : {}; }
function number(value: unknown): number { return typeof value === "number" && Number.isFinite(value) ? value : 0; }
