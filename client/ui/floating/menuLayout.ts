export const EDGE = 4;
export const MENU_WIDTH = 256;

const FLYOUT_MIN_WIDTH = 176;
const OVERLAP = 2;

export type SubmenuLayout = { mode: "inline" } | { mode: "flyout"; left: number; width: number; top: number };

export function submenuLayout(
  panel: { width: number; height: number },
  menu: { left: number; width: number },
  rowTop: number,
  height: number,
): SubmenuLayout {
  const rightEdge = menu.left + menu.width;
  const rightRoom = panel.width - EDGE - rightEdge;
  const leftRoom = menu.left - EDGE;
  const opensRight = rightRoom >= FLYOUT_MIN_WIDTH;
  if (!opensRight && leftRoom < FLYOUT_MIN_WIDTH) return { mode: "inline" };

  const width = Math.min(MENU_WIDTH, (opensRight ? rightRoom : leftRoom) + OVERLAP);
  const wantedLeft = opensRight ? rightEdge - OVERLAP : menu.left + OVERLAP - width;
  const left = Math.max(EDGE, Math.min(wantedLeft, panel.width - EDGE - width));
  const top = Math.max(EDGE, Math.min(rowTop, panel.height - EDGE - height));
  return { mode: "flyout", left, width, top };
}
