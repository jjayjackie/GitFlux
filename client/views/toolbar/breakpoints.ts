// Responsive measurements for the VS Code-style repository header toolbar:
//   [repo] name   [branch*] [↻ 0↓ 3↑] [⋯]
// Stays on a single clean row across desktop and sidebar widths; only ultra-narrow containers (< 240px) wrap onto
// two compact rows so branch, sync and "⋯" remain reachable without clipping.

/** Width thresholds (pixels) for progressive toolbar relaxation. */
export const TOOLBAR_BREAKPOINTS = {
  /** Show the running operation's words beside the busy spinner. */
  busyLabel: 520,
  /** Give the branch switcher unconstrained horizontal room before ellipsis. */
  branchWide: 480,
  /** Medium sidebar: roomier branch pill than tight narrow sidebars. */
  branchMedium: 340,
  /** Minimum width where repository identity and right-side actions stay on one row. */
  singleRow: 256,
} as const;

export interface ToolbarLayout {
  /** Draw the running operation's text label beside the spinner. */
  busyLabel: boolean;
  /** Maximum width for the branch switcher button before ellipsis, or null when unconstrained. */
  branchMaxWidth: number | null;
  /** Fall back to two compact rows below `singleRow` (and before the first measurement). */
  stacked: boolean;
}

/** Monotonic responsive layout for the repository header toolbar. */
export function toolbarLayout(width: number): ToolbarLayout {
  const safe = Number.isFinite(width) && width > 0 ? width : 0;
  return {
    busyLabel: safe >= TOOLBAR_BREAKPOINTS.busyLabel,
    branchMaxWidth: safe >= TOOLBAR_BREAKPOINTS.branchWide ? null : safe >= TOOLBAR_BREAKPOINTS.branchMedium ? 148 : 96,
    stacked: safe < TOOLBAR_BREAKPOINTS.singleRow,
  };
}
