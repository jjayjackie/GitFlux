// Pure VS Code-style repository branch indicator and sync counter formatting, shared between the toolbar header and
// the navigator's repository rows. Pure (no React): unit-tested under Node type-stripping.

export interface BranchStateInput {
  branch: string | null;
  changed: boolean;
  staged: boolean;
  merging?: boolean;
  conflicted: boolean;
  operation: string | null;
}

export type BranchVisualState = "detached" | "conflict" | "staged" | "changed" | "clean";

/** VS Code's dirty marks appended to a branch name: "*" changed, "+" staged, "!" merging/conflicted/operation. */
export function branchDirtySuffix({ changed, staged, merging = false, conflicted, operation }: BranchStateInput): string {
  return (changed ? "*" : "") + (staged ? "+" : "") + (merging || conflicted || operation !== null ? "!" : "");
}

/** Most pressing branch state for picking the VS Code codicon. */
export function branchVisualState({ branch, changed, staged, merging = false, conflicted, operation }: BranchStateInput): BranchVisualState {
  if (branch === null) return "detached";
  if (merging || conflicted || operation !== null) return "conflict";
  if (staged) return "staged";
  if (changed) return "changed";
  return "clean";
}

/** Appends VS Code's dirty marks to a display branch label. */
export function formatBranchWithMarks(label: string, state: BranchStateInput): string {
  return `${label}${branchDirtySuffix(state)}`;
}

const wholeCount = (value: number) => (Number.isFinite(value) ? Math.max(0, Math.trunc(value)) : 0);

/** Formats ahead/behind counts as VS Code shows them inside the Sync control ("0↓ 3↑"), or null when up to date. */
export function formatSyncCounts(behind: number, ahead: number): string | null {
  const down = wholeCount(behind);
  const up = wholeCount(ahead);
  if (down === 0 && up === 0) return null;
  return `${down}↓ ${up}↑`;
}
