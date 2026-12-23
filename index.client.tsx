// The app half's entry (architecture §3): registers the panel, the settings screen and the Command Center items, and
// returns the cleanup that forgets everything kept in memory. Nothing else lives at the root.

import type { PluginClientContext } from "@getpaseo/plugin/client";
import { registerCommands } from "./client/commands.ts";
import { messages } from "./client/i18n/messages.ts";
import { GITFLUX_ICON } from "./client/icon.ts";
import { Panel } from "./client/layout/Panel.tsx";
import { SettingsScreen } from "./client/settings/SettingsScreen.tsx";
import { clearBusy } from "./client/state/busyStore.ts";
import { bindWorkspacePanels, clearAllWorkspaceViewers, DIFF_PANEL_ID, MAIN_PANEL_ID } from "./client/state/diffTabStore.ts";
import { clearAll } from "./client/state/selectionStore.ts";
import { WorkspaceGitBadge } from "./client/views/badge/WorkspaceGitBadge.tsx";
import { DiffTabPanel } from "./client/views/diffTab/DiffTabPanel.tsx";

export default function contribute(client: PluginClientContext) {
  const unbindPanels = bindWorkspacePanels({
    openDiffTab: (workspaceId) => {
      client.workspaceLayout(workspaceId).open({ panelId: DIFF_PANEL_ID }, { placement: { type: "focused" } });
    },
    openMainPanel: (workspaceId) => {
      client.workspaceLayout(workspaceId).open({ panelId: MAIN_PANEL_ID }, { placement: { type: "focused" } });
    },
  });
  const removers = [
    client.addWorkspacePanel({
      id: MAIN_PANEL_ID,
      title: messages.message("panel.title"),
      icon: GITFLUX_ICON,
      locations: ["workspace", "explorer"],
      minWidth: 320,
      Component: Panel,
    }),
    client.addWorkspacePanel({
      id: DIFF_PANEL_ID,
      title: messages.message("diff.tabTitle"),
      icon: "FileDiff",
      locations: ["workspace"],
      Component: DiffTabPanel,
    }),
    client.addWorkspaceRowBadgeItem({
      id: "gitflux-status",
      title: messages.message("panel.workspaceBadge"),
      icon: GITFLUX_ICON,
      Component: WorkspaceGitBadge,
    }),
    client.addSettingsScreen({
      id: "gitflux",
      title: messages.message("settings.title"),
      icon: GITFLUX_ICON,
      Component: SettingsScreen,
    }),
  ];
  const removeCommands = registerCommands(client);
  return () => {
    removeCommands();
    unbindPanels();
    for (const remove of removers) void remove();
    clearAll();
    clearAllWorkspaceViewers();
    clearBusy();
  };
}
