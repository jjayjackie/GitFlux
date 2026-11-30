// Per-host, per-workspace state for GitFlux's main-window Diff tab (`gitflux-diff`, location: "workspace").
// Pure (no React): unit-tested. Replaces inline narrow-sidebar diff rendering when `diffPlacement === "workspace"`.
// Every entry is keyed by `hostId \0 workspaceId` (architecture §6) so hosts never share state.

import type { DiffSource, FileChange } from "../../shared/schemas.ts";
import { scopeKey } from "./selectionStore.ts";

export const MAIN_PANEL_ID = "gitflux";
export const DIFF_PANEL_ID = "gitflux-diff";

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
}

const EMPTY_VIEWER: ViewerState = { target: null, siblings: [], index: -1, seq: 0 };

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
    return a.file.path === b.file.path && a.file.from === b.file.from && JSON.stringify(a.source) === JSON.stringify(b.source);
  }
  if (a.kind === "conflict" && b.kind === "conflict") return a.path === b.path;
  if (a.kind === "blame" && b.kind === "blame") return a.path === b.path && a.rev === b.rev;
  return false;
}

/** Binds Paseo's `client.openPanel` from `index.client.tsx`. Returns the cleanup function. */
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
  const list = siblings && siblings.length > 0 ? [...siblings] : [];
  const index = list.findIndex((entry) => sameViewerTarget(entry, target));
  const next: ViewerState = {
    target,
    siblings: index >= 0 ? list : [],
    index,
    seq: ++seqCounter,
  };
  viewers.set(key, next);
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
  viewers.set(key, {
    target,
    siblings: current.siblings,
    index: nextIndex,
    seq: ++seqCounter,
  });
  emit();
  return true;
}

/** Brings the main GitFlux workspace panel to the front. */
export function openMainWorkspacePanel(workspaceId: string): void {
  openers?.openMainPanel(workspaceId);
}

/** Clears the active viewer for one host and workspace (e.g. on switching repository). */
export function clearWorkspaceViewer(hostId: string, workspaceId: string): void {
  const key = scopeKey(hostId, workspaceId);
  if (!viewers.has(key)) return;
  viewers.delete(key);
  emit();
}

/** Forgets every stored viewer across all hosts (plugin cleanup & test teardown). */
export function clearAllWorkspaceViewers(): void {
  viewers.clear();
  openers = null;
  seqCounter = 0;
  emit();
}
