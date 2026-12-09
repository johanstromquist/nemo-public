import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { ACCENT_TONES, ACCENTS, DEFAULT_ACCENT, ON_ACCENT, isAccent } from "../accent.js";
import { dashboardPage } from "../dashboard-page.js";
import { NemoDashboard } from "../dashboard.js";
import { readDashboardState } from "../dashboard-state.js";
import { isDesktopOnlyRoute } from "../remote-access.js";
import { NemoRunner } from "../runner.js";
import { AgentStore } from "../store.js";
import type { RuntimeAdapter } from "../types.js";

const emptyConfig = { mcpConfigPath: "", hookConfigPath: "", mcpServerPath: "", guardHookPath: "", ipcEndpoint: "", agentToken: "",
  privateConfigRoot: "", guardEvidencePath: "", codexGuardStatePath: "" };
const idleRuntime = (provider: "claude" | "codex"): RuntimeAdapter => ({ provider, async runTurn() { throw new Error("unused"); }, async stop() {}, hasLiveSession: () => false, async close() {} }) as unknown as RuntimeAdapter;

/** One Nemo run (runner + dashboard) on `dataDirectory`; a second call on the same folder is a restart. */
async function run(dataDirectory: string, body: (dashboard: NemoDashboard, runner: NemoRunner) => Promise<void>): Promise<void> {
  const runner = new NemoRunner({ dataDirectory, runtimes: { claude: idleRuntime("claude"), codex: idleRuntime("codex") }, prepareRuntimeConfig: async () => emptyConfig });
  const dashboard = new NemoDashboard(runner, 0);
  try { await runner.start(); await dashboard.start(); await body(dashboard, runner); }
  finally { await dashboard.close(); await runner.close(); }
}

const accentOf = (page: string) => /<html lang="en"(?: data-accent="([a-z]+)")?>/.exec(page)?.[1] ?? null;
const tokenOf = (page: string) => /<meta name="nemo-session" content="([^"]+)">/.exec(page)?.[1]!;

function luminance(hex: string): number {
  const [r, g, b] = [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16) / 255).map(c => c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
}
const contrast = (a: string, b: string) => { const [x, y] = [luminance(a), luminance(b)].sort((m, n) => n - m); return (x! + 0.05) / (y! + 0.05); };
/** The colour of `color` mixed with `other`: what the page's color-mix(in srgb, color N%, other) produces. */
function mix(color: string, percent: number, other: string): string {
  const channel = (hex: string, i: number) => parseInt(hex.slice(i, i + 2), 16);
  return `#${[1, 3, 5].map(i => Math.round(channel(color, i) * percent / 100 + channel(other, i) * (100 - percent) / 100).toString(16).padStart(2, "0")).join("")}`;
}

test("accent: exactly eight tones, validated by name, with indigo as the default", () => {
  assert.deepEqual([...ACCENTS], ["teal", "blue", "indigo", "violet", "rose", "amber", "green", "graphite"]);
  for (const accent of ACCENTS) assert.equal(isAccent(accent), true, accent);
  for (const value of ["chartreuse", "", "Teal", "teal ", "__proto__", "constructor", null, undefined, 3, {}, ["teal"]]) assert.equal(isAccent(value), false, String(value));
  assert.equal(DEFAULT_ACCENT, "indigo");
  assert.deepEqual(Object.keys(ACCENT_TONES).sort(), [...ACCENTS].sort());
});

test("accent: every tone is readable in dark and light appearance", () => {
  // Dark and light surfaces from the base stylesheet in dashboard-page.ts.
  const surfaces = { dark: ["#11131a", "#191c25", "#202431"], light: ["#edf0f6", "#f7f8fc", "#ffffff"] };
  for (const accent of ACCENTS) {
    for (const appearance of ["dark", "light"] as const) {
      const tone = ACCENT_TONES[accent][appearance];
      // The accent colours text, icons and focus rings drawn on the surfaces.
      for (const surface of surfaces[appearance]) assert.ok(contrast(tone, surface) >= 4.5, `${accent} ${appearance} on ${surface}: ${contrast(tone, surface).toFixed(2)}`);
      // Filled buttons run a gradient from the accent mixed 12% toward white (dark) or black (light) up to the accent; the label must read on both ends.
      for (const fill of [tone, mix(tone, 88, appearance === "dark" ? "#ffffff" : "#000000")]) assert.ok(contrast(ON_ACCENT[appearance], fill) >= 4.5, `${accent} ${appearance} label on ${fill}: ${contrast(ON_ACCENT[appearance], fill).toFixed(2)}`);
    }
  }
});

test("accent: the page carries data-accent, tone variables for both appearances, and only trusts a known tone", () => {
  const page = dashboardPage("t", "n", false, "rose");
  assert.match(page, /<html lang="en" data-accent="rose">/);
  for (const accent of ACCENTS) {
    assert.ok(page.includes(`html[data-accent="${accent}"]{--accent:${ACCENT_TONES[accent].dark};`), `${accent} dark`);
    assert.ok(page.includes(`html[data-accent="${accent}"] body[data-theme="light"]{--accent:${ACCENT_TONES[accent].light};`), `${accent} light`);
    assert.ok(page.includes(`.swatch[data-accent="${accent}"]{--accent:${ACCENT_TONES[accent].dark}}`), `${accent} swatch`);
  }
  assert.match(page, /html\[data-accent\] :is\([^)]*\.send-button[^)]*\)\{background:linear-gradient\(145deg,var\(--accent-lift\),var\(--accent\)\)/);
  assert.match(dashboardPage("t", "n", false, null), /<html lang="en">/, "no accent chosen: the base look");
  for (const bad of ["<script>", "chartreuse", "rose\" onload=\"x", ""]) assert.match(dashboardPage("t", "n", false, bad), /<html lang="en">/, "an unknown value is never written into the page");
});

test("accent: the store keeps the choice across a reopen, refuses unknown tones, and dashboard state exposes it", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "nemo-accent-store-"));
  const file = path.join(root, "nemo.sqlite");
  try {
    const first = new AgentStore(file);
    assert.equal(first.getAccent(), null);
    assert.equal(readDashboardState(first).accent, null);
    first.setAccent("violet");
    assert.equal(readDashboardState(first).accent, "violet");
    assert.throws(() => first.setAccent("chartreuse" as never), /not supported/);
    assert.equal(first.getAccent(), "violet", "a refused tone changes nothing");
    first.close?.();
    const second = new AgentStore(file);
    assert.equal(second.getAccent(), "violet", "kept across a reopen");
    second.setAccent("graphite");
    assert.equal(readDashboardState(second).accent, "graphite");
    second.close?.();
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("POST /api/settings/accent: needs the dashboard session, refuses a foreign origin, validates the tone, and changes nothing without both", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "nemo-accent-http-"));
  const data = path.join(root, "data");
  try {
    await run(data, async (dashboard, runner) => {
      const page = await (await fetch(dashboard.url)).text();
      assert.equal(accentOf(page), null, "no accent chosen yet");
      const token = tokenOf(page); const origin = new URL(dashboard.url).origin;
      const send = (body: string, headers: Record<string, string>) => fetch(new URL("api/settings/accent", dashboard.url), { method: "POST", body, headers: { "Content-Type": "application/json", ...headers } });
      const json = JSON.stringify({ accent: "amber" });
      const rejected: Array<[string, Record<string, string>]> = [
        ["no session header", { Origin: origin }],
        ["wrong session token", { Origin: origin, "X-Nemo-Session": "not-the-token" }],
        ["wrong origin", { Origin: "http://evil.example", "X-Nemo-Session": token }],
        ["no origin", { "X-Nemo-Session": token }],
        ["origin of another local port", { Origin: "http://127.0.0.1:1", "X-Nemo-Session": token }],
      ];
      for (const [label, headers] of rejected) {
        assert.equal((await send(json, headers)).status, 403, label);
        assert.equal(runner.store.getAccent(), null, `${label} must not change the accent`);
      }
      assert.equal((await send("{not json", { Origin: origin })).status, 403, "an unauthorized garbage body is a 403, not a 400");

      const good = { Origin: origin, "X-Nemo-Session": token };
      for (const bad of [{ accent: "chartreuse" }, { accent: 3 }, { accent: null }, {}, { accent: "Teal" }]) {
        assert.equal((await send(JSON.stringify(bad), good)).status, 400, JSON.stringify(bad));
      }
      assert.equal(runner.store.getAccent(), null, "refused tones change nothing");

      const saved = await send(json, good);
      assert.equal(saved.status, 200); assert.deepEqual(await saved.json(), { accent: "amber" });
      assert.equal(runner.store.getAccent(), "amber");
      const state = await (await fetch(new URL("api/state", dashboard.url))).json() as { accent: string | null };
      assert.equal(state.accent, "amber", "dashboard state exposes the saved accent");
      assert.equal(accentOf(await (await fetch(dashboard.url)).text()), "amber", "the next page load already carries it");
      for (const asset of ["accent.js", "helmet-mark.js"]) assert.equal((await fetch(new URL(asset, dashboard.url))).status, 200, `${asset} is served to the settings module`);
    });
    await run(data, async dashboard => {
      assert.equal(accentOf(await (await fetch(dashboard.url)).text()), "amber", "after a restart a fresh browser profile still gets amber");
    });
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("the accent route is desktop-only, so a paired remote session cannot change it", () => {
  assert.equal(isDesktopOnlyRoute("POST", "/api/settings/accent"), true);
  assert.equal(isDesktopOnlyRoute("post", "/api/settings/accent"), true);
  assert.equal(isDesktopOnlyRoute("POST", "/api/agents/w/talk"), false, "control: ordinary routes stay available");
});
