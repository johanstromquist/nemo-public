/** Canonical Nemo effort order used to compare levels across provider catalogs, lowest first. */
export const EFFORT_LEVELS = ["minimal", "low", "medium", "high", "xhigh", "max"] as const;

function rank(level: string): number { return (EFFORT_LEVELS as readonly string[]).indexOf(level); }

/**
 * Maps a user-selected effort level onto the closest level a target model supports, so the choice survives a harness switch.
 * Returns null when the level is not on the canonical ladder or the target lists no usable levels. On a tie between two
 * equally near levels the lower one wins, because a switch should not silently spend more than the user chose.
 */
export function mapEffortNearest(level: string | null, modelLevels: readonly string[]): string | null {
  if (level === null || rank(level) < 0) return null;
  const candidates = modelLevels.filter(item => rank(item) >= 0);
  candidates.sort((a, b) => Math.abs(rank(a) - rank(level)) - Math.abs(rank(b) - rank(level)) || rank(a) - rank(b));
  return candidates[0] ?? null;
}
