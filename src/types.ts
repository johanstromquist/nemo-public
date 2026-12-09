import type { NemoMessageMarker } from "./message-marker.js";

export type Provider = "claude" | "codex" | "antigravity";
export type ProviderId = Provider;
export type PermissionProfile = "command" | "read-only";
/** `finished` means the seat cannot accept new work and must be resurrected before reuse. */
export type AgentStatus = "idle" | "working" | "finished";
export type AgentRole = "master" | "lead" | "worker";
export type RoleKind = "nemo-control" | "team-lead" | "default-worker" | "custom-worker";
/** Saved provider models, optional supported effort levels, defaults, and instructions for a role. Blank effort uses the selected model's default. */
export interface RoleDefinition {
  key: string;
  name: string;
  kind: RoleKind;
  defaultProvider?: Provider;
  claudeModel: string;
  codexModel: string;
  claudeEffort?: string;
  codexEffort?: string;
  providerModels?: Partial<Record<ProviderId, string>>;
  providerEfforts?: Partial<Record<ProviderId, string>>;
  instructions: string;
  /** Optional maximum for agent-selected effort and Auto mode; a level the user set explicitly is flagged when above it, not clamped. Null means no role cap. */
  effortCap?: string | null;
  /** Role default for "Startup turn on restart" (off unless true); a seat's own setting overrides it. */
  startupTurn?: boolean;
}
/** Provider catalog choice. Resolved aliases and optional effort choices come from the harness. */
export interface ProviderModelOption {
  value: string;
  displayName: string;
  resolvedModel?: string;
  isDefault?: boolean;
  supportedEffortLevels?: string[];
  defaultEffortLevel?: string;
}
/** Provider-reported model choices and default. Model ordering is preserved as returned. */
export interface ProviderModelCatalog {
  models: ProviderModelOption[];
  defaultModel: string | null;
}
/** Team identity and current lead. Member IDs are added only by team-with-members projections. */
export interface TeamRecord { id: string; name: string; leadId: string | null; }
/** One direct Nemo delivery with stable database identity and sender/recipient IDs. */
export interface MessageRecord {
  id: number;
  nativeId?: string;
  senderId: string;
  recipientId: string;
  text: string;
  createdAt: string;
  attachments?: ChatAttachmentSummary[];
}

/** Lifecycle of one expected result: open and turn_done are live; failed still allows reminders; reported, escalated and closed are final. */
export type AssignmentStatus = "open" | "turn_done" | "failed" | "reported" | "escalated" | "closed";

/** A task a lead sent a worker with expectsResult, kept in SQLite so reminders and escalation survive restarts. */
export interface AssignmentRecord {
  id: string;
  /** Client message id of the delivery that carried the task. */
  messageId: string;
  workerId: string;
  assignerId: string;
  /** Short excerpt of the task text for notices. */
  task: string;
  status: AssignmentStatus;
  /** Reminders already sent to the worker for this assignment. */
  reminderCount: number;
  /** Diagnostic of the last turn failure already reported to the assigner; repeats of the same text are not reported again. */
  lastFailure: string | null;
  createdAt: number;
  lastEventAt: number;
}

export interface ScheduledPromptRecord {
  id: string;
  targetAgentId: string;
  createdByAgentId: string;
  prompt: string;
  scheduleKind: "once" | "interval";
  intervalMs: number | null;
  nextRunAt: number;
  enabled: boolean;
  cancelled: boolean;
  lastRunAt: number | null;
  lastError: string | null;
  consecutiveFailures: number;
  createdAt: number;
  /** Why the prompt was disabled by Nemo (for example its creator or target was stopped); null when it is enabled or was cancelled by its owner. */
  disabledReason: string | null;
}
/** Durable, body-free lookup state for resolving one delivery in its recipient's native history. */
export interface NativeMessageLocator {
  id: number;
  messageId: string;
  senderId: string;
  recipientId: string;
  sessionId: string;
  createdAt: string;
  scanCursor: string | null;
  recordCursor: string | null;
  located: boolean;
}
/** Provider and workspace binding required to reopen or page one native agent session. */
export interface NativeSessionReference {
  id: number;
  agentId: string;
  provider: Provider;
  sessionId: string;
  workspace: string;
  createdAt: string;
}
/** A saved Codex thread could not resume, so the provider opened a replacement thread. */
export interface NativeSessionRecovery {
  previousSessionId: string;
  sessionId: string;
  occurredAt: string;
}
/** Durable inline notice associated with one native session boundary. */
export interface ConversationNotice {
  agentId: string;
  sessionId: string;
  text: string;
  createdAt: string;
}
/** Live or locally reconciled conversation item, including tool activity and submission status. */
export interface ConversationEntry {
  id: number;
  nativeId?: string;
  agentId: string;
  role: "user" | "assistant";
  text: string;
  status: "queued" | "working" | "complete" | "failed";
  createdAt: string;
  kind: "message" | "tool_call";
  toolCall: ToolCallRecord | null;
  nativeClientMessageId?: string;
  attachments?: ChatAttachmentSummary[];
}

/** Safe attachment metadata exposed beside a chat message. */
export interface ChatAttachmentSummary {
  id: string;
  name: string;
  mediaType: string;
  kind: "image" | "document";
  sizeBytes: number;
}

/** Validated provider input kept under the active Nemo data directory. */
export interface ChatAttachmentInput extends ChatAttachmentSummary {
  agentId: string;
  storagePath: string;
  extractedText: string | null;
  pageCount?: number;
}

export type ConversationTimelineItem =
  | { kind: "entry"; entry: ConversationEntry }
  | { kind: "message"; message: MessageRecord };

/** Ordering tuple used to continue a page without repeating its final item. */
export interface ConversationTimelineCursor {
  createdAt: string;
  kind: ConversationTimelineItem["kind"];
  id: number;
}

/** One bounded timeline page. An empty page may still carry a continuation cursor. */
export interface ConversationTimelinePage {
  items: ConversationTimelineItem[];
  nextCursor: string | null;
}

/** Sanitized tool-call details. Running calls settle independently as done or failed. */
export interface ToolCallRecord {
  callId: string;
  name: string;
  arguments: unknown;
  result: unknown;
  status: "running" | "done" | "failed";
  resultTruncated: boolean;
}

/** Provider callback form of a tool call. Nemo decides result truncation during sanitization. */
export type ToolCallUpdate = Omit<ToolCallRecord, "resultTruncated"> & { resultTruncated?: boolean };

/** Persistent Nemo seat identity and its current provider/session, role, model/effort overrides, workspace, and status. */
export interface AgentRecord {
  id: string;
  name: string;
  provider: Provider;
  role: AgentRole;
  assignedRole: string;
  model: string | null;
  modelOverride?: boolean;
  effort?: string | null;
  effortOverride?: boolean;
  /** True when a supervisor selected this fixed level; those selections are subject to effort caps at launch. */
  effortAgentSelected?: boolean;
  /** Level an Auto-effort seat currently runs at; null uses the model default. Meaningful only while the seat's effort mode is "auto". */
  autoEffort?: string | null;
  reportedModel: string | null;
  /** Seat-level "Startup turn on restart" override: true/false wins over the role; null/undefined uses the role's setting. */
  startupTurn?: boolean | null;
  teamId: string | null;
  /** Derived supervisor. Leads report to Nemo Control and workers report to their current team lead. */
  parentId: string | null;
  workspace: string;
  status: AgentStatus;
  providerConversationId: string | null;
  permissionProfile: PermissionProfile;
  finishedReason: string | null;
}

/** Zero-token "Nemo restarted" summary the dashboard shows at the bottom of Nemo Control's conversation. UI only: never sent to a model. */
export interface RestartCard {
  /** ISO time of this process's start. */
  restartedAt: string;
  /** Seat health summary; null when the health check is off. "pending" is true until the start-up checks have finished. */
  health: { pending: boolean; ok: number; warnings: Array<{ seat: string; reasons: string[] }> } | null;
  /** Names of the seats whose saved status was "working" when Nemo started, so Nemo reopened them to observe their work. */
  workingSeats: string[];
}

/** Per-turn token counts reported by a provider, not cumulative account totals. */
export interface TokenUsage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

/** One provider usage window with its latest utilization and reset metadata. */
export interface PlanWindow {
  label: string;
  usedPercent: number;
  resetsAt: string | null;
  updatedAt: string;
  cap: number | null;
}

/** Latest provider account-plan status available to Nemo. Nullable fields mean unknown. */
export interface ProviderPlanStatus {
  available: boolean;
  reason: string | null;
  status: "allowed" | "warning" | "rejected" | null;
  utilizationPercent: number | null;
  updatedAt: string | null;
  windows: PlanWindow[];
}

export type ArtifactCategory = "image" | "audio" | "video" | "model" | "pdf" | "markdown" | "html" | "table" | "text" | "office" | "other";
export type ArtifactPreview = "image" | "audio" | "video" | "model" | "pdf" | "html" | "table" | "text" | "download";

/** Public artefact metadata that intentionally excludes the private storage path. */
export interface ArtifactRecord {
  id: string;
  agentId: string;
  teamId: string | null;
  name: string;
  extension: string;
  mediaType: string;
  category: ArtifactCategory;
  preview: ArtifactPreview;
  sizeBytes: number;
  createdAt: string;
}

/** Completed provider turn with its native IDs, output, usage, plan, and guard evidence. */
export interface TurnResult {
  turnId: string;
  conversationId: string;
  text: string;
  usage: TokenUsage | null;
  plan: ProviderPlanStatus;
  guardEvidence: GuardEvidence;
  guardLaunchDiagnostics?: GuardLaunchTurnDiagnostics;
  exitCode: number;
  reportedModel?: string | null;
  clientMessageIds?: string[];
  sessionRecovery?: NativeSessionRecovery;
}

/** Decoded visible message or tool item from one provider-native transcript. */
export interface NativeHistoryItem {
  id: string;
  sessionId: string;
  role: "user" | "assistant" | "system";
  kind: "message" | "tool_call";
  text: string;
  createdAtMs: number | null;
  toolCall: ToolCallRecord | null;
  delivery?: NemoMessageMarker;
  clientMessageId?: string;
  attachments?: ChatAttachmentSummary[];
  providerDocumentBlocks?: Array<{ name: string; text: string }>;
}

/** One provider-native history page. `nextCursor` may remain non-null on an empty page. */
export interface NativeHistoryPage {
  items: NativeHistoryItem[];
  nextCursor: string | null;
}

export interface GuardLaunchCaptureDiagnostic {
  captureStatus: "captured" | "empty" | "missing";
  exitCode: number | null;
  stderr?: string;
}

/** Guard-hook evaluations and command captures correlated to a Codex turn. */
export interface GuardLaunchTurnDiagnostics {
  /** Hook event statuses and launcher captures are separate: Codex exposes no run-id-to-capture-path mapping. */
  hookStatuses: Array<"completed" | "failed" | "unknown" | "not_observed">;
  captureAvailability: "available" | "missing" | "unavailable";
  captures: GuardLaunchCaptureDiagnostic[];
}

/** Aggregate pre-tool guard evaluations recorded for one agent turn. */
export interface GuardEvidence {
  evaluations: number;
  denials: number;
  failures: number;
}

/** Complete provider launch configuration. Effort is omitted when the selected model uses its harness default. */
export interface TurnOptions {
  agentId: string;
  workspace: string;
  prompt: string;
  conversationId: string | null;
  permissionProfile: PermissionProfile;
  model?: string | null;
  effort?: string | null;
  roleInstruction?: string;
  mcpConfigPath: string;
  hookConfigPath: string;
  mcpServerPath: string;
  guardHookPath: string;
  ipcEndpoint: string;
  agentToken: string;
  privateConfigRoot: string;
  guardEvidencePath: string;
  codexGuardStatePath: string;
}

/** Native input acknowledgement plus a separate promise for the provider turn completion. */
export interface NativeMessageSubmission {
  clientMessageId: string;
  nativeSessionId?: string;
  sessionRecovery?: NativeSessionRecovery;
  completion: Promise<TurnResult>;
}

/** Provider-observed session state. Null means the adapter could not determine it. */
export type ProviderSessionStatus = "idle" | "working" | null;

/** Reports provider discovery and sign-in state, including safe diagnostic detail when a check fails. */
export interface ProviderAccountStatus {
  installed: boolean;
  signedIn: boolean | null;
  diagnostic?: string;
}

/** Contract implemented by each provider runtime for turns, native sessions, history, and cleanup. */
export interface RuntimeAdapter {
  readonly provider: Provider;
  /** Starts one turn, reports any replacement Codex session before submission, and returns after provider completion. */
  runTurn(options: TurnOptions, onText?: (text: string) => void, onToolCall?: (tool: ToolCallUpdate) => void, onModel?: (model: string) => void,
    onSessionRecovery?: (recovery: NativeSessionRecovery) => void): Promise<TurnResult>;
  /** Opens or resumes a saved session without submitting input and reports any replacement Codex session before returning. */
  openSession?(options: TurnOptions, onStatus?: (status: Exclude<ProviderSessionStatus, null>) => void, onModel?: (model: string) => void,
    onSessionRecovery?: (recovery: NativeSessionRecovery) => void): Promise<ProviderSessionStatus>;
  /** Submits through native input, applying options such as effort to this turn or subsequent queued turns. */
  submitMessage?(agentId: string, text: string, onToolCall?: (tool: ToolCallUpdate) => void, clientMessageId?: string, attachments?: ChatAttachmentInput[], options?: TurnOptions): Promise<NativeMessageSubmission>;
  /** Stops the owned native session and settles its pending submissions. */
  stop(agentId: string): Promise<void>;
  /** Reports whether this adapter currently owns a live session for the Nemo agent. */
  hasLiveSession(agentId: string): boolean;
  /** Lists models from the harness when it exposes a catalog. */
  listModels?(): Promise<ProviderModelCatalog>;
  /** Reports provider installation and sign-in state without returning credential material. */
  accountStatus?(): Promise<ProviderAccountStatus>;
  /** Reads a bounded page from one saved provider session. */
  readHistoryPage?(sessionId: string, workspace: string, cursor?: string | null, pageSize?: number): Promise<NativeHistoryPage>;
  /** Resolves the native transcript path for an owned session when the provider exposes it. */
  transcriptPath?(agentId: string, sessionId: string, workspace: string): Promise<string>;
  /** Closes all provider processes and resources owned by this adapter. */
  close(): Promise<void>;
}

export const zeroUsage = (): TokenUsage => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
