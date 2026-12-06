import type { FileChange } from "../../../shared/schemas.ts";
import type { PressMode } from "../../ui/pressMode.ts";
import { fileKey } from "./tree.ts";
import type { FileNode } from "./tree.ts";

export interface FileSelection {
  keys: ReadonlySet<string>;
  anchor: string;
}

/** Ranges follow the rendered order. A folded or removed anchor starts a new range. */
export function selectFileRows(
  selection: FileSelection | null,
  key: string,
  mode: PressMode,
  rows: readonly { key: string }[],
): FileSelection {
  if (mode === "toggle") {
    const keys = new Set(selection?.keys);
    if (!keys.delete(key)) keys.add(key);
    return { keys, anchor: key };
  }
  if (mode === "range" && selection) {
    const from = rows.findIndex((row) => row.key === selection.anchor);
    const to = rows.findIndex((row) => row.key === key);
    if (from !== -1 && to !== -1) {
      const range = rows.slice(Math.min(from, to), Math.max(from, to) + 1);
      return { keys: new Set(range.map((row) => row.key)), anchor: selection.anchor };
    }
  }
  return { keys: new Set([key]), anchor: key };
}

/** Resolve keys against the current tree so a folder and its selected descendants contribute each path once. */
export function fileSelectionTargets(nodes: readonly FileNode[], selected: ReadonlySet<string>) {
  const keys = new Set<string>();
  const files = new Map<string, FileChange>();
  function visit(children: readonly FileNode[], insideSelectedFolder: boolean) {
    for (const node of children) {
      const chosen = selected.has(node.key);
      if (chosen) keys.add(node.key);
      const included = chosen || insideSelectedFolder;
      if (node.kind === "folder") visit(node.children, included);
      else if (included) files.set(node.file.path, node.file);
    }
  }
  visit(nodes, false);
  return { keys, files: [...files.values()] };
}

/** Selection enriched with its last resolved file paths so compacted folders survive refreshes and mode toggles. */
export interface TrackedFileSelection extends FileSelection {
  paths: readonly string[];
}

function sameKeySet(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  if (a.size !== b.size) return false;
  for (const key of a) if (!b.has(key)) return false;
  return true;
}

function samePaths(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

function hasNodeKey(nodes: readonly FileNode[], key: string): boolean {
  for (const node of nodes) {
    if (node.key === key) return true;
    if (node.kind === "folder" && hasNodeKey(node.children, key)) return true;
  }
  return false;
}

/**
 * Reconciles a tracked selection against updated tree/list nodes and current files. When a folder key disappears
 * (because a status refresh compacted its folder chain or the view switched from tree to list), any previously
 * selected files that still exist are preserved as concrete file keys. Returns the input reference unchanged when
 * nothing changed, or null when no selected file remains.
 */
export function reconcileFileSelection<T extends TrackedFileSelection>(
  selection: T,
  nodes: readonly FileNode[],
  currentFiles: readonly Pick<FileChange, "path">[],
): T | null {
  const resolved = fileSelectionTargets(nodes, selection.keys);
  const nextKeys = new Set(resolved.keys);
  if (resolved.keys.size < selection.keys.size && selection.paths.length > 0 && currentFiles.length > 0) {
    const available = new Set(currentFiles.map((file) => file.path));
    const covered = new Set(resolved.files.map((file) => file.path));
    for (const path of selection.paths) {
      if (available.has(path) && !covered.has(path)) nextKeys.add(fileKey(path));
    }
  }
  const finalResolved = nextKeys.size === resolved.keys.size ? resolved : fileSelectionTargets(nodes, nextKeys);
  if (finalResolved.files.length === 0) return null;
  const nextPaths = finalResolved.files.map((file) => file.path);
  const nextAnchor = hasNodeKey(nodes, selection.anchor) ? selection.anchor : fileKey(nextPaths[0]);
  if (sameKeySet(selection.keys, finalResolved.keys) && selection.anchor === nextAnchor && samePaths(selection.paths, nextPaths)) {
    return selection;
  }
  return { ...selection, keys: finalResolved.keys, anchor: nextAnchor, paths: nextPaths };
}
