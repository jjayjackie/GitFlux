// Pure unit tests for client AI commit scope & signature helpers.

import assert from "node:assert/strict";
import { test } from "node:test";
import { resolveFieldDraftState, updateFieldDraft } from "../../../client/settings/draftState.ts";
import { resolveUiScope, scopeFileCount, shortModelLabel, statusChangeSignature } from "../../../client/views/changes/aiScope.ts";

const file = (path: string, status = "M") => ({ path, status });

test("resolveUiScope chooses staged first in auto mode, otherwise all", () => {
  assert.equal(resolveUiScope("auto", { staged: [file("a.ts")], changes: [file("b.ts")] }), "staged");
  assert.equal(resolveUiScope("auto", { staged: [], changes: [file("b.ts")] }), "all");
  assert.equal(resolveUiScope("all", { staged: [file("a.ts")], changes: [file("b.ts")] }), "all");
  assert.equal(resolveUiScope("unstaged", { staged: [file("a.ts")], changes: [file("b.ts")] }), "unstaged");
});

test("scopeFileCount deduplicates paths modified in both index and working tree", () => {
  const status = { staged: [file("a.ts"), file("b.ts")], changes: [file("b.ts"), file("c.ts", "?")] };
  assert.equal(scopeFileCount("staged", status), 2);
  assert.equal(scopeFileCount("unstaged", status), 2);
  assert.equal(scopeFileCount("all", status), 3);
});

test("statusChangeSignature changes when staged or unstaged files change", () => {
  const base = statusChangeSignature({ head: "a".repeat(40), branch: "main", staged: [file("a.ts")], changes: [] });
  const moved = statusChangeSignature({ head: "a".repeat(40), branch: "main", staged: [], changes: [file("a.ts")] });
  assert.notEqual(base, moved);
});

test("shortModelLabel formats provider and slash-separated custom model IDs compactly", () => {
  assert.equal(shortModelLabel("", ""), "");
  assert.equal(shortModelLabel("codex", ""), "codex");
  assert.equal(shortModelLabel("codex", "gpt-5-mini"), "codex/gpt-5-mini");
  assert.equal(shortModelLabel("openrouter", "anthropic/claude-3.5-haiku"), "openrouter/claude-3.5-haiku");
});

test("settings field draft rebases when unrelated settings change and flags conflict only when the same field changed", () => {
  const started = updateFieldDraft(null, "Refs: PROJ-1", "", "rev-1");
  assert.deepEqual(started, { text: "Refs: PROJ-1", baseValue: "", baseRevision: "rev-1" });

  // Unrelated setting (e.g. language) advances revision to rev-2 while customPrompt is still "".
  assert.deepEqual(resolveFieldDraftState(started, "", "rev-2"), { conflict: false, effectiveRevision: "rev-2" });
  const continued = updateFieldDraft(started, "Refs: PROJ-12", "", "rev-2");
  assert.deepEqual(continued, { text: "Refs: PROJ-12", baseValue: "", baseRevision: "rev-2" });

  // Another client concurrently changes customPrompt itself to "Other" at rev-3 -> conflict!
  assert.deepEqual(resolveFieldDraftState(continued, "Other", "rev-3"), { conflict: true, effectiveRevision: "rev-2" });
});
