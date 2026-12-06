// Pure client helpers for quick AI commit message refinement chips and bounded candidate history.
// Pure (.ts, no React/RN/DOM imports) so unit tests cover every rule directly.

import { AI_PROMPT_MAX } from "../../../shared/limits.ts";
import type { AiCommitLanguage, AiCommitStyle } from "../../../shared/settings.ts";

export type AiRefineAction = "shorter" | "add-body" | "conventional" | "toggle-lang";

/** Maximum generated commit suggestions kept in memory for prev/next stepping inside the preview card. */
export const AI_CANDIDATES_MAX = 5;

const CJK_RE = /[\u3400-\u9fff]/;

/** True when `text` contains CJK ideographs (used to flip the quick language toggle accurately). */
export function detectLikelyChinese(text: string): boolean {
  return CJK_RE.test(text);
}

/** Picks the opposite output language (`en` ↔ `zh-CN`) for the quick language refine chip. */
export function resolveToggleLanguage(
  currentText: string,
  configured: AiCommitLanguage,
  uiLocale?: string,
): "en" | "zh-CN" {
  if (currentText.trim() !== "") {
    return detectLikelyChinese(currentText) ? "en" : "zh-CN";
  }
  if (configured === "zh-CN") return "en";
  if (configured === "en") return "zh-CN";
  return (uiLocale ?? "").trim().toLowerCase().startsWith("zh") ? "en" : "zh-CN";
}

const REFINE_DIRECTIVES: Record<AiRefineAction, string> = {
  shorter:
    "Refinement: Rewrite the existing draft into a shorter, sharper single-line commit subject (prefer <= 55 characters) and keep body empty unless critical context would be lost.",
  "add-body":
    "Refinement: Keep the intent of the existing draft and add a concise bulleted body ('- ' bullets) summarizing motivation and key impact without narrating trivial lines.",
  conventional:
    "Refinement: Rewrite the existing draft using strict Conventional Commits format (`<type>(<optional-scope>): <description>`).",
  "toggle-lang":
    "Refinement: Rewrite and translate the existing draft naturally into the requested output language while preserving code identifiers, filenames, and Conventional Commit types/scopes.",
};

/** Combines saved custom instructions with a transient refine directive without exceeding `AI_PROMPT_MAX`. */
export function appendRefinePrompt(baseCustomPrompt: string | undefined, directive: string, maxChars: number = AI_PROMPT_MAX): string {
  const cleanDirective = directive.trim();
  if (!cleanDirective) return (baseCustomPrompt ?? "").trim().slice(0, maxChars);
  if (cleanDirective.length >= maxChars) return cleanDirective.slice(0, maxChars);
  const base = (baseCustomPrompt ?? "").trim();
  if (!base) return cleanDirective;
  const sep = "\n\n";
  const room = maxChars - cleanDirective.length - sep.length;
  if (room <= 0) return cleanDirective;
  const trimmedBase = base.length > room ? base.slice(0, room).trimEnd() : base;
  return trimmedBase ? `${trimmedBase}${sep}${cleanDirective}` : cleanDirective;
}

export interface RefineOverrides {
  style: AiCommitStyle;
  language: AiCommitLanguage;
  customPrompt: string;
  draftMessage: string;
}

/** Builds per-request overrides for a quick-refine chip without mutating saved global AI settings. */
export function buildRefineOverrides(
  action: AiRefineAction,
  options: {
    currentMessage: string;
    baseCustomPrompt?: string;
    configuredStyle: AiCommitStyle;
    configuredLanguage: AiCommitLanguage;
    uiLocale?: string;
  },
): RefineOverrides {
  let style: AiCommitStyle = options.configuredStyle;
  let language: AiCommitLanguage = options.configuredLanguage;
  if (action === "shorter") style = "concise";
  else if (action === "add-body") style = "detailed";
  else if (action === "conventional") style = "conventional";
  else if (action === "toggle-lang") {
    language = resolveToggleLanguage(options.currentMessage, options.configuredLanguage, options.uiLocale);
  }
  return {
    style,
    language,
    customPrompt: appendRefinePrompt(options.baseCustomPrompt, REFINE_DIRECTIVES[action]),
    draftMessage: options.currentMessage,
  };
}

/** Appends a candidate to a bounded history ring and selects the newly added item. */
export function pushCandidate<T>(
  list: readonly T[],
  item: T,
  max: number = AI_CANDIDATES_MAX,
): { items: T[]; index: number } {
  const cap = Math.max(1, max);
  const next = list.length >= cap ? [...list.slice(list.length - cap + 1), item] : [...list, item];
  return { items: next, index: next.length - 1 };
}

/** Clamps candidate stepper index inside `[0, count - 1]`. */
export function stepCandidateIndex(index: number, count: number, delta: -1 | 1): number {
  if (count <= 0) return 0;
  return Math.max(0, Math.min(count - 1, index + delta));
}
