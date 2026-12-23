// Per-host, per-workspace state for GitFlux's main-window Diff tab (`gitflux-diff`, location: "workspace").
// Pure (no React): unit-tested. Replaces inline narrow-sidebar diff rendering when `diffPlacement === "workspace"`.
// Every entry is keyed by `hostId \0 workspaceId` (architecture §6) so hosts never share state.

import type { DiffSource, FileChange } from "../../shared/schemas.ts";
import { scopeKey } from "./selectionStore.ts";

export const MAIN_PANEL_ID = "gitflux";
export const DIFF_PANEL_ID = "gitflux-diff";

/** Maximum host+workspace viewer entries kept in memory (oldest evicted via LRU). */
export const MAX_VIEWER_WORKSPACES = 16;
/** Maximum most-recent workspaces that keep sibling lists in memory; older inactive entries keep only their active target. */
export const MAX_SIBLING_WORKSPACES = 3;
/** Maximum sibling targets retained per workspace (windowed around the active file for very large changesets). */
export const MAX_SIBLINGS = 1_000;

/** What the main workspace Diff tab can show. */
export type ViewerTarget =
  | { kind: "file"; cwd: string; source: DiffSource; file: FileChange }
  | { kind: "conflict"; cwd: string; path: string }
  | { kind: "blame"; cwd: string; path: string; rev?: string };

export interface ViewerState {
  target: ViewerTarget | null;
  /** Sibling targets from the list the file was opened from, enabling Prev / Next file stepping in the main window. */
  siblings: readonly ViewerTarget[];
  /** Index of `target` in `siblings`, or -1 when standalone. */
  index: number;
  /** Monotonic sequence counter incremented on every open/step so the panel knows in-memory state is newer than tab restore. */
  seq: number;
  /** True when this target came from persisted tab restoration on reload (can be invalidated once repo discovery resolves). */
  hydrated: boolean;
}

const EMPTY_VIEWER: ViewerState = { target: null, siblings: [], index: -1, seq: 0, hydrated: false };

const viewers = new Map<string, ViewerState>();
const listeners = new Set<() => void>();
let seqCounter = 0;

interface PanelOpeners {
  openDiffTab(workspaceId: string): void;
  openMainPanel(workspaceId: string): void;
}

let openers: PanelOpeners | null = null;

function emit() {
  for (const listener of [...listeners]) listener();
}

export function sameViewerTarget(a: ViewerTarget | null, b: ViewerTarget | null): boolean {
  if (a === b) return true;
  if (a === null || b === null || a.kind !== b.kind || a.cwd !== b.cwd) return false;
  if (a.kind === "file" && b.kind === "file") {
    return (
      a.file.path === b.file.path &&
      a.file.status === b.file.status &&
      a.file.from === b.file.from &&
      JSON.stringify(a.source) === JSON.stringify(b.source)
    );
  }
  if (a.kind === "conflict" && b.kind === "conflict") return a.path === b.path;
  if (a.kind === "blame" && b.kind === "blame") return a.path === b.path && a.rev === b.rev;
  return false;
}

function windowAround<Item>(items: readonly Item[], match: (item: Item) => boolean): readonly Item[] {
  if (items.length <= MAX_SIBLINGS) return items;
  const center = Math.max(0, items.findIndex(match));
  const half = Math.floor(MAX_SIBLINGS / 2);
  const start = Math.max(0, Math.min(items.length - MAX_SIBLINGS, center - half));
  return items.slice(start, start + MAX_SIBLINGS);
}

/** Builds a bounded sibling list (windowed around `activePath` for huge changesets) for Prev / Next stepping. */
export function buildFileSiblings(
  cwd: string,
  source: DiffSource,
  files: readonly FileChange[],
  activePath: string,
): ViewerTarget[] {
  if (files.length === 0) return [];
  return windowAround(files, (file) => file.path === activePath).map((file) => ({ kind: "file", cwd, source, file }));
}

/** Builds a bounded conflict sibling list centered on `activePath` so clicking conflict #1001+ keeps Prev/Next navigation. */
export function buildConflictSiblings(cwd: string, files: readonly FileChange[], activePath: string): ViewerTarget[] {
  if (files.length === 0) return [];
  return windowAround(files, (file) => file.path === activePath).map((file) => ({ kind: "conflict", cwd, path: file.path }));
}

function writeViewerEntry(key: string, next: ViewerState): void {
  viewers.delete(key);
  viewers.set(key, next);
  // Trim sibling lists on inactive workspaces beyond the most recent MAX_SIBLING_WORKSPACES,
  // while preserving their active target and sequence number.
  const keys = [...viewers.keys()];
  const siblingCutoff = keys.length - MAX_SIBLING_WORKSPACES;
  for (let i = 0; i < siblingCutoff; i++) {
    const k = keys[i];
    const entry = viewers.get(k);
    if (entry && entry.siblings.length > 0) {
      viewers.set(k, { target: entry.target, siblings: [], index: -1, seq: entry.seq, hydrated: entry.hydrated });
    }
  }
  while (viewers.size > MAX_VIEWER_WORKSPACES) {
    const oldest = viewers.keys().next().value;
    if (oldest === undefined) break;
    viewers.delete(oldest);
  }
}

/** Binds Paseo's workspace-layout opener from `index.client.tsx`. Returns the cleanup function. */
export function bindWorkspacePanels(next: PanelOpeners): () => void {
  openers = next;
  return () => {
    if (openers === next) openers = null;
  };
}

export function subscribeWorkspaceViewer(listener: () => void): () => void {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}

export function getWorkspaceViewer(hostId: string, workspaceId: string): ViewerState {
  return viewers.get(scopeKey(hostId, workspaceId)) ?? EMPTY_VIEWER;
}

/**
 * Sets the active diff / conflict / blame target for this host and workspace, and focuses Paseo's main-window
 * `gitflux-diff` panel.
 */
export function openWorkspaceViewer(
  hostId: string,
  workspaceId: string,
  target: ViewerTarget,
  siblings?: readonly ViewerTarget[],
): void {
  const key = scopeKey(hostId, workspaceId);
  const raw = siblings && siblings.length > 0 ? siblings : [];
  let list: ViewerTarget[];
  let index: number;
  if (raw.length > MAX_SIBLINGS) {
    const found = raw.findIndex((entry) => sameViewerTarget(entry, target));
    if (found < 0) {
      list = [];
      index = -1;
    } else {
      const half = Math.floor(MAX_SIBLINGS / 2);
      const start = Math.max(0, Math.min(raw.length - MAX_SIBLINGS, found - half));
      list = raw.slice(start, start + MAX_SIBLINGS);
      index = found - start;
    }
  } else {
    list = [...raw];
    index = list.findIndex((entry) => sameViewerTarget(entry, target));
  }
  const next: ViewerState = {
    target,
    siblings: index >= 0 ? list : [],
    index,
    seq: ++seqCounter,
    hydrated: false,
  };
  writeViewerEntry(key, next);
  emit();
  openers?.openDiffTab(workspaceId);
}

/** Moves to the previous (-1) or next (+1) sibling file inside the main-window Diff tab. */
export function stepWorkspaceViewer(hostId: string, workspaceId: string, delta: -1 | 1): boolean {
  const key = scopeKey(hostId, workspaceId);
  const current = viewers.get(key);
  if (!current || current.siblings.length < 2 || current.index < 0) return false;
  const nextIndex = current.index + delta;
  if (nextIndex < 0 || nextIndex >= current.siblings.length) return false;
  const target = current.siblings[nextIndex];
  writeViewerEntry(key, {
    target,
    siblings: current.siblings,
    index: nextIndex,
    seq: ++seqCounter,
    hydrated: false,
  });
  emit();
  return true;
}

/**
 * Hydrates a validated persisted target into the shared viewer store after reload, without stealing focus or
 * overriding any live open/clear that already occurred in this session.
 */
export function hydrateWorkspaceViewer(hostId: string, workspaceId: string, target: ViewerTarget): boolean {
  const key = scopeKey(hostId, workspaceId);
  if (viewers.has(key)) return false;
  writeViewerEntry(key, { target, siblings: [], index: -1, seq: ++seqCounter, hydrated: true });
  emit();
  return true;
}

/**
 * Invalidates a reload-hydrated target if repository discovery resolves to a different repository than the one
 * restored from tab state. Explicit live opens (`hydrated === false`) are left untouched.
 */
export function invalidateHydratedViewer(hostId: string, workspaceId: string, activeRepo: string): boolean {
  const key = scopeKey(hostId, workspaceId);
  const current = viewers.get(key);
  if (!current || !current.hydrated || current.target === null || current.target.cwd === activeRepo) return false;
  writeViewerEntry(key, { target: null, siblings: [], index: -1, seq: ++seqCounter, hydrated: false });
  emit();
  return true;
}

/** Brings the main GitFlux workspace panel to the front. */
export function openMainWorkspacePanel(workspaceId: string): void {
  openers?.openMainPanel(workspaceId);
}

/**
 * Explicitly clears the active viewer for one host and workspace (e.g. on switching repository).
 * Advances `seq` so mounted or later-mounted Diff tabs persist `null` instead of falling back to the old repo's target.
 */
export function clearWorkspaceViewer(hostId: string, workspaceId: string): void {
  const key = scopeKey(hostId, workspaceId);
  const current = viewers.get(key);
  if (current && current.target === null && current.siblings.length === 0) return;
  writeViewerEntry(key, { target: null, siblings: [], index: -1, seq: ++seqCounter, hydrated: false });
  emit();
}

/** Removes a closed or unavailable workspace's viewer entry completely from memory. */
export function evictWorkspaceViewer(hostId: string, workspaceId: string): void {
  const key = scopeKey(hostId, workspaceId);
  if (!viewers.delete(key)) return;
  emit();
}

/** Forgets every stored viewer across all hosts (plugin cleanup & test teardown). */
export function clearAllWorkspaceViewers(): void {
  viewers.clear();
  openers = null;
  seqCounter = 0;
  emit();
}
