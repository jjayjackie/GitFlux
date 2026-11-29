// GitFlux's contribution icons (client/icon.ts) and branch codicon (client/ui/codicons.ts): Paseo refuses a plugin
// whose inline SVG breaks its rules when the contribution registers, so every glyph is held to the SDK's own check,
// paints with currentColor, and draws a complete three-node branch glyph instead of Lucide's two-node GitBranch.

import assert from "node:assert/strict";
import { test } from "node:test";
import { findSvgIconProblem } from "@getpaseo/plugin";
import { GITFLUX_BRANCH_PLUS_ICON, GITFLUX_ICON } from "../../../client/icon.ts";
import { gitBranch } from "../../../client/ui/codicons.ts";

test("GitFlux contribution icons are SVGs Paseo accepts", () => {
  assert.equal(findSvgIconProblem(GITFLUX_ICON.svg.trim()), null);
  assert.equal(findSvgIconProblem(GITFLUX_BRANCH_PLUS_ICON.svg.trim()), null);
  assert.equal(findSvgIconProblem(gitBranch.svg.trim()), null);
});

test("GitFlux contribution icons follow the surface's colour on Lucide's grid", () => {
  for (const icon of [GITFLUX_ICON, GITFLUX_BRANCH_PLUS_ICON]) {
    assert.match(icon.svg, /\sviewBox="0 0 24 24"/);
    assert.match(icon.svg, /\sstroke="currentColor"/);
    assert.match(icon.svg, /<g\b[^>]*\sfill="none"[^>]*\sstroke="currentColor"/);
    assert.doesNotMatch(icon.svg, /#[0-9a-f]{3,8}\b|rgb\(/i);
  }
});

test("GitFlux branch contribution icons draw all three branch nodes", () => {
  assert.equal(GITFLUX_ICON.svg.match(/<circle\b/g)?.length, 3);
  assert.equal(GITFLUX_BRANCH_PLUS_ICON.svg.match(/<circle\b/g)?.length, 3);
});
