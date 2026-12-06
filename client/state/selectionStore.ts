// What the panel has selected, shared by every instance of the panel on one host and workspace (the Explorer one and a
// workspace tab show the same repository and the same detail), and the command bus that brings Command Center items and
// keyboard shortcuts to the mounted panel. Replaces upstream's paseo-source-control: client/diffTab.ts.
//
// Pure (no React): unit-tested. The hooks are in ./selection.ts. Every entry is keyed `hostId \0 workspaceId`
// (architecture §6): what is set under one host is invisible under another.

import type { DiffSource, FileChange } from "../../shared/schemas.ts";

// --- selection ----------------------------------------------------------------------------------------------------

/** What the detail column shows. */
export type DetailTarget =
  | { kind: "none" }
  | { kind: "file"; source: DiffSource; file: FileChange }
  | { kind: "commit"; hash: string }
  | { kind: "fileHistory"; path: string }
  | { kind: "blame"; path: string; rev?: string }
  | { kind: "compare"; from: string; to: string; mode?: "direct" | "merge-base" }
  | { kind: "stash"; hash: string }
  | { kind: "conflict"; path: string };

export type DetailKind = DetailTarget["kind"];
export type ActiveDetailTarget = Exclude<DetailTarget, { kind: "none" }>;

/** Maximum previous detail views kept in the per-workspace back-navigation stack. */
export const DETAIL_HISTORY_MAX = 32;

export interface DetailOptions {
  /** Push the currently open detail onto `detailHistory` so Back returns to it (used for drill-down navigation). */
  push?: boolean;
  /** Keep `detailHistory` unchanged while replacing the active detail in place (e.g. Compare swap). */
  replace?: boolean;
}

export interface Selection {
  /** The selected repository's root; null until one is chosen (the panel then takes the first). */
  repository: string | null;
  detail: DetailTarget;
  /** Previous detail targets pushed during drill-down navigation, oldest first (bounded to DETAIL_HISTORY_MAX). */
  detailHistory: readonly ActiveDetailTarget[];
}

export const NO_DETAIL: DetailTarget = { kind: "none" };
const EMPTY: Selection = { repository: null, detail: NO_DETAIL, detailHistory: [] };

export const scopeKey = (hostId: string, workspaceId: string) => `${hostId}\u0000${workspaceId}`;

const selections = new Map<string, Selection>();
const listeners = new Set<() => void>();

function emit() {
  for (const listener of [...listeners]) listener();
}

/** Subscribes to every change of the selection store; returns the remover. For useSyncExternalStore. */
export function subscribeSelection(listener: () => void): () => void {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}

/** The selection of one host and workspace. The same object until it changes. */
export function getSelection(hostId: string, workspaceId: string): Selection {
  return selections.get(scopeKey(hostId, workspaceId)) ?? EMPTY;
}

function update(hostId: string, workspaceId: string, change: (current: Selection) => Selection) {
  const key = scopeKey(hostId, workspaceId);
  const current = selections.get(key) ?? EMPTY;
  const next = change(current);
  if (next === current) return;
  selections.set(key, next);
  emit();
}

/** Selects a repository. Choosing another one clears the detail column and its back stack: what it showed belongs to the old one. */
export function setRepository(hostId: string, workspaceId: string, root: string | null): void {
  update(hostId, workspaceId, (current) => (current.repository === root ? current : { repository: root, detail: NO_DETAIL, detailHistory: [] }));
}

/** Records the panel's initial resolved repository without clearing any detail target that was already set. */
export function syncInitialRepository(hostId: string, workspaceId: string, root: string): void {
  update(hostId, workspaceId, (current) => (current.repository !== null ? current : { ...current, repository: root }));
}

/**
 * Shows something in the detail column; `{ kind: "none" }` closes it and clears the back stack.
 * Pass `{ push: true }` for drill-down transitions (e.g. Commit → File History) so Back returns to the previous detail,
 * or `{ replace: true }` to update in place while keeping the existing back stack.
 */
export function setDetail(hostId: string, workspaceId: string, detail: DetailTarget, options?: DetailOptions): void {
  update(hostId, workspaceId, (current) => {
    if (detail.kind === "none") {
      if (current.detail.kind === "none" && current.detailHistory.length === 0) return current;
      return { ...current, detail: NO_DETAIL, detailHistory: [] };
    }
    if (options?.push) {
      if (sameDetail(current.detail, detail)) return current;
      const nextHistory =
        current.detail.kind !== "none" ? [...current.detailHistory, current.detail].slice(-DETAIL_HISTORY_MAX) : [];
      return { ...current, detail, detailHistory: nextHistory };
    }
    if (options?.replace) {
      if (sameDetail(current.detail, detail)) return current;
      return { ...current, detail };
    }
    if (sameDetail(current.detail, detail) && current.detailHistory.length === 0) return current;
    return { ...current, detail, detailHistory: [] };
  });
}

/** Steps back to the previous detail in `detailHistory`, or closes the detail column if at the root. */
export function popDetail(hostId: string, workspaceId: string): boolean {
  const current = getSelection(hostId, workspaceId);
  if (current.detail.kind === "none") return false;
  update(hostId, workspaceId, (state) => {
    if (state.detail.kind === "none") return state;
    if (state.detailHistory.length > 0) {
      const prev = state.detailHistory[state.detailHistory.length - 1];
      return { ...state, detail: prev, detailHistory: state.detailHistory.slice(0, -1) };
    }
    return { ...state, detail: NO_DETAIL, detailHistory: [] };
  });
  return true;
}

const isViewerDetail = (entry: ActiveDetailTarget) => entry.kind === "file" || entry.kind === "conflict" || entry.kind === "blame";

/** Removes inline viewer entries (file/conflict/blame) from `detailHistory` when workspace diff mode is active. */
export function pruneViewerDetailsFromHistory(hostId: string, workspaceId: string): void {
  update(hostId, workspaceId, (current) => {
    if (!current.detailHistory.some(isViewerDetail)) return current;
    return { ...current, detailHistory: current.detailHistory.filter((entry) => !isViewerDetail(entry)) };
  });
}

/** Removes a dropped or popped stash from both the active detail and `detailHistory` so Back never revisits it. */
export function dropStashDetail(hostId: string, workspaceId: string, hash: string): void {
  update(hostId, workspaceId, (current) => {
    const isTarget = (entry: DetailTarget) => entry.kind === "stash" && entry.hash === hash;
    const nextHistory = current.detailHistory.filter((entry) => !isTarget(entry));
    const historyChanged = nextHistory.length !== current.detailHistory.length;
    if (isTarget(current.detail)) {
      if (nextHistory.length > 0) {
        return { ...current, detail: nextHistory[nextHistory.length - 1], detailHistory: nextHistory.slice(0, -1) };
      }
      return { ...current, detail: NO_DETAIL, detailHistory: [] };
    }
    return historyChanged ? { ...current, detailHistory: nextHistory } : current;
  });
}

/** Whether two detail targets show the same thing. */
export function sameDetail(a: DetailTarget, b: DetailTarget): boolean {
  return a === b || JSON.stringify(a) === JSON.stringify(b);
}

// --- command bus --------------------------------------------------------------------------------------------------

/** Where the "focus-search" command puts the cursor. */
export type SearchArea = "nav" | "changes" | "graph";
/** The narrow layout's tabs (layout/Shell.tsx). */
export type NarrowTab = "changes" | "graph" | "branches";

/**
 * A command for the mounted panel, from the Command Center (client/commands.ts), a keyboard shortcut
 * (client/shortcuts.ts) or another view. A view handles the ones it owns with `useCommand([types], handler)`.
 */
export type GitCommand =
  | { type: "fetch" }
  | { type: "pull"; from?: { remote: string; branch: string } } // from: a branch of a remote rather than the upstream
  | { type: "push" }
  | { type: "sync" }
  | { type: "commit" }
  | { type: "generate-commit-message" }
  | { type: "create-branch"; startPoint?: string } // handled by the navigation's dialogs; startPoint: a revision
  | { type: "switch-branch" }
  | { type: "stash" }
  // Asked for from the graph, the navigation or a commit's details; each is handled by the view that owns its dialog.
  | { type: "checkout"; kind: "branch" | "remote" | "tag" | "commit"; ref: string } // navigation dialogs
  | { type: "merge"; ref: string } // navigation dialogs: merge `ref` into the current branch
  | { type: "rebase"; onto: string } // navigation dialogs: rebase the current branch onto `onto`
  | { type: "create-tag"; target?: string } // navigation dialogs
  | { type: "reset"; target: string } // graph dialogs: reset the current branch to `target`
  | { type: "cherry-pick"; hashes: readonly string[] } // graph dialogs
  | { type: "revert"; hashes: readonly string[] } // graph dialogs
  | { type: "interactive-rebase"; base: string } // graph dialogs: rewrite the commits after `base`
  | { type: "refresh" }
  | { type: "focus-search"; area: SearchArea }
  | { type: "show-shortcuts" }
  | { type: "close-detail" }
  | { type: "toggle-navigation" }
  | { type: "show-tab"; tab: NarrowTab }
  | { type: "diff-step"; delta: 1 | -1 }; // the diff in the detail column: next or previous change

export type GitCommandType = GitCommand["type"];

export const GIT_COMMAND_TYPES: readonly GitCommandType[] = [
  "fetch",
  "pull",
  "push",
  "sync",
  "commit",
  "generate-commit-message",
  "create-branch",
  "switch-branch",
  "stash",
  "checkout",
  "merge",
  "rebase",
  "create-tag",
  "reset",
  "cherry-pick",
  "revert",
  "interactive-rebase",
  "refresh",
  "focus-search",
  "show-shortcuts",
  "close-detail",
  "toggle-navigation",
  "show-tab",
  "diff-step",
];

interface Handler {
  id: number;
  hostId: string;
  workspaceId: string;
  /** The panel instance it belongs to (an Explorer panel and a workspace tab are two). */
  instance: string | null;
  types: ReadonlySet<GitCommandType>;
  /** Returns false to pass the command on (a `focus-search` for another area); anything else (undefined too) takes it. */
  run: (command: GitCommand) => unknown;
}

/** A command no handler took yet: kept briefly, for a panel the Command Center has just opened. */
interface Pending {
  hostId: string | null;
  workspaceId: string;
  command: GitCommand;
  at: number;
}

/** How long a command waits for a panel to mount and take it. */
export const PENDING_MS = 10_000;

let nextHandler = 1;
const handlers: Handler[] = [];
let pending: Pending[] = [];

const matches = (handler: Handler, hostId: string | null, workspaceId: string, type: GitCommandType) =>
  (hostId === null || handler.hostId === hostId) && handler.workspaceId === workspaceId && handler.types.has(type);

/**
 * Hands a command to a handler now, without queueing it: `instance`'s handlers first (a keyboard shortcut goes to the
 * panel that has focus), then the others, the most recently registered first in each. The first handler that does not
 * return false takes it. Returns whether one did.
 */
export function deliver(hostId: string | null, workspaceId: string, command: GitCommand, instance: string | null = null): boolean {
  const candidates = handlers.filter((handler) => matches(handler, hostId, workspaceId, command.type)).reverse();
  const own = instance === null ? candidates : candidates.filter((handler) => handler.instance === instance);
  const others = instance === null ? [] : candidates.filter((handler) => handler.instance !== instance);
  for (const handler of [...own, ...others]) if (handler.run(command) !== false) return true;
  return false;
}

/**
 * Sends a command to the panel of `workspaceId` on `hostId`. `hostId` null means "this installation's host": the
 * Command Center does not say which host a workspace is on, and an installation belongs to one host. The most recently
 * registered handler for the command's type takes it; with none, the command waits up to PENDING_MS for one (the panel
 * the Command Center just opened). Returns whether a handler took it now.
 */
export function dispatch(hostId: string | null, workspaceId: string, command: GitCommand, now = Date.now()): boolean {
  if (deliver(hostId, workspaceId, command)) return true;
  pending = [...pending.filter((entry) => now - entry.at < PENDING_MS), { hostId, workspaceId, command, at: now }];
  return false;
}

/**
 * Registers a handler for some command types on one host and workspace (and panel instance); returns the remover.
 * Commands that were waiting for such a handler are delivered at once, oldest first.
 */
export function registerHandler(
  hostId: string,
  workspaceId: string,
  types: readonly GitCommandType[],
  run: (command: GitCommand) => unknown,
  instance: string | null = null,
  now = Date.now(),
): () => void {
  const handler: Handler = { id: nextHandler++, hostId, workspaceId, instance, types: new Set(types), run };
  handlers.push(handler);
  const fresh = pending.filter((entry) => now - entry.at < PENDING_MS);
  const due = fresh.filter((entry) => matches(handler, entry.hostId, entry.workspaceId, entry.command.type));
  const taken = due.filter((entry) => run(entry.command) !== false);
  pending = fresh.filter((entry) => !taken.includes(entry));
  return () => {
    const at = handlers.findIndex((other) => other.id === handler.id);
    if (at !== -1) handlers.splice(at, 1);
  };
}

/** How many commands are waiting for a handler (for tests). */
export function pendingCount(): number {
  return pending.length;
}

// --- lifetime -----------------------------------------------------------------------------------------------------

/** Forgets everything kept for one host: its selections, its waiting commands and its handlers. */
export function clearHost(hostId: string): void {
  const prefix = `${hostId}\u0000`;
  let changed = false;
  for (const key of [...selections.keys()]) {
    if (key.startsWith(prefix)) {
      selections.delete(key);
      changed = true;
    }
  }
  pending = pending.filter((entry) => entry.hostId !== hostId);
  for (let n = handlers.length - 1; n >= 0; n--) if (handlers[n].hostId === hostId) handlers.splice(n, 1);
  if (changed) emit();
}

/** Forgets everything: when the plugin unloads (index.client.tsx's cleanup). */
export function clearAll(): void {
  selections.clear();
  pending = [];
  handlers.length = 0;
  emit();
}
