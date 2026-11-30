// Pure client helpers for AI commit scope resolution, stale-suggestion detection, and compact model labels.
// Pure (.ts, no React) so unit tests exercise every rule directly.

import type { Status } from "../../../shared/schemas.ts";
import type { AiCommitScope } from "../../../shared/settings.ts";

export type EffectiveUiScope = "staged" | "all" | "unstaged";

/** Resolves `auto` to `staged` whenever staged files exist, otherwise `all`. */
export function resolveUiScope(requested: AiCommitScope, status: Pick<Status, "staged" | "changes">): EffectiveUiScope {
  if (requested === "auto") return status.staged.length > 0 ? "staged" : "all";
  return requested;
}

/** Counts unique changed files that the effective scope covers. */
export function scopeFileCount(resolved: EffectiveUiScope, status: Pick<Status, "staged" | "changes">): number {
  if (resolved === "staged") return status.staged.length;
  if (resolved === "unstaged") return status.changes.length;
  const paths = new Set<string>();
  for (const file of status.staged) paths.add(file.path);
  for (const file of status.changes) paths.add(file.path);
  return paths.size;
}

/** Lightweight signature of working-tree status so the UI can flag when files moved after generation. */
export function statusChangeSignature(status: Pick<Status, "head" | "branch" | "staged" | "changes">): string {
  const staged = status.staged.map((file) => `${file.status}:${file.path}`).sort().join("\u0001");
  const changes = status.changes.map((file) => `${file.status}:${file.path}`).sort().join("\u0001");
  return `${status.head ?? ""}\u0000${status.branch ?? ""}\u0000${staged}\u0000${changes}`;
}

/** Compact label for the configured Paseo provider/model shown on chips and suggestion cards. */
export function shortModelLabel(providerId: string, modelId: string): string {
  const provider = providerId.trim();
  const model = modelId.trim();
  if (!provider && !model) return "";
  if (model) {
    const tail = model.split("/").pop() ?? model;
    return provider ? `${provider}/${tail}` : tail;
  }
  return provider;
}
