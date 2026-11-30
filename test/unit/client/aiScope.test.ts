// Pure unit tests for client AI commit scope & signature helpers.

import assert from "node:assert/strict";
import { test } from "node:test";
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
