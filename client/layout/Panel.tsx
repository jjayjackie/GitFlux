// The registered panel (`gitflux`, in the workspace and the Explorer). It sets up, outside in:
//   HostProvider (theme, layout, host) → PanelRoot (the floating layer) → keyed by host.id, so switching hosts remounts
//   everything with nothing carried over → ScopeProvider (host + workspace + this instance) → ViewProvider (the tab's
//   state) → DialogHost → FileOpener → the workspace's directory → git.repo.discover → the selected repository →
//   the offline banner → Shell with the view slots (views/<area>/index.tsx).
// It also listens for the keyboard shortcuts while the panel has focus (web only), reads everything again when the host
// comes back, and handles the panel-wide commands: refresh, close-detail, show-shortcuts.
//
// Views never edit this file: they fill their slot component's body.

import type { PluginWorkspacePanelProps } from "@getpaseo/plugin/client";
import { useRpc, useWorkspace } from "@getpaseo/plugin/client";
import { Loading } from "@getpaseo/plugin/client/ui";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo } from "react";
import { repoDiscoverRpc, repoStatusRpc } from "../../shared/rpc/repo.ts";
import { RefMenuProvider } from "../dialogs/refs/RefMenu.tsx";
import { useT } from "../i18n/messages.ts";
import { allowedInInput, findShortcut } from "../shortcuts.ts";
import { clearWorkspaceViewer, evictWorkspaceViewer, invalidateHydratedViewer, openWorkspaceViewer } from "../state/diffTabStore.ts";
import { useHost, useReconnectRefresh, HostProvider } from "../state/host.ts";
import { keys } from "../state/keys.ts";
import { usePrefs } from "../state/prefs.ts";
import { useGitQuery, useInvalidateRepo } from "../state/rpc.ts";
import {
  popDetail,
  pruneViewerDetailsFromHistory,
  ScopeProvider,
  useCommand,
  useDetail,
  useDetailNavigation,
  useScope,
  useSelectedRepository,
} from "../state/selection.ts";
import { deliver, setRepository as storeRepository, syncInitialRepository } from "../state/selectionStore.ts";
import { useView, ViewProvider } from "../state/view.ts";
import { Banner } from "../ui/Banner.tsx";
import { Button } from "../ui/Button.tsx";
import { DialogHost, useDialogs } from "../ui/Dialog.tsx";
import { EmptyState } from "../ui/EmptyState.tsx";
import { ErrorNotice } from "../ui/ErrorNotice.tsx";
import { FileOpener } from "../ui/FileOpener.tsx";
import { usePanelRoot } from "../ui/floating/context.ts";
import { PanelRoot } from "../ui/floating/PanelRoot.tsx";
import { ActionsHost } from "../views/actions/index.tsx";
import { ChangesView } from "../views/changes/index.tsx";
import { DetailView } from "../views/detail/index.tsx";
import { GraphView } from "../views/graph/index.tsx";
import { NavView } from "../views/nav/index.tsx";
import { ToolbarView } from "../views/toolbar/index.tsx";
import { registerShortcuts, writeStoredRepo } from "../web.ts";
import { Shell } from "./Shell.tsx";
import { ShortcutsDialog } from "./ShortcutsDialog.tsx";

/** How often the workspace's repositories are listed again (their branches and sync state change under the panel). */
const DISCOVERY_REFRESH_MS = 30_000;

export function Panel({ theme, layout, host, workspaceId, tab }: PluginWorkspacePanelProps) {
  const value = useMemo(() => ({ theme, layout, host: { id: host.id, label: host.label } }), [theme, layout, host.id, host.label]);
  return (
    <HostProvider value={value}>
      <PanelRoot testID="ag-panel">
        <ScopeProvider key={host.id} workspaceId={workspaceId}>
          <ViewProvider tab={tab}>
            <DialogHost>
              <FileOpener>
                <Workspace workspaceId={workspaceId} />
              </FileOpener>
            </DialogHost>
          </ViewProvider>
        </ScopeProvider>
      </PanelRoot>
    </HostProvider>
  );
}

/** Keyboard shortcuts while focus is inside this panel (client/web.ts; a no-op off the web). */
function usePanelShortcuts() {
  const root = usePanelRoot();
  const { hostId, workspaceId, instance } = useScope();
  useEffect(
    () =>
      registerShortcuts(
        root.current,
        (chord) => {
          const shortcut = findShortcut(chord);
          return shortcut !== undefined && deliver(hostId, workspaceId, shortcut.command, instance);
        },
        allowedInInput,
      ),
    [root, hostId, workspaceId, instance],
  );
}

function Workspace({ workspaceId }: { workspaceId: string }) {
  const { t } = useT();
  const dialogs = useDialogs();
  const { hostId } = useScope();
  useReconnectRefresh();
  usePanelShortcuts();
  useCommand(["show-shortcuts", "close-detail"], (command) => {
    if (command.type === "show-shortcuts") dialogs.open(ShortcutsDialog, {});
    else popDetail(hostId, workspaceId);
  });
  const directory = useWorkspace(workspaceId, (workspace) => workspace.directory);
  useEffect(() => {
    if (directory === null) {
      evictWorkspaceViewer(hostId, workspaceId);
      writeStoredRepo(hostId, workspaceId, null);
    }
  }, [directory, hostId, workspaceId]);
  if (directory === null) return <EmptyState icon="FolderGit2" title={t("panel.workspaceUnavailable")} testID="ag-workspace-unavailable" />;
  return <Repositories key={directory} directory={directory} />;
}

/** The repositories of the workspace's directory, and the selected one in the shell. */
function Repositories({ directory }: { directory: string }) {
  const { t } = useT();
  const host = useHost();
  const { hostId, workspaceId } = useScope();
  const { prefs } = usePrefs();
  const { view, setView } = useView();
  const [chosen, choose] = useSelectedRepository();
  const [detail] = useDetail();
  const { canGoBack, goBack, closeAll } = useDetailNavigation();
  const invalidateRepo = useInvalidateRepo();
  const queryClient = useQueryClient();
  const callDiscover = useRpc(repoDiscoverRpc);
  const discovery = useGitQuery(repoDiscoverRpc, { cwd: directory, includeParent: true }, { refetchInterval: DISCOVERY_REFRESH_MS, keepPrevious: true });

  const data = discovery.data;
  const allDiscovered = data ? (data.parent ? [...data.repositories, data.parent] : data.repositories) : [];
  const chosenRepo = chosen !== null ? (allDiscovered.find((repository) => repository.root === chosen) ?? null) : null;
  const parentRoot = data?.parent?.root ?? null;
  const includeParent = view.includeParent || (parentRoot !== null && chosenRepo?.root === parentRoot);
  const list = data ? (includeParent && data.parent ? allDiscovered : data.repositories) : [];
  const wanted = chosen ?? view.repository;
  const selected = chosenRepo ?? list.find((repository) => repository.root === wanted) ?? list[0] ?? null;
  const selectedRoot = selected?.root ?? null;
  const chosenStillExists = chosenRepo !== null;
  const { data: changesCount = 0 } = useGitQuery(repoStatusRpc, selectedRoot === null ? null : { cwd: selectedRoot }, {
    enabled: false, // The toolbar keeps this repository's shared status query fresh across all tabs.
    select: (status) => status.conflicts.length + status.staged.length + status.changes.length,
  });

  // Reconcile the shared selection store with discovery: publish the resolved initial repository so a sibling
  // Diff tab can validate reloaded targets, and clear stale detail/viewer state only when a previously chosen root
  // actually disappeared from full discovery (including `data.parent`, so two panels with different `includeParent`
  // settings never clear each other in a loop).
  useEffect(() => {
    if (!data) return;
    if (chosen === null) {
      if (selectedRoot !== null) {
        syncInitialRepository(hostId, workspaceId, selectedRoot);
        writeStoredRepo(hostId, workspaceId, selectedRoot);
        invalidateHydratedViewer(hostId, workspaceId, selectedRoot);
      }
    } else if (selectedRoot !== chosen && !chosenStillExists) {
      storeRepository(hostId, workspaceId, selectedRoot);
      writeStoredRepo(hostId, workspaceId, selectedRoot);
      clearWorkspaceViewer(hostId, workspaceId);
      if (view.repository !== selectedRoot) setView({ repository: selectedRoot });
    }
  }, [data, selectedRoot, chosen, chosenStillExists, hostId, workspaceId, view.repository, setView]);

  // When switching from inline "panel" mode to "workspace" mode while a file/conflict/blame is open in `detail`,
  // promote it to the main-window Diff tab, prune inline viewer entries from `detailHistory`, and pop back to any
  // underlying inspector (e.g. Commit / File History) or close the inline pane.
  useEffect(() => {
    if (prefs.diffPlacement !== "workspace" || !selectedRoot) return;
    pruneViewerDetailsFromHistory(hostId, workspaceId);
    if (detail.kind === "file") {
      openWorkspaceViewer(hostId, workspaceId, { kind: "file", cwd: selectedRoot, source: detail.source, file: detail.file });
      popDetail(hostId, workspaceId);
    } else if (detail.kind === "conflict") {
      openWorkspaceViewer(hostId, workspaceId, { kind: "conflict", cwd: selectedRoot, path: detail.path });
      popDetail(hostId, workspaceId);
    } else if (detail.kind === "blame") {
      openWorkspaceViewer(hostId, workspaceId, detail.rev === undefined ? { kind: "blame", cwd: selectedRoot, path: detail.path } : { kind: "blame", cwd: selectedRoot, path: detail.path, rev: detail.rev });
      popDetail(hostId, workspaceId);
    }
  }, [prefs.diffPlacement, detail, selectedRoot, hostId, workspaceId]);

  useCommand(["refresh"], () => {
    const discoveryKey = keys.repositories(host.id, directory, { includeParent: true });
    let refreshedDiscovery = false;
    let nextSelectedRoot = selected?.root ?? null;
    void (async () => {
      try {
        const fresh = await callDiscover({ cwd: directory, includeParent: true, refresh: true });
        await queryClient.cancelQueries({ queryKey: discoveryKey, exact: true });
        refreshedDiscovery = true;
        queryClient.setQueryData(discoveryKey, fresh);
        const freshAll = fresh.parent ? [...fresh.repositories, fresh.parent] : fresh.repositories;
        const freshChosen = chosen !== null ? (freshAll.find((repository) => repository.root === chosen) ?? null) : null;
        const freshParentRoot = fresh.parent?.root ?? null;
        const freshIncludeParent = view.includeParent || (freshParentRoot !== null && freshChosen?.root === freshParentRoot);
        const freshList = freshIncludeParent && fresh.parent ? freshAll : fresh.repositories;
        nextSelectedRoot = (freshChosen ?? freshList.find((repository) => repository.root === wanted) ?? freshList[0])?.root ?? null;
      } catch {
        // fall through to invalidation / refetch
      } finally {
        if (nextSelectedRoot) {
          void invalidateRepo(nextSelectedRoot, refreshedDiscovery ? { skipDiscoveryDirectory: directory } : undefined);
        } else if (!refreshedDiscovery) {
          void discovery.refetch();
        }
      }
    })();
  });

  const banner =
    host.connection === "offline" ? (
      <Banner tone="warning" text={t("host.offline", { host: host.label })} testID="ag-offline-banner" />
    ) : host.connection === "connecting" ? (
      <Banner tone="info" busy text={t("host.reconnecting", { host: host.label })} testID="ag-reconnecting-banner" />
    ) : null;

  if (!data) {
    return (
      <>
        {banner}
        {discovery.error ? <ErrorNotice error={discovery.error} onRetry={() => void discovery.refetch()} testID="ag-discovery-error" /> : <Loading />}
      </>
    );
  }
  if (!selected) {
    const parent = data.parent;
    return (
      <>
        {banner}
        <EmptyState
          icon="FolderGit2"
          title={t("panel.noRepository")}
          body={t("panel.noRepositoryHint")}
          action={parent ? <Button variant="primary" label={t("panel.openParent", { name: parent.name })} onPress={() => setView({ includeParent: true })} testID="ag-open-parent" /> : undefined}
          testID="ag-no-repository"
        />
      </>
    );
  }

  const cwd = selected.root;
  const select = (root: string) => {
    if (root !== cwd) clearWorkspaceViewer(hostId, workspaceId);
    writeStoredRepo(hostId, workspaceId, root);
    choose(root);
    setView({ repository: root });
  };
  return (
    <>
      <ActionsHost key={cwd} repository={selected} />
      <RefMenuProvider repository={selected}>
      <Shell
      banner={
        <>
          {banner}
          {discovery.error && host.online ? <ErrorNotice error={discovery.error} onRetry={() => void discovery.refetch()} compact testID="ag-discovery-error" /> : null}
        </>
      }
      nav={<NavView repositories={list} selected={selected} onSelect={select} cwd={cwd} truncated={data.truncated} />}
      toolbar={<ToolbarView key={cwd} repository={selected} repositories={list} onSelectRepository={select} />}
      changes={<ChangesView key={cwd} cwd={cwd} />}
      changesCount={changesCount > 0 ? changesCount : undefined}
      graph={<GraphView key={cwd} cwd={cwd} />}
      detail={<DetailView key={cwd} cwd={cwd} />}
      detailOpen={detail.kind !== "none"}
      canGoBackDetail={canGoBack}
      onBackDetail={goBack}
      onCloseDetail={closeAll}
      diffPlacement={prefs.diffPlacement}
      />
      </RefMenuProvider>
    </>
  );
}
