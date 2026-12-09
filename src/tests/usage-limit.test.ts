import assert from "node:assert/strict";
import test from "node:test";
import type { Provider } from "../types.js";
import { classifyUsageLimitPlan, classifyUsageLimitText, MAX_USAGE_LIMIT_WAIT_MS, parseResetsAt, USAGE_LIMIT_PATTERNS } from "../supervision/usage-limit.js";

// A fixed "now": Monday 2026-01-05 12:00 local time, so clock-time cases do not depend on when the suite runs.
const NOON = new Date(2026, 0, 5, 12, 0, 0).getTime();
const localIso = (day: number, hour: number, minute = 0) => new Date(2026, 0, day, hour, minute).toISOString();

// provider, message, expected reset time (null = a usage limit with no usable reset time).
const positives: Array<[Provider, string, string | null]> = [
  ["claude", "You've hit your limit · resets 3pm", localIso(5, 15)],
  ["claude", "You’ve hit your session limit · resets 9:30am", localIso(6, 9, 30)],
  ["claude", "You've hit your weekly limit", null],
  ["claude", "Claude AI usage limit reached|1767614400", new Date(1767614400 * 1000).toISOString()],
  ["claude", "5-hour limit reached ∙ resets 6pm", localIso(5, 18)],
  ["claude", "Weekly limit reached ∙ resets 2026-01-09T10:00:00Z", "2026-01-09T10:00:00.000Z"],
  ["codex", "You've hit your usage limit. Resets at 2099-01-01T10:00:00Z", "2099-01-01T10:00:00.000Z"],
  ["codex", "You've hit your usage limit. Upgrade to Pro or try again at Jan 7th, 2026 6:00 PM.", new Date("Jan 7, 2026 6:00 PM").toISOString()],
  ["codex", "You've hit your usage limit. Try again in 2 hours 30 minutes.", new Date(NOON + 150 * 60_000).toISOString()],
  ["codex", "{\"error\":{\"type\":\"usage_limit_reached\",\"message\":\"The usage limit has been reached\",\"resets_at\":\"2026-01-06T00:00:00Z\"}}", "2026-01-06T00:00:00.000Z"],
  ["codex", "stream error: usage_limit_reached", null],
  ["codex", "The usage limit has been reached", null],
];

// Near misses: wording that sounds like a limit but must NOT hold the provider.
const negatives: Array<[Provider, string]> = [
  ["claude", "429 rate_limit_error: Number of request tokens has exceeded your per-minute rate limit"],
  ["claude", "API Error: 429 Too Many Requests. Please retry in 20 seconds."],
  ["claude", "overloaded_error: Overloaded"],
  ["claude", "Invalid API key · Please run /login"],
  ["claude", "OAuth session expired and could not be refreshed"],
  ["claude", "Credit balance is too low"],
  ["claude", "connect ECONNREFUSED 127.0.0.1:443"],
  ["claude", "fetch failed: getaddrinfo ENOTFOUND api.anthropic.com"],
  ["claude", "The model resets its context window every turn"],
  ["codex", "Rate limit reached for gpt-5 on tokens per min (TPM). Please try again in 6s."],
  ["codex", "429 Too Many Requests"],
  ["codex", "401 Unauthorized: token expired"],
  ["codex", "stream disconnected before completion: ETIMEDOUT"],
  ["codex", "Quota check skipped"],
  ["codex", "approval limit reached for this command"],
  ["claude", "usage_limit_reached"], // Codex wording is not matched for Claude: patterns are per provider.
  ["codex", "You've hit your limit · resets 3pm"],
  ["antigravity", "You've hit your usage limit."],  // No known wording for this provider yet.
  ["claude", ""],
];

test("usage-limit classifier recognises known provider wording and reads the reset time", () => {
  for (const [provider, text, resetsAt] of positives) {
    const signal = classifyUsageLimitText(provider, text, NOON);
    assert.ok(signal, `${provider}: ${text}`);
    assert.equal(signal.resetsAt, resetsAt, `${provider}: ${text}`);
  }
});

test("usage-limit classifier ignores rate limits, auth and network errors and other providers' wording", () => {
  for (const [provider, text] of negatives) assert.equal(classifyUsageLimitText(provider, text, NOON), null, `${provider}: ${text}`);
});

test("every pattern in the table says where its wording comes from and has a positive case", () => {
  for (const [provider, entries] of Object.entries(USAGE_LIMIT_PATTERNS)) {
    for (const entry of entries ?? []) {
      assert.ok(entry.source.length > 20, `${provider}: ${entry.pattern}`);
      assert.ok(positives.some(([p, text]) => p === provider && entry.pattern.test(text)), `no positive case covers ${provider}: ${entry.pattern}`);
    }
  }
});

test("parseResetsAt reads dates, clock times, epoch seconds, relative durations and named zones", () => {
  const cases: Array<[string, string | null]> = [
    ["resets at 2026-12-07T18:00:00Z", "2026-12-07T18:00:00.000Z"],
    ["resets 6pm", localIso(5, 18)],
    ["resets at 9:30 AM", localIso(6, 9, 30)], // a clock time already past today means tomorrow
    ["resets 18:00", localIso(5, 18)],
    ["resets 12am", localIso(6, 0)],
    ["resets 12pm", localIso(6, 12)], // exactly now is not in the future
    ["resets 3pm (Not/AZone)", localIso(5, 15)], // an unknown zone falls back to local time
    ["limit|1767614400", new Date(1767614400 * 1000).toISOString()],
    ["try again in 3 days", new Date(NOON + 3 * 86_400_000).toISOString()],
    ["try again in 1 hour 5 minutes", new Date(NOON + 65 * 60_000).toISOString()],
    ["try again at Jan 7th, 2026 6:00 PM.", new Date("Jan 7, 2026 6:00 PM").toISOString()],
    ["resets soon", null],
    ["resets at 25:00", null],
    ["no reset time here", null],
  ];
  for (const [text, expected] of cases) {
    assert.equal(parseResetsAt(text, NOON), expected, text);
  }
});

test("a clock time with a named zone means the next occurrence in that zone", () => {
  const utcNoon = Date.UTC(2026, 0, 5, 12, 0, 0);
  assert.equal(parseResetsAt("You've hit your limit · resets 3pm (Europe/London)", utcNoon), "2026-01-05T15:00:00.000Z");
  assert.equal(parseResetsAt("resets 9am (America/New_York)", utcNoon), "2026-01-05T14:00:00.000Z", "12:00Z is 07:00 in New York, so 9am is later today");
  assert.equal(parseResetsAt("resets 7am (America/New_York)", utcNoon), "2026-01-06T12:00:00.000Z", "07:00 there is exactly now, so tomorrow");
  assert.equal(parseResetsAt("resets 3pm (Europe/London)", Date.UTC(2026, 6, 5, 12, 0, 0)), "2026-07-05T14:00:00.000Z", "summer time shifts the offset");
});

test("a live Claude Code 5-hour limit message is a usage limit that resets at the next 00:10 in London", () => {
  // Real message from a worker's failed turn, observed 2026-12-08. Fixed now: 2026-12-08 22:00Z (22:00 London in winter), so 00:10 is on the 9th.
  const live = "You've hit your 5-hour limit · resets 12:10am (Europe/London)";
  const signal = classifyUsageLimitText("claude", live, Date.UTC(2026, 11, 8, 22, 0, 0));
  assert.deepEqual(signal, { resetsAt: "2026-12-09T00:10:00.000Z" });
  // Just after 00:10 London the next occurrence is a day later.
  assert.equal(parseResetsAt(live, Date.UTC(2026, 11, 9, 0, 11, 0)), "2026-12-10T00:10:00.000Z");
});

test("a plan with status rejected is a usage limit; the reset time is the latest exhausted window", () => {
  const window = (usedPercent: number, resetsAt: string | null) => ({ label: "w", usedPercent, resetsAt, updatedAt: "x", cap: null });
  assert.equal(classifyUsageLimitPlan({ status: "allowed", windows: [window(100, "2026-01-01T00:00:00Z")] }), null);
  assert.equal(classifyUsageLimitPlan({ status: "warning", windows: [] }), null);
  assert.equal(classifyUsageLimitPlan({ status: null, windows: [] }), null);
  assert.deepEqual(classifyUsageLimitPlan({ status: "rejected", windows: [] }), { resetsAt: null });
  assert.deepEqual(classifyUsageLimitPlan({ status: "rejected", windows: [window(40, "2026-01-02T00:00:00Z"), window(100, "2026-01-01T05:00:00Z"), window(100, "2026-01-01T03:00:00Z")] }),
    { resetsAt: "2026-01-01T05:00:00.000Z" });
  assert.deepEqual(classifyUsageLimitPlan({ status: "rejected", windows: [window(80, "2026-01-02T00:00:00Z")] }), { resetsAt: "2026-01-02T00:00:00.000Z" });
  assert.deepEqual(classifyUsageLimitPlan({ status: "rejected", windows: [window(100, null)] }), { resetsAt: null });
});

test("out-of-range reset durations read as an unknown reset instead of throwing", () => {
  const huge = "You've hit your usage limit. Try again in 99999999999999999999999 days.";
  assert.doesNotThrow(() => parseResetsAt(huge, NOON));
  assert.equal(parseResetsAt(huge, NOON), null, "a duration that would overflow Date is unknown");
  assert.deepEqual(classifyUsageLimitText("codex", huge, NOON), { resetsAt: null }, "it is still a usage limit");
  const days = MAX_USAGE_LIMIT_WAIT_MS / 86_400_000;
  assert.equal(parseResetsAt(`try again in ${days + 1} days`, NOON), null, "a wait past the limit is unknown");
  assert.equal(parseResetsAt(`try again in ${days} days`, NOON), new Date(NOON + MAX_USAGE_LIMIT_WAIT_MS).toISOString(), "the limit itself is accepted");
  assert.equal(parseResetsAt("Resets at 9999999-01-01T00:00:00Z", NOON), null, "an unrepresentable date is unknown");
});
