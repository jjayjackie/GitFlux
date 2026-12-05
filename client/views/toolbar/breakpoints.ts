// The toolbar measures its width to decide whether to show labels and give its actions a second row.

/** The toolbar's sync actions, in the order they are drawn. */
export const TOOLBAR_ACTIONS = ["fetch", "pull", "push", "sync"] as const;
export type ToolbarAction = (typeof TOOLBAR_ACTIONS)[number];

/** The widths (pixels) from which each arrangement fits, the repository and branch keeping room of their own. */
export const TOOLBAR_BREAKPOINTS = {
  /** Every action with its label. */
  labels: 640,
  /** Repository and actions fit side by side. */
  singleRow: 400,
} as const;

export interface ToolbarLayout {
  /** Draw the actions' labels beside their icons. */
  labels: boolean;
  /** The actions drawn in the toolbar. */
  inline: readonly ToolbarAction[];
  stacked: boolean;
}

/** Default to a stack until the toolbar has been measured. */
export function toolbarLayout(width: number): ToolbarLayout {
  return { labels: width >= TOOLBAR_BREAKPOINTS.labels, inline: TOOLBAR_ACTIONS, stacked: !(width >= TOOLBAR_BREAKPOINTS.singleRow) };
}
