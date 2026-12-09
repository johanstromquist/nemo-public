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

export type EffortLevel = typeof EFFORT_LEVELS[number];
/** Where the cap that applies to a seat comes from: the installation-wide setting or the seat's assigned role. */
export type EffortCapSource = "global" | "role" | null;

function isEffortLevel(level: string | null | undefined): level is EffortLevel { return typeof level === "string" && rank(level) >= 0; }
/** Rank used for cap comparisons: a name off the ladder sorts above every level, so an unknown setting fails closed. */
function capRank(level: string): number { const value = rank(level); return value < 0 ? EFFORT_LEVELS.length : value; }

/**
 * Returns the stricter of the installation-wide and role caps. A role cap wins ties so the reported source is stable.
 * A missing or unrecognised cap counts as no cap, so an unset installation has no limit.
 */
export function effectiveCap(globalCap: string | null | undefined, roleCap: string | null | undefined): { cap: EffortLevel | null; source: EffortCapSource } {
  const global = isEffortLevel(globalCap) ? globalCap : null;
  const role = isEffortLevel(roleCap) ? roleCap : null;
  if (global === null) return { cap: role, source: role === null ? null : "role" };
  if (role === null) return { cap: global, source: "global" };
  return rank(role) <= rank(global) ? { cap: role, source: "role" } : { cap: global, source: "global" };
}

/** True when a user-set (non-Auto) level is above the cap. Unknown level names count as above, so they are flagged, never silently trusted. */
export function isAboveCap(setting: string | null | undefined, cap: string | null | undefined): boolean {
  if (!setting || !cap || setting === "auto") return false;
  return capRank(setting) > capRank(cap);
}

/**
 * Clamps an agent-selected level to the highest level the model supports at or below `cap`. A null request means the model default,
 * which is clamped too. Names off the ladder fail closed. When the model lists no levels the cap itself is applied to an over-cap request.
 * Only agent-selected effort goes through this: a level the user set is flagged with {@link isAboveCap}, not clamped.
 */
export function clampEffort(requested: string | null, modelLevels: readonly string[], modelDefault: string | null, cap: string | null): { applied: string | null; clamped: boolean } {
  if (!cap) return { applied: requested, clamped: false };
  const ceiling = capRank(cap);
  if (!modelLevels.length) {
    return requested !== null && capRank(requested) > ceiling ? { applied: cap, clamped: true } : { applied: requested, clamped: false };
  }
  const candidate = requested ?? modelDefault;
  if (candidate === null || (isEffortLevel(candidate) && rank(candidate) <= ceiling)) return { applied: requested, clamped: false };
  const allowed = modelLevels.filter(level => isEffortLevel(level) && rank(level) <= ceiling);
  const highest = allowed.reduce<string | null>((best, level) => best === null || rank(level) > rank(best) ? level : best, null);
  // With no allowed level, null leaves the choice to the model default rather than inventing a level the model does not list.
  return { applied: highest, clamped: true };
}
