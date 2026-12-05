import type { AgentRecord, ScheduledPromptRecord } from "../types.js";
import type { AgentStore } from "../store.js";
import { safeDiagnostic } from "../provider/safe-diagnostic.js";
import { DefiniteDeliveryError } from "./episode-gate.js";

const ONE_SHOT_RETRY_MS = 30_000;
const FAILURE_LIMIT = 3;

export interface ScheduledPromptSchedulerOptions {
  store: Pick<AgentStore, "getDueScheduledPrompts" | "claimScheduledPrompt" | "completeScheduledPrompt" | "failScheduledPrompt" | "getAgent" | "getMaster">;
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
        const claimedAt = this.now();
        if (!this.options.store.claimScheduledPrompt(prompt.id, claimedAt)) continue;
        try {
          await this.options.deliverSystemNotice(prompt.targetAgentId, prompt.prompt);
          this.options.store.completeScheduledPrompt(prompt.id);
        } catch (error) {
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
