export interface SupervisionEpisode {
  monitorKey: string;
  scopeId: string;
  active: boolean;
  fingerprint: string;
  lastNotifiedFingerprint: string | null;
  lastNotifiedAt: number | null;
  noticeCount: number;
  activeSince: number | null;
  revision: number;
}

export interface EpisodeRepository {
  getSupervisionEpisode(monitorKey: string, scopeId: string): SupervisionEpisode | undefined;
  saveSupervisionEpisode(episode: SupervisionEpisode): SupervisionEpisode;
}

export interface EpisodeReservation {
  monitorKey: string;
  scopeId: string;
  noticeCount: number;
  bookedRevision: number;
  previous: SupervisionEpisode;
}

/** Identifies a delivery failure that confirms the recipient did not accept the notice. */
export class DefiniteEpisodeDeliveryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DefiniteEpisodeDeliveryError";
  }
}

export interface EpisodeGateOptions {
  now?: () => number;
  cooldownMs?: number;
  sustainedActiveMs?: number;
}

/** Persists active edges before delivery so restarts and overlapping sweeps cannot repeat a notice. */
export class EpisodeNotificationGate {
  private readonly now: () => number;
  private readonly cooldownMs: number;
  private readonly sustainedActiveMs: number;

  constructor(private readonly repository: EpisodeRepository, options: EpisodeGateOptions = {}) {
    this.now = options.now ?? Date.now;
    this.cooldownMs = options.cooldownMs ?? 20 * 60_000;
    this.sustainedActiveMs = options.sustainedActiveMs ?? 15 * 60_000;
  }

  observe(monitorKey: string, scopeId: string, active: boolean, fingerprint: string): EpisodeReservation | null {
    const now = this.now();
    const previous = this.repository.getSupervisionEpisode(monitorKey, scopeId);
    if (!previous) {
      this.repository.saveSupervisionEpisode({ monitorKey, scopeId, active, fingerprint, lastNotifiedFingerprint: null,
        lastNotifiedAt: null, noticeCount: 0, activeSince: active ? now : null, revision: 1 });
      return null;
    }

    if (active) {
      const activeSince = previous.active ? previous.activeSince ?? now : now;
      const sustained = now - activeSince >= this.sustainedActiveMs;
      const noticeCount = sustained ? 0 : previous.noticeCount;
      if (!previous.active || previous.fingerprint !== fingerprint || previous.activeSince !== activeSince || previous.noticeCount !== noticeCount) {
        this.repository.saveSupervisionEpisode({ ...previous, active: true, fingerprint, noticeCount, activeSince });
      }
      return null;
    }
    if (!previous.active) {
      if (previous.fingerprint !== fingerprint) this.repository.saveSupervisionEpisode({ ...previous, fingerprint });
      return null;
    }

    const sustained = now - (previous.activeSince ?? now) >= this.sustainedActiveMs;
    const noticeCount = sustained ? 0 : previous.noticeCount;
    const changedFingerprint = previous.lastNotifiedFingerprint !== null && previous.lastNotifiedFingerprint !== fingerprint;
    const cooldownElapsed = previous.lastNotifiedAt === null || now - previous.lastNotifiedAt >= this.cooldownMs;
    const flapSuppressed = noticeCount >= 2 && !changedFingerprint;
    const shouldNotify = cooldownElapsed && !flapSuppressed;
    const saved = this.repository.saveSupervisionEpisode({ ...previous, active: false, fingerprint, activeSince: null,
      noticeCount: shouldNotify ? noticeCount + 1 : noticeCount,
      lastNotifiedAt: shouldNotify ? now : previous.lastNotifiedAt,
      lastNotifiedFingerprint: shouldNotify ? fingerprint : previous.lastNotifiedFingerprint });
    return shouldNotify ? { monitorKey, scopeId, noticeCount: saved.noticeCount, bookedRevision: saved.revision, previous } : null;
  }

  rollback(reservation: EpisodeReservation): boolean {
    const current = this.repository.getSupervisionEpisode(reservation.monitorKey, reservation.scopeId);
    if (!current || current.revision !== reservation.bookedRevision) return false;
    this.repository.saveSupervisionEpisode({ ...reservation.previous, revision: current.revision });
    return true;
  }
}
