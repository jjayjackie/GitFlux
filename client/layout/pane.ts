// What a view needs to know about where the shell put it: the layout the panel is in, and for the centre column's two
// panes (Changes over Graph) whether the pane is folded. layout/Shell.tsx provides the layout.
//
// Usage (views/changes, views/graph):
//   const pane = usePane("changes");
//   <Heading title={t("shell.changes")} collapsed={pane.collapsed} onToggle={pane.toggle} … />
//   {!pane.collapsed && <List … />}
//   const mode = useLayoutMode();   // "wide" | "medium" | "narrow"

import { createContext, useContext } from "react";
import type { ReactNode } from "react";
import { useCollapsed } from "../state/view.ts";
import type { LayoutMode } from "./layoutMode.ts";

export const LayoutModeContext = createContext<LayoutMode>("wide");
export const SideBySidePanesContext = createContext<boolean>(false);
export const NarrowTabActionsContext = createContext<((actions: ReactNode) => void) | null>(null);

/** The panel's layout: views tighten themselves in "narrow". */
export function useLayoutMode(): LayoutMode {
  return useContext(LayoutModeContext);
}

/** The centre column's panes; their folded state is kept with the tab as "pane.<id>". */
export type PaneId = "changes" | "graph";

export interface Pane {
  /** Folded: draw only the heading. Never folded in narrow or side-by-side layouts. */
  collapsed: boolean;
  /** Whether folding means anything here (false in narrow and side-by-side layouts: hide the chevron). */
  collapsible: boolean;
  /** Whether the pane draws its top heading bar (true on wide/medium; false on narrow where segmented tabs name it). */
  titled: boolean;
  toggle: () => void;
}

export function usePane(id: PaneId): Pane {
  const mode = useLayoutMode();
  const sideBySide = useContext(SideBySidePanesContext);
  const [collapsed, toggle] = useCollapsed(`pane.${id}`);
  const titled = mode !== "narrow";
  const collapsible = titled && !sideBySide;
  return { collapsed: collapsible && collapsed, collapsible, titled, toggle };
}
