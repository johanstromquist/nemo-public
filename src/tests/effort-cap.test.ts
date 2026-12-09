import test from "node:test";
import assert from "node:assert/strict";
import { clampEffort, effectiveCap, EFFORT_LEVELS, isAboveCap, mapEffortNearest } from "../effort-levels.js";
import { isDesktopOnlyRoute } from "../remote-access.js";

test("effective cap chooses the stricter global or role value and reports its source", () => {
  assert.deepEqual(effectiveCap("xhigh", "medium"), { cap: "medium", source: "role" });
  assert.deepEqual(effectiveCap("low", "high"), { cap: "low", source: "global" });
  assert.deepEqual(effectiveCap("medium", "medium"), { cap: "medium", source: "role" }, "a role cap wins ties so the source is stable");
  assert.deepEqual(effectiveCap(null, "high"), { cap: "high", source: "role" });
  assert.deepEqual(effectiveCap("high", null), { cap: "high", source: "global" });
});

test("no cap is the default: unset and unrecognised caps never limit anything", () => {
  assert.deepEqual(effectiveCap(null, null), { cap: null, source: null });
  assert.deepEqual(effectiveCap(undefined, ""), { cap: null, source: null });
  assert.deepEqual(effectiveCap("surprise", "also-unknown"), { cap: null, source: null });
  assert.deepEqual(clampEffort("max", ["low", "max"], null, null), { applied: "max", clamped: false });
});

test("clamps to the highest supported level at or below the cap", () => {
  assert.deepEqual(clampEffort("max", ["low", "medium", "high", "max"], null, "high"), { applied: "high", clamped: true });
  assert.deepEqual(clampEffort("xhigh", ["minimal", "low", "medium", "high", "xhigh"], null, "high"), { applied: "high", clamped: true });
  assert.deepEqual(clampEffort("high", ["low", "medium", "high"], null, "high"), { applied: "high", clamped: false });
  assert.deepEqual(clampEffort("low", ["low", "medium", "high"], null, "high"), { applied: "low", clamped: false });
  // The cap lands between supported levels: the nearest supported level below it wins.
  assert.deepEqual(clampEffort("max", ["low", "high", "max"], null, "medium"), { applied: "low", clamped: true });
});

test("the model default counts as the request when none is made", () => {
  assert.deepEqual(clampEffort(null, ["low", "medium", "high", "max"], "max", "medium"), { applied: "medium", clamped: true });
  assert.deepEqual(clampEffort(null, ["low", "medium", "high"], "medium", "high"), { applied: null, clamped: false });
  assert.deepEqual(clampEffort(null, ["low", "high"], null, "low"), { applied: null, clamped: false }, "an unknown default is left to the model");
});

test("names off the ladder and models without levels fail closed", () => {
  assert.deepEqual(clampEffort("surprise", ["minimal", "low", "medium"], null, "low"), { applied: "low", clamped: true });
  assert.deepEqual(clampEffort("max", [], null, "low"), { applied: "low", clamped: true });
  assert.deepEqual(clampEffort("low", [], null, "low"), { applied: "low", clamped: false });
  assert.deepEqual(clampEffort(null, [], "max", "low"), { applied: null, clamped: false });
  assert.deepEqual(clampEffort("max", ["high", "max"], null, "low"), { applied: null, clamped: true }, "no allowed level leaves the model default rather than inventing one");
});

test("isAboveCap flags a user-set level above the cap, ignoring Auto, blanks and no cap", () => {
  assert.equal(isAboveCap("high", "medium"), true);
  assert.equal(isAboveCap("medium", "medium"), false);
  assert.equal(isAboveCap("low", "medium"), false);
  assert.equal(isAboveCap("auto", "low"), false);
  assert.equal(isAboveCap("", "low"), false);
  assert.equal(isAboveCap(null, "low"), false);
  assert.equal(isAboveCap("high", null), false);
  assert.equal(isAboveCap("unexpected", "low"), true, "an unknown level is flagged, never trusted");
});

test("the cap helpers and the runtime-switch mapping share one effort ladder", () => {
  assert.deepEqual([...EFFORT_LEVELS], ["minimal", "low", "medium", "high", "xhigh", "max"]);
  assert.equal(mapEffortNearest("max", ["low", "medium", "high", "xhigh"]), "xhigh");
  assert.equal(isAboveCap("max", "xhigh"), true);
});

test("the global effort cap can only be changed from the desktop, never by a paired remote session", () => {
  assert.equal(isDesktopOnlyRoute("POST", "/api/settings/effort-cap"), true);
  assert.equal(isDesktopOnlyRoute("GET", "/api/state"), false);
});
