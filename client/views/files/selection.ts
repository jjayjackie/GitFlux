import type { FileChange } from "../../../shared/schemas.ts";
import type { PressMode } from "../../ui/pressMode.ts";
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
