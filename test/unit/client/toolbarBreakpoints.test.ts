import assert from "node:assert/strict";
import { test } from "node:test";
import { TOOLBAR_BREAKPOINTS, toolbarLayout } from "../../../client/views/toolbar/breakpoints.ts";

test("wide: single row, unconstrained branch width and busy label shown", () => {
  const layout = toolbarLayout(TOOLBAR_BREAKPOINTS.busyLabel);
  assert.equal(layout.stacked, false);
  assert.equal(layout.busyLabel, true);
  assert.equal(layout.branchMaxWidth, null);
});

test("medium sidebar: single row, roomier branch pill and compact spinner", () => {
  const layout = toolbarLayout(TOOLBAR_BREAKPOINTS.branchMedium);
  assert.equal(layout.stacked, false);
  assert.equal(layout.busyLabel, false);
  assert.equal(layout.branchMaxWidth, 148);
  assert.equal(toolbarLayout(TOOLBAR_BREAKPOINTS.branchWide).branchMaxWidth, null);
});

test("narrow sidebar (280px): stays on a single VS Code-style row with capped branch pill", () => {
  const layout = toolbarLayout(280);
  assert.equal(layout.stacked, false);
  assert.equal(layout.busyLabel, false);
  assert.equal(layout.branchMaxWidth, 96);
  assert.equal(toolbarLayout(TOOLBAR_BREAKPOINTS.singleRow).stacked, false);
});

test("ultra-narrow and unmeasured: wraps onto two compact rows without hiding controls", () => {
  for (const width of [TOOLBAR_BREAKPOINTS.singleRow - 1, 180, 0, -20, Number.NaN]) {
    const layout = toolbarLayout(width);
    assert.equal(layout.stacked, true, `stacked at ${width}`);
    assert.equal(layout.busyLabel, false, `busyLabel at ${width}`);
    assert.equal(layout.branchMaxWidth, 96, `branchMaxWidth at ${width}`);
  }
});

test("the layout only ever widens as width grows", () => {
  let last = -1;
  for (let width = 0; width <= 1000; width += 10) {
    const layout = toolbarLayout(width);
    const branchRank = layout.branchMaxWidth === null ? 3 : layout.branchMaxWidth === 148 ? 2 : 1;
    const score = (layout.stacked ? 0 : 10) + branchRank + (layout.busyLabel ? 1 : 0);
    assert.ok(score >= last, `at ${width}: ${score} < ${last}`);
    last = score;
  }
});
