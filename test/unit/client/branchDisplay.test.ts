import assert from "node:assert/strict";
import { test } from "node:test";
import { branchDirtySuffix, branchVisualState, formatBranchWithMarks, formatSyncCounts } from "../../../client/views/toolbar/branchDisplay.ts";

test("branchDirtySuffix follows VS Code's *, +, ! order", () => {
  assert.equal(branchDirtySuffix({ branch: "main", changed: false, staged: false, conflicted: false, operation: null }), "");
  assert.equal(branchDirtySuffix({ branch: "main", changed: true, staged: false, conflicted: false, operation: null }), "*");
  assert.equal(branchDirtySuffix({ branch: "main", changed: false, staged: true, conflicted: false, operation: null }), "+");
  assert.equal(branchDirtySuffix({ branch: "main", changed: true, staged: true, conflicted: false, operation: null }), "*+");
  assert.equal(branchDirtySuffix({ branch: "main", changed: true, staged: true, conflicted: true, operation: null }), "*+!");
  assert.equal(branchDirtySuffix({ branch: "main", changed: false, staged: false, merging: true, conflicted: false, operation: null }), "!");
  assert.equal(branchDirtySuffix({ branch: "main", changed: false, staged: false, conflicted: false, operation: "rebase" }), "!");
});

test("branchVisualState picks the most pressing state", () => {
  assert.equal(branchVisualState({ branch: null, changed: true, staged: true, conflicted: true, operation: "merge" }), "detached");
  assert.equal(branchVisualState({ branch: "main", changed: true, staged: true, conflicted: true, operation: null }), "conflict");
  assert.equal(branchVisualState({ branch: "main", changed: true, staged: true, conflicted: false, operation: "rebase" }), "conflict");
  assert.equal(branchVisualState({ branch: "main", changed: true, staged: true, conflicted: false, operation: null }), "staged");
  assert.equal(branchVisualState({ branch: "main", changed: true, staged: false, conflicted: false, operation: null }), "changed");
  assert.equal(branchVisualState({ branch: "main", changed: false, staged: false, conflicted: false, operation: null }), "clean");
});

test("formatBranchWithMarks appends dirty indicators without altering the base label", () => {
  assert.equal(formatBranchWithMarks("main", { branch: "main", changed: true, staged: false, conflicted: false, operation: null }), "main*");
  assert.equal(formatBranchWithMarks("abc1234", { branch: null, changed: true, staged: true, conflicted: false, operation: null }), "abc1234*+");
});

test("formatSyncCounts shows VS Code's 'behind↓ ahead↑' pair whenever either count is non-zero", () => {
  assert.equal(formatSyncCounts(0, 0), null);
  assert.equal(formatSyncCounts(0, 3), "0↓ 3↑");
  assert.equal(formatSyncCounts(2, 0), "2↓ 0↑");
  assert.equal(formatSyncCounts(2, 5), "2↓ 5↑");
  assert.equal(formatSyncCounts(-1, Number.NaN), null);
  assert.equal(formatSyncCounts(1.9, 2.2), "1↓ 2↑");
});
