import { CI_SHA_BATCH_MAX, CI_WINDOW_MIN_ROWS, CI_WINDOW_OVERSCAN } from "../../../shared/limits.ts";

export type VisibleRange = readonly [first: number, last: number];

/** Row indexes for CI prefetch. `end` is exclusive, and visible rows take priority over overscan. */
export function ciWindow(rowCount: number, [firstVisible, lastVisible]: VisibleRange) {
  if (rowCount === 0) return { start: 0, first: 0, end: 0 };
  const first = Math.max(0, Math.min(firstVisible, rowCount - 1));
  const last = Math.max(first, Math.min(lastVisible, rowCount - 1));
  const visibleCount = last - first + 1;
  const before = Math.min(CI_WINDOW_OVERSCAN, Math.max(0, CI_SHA_BATCH_MAX - visibleCount));
  const start = Math.max(0, Math.min(first - before, rowCount - CI_WINDOW_MIN_ROWS));
  const end = Math.min(rowCount, start + CI_SHA_BATCH_MAX, Math.max(last + 1, first + CI_WINDOW_MIN_ROWS) + CI_WINDOW_OVERSCAN);
  return { start, first, end };
}
