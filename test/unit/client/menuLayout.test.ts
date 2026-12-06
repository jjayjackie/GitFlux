import assert from "node:assert/strict";
import { test } from "node:test";
import { EDGE, MENU_WIDTH, submenuLayout } from "../../../client/ui/floating/menuLayout.ts";

test("submenuLayout falls back to inline when neither side fits a flyout", () => {
  assert.deepEqual(submenuLayout({ width: 280, height: 600 }, { left: 20, width: 256 }, 120, 160), { mode: "inline" });
  assert.deepEqual(submenuLayout({ width: 380, height: 600 }, { left: 120, width: 256 }, 120, 160), { mode: "inline" });
  // Exactly 175px free on both sides is still below the 176px flyout threshold.
  assert.deepEqual(submenuLayout({ width: 256 + 2 * (175 + EDGE), height: 600 }, { left: 175 + EDGE, width: 256 }, 120, 160), { mode: "inline" });
});

test("submenuLayout prefers opening right when enough room exists", () => {
  const panel = { width: 1280, height: 720 };
  const menu = { left: 300, width: MENU_WIDTH };
  const left = menu.left + menu.width - 2;
  assert.deepEqual(submenuLayout(panel, menu, 140, 180), { mode: "flyout", left, width: MENU_WIDTH, top: 140 });
  assert.ok(left + MENU_WIDTH <= panel.width - EDGE);
});

test("submenuLayout opens left for a right-anchored menu and clamps width to room", () => {
  const panel = { width: 460, height: 640 };
  const menu = { left: panel.width - EDGE - MENU_WIDTH, width: MENU_WIDTH }; // left = 200, leftRoom = 196
  assert.deepEqual(submenuLayout(panel, menu, 90, 150), { mode: "flyout", left: EDGE, width: 198, top: 90 });
});

test("submenuLayout opens left at full MENU_WIDTH on wide right-anchored toolbar menus", () => {
  const panel = { width: 1000, height: 700 };
  const menu = { left: panel.width - EDGE - MENU_WIDTH, width: MENU_WIDTH };
  assert.deepEqual(submenuLayout(panel, menu, 200, 160), { mode: "flyout", left: menu.left + 2 - MENU_WIDTH, width: MENU_WIDTH, top: 200 });
});

test("submenuLayout clamps flyout top inside vertical panel bounds", () => {
  const panel = { width: 900, height: 400 };
  const menu = { left: 40, width: MENU_WIDTH };
  const left = menu.left + menu.width - 2;

  assert.deepEqual(submenuLayout(panel, menu, -30, 120), { mode: "flyout", left, width: MENU_WIDTH, top: EDGE });
  assert.deepEqual(submenuLayout(panel, menu, 350, 160), { mode: "flyout", left, width: MENU_WIDTH, top: panel.height - EDGE - 160 });
  assert.deepEqual(submenuLayout(panel, menu, 100, 500), { mode: "flyout", left, width: MENU_WIDTH, top: EDGE });
});
