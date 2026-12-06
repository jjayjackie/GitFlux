import assert from "node:assert/strict";
import { test } from "node:test";
import { ciWindow } from "../../../client/views/graph/ciWindow.ts";
import { CI_SHA_BATCH_MAX, CI_WINDOW_MIN_ROWS, CI_WINDOW_OVERSCAN } from "../../../shared/limits.ts";

test("ciWindow returns empty bounds for zero rows", () => {
  assert.deepEqual(ciWindow(0, [0, 20]), { start: 0, first: 0, end: 0 });
});

test("ciWindow covers at least the minimum initial window plus overscan", () => {
  const initial = ciWindow(200, [0, 0]);
  assert.deepEqual(initial, { start: 0, first: 0, end: CI_WINDOW_MIN_ROWS + CI_WINDOW_OVERSCAN });

  const short = ciWindow(12, [0, 5]);
  assert.deepEqual(short, { start: 0, first: 0, end: 12 });
});

test("ciWindow adds overscan on both sides and stays capped at CI_SHA_BATCH_MAX", () => {
  const mid = ciWindow(200, [50, 79]);
  assert.equal(mid.start, 50 - CI_WINDOW_OVERSCAN);
  assert.equal(mid.first, 50);
  assert.equal(mid.end, 50 + CI_WINDOW_MIN_ROWS + CI_WINDOW_OVERSCAN);
  assert.ok(mid.end - mid.start <= CI_SHA_BATCH_MAX);

  const huge = ciWindow(300, [40, 150]);
  assert.equal(huge.start, 40);
  assert.equal(huge.first, 40);
  assert.equal(huge.end, 40 + CI_SHA_BATCH_MAX);
});

test("ciWindow clamps negative, out-of-range and inverted visible bounds", () => {
  assert.deepEqual(ciWindow(80, [-10, -2]), { start: 0, first: 0, end: CI_WINDOW_MIN_ROWS + CI_WINDOW_OVERSCAN });
  assert.deepEqual(ciWindow(80, [120, 140]), { start: 80 - CI_WINDOW_MIN_ROWS, first: 79, end: 80 });
  const inverted = ciWindow(80, [30, 10]);
  assert.equal(inverted.first, 30);
  assert.ok(inverted.start <= 30 && inverted.end >= 31);
});
