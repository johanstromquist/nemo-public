import type { Provider } from "../types.js";
import { DefiniteDeliveryError } from "./episode-gate.js";

/**
 * How long a provider stays held when its limit message gave no reset time, before Nemo lets agent traffic try it again.
 * This is the tunable: raise it to probe a limited provider less often, lower it to notice a reset sooner. A probe that
 * fails again simply starts a new hold.
 */
export const USAGE_LIMIT_RECHECK_MS = 15 * 60_000;

/** One provider's hold. Persisted so it survives a restart; it expires by itself at `expiresAt`. */
export interface ProviderHold {
  since: string;
  /** The reset time the provider reported, or null when unknown. */
  resetsAt: string | null;
  /** When the hold ends: `resetsAt`, or `since` + USAGE_LIMIT_RECHECK_MS when the reset time is unknown. */
  expiresAt: string;
  reason: string;
  /** Set and persisted before Nemo Control is told, so one hold produces one notice. */
  noticeSentAt: string | null;
}

export type ProviderHoldMap = Partial<Record<Provider, ProviderHold>>;

export interface ProviderHoldRepository {
  getProviderHolds(): ProviderHoldMap;
  saveProviderHolds(value: ProviderHoldMap): void;
}

/** Returns the holds still in force at `now`. Expiry is evaluated on every read; nothing sweeps expired holds. */
export function activeProviderHolds(holds: ProviderHoldMap, now = Date.now()): ProviderHoldMap {
  return Object.fromEntries(Object.entries(holds).filter(([, hold]) => Date.parse(hold.expiresAt) > now)) as ProviderHoldMap;
}

/** Formats when a hold ends for people: the reset time, or "unknown (rechecks at <time>)". */
export function describeHoldEnd(hold: Pick<ProviderHold, "resetsAt" | "expiresAt">): string {
  return hold.resetsAt ? new Date(hold.resetsAt).toLocaleString() : `unknown (rechecks at ${new Date(hold.expiresAt).toLocaleString()})`;
}

/**
 * Thrown when agent-originated input (send_message, report_result and scheduled notices) targets a seat whose provider is held.
 * It is a DefiniteDeliveryError because the message never reached the provider, so no caller treats the outcome as uncertain.
 */
export class ProviderHeldError extends DefiniteDeliveryError {
  constructor(public readonly provider: Provider, displayName: string, hold: ProviderHold) {
    super(`${displayName} usage limit reached (resets ${describeHoldEnd(hold)}); message not delivered. Ask the user whether another model should take over.`);
    this.name = "ProviderHeldError";
  }
}

/** Tracks which providers are held at their usage limit. It never changes a seat's provider; it only informs and refuses agent sends. */
export class ProviderHoldTracker {
  constructor(private readonly repository: ProviderHoldRepository, private readonly now: () => number = Date.now) {}

  /** The provider's hold, or undefined when none is in force. A hold past its expiry reads as absent. */
  get(provider: Provider): ProviderHold | undefined { return this.all()[provider]; }

  /** Every hold in force now. */
  all(): ProviderHoldMap { return activeProviderHolds(this.repository.getProviderHolds(), this.now()); }

  /**
   * Starts a hold, or refines the reset time of the one in force. Returns true only when a new hold started.
   * A reset time already in the past counts as unknown, so the provider is rechecked rather than released at once.
   */
  record(provider: Provider, reason: string, resetsAt: string | null): boolean {
    const now = this.now();
    const held = this.all();
    const known = resetsAt && Date.parse(resetsAt) > now ? resetsAt : null;
    const existing = held[provider];
    if (existing) {
      if (known && known !== existing.resetsAt) this.repository.saveProviderHolds({ ...held, [provider]: { ...existing, resetsAt: known, expiresAt: known } });
      return false;
    }
    this.repository.saveProviderHolds({ ...held, [provider]: { since: new Date(now).toISOString(), resetsAt: known,
      expiresAt: known ?? new Date(now + USAGE_LIMIT_RECHECK_MS).toISOString(), reason, noticeSentAt: null } });
    return true;
  }

  /** Marks the hold's notice as sent; returns false when it was already sent or no hold is in force. */
  claimNotice(provider: Provider): boolean {
    const held = this.all();
    const existing = held[provider];
    if (!existing || existing.noticeSentAt) return false;
    this.repository.saveProviderHolds({ ...held, [provider]: { ...existing, noticeSentAt: new Date(this.now()).toISOString() } });
    return true;
  }

  /** Re-opens the notice after delivery to Nemo Control definitely failed, so the next failure of this hold tries again. */
  releaseNotice(provider: Provider): void {
    const held = this.all();
    const existing = held[provider];
    if (existing?.noticeSentAt) this.repository.saveProviderHolds({ ...held, [provider]: { ...existing, noticeSentAt: null } });
  }

  /** Ends the hold (a successful turn, or the user's "Mark available"). Returns true when one was in force. */
  clear(provider: Provider): boolean {
    const held = this.all();
    if (!held[provider]) return false;
    const { [provider]: _removed, ...rest } = held;
    this.repository.saveProviderHolds(rest);
    return true;
  }
}
