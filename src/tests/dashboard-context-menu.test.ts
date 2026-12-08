import test from "node:test";
import assert from "node:assert/strict";
import { clampMenuPosition, effortMenuChoices, submenuPosition, teamDecommissionOrder } from "../dashboard-context-menu.js";

test("team decommission stops workers before the lead", () => {
  const order = teamDecommissionOrder([{ id: "lead", role: "lead" }, { id: "w1", role: "worker" }, { id: "w2", role: "worker" }]);
  assert.deepEqual(order, ["w1", "w2", "lead"]);
  assert.deepEqual(teamDecommissionOrder([]), []);
});

test("effort menu offers the role default then each level and marks only an explicit override", () => {
  const choices = effortMenuChoices(["low", "medium", "high"], "high", true);
  assert.deepEqual(choices.map(choice => [choice.label, choice.value]), [["Use role’s effort", null], ["low", "low"], ["medium", "medium"], ["high", "high"]]);
  assert.equal(choices.find(choice => choice.checked)?.value, "high");
  assert.equal(effortMenuChoices(["low"], "low", false).find(choice => choice.checked)?.value, null);
});

test("menu positions stay inside the viewport and submenus flip", () => {
  assert.deepEqual(clampMenuPosition(390, 590, 200, 100, 400, 600), { left: 192, top: 492 });
  assert.deepEqual(clampMenuPosition(-5, -5, 200, 100, 400, 600), { left: 8, top: 8 });
  assert.deepEqual(submenuPosition({ left: 10, right: 200, top: 50 }, 150, 80, 800, 600), { left: 200, top: 46 });
  assert.equal(submenuPosition({ left: 250, right: 400, top: 50 }, 150, 80, 500, 600).left, 100);
});
