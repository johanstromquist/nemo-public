import type { AgentRecord, ScheduledPromptRecord } from "../types.js";
import type { AgentStore } from "../store.js";
import { safeDiagnostic } from "../provider/safe-diagnostic.js";
import { DefiniteDeliveryError } from "./episode-gate.js";
import { ProviderHeldError } from "./provider-hold.js";

/**
 * Scheduled-prompt limits. These two constants are the tunables: change them here and the validation,
 * error messages, store migration and MCP tool description follow (docs state the current values).
 */
/** Shortest accepted interval for a recurring scheduled prompt; shorter saved intervals are raised to it on load. */
export const MIN_SCHEDULE_INTERVAL_SECONDS = 300;
/** Most enabled scheduled prompts one agent may have created at a time. */
export const MAX_SCHEDULED_PROMPTS_PER_CREATOR = 5;
const ONE_SHOT_RETRY_MS = 30_000;
const FAILURE_LIMIT = 3;

export interface ScheduledPromptSchedulerOptions {
  store: Pick<AgentStore, "getDueScheduledPrompts" | "claimScheduledPrompt" | "completeScheduledPrompt" | "failScheduledPrompt" | "deferScheduledPrompt" | "deferClaimedScheduledPrompt" | "getAgent" | "getMaster">;
  /** Returns true when the target must not receive input now (it is busy). Deferral is never a failure. */
  shouldDefer?: (target: AgentRecord) => boolean;
  deliverSystemNotice: (targetAgentId: string | undefined, message: string) => void | Promise<void>;
  now?: () => number;
  onError?: (error: unknown) => void;
}

/** Processes due scheduled inputs on the shared supervision sweep and never repeats uncertain submissions after restart. */
export class ScheduledPromptScheduler {
  private readonly now: () => number;
  private readonly onError: ((error: unknown) => void) | undefined;
  private ticking = false;
  private stopped = false;

  constructor(private readonly options: ScheduledPromptSchedulerOptions) {
    this.now = options.now ?? Date.now;
    this.onError = options.onError;
  }

  stop(): void { this.stopped = true; }

  async tick(): Promise<void> {
    if (this.stopped || this.ticking) return;
    this.ticking = true;
    try {
      for (const prompt of this.options.store.getDueScheduledPrompts(this.now())) {
        if (this.stopped) return;
        const target = this.options.store.getAgent(prompt.targetAgentId);
        if (target && this.options.shouldDefer?.(target)) {
          // Interval prompts skip this tick and re-arm one interval ahead so missed ticks never pile up; one-shots stay due and retry on the next sweep.
          if (prompt.scheduleKind === "interval") this.options.store.deferScheduledPrompt(prompt.id, this.now());
          continue;
        }
        const claimedAt = this.now();
        if (!this.options.store.claimScheduledPrompt(prompt.id, claimedAt)) continue;
        try {
          await this.options.deliverSystemNotice(prompt.targetAgentId, prompt.prompt);
          this.options.store.completeScheduledPrompt(prompt.id);
        } catch (error) {
          // A held provider is a wait, not a failure: it does not count toward the three-failure disable and is not reported.
          if (error instanceof ProviderHeldError) { this.options.store.deferClaimedScheduledPrompt(prompt.id, prompt.lastRunAt); continue; }
          const definite = error instanceof DefiniteDeliveryError;
          const updated = this.options.store.failScheduledPrompt(prompt.id, safeDiagnostic(error instanceof Error ? error.message : String(error)),
            this.now(), definite, ONE_SHOT_RETRY_MS, FAILURE_LIMIT);
          this.onError?.(error);
          if (definite && updated && !updated.enabled && updated.consecutiveFailures >= FAILURE_LIMIT) {
            await this.notifyDisabledPrompt(prompt, this.options.store.getAgent(prompt.targetAgentId));
          }
        }
      }
    } finally { this.ticking = false; }
  }

  private async notifyDisabledPrompt(prompt: ScheduledPromptRecord, target: AgentRecord | undefined): Promise<void> {
    const recipient = this.options.store.getMaster();
    const targetName = target?.name ?? prompt.targetAgentId;
    const message = `Scheduled prompt ${prompt.id} for ${targetName} was disabled after ${FAILURE_LIMIT} definite delivery failures.`;
    try { await this.options.deliverSystemNotice(recipient?.id, message); }
    catch (error) { this.onError?.(error); }
  }
}
