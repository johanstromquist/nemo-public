import assert from "node:assert/strict";
import test from "node:test";
import { ACCENTS, DEFAULT_ACCENT } from "../accent.js";
import { dashboardPage } from "../dashboard-page.js";
import { HELMET_COLORS, helmetColor, helmetIconUrl, helmetSvg } from "../helmet-mark.js";

function luminance(hex: string): number {
  const [r, g, b] = [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16) / 255).map(c => c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
}
const contrast = (a: string, b: string) => { const [x, y] = [luminance(a), luminance(b)].sort((m, n) => n - m); return (x! + 0.05) / (y! + 0.05); };

test("helmet: every accent has a body colour that stands apart from the dark tile and the white details", () => {
  for (const accent of ACCENTS) {
    const color = HELMET_COLORS[accent];
    assert.ok(contrast(color, "#0f1018") >= 6, `${accent} against the tile`);
    assert.ok(contrast(color, "#f0f1f5") >= 1.9, `${accent} against the white details`);
  }
  assert.equal(helmetColor(null), HELMET_COLORS[DEFAULT_ACCENT], "no saved accent: the default tone");
  assert.equal(helmetColor("<bad>"), HELMET_COLORS[DEFAULT_ACCENT]);
});

test("helmet: the favicon is an SVG data URL in the accent, and CSS variables go in a style attribute", () => {
  const url = helmetIconUrl("rose");
  assert.match(url, /^data:image\/svg\+xml,/);
  assert.ok(decodeURIComponent(url.slice("data:image/svg+xml,".length)).includes(`fill="${HELMET_COLORS.rose}"`));
  const live = helmetSvg("var(--helmet)", { className: "brand-mark" });
  assert.match(live, /^<svg [^>]*class="brand-mark"/);
  assert.ok(live.includes(`style="fill:var(--helmet)"`) && !live.includes(`fill="var(`), "var() is not valid in a fill attribute");
});

test("helmet: the page uses the accent for the favicon and the header mark, keeping the PNGs as fallbacks", () => {
  const page = dashboardPage("t", "n", false, "violet");
  assert.ok(page.includes(`<link id="nemo-icon" rel="icon" type="image/svg+xml" sizes="any" href="${helmetIconUrl("violet")}">`));
  assert.match(page, /<link rel="alternate icon" type="image\/png" sizes="16x16" href="\/icons\/nemo-helmet-16\.png">/);
  assert.match(page, /<svg [^>]*class="brand-mark"[^>]*>.*style="fill:var\(--helmet\)"/);
  assert.doesNotMatch(page, /<img class="brand-mark"/);
  for (const accent of ACCENTS) assert.ok(page.includes(`html[data-accent="${accent}"]{--helmet:${HELMET_COLORS[accent]}}`), accent);
  assert.ok(page.includes(`:root{--helmet:${HELMET_COLORS[DEFAULT_ACCENT]}}`));
});
