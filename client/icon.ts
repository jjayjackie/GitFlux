// GitFlux's glyphs for host contributions (panel, settings screen, workspace row badge, Command Center items):
// the three nodes of the app icon (assets/icon.png), a trunk and a branch curving to the right. Lucide's GitBranch
// and GitBranchPlus omit the top node and read as cut off beside branch names. Drawn on Lucide's 24-unit grid with its
// 2-unit round stroke, with explicit attributes on both `<svg>` and `<g>` so native SvgXml and web browsers paint
// identically with `currentColor`.
//
// Usage: icon: GITFLUX_ICON / GITFLUX_BRANCH_PLUS_ICON in contributions (index.client.tsx, client/commands.ts).

import type { PluginSvgIcon } from "@getpaseo/plugin/client";

const STROKE = 'fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"';

export const GITFLUX_ICON: PluginSvgIcon = {
  svg:
    `<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" ${STROKE}>` +
    `<g ${STROKE}>` +
    '<circle cx="6" cy="5" r="2.5"/><circle cx="6" cy="19" r="2.5"/><circle cx="18" cy="10" r="2.5"/>' +
    '<path d="M6 7.5v9"/><path d="M7.8 17.2C9.2 12.6 11.2 10 15.5 10"/>' +
    "</g></svg>",
};

/** Complete three-node branch glyph with a `+` mark for the "Create Branch" Command Center item. */
export const GITFLUX_BRANCH_PLUS_ICON: PluginSvgIcon = {
  svg:
    `<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" ${STROKE}>` +
    `<g ${STROKE}>` +
    '<circle cx="6" cy="5" r="2.5"/><circle cx="6" cy="19" r="2.5"/><circle cx="18" cy="8" r="2.5"/>' +
    '<path d="M6 7.5v9"/><path d="M7.8 17.2C9.2 12 11.4 8 15.5 8"/>' +
    '<path d="M18 14.5v7"/><path d="M14.5 18h7"/>' +
    "</g></svg>",
};
