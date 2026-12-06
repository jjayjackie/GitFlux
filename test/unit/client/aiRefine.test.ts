// Pure unit tests for AI commit quick-refine chips and candidate history (client/views/changes/aiRefine.ts).

import assert from "node:assert/strict";
import { test } from "node:test";
import { AI_PROMPT_MAX } from "../../../shared/limits.ts";
import {
  AI_CANDIDATES_MAX,
  appendRefinePrompt,
  buildRefineOverrides,
  detectLikelyChinese,
  pushCandidate,
  resolveToggleLanguage,
  stepCandidateIndex,
} from "../../../client/views/changes/aiRefine.ts";

test("detectLikelyChinese and resolveToggleLanguage flip between en and zh-CN", () => {
  assert.equal(detectLikelyChinese("feat(ui): 优化提交栏"), true);
  assert.equal(detectLikelyChinese("feat(ui): refine commit bar"), false);
  assert.equal(resolveToggleLanguage("feat(ui): 优化提交栏", "follow-ui", "en"), "en");
  assert.equal(resolveToggleLanguage("feat(ui): refine commit bar", "follow-ui", "zh-CN"), "zh-CN");
  assert.equal(resolveToggleLanguage("", "zh-CN", "en"), "en");
  assert.equal(resolveToggleLanguage("", "en", "zh-CN"), "zh-CN");
  assert.equal(resolveToggleLanguage("", "follow-ui", "zh-CN"), "en");
  assert.equal(resolveToggleLanguage("", "follow-ui", "en"), "zh-CN");
});

test("appendRefinePrompt preserves directive and enforces AI_PROMPT_MAX", () => {
  const longBase = "A".repeat(AI_PROMPT_MAX);
  const directive = "Refinement: Make it shorter.";
  const combined = appendRefinePrompt(longBase, directive);
  assert.ok(combined.length <= AI_PROMPT_MAX);
  assert.ok(combined.endsWith(directive));
  assert.equal(appendRefinePrompt("", directive), directive);
});

test("buildRefineOverrides produces targeted transient overrides without losing draft", () => {
  const base = {
    currentMessage: "feat(app): update staged changes\n\nBody text.",
    baseCustomPrompt: "Refs: TICKET-9",
    configuredStyle: "conventional" as const,
    configuredLanguage: "follow-ui" as const,
    uiLocale: "en",
  };
  const shorter = buildRefineOverrides("shorter", base);
  assert.equal(shorter.style, "concise");
  assert.equal(shorter.draftMessage, base.currentMessage);
  assert.ok(shorter.customPrompt.includes("Refs: TICKET-9"));

  const withBody = buildRefineOverrides("add-body", base);
  assert.equal(withBody.style, "detailed");

  const conv = buildRefineOverrides("conventional", { ...base, configuredStyle: "concise" });
  assert.equal(conv.style, "conventional");

  const lang = buildRefineOverrides("toggle-lang", base);
  assert.equal(lang.language, "zh-CN");
});

test("pushCandidate bounds history to AI_CANDIDATES_MAX and stepCandidateIndex clamps", () => {
  let items: string[] = [];
  let index = 0;
  for (let i = 1; i <= AI_CANDIDATES_MAX + 2; i++) {
    const next = pushCandidate(items, `c${i}`);
    items = next.items;
    index = next.index;
  }
  assert.equal(items.length, AI_CANDIDATES_MAX);
  assert.deepEqual(items, ["c3", "c4", "c5", "c6", "c7"]);
  assert.equal(index, AI_CANDIDATES_MAX - 1);
  assert.equal(stepCandidateIndex(0, items.length, -1), 0);
  assert.equal(stepCandidateIndex(4, items.length, 1), 4);
  assert.equal(stepCandidateIndex(2, items.length, -1), 1);
  assert.equal(stepCandidateIndex(0, 0, 1), 0);
});
