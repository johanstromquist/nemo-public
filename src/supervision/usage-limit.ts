import type { Provider, ProviderPlanStatus } from "../types.js";

/** A provider's report that its usage limit is reached. `resetsAt` is an ISO time, or null when the text did not say. */
export interface UsageLimitSignal { resetsAt: string | null }

interface LimitPattern {
  /** Matches the provider's wording of "usage limit reached". It must not match transient rate limits, auth errors or network errors. */
  pattern: RegExp;
  /** Where the wording comes from, so a maintainer can tell when a provider changes it. */
  source: string;
}

/**
 * Known usage-limit wording per provider. A usage limit is an account quota (session, weekly or plan window) that stays reached until a
 * reset time; a rate limit (HTTP 429 / `rate_limit_error`) is a transient throttle and is deliberately NOT matched, because holding a
 * provider for 15 minutes after a one-second throttle would be wrong. Add a provider's new wording here and add a positive case to
 * usage-limit.test.ts.
 */
export const USAGE_LIMIT_PATTERNS: Partial<Record<Provider, readonly LimitPattern[]>> = {
  claude: [
    { pattern: /\byou(?:'|’)ve hit your (?:[\w-]+ )?limit\b/i,
      source: "Claude Code CLI, current wording. Observed live from Claude Code on 2026-12-08: \"You've hit your 5-hour limit · resets 12:10am (Europe/London)\"; also \"You've hit your limit · resets 3pm\" and \"…your session/weekly/Opus limit\"." },
    { pattern: /\bclaude (?:ai )?usage limit reached\b/i,
      source: "Claude Code CLI, older wording: \"Claude AI usage limit reached|1760000000\" (reset time as epoch seconds after the pipe)." },
    { pattern: /\b(?:5-hour|session|weekly|opus|sonnet) limit reached\b/i,
      source: "Claude Code CLI limit banners: \"5-hour limit reached ∙ resets 3pm\", \"Weekly limit reached ∙ resets Oct 9, 10am\"." },
  ],
  codex: [
    { pattern: /\byou(?:'|’)ve hit your usage limit\b/i,
      source: "Codex CLI / app-server error: \"You've hit your usage limit. … try again at Dec 7th, 2026 6:00 PM.\" (first form is also the fixture in the private Nemo fork's provider-exhaustion test)." },
    { pattern: /\busage_limit_reached\b|\bthe usage limit has been reached\b/i,
      source: "ChatGPT backend error body used by Codex: {\"error\":{\"type\":\"usage_limit_reached\",\"message\":\"The usage limit has been reached\",\"resets_at\":…}}." },
  ],
};

/**
 * Classifies one provider's error text. Returns the reset time when the text names one, null in the signal when it does not,
 * and null overall when the text is not a usage-limit report (rate limits, auth and network errors, unrelated failures).
 */
export function classifyUsageLimitText(provider: Provider, text: string, now = Date.now()): UsageLimitSignal | null {
  if (!(USAGE_LIMIT_PATTERNS[provider] ?? []).some(entry => entry.pattern.test(text))) return null;
  return { resetsAt: parseResetsAt(text, now) };
}

/** Classifies a finished turn's plan: status "rejected" means the provider refused the turn for quota, with the plan's reset time when it reports one. */
export function classifyUsageLimitPlan(plan: Pick<ProviderPlanStatus, "status" | "windows">): UsageLimitSignal | null {
  if (plan.status !== "rejected") return null;
  const reporting = plan.windows.filter(window => window.resetsAt && Number.isFinite(Date.parse(window.resetsAt)));
  const full = reporting.filter(window => window.usedPercent >= 100);
  // The latest reset among exhausted windows is when every blocked window is open again; with none at 100% fall back to all reporting windows.
  const times = (full.length ? full : reporting).map(window => Date.parse(window.resetsAt!));
  return { resetsAt: times.length ? new Date(Math.max(...times)).toISOString() : null };
}

const RESET_CUE = /(?:resets_at"?\s*[:=]|resets?(?:\s+at)?|try again at)\s*["']?([^.\n(|]+?)(?:\s*\(([A-Za-z_]+\/[A-Za-z_]+(?:\/[A-Za-z_]+)?|UTC|GMT)\))?(?=[.\n|"']|$)/i;

/**
 * Best-effort parse of the reset time in a limit message. Understands epoch seconds after a pipe ("…reached|1760000000"),
 * "try again in 2 hours 3 minutes", a full date/time, and a clock time ("3pm", "6:30 PM (Europe/London)") that means its next occurrence
 * (in the named IANA zone, else local time). Returns null when nothing parses; callers then hold for USAGE_LIMIT_RECHECK_MS.
 */
export function parseResetsAt(text: string, now = Date.now()): string | null {
  // This runs inside the turn-failure handler, so it must never throw: anything unparseable or invalid reads as "unknown".
  try { return validResetTime(parseResetsAtUnchecked(text, now)); } catch { return null; }
}

/**
 * Longest relative wait ("try again in …") Nemo accepts from a limit message. Provider usage windows are at most a week; a month
 * leaves room for longer plan windows while rejecting nonsense such as "try again in 99999999999999 days", which would overflow Date.
 * A longer wait reads as an unknown reset, so the provider is rechecked after USAGE_LIMIT_RECHECK_MS instead.
 */
export const MAX_USAGE_LIMIT_WAIT_MS = 31 * 86_400_000;

/** Keeps a parsed reset only when it is a valid instant. */
function validResetTime(resetsAt: string | null): string | null {
  return resetsAt !== null && Number.isFinite(Date.parse(resetsAt)) ? resetsAt : null;
}

function parseResetsAtUnchecked(text: string, now: number): string | null {
  const epoch = /\|\s*(\d{10})\b/.exec(text);
  if (epoch) return new Date(Number(epoch[1]) * 1000).toISOString();
  const relative = /try again in\s+((?:\d+\s*(?:days?|d|hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)\b[\s,and]*)+)/i.exec(text);
  if (relative) {
    const unit = (name: string) => ({ d: 86_400_000, h: 3_600_000, m: 60_000, s: 1000 })[name.toLowerCase()[0]!]!;
    let total = 0;
    for (const part of relative[1]!.matchAll(/(\d+)\s*([a-z]+)/gi)) total += Number(part[1]) * unit(part[2]!);
    return total > 0 && total <= MAX_USAGE_LIMIT_WAIT_MS ? new Date(now + total).toISOString() : null;
  }
  const match = RESET_CUE.exec(text);
  if (!match) return null;
  const raw = match[1]!.trim().replace(/\s+/g, " ").replace(/(\d)(?:st|nd|rd|th)\b/gi, "$1");
  const zone = match[2];
  const clock = /^(\d{1,2})(?::(\d{2}))?\s*(am|pm)?$/i.exec(raw);
  if (clock) {
    let hour = Number(clock[1]); const minute = Number(clock[2] ?? 0); const meridiem = clock[3]?.toLowerCase();
    if (meridiem === "pm" && hour < 12) hour += 12;
    if (meridiem === "am" && hour === 12) hour = 0;
    if (hour > 23 || minute > 59 || (!meridiem && !clock[2])) return null;
    return nextClockTime(hour, minute, zone, now);
  }
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : null;
}

/** The next instant after `now` whose wall clock in `zone` (local time when absent or unknown) reads hour:minute. */
function nextClockTime(hour: number, minute: number, zone: string | undefined, now: number): string {
  if (zone) {
    try {
      const parts = (at: number) => Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone: zone, hourCycle: "h23", year: "numeric", month: "numeric",
        day: "numeric", hour: "numeric", minute: "numeric", second: "numeric" }).formatToParts(new Date(at)).map(part => [part.type, Number(part.value)])) as Record<string, number>;
      const today = parts(now);
      for (let dayOffset = 0; dayOffset <= 2; dayOffset++) {
        const wall = Date.UTC(today.year!, today.month! - 1, today.day! + dayOffset, hour, minute);
        // Two passes settle the zone's UTC offset even across a daylight-saving change.
        let instant = wall;
        for (let pass = 0; pass < 2; pass++) { const seen = parts(instant); instant += wall - Date.UTC(seen.year!, seen.month! - 1, seen.day!, seen.hour!, seen.minute!); }
        if (instant > now) return new Date(instant).toISOString();
      }
    } catch { /* an unknown zone name falls through to local time */ }
  }
  const candidate = new Date(now); candidate.setHours(hour, minute, 0, 0);
  if (candidate.getTime() <= now) candidate.setDate(candidate.getDate() + 1);
  return candidate.toISOString();
}
