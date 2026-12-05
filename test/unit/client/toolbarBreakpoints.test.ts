import assert from "node:assert/strict";
import { test } from "node:test";
import { TOOLBAR_ACTIONS, TOOLBAR_BREAKPOINTS, toolbarLayout } from "../../../client/views/toolbar/breakpoints.ts";

test("wide: every action inline with its label on one row", () => {
  const layout = toolbarLayout(TOOLBAR_BREAKPOINTS.labels);
  assert.equal(layout.labels, true);
  assert.equal(layout.stacked, false);
  assert.deepEqual([...layout.inline], [...TOOLBAR_ACTIONS]);
});

test("medium: every action inline as an icon on one row", () => {
  const layout = toolbarLayout(TOOLBAR_BREAKPOINTS.labels - 1);
  assert.equal(layout.labels, false);
  assert.equal(layout.stacked, false);
  assert.deepEqual([...layout.inline], [...TOOLBAR_ACTIONS]);
  assert.equal(toolbarLayout(TOOLBAR_BREAKPOINTS.singleRow).stacked, false);
});

test("narrow and unmeasured: all actions stay inline on a stacked second row", () => {
  for (const width of [TOOLBAR_BREAKPOINTS.singleRow - 1, 280, 180, 0, Number.NaN]) {
    const layout = toolbarLayout(width);
    assert.equal(layout.labels, false, `labels at ${width}`);
    assert.equal(layout.stacked, true, `stacked at ${width}`);
    assert.deepEqual([...layout.inline], [...TOOLBAR_ACTIONS], `inline at ${width}`);
  }
});

test("the layout only ever widens as width grows", () => {
  let last = -1;
  for (let width = 1; width < 1000; width += 10) {
    const layout = toolbarLayout(width);
    const score = (layout.stacked ? 0 : 1) + (layout.labels ? 1 : 0);
    assert.ok(score >= last, `at ${width}`);
    last = score;
  }
});
