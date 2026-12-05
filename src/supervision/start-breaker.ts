export const MAX_CONSECUTIVE_START_FAILURES = 3;
/** Gives cold provider processes time to initialize before Nemo reports a timeout. */
export const STARTUP_TIMEOUT_MS = 300_000;
export const START_BREAKER_OPEN_MESSAGE = "Automatic startup stopped after 3 consecutive provider start failures. Send a new message to retry.";

/** Marks a provider process spawn or early exit before its session accepted input. */
export class ProviderStartFailureError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "ProviderStartFailureError";
  }
}

/** Tracks consecutive explicit provider-start failures and persists snapshots through its callback. */
export class StartCircuitBreaker {
  private readonly failures = new Map<string, number>();

  constructor(initial: Record<string, number> = {}, private readonly onChange: (snapshot: Record<string, number>) => void = () => {}) {
    for (const [agentId, count] of Object.entries(initial)) {
      if (agentId && Number.isInteger(count) && count > 0) this.failures.set(agentId, Math.min(count, MAX_CONSECUTIVE_START_FAILURES));
    }
  }

  failureCount(agentId: string): number { return this.failures.get(agentId) ?? 0; }
  isOpen(agentId: string): boolean { return this.failureCount(agentId) >= MAX_CONSECUTIVE_START_FAILURES; }

  recordFailure(agentId: string): number {
    const count = Math.min(MAX_CONSECUTIVE_START_FAILURES, this.failureCount(agentId) + 1);
    this.failures.set(agentId, count);
    this.save();
    return count;
  }

  /** A ready session clears failures left by earlier start attempts. */
  recordSuccess(agentId: string): void { this.reset(agentId); }

  /** An explicit user retry starts a new consecutive-failure sequence. */
  reset(agentId: string): void {
    if (!this.failures.delete(agentId)) return;
    this.save();
  }

  snapshot(): Record<string, number> { return Object.fromEntries(this.failures); }

  private save(): void { this.onChange(this.snapshot()); }
}
