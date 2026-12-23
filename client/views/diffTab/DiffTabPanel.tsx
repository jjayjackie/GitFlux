// The main-window Diff workspace panel (`gitflux-diff`, locations: ["workspace"]): shows full-width diffs, merge
// conflicts, and blame alongside Paseo's Explorer sidebar (or as a dedicated main workspace tab), so narrow sidebars
// stay focused on files and commit lists. Persists the last target in the tab's state so reloading Paseo restores it.

import type { PluginTab, PluginWorkspacePanelProps } from "@getpaseo/plugin/client";
import { useWorkspace } from "@getpaseo/plugin/client";
import { Loading } from "@getpaseo/plugin/client/ui";
import { useEffect, useMemo, useRef } from "react";
import { View } from "react-native";
import { repoDiscoverRpc, repoStatusRpc } from "../../../shared/rpc/repo.ts";
import { useT } from "../../i18n/messages.ts";
import { LayoutModeContext } from "../../layout/pane.ts";
import { allowedInInput, findShortcut } from "../../shortcuts.ts";
import { DiffTabSurfaceContext, useWorkspaceViewer } from "../../state/diffTab.ts";
import { clearWorkspaceViewer, evictWorkspaceViewer, getWorkspaceViewer, hydrateWorkspaceViewer, openMainWorkspacePanel, sameViewerTarget, stepWorkspaceViewer } from "../../state/diffTabStore.ts";
import { HostProvider, useReconnectRefresh } from "../../state/host.ts";
import { usePrefs } from "../../state/prefs.ts";
import { useGitQuery } from "../../state/rpc.ts";
import { ScopeProvider, useScope, useSelectedRepository } from "../../state/selection.ts";
import { deliver, getSelection, setDetail as storeDetail, setRepository as storeRepository } from "../../state/selectionStore.ts";
import { useView, ViewProvider } from "../../state/view.ts";
import { Button } from "../../ui/Button.tsx";
import { DialogHost } from "../../ui/Dialog.tsx";
import { EmptyState } from "../../ui/EmptyState.tsx";
import { FileIcon } from "../../ui/FileIcon.tsx";
import { FileOpener } from "../../ui/FileOpener.tsx";
import { usePanelRoot } from "../../ui/floating/context.ts";
import { PanelRoot } from "../../ui/floating/PanelRoot.tsx";
import { IconButton } from "../../ui/IconButton.tsx";
import { T } from "../../ui/Text.tsx";
import { useTheme } from "../../ui/theme.ts";
import { readStoredRepo, registerShortcuts, writeStoredRepo } from "../../web.ts";
import { BlameView } from "../detail/blame/BlameView.tsx";
import { ConflictView } from "../detail/conflict/ConflictView.tsx";
import { FileDiffView, findListed, isWorking, splitPath } from "../detail/diff/FileDiffView.tsx";
import { shortRev } from "../detail/index.tsx";

export function DiffTabPanel({ theme, layout, host, workspaceId, tab }: PluginWorkspacePanelProps) {
  const value = useMemo(() => ({ theme, layout, host: { id: host.id, label: host.label } }), [theme, layout, host.id, host.label]);
  return (
    <HostProvider value={value}>
      <PanelRoot testID="ag-diff-panel">
        <ScopeProvider key={host.id} workspaceId={workspaceId}>
          <ViewProvider tab={tab}>
            <LayoutModeContext.Provider value="wide">
              <DiffTabSurfaceContext.Provider value={true}>
                <DialogHost>
                  <FileOpener>
                    <DiffTabBody tab={tab} />
                  </FileOpener>
                </DialogHost>
              </DiffTabSurfaceContext.Provider>
            </LayoutModeContext.Provider>
          </ViewProvider>
        </ScopeProvider>
      </PanelRoot>
    </HostProvider>
  );
}

function useDiffTabShortcuts() {
  const root = usePanelRoot();
  const { hostId, workspaceId, instance } = useScope();
  useEffect(
    () =>
      registerShortcuts(
        root.current,
        (chord) => {
          const shortcut = findShortcut(chord);
          if (!shortcut) return false;
          if (shortcut.command.type === "diff-step") return deliver(hostId, workspaceId, shortcut.command, instance);
          if (shortcut.command.type === "close-detail") {
            openMainWorkspacePanel(workspaceId);
            return true;
          }
          return false;
        },
        allowedInInput,
      ),
    [root, hostId, workspaceId, instance],
  );
}

function DiffTabBody({ tab }: { tab: PluginTab }) {
  const th = useTheme();
  const { t } = useT();
  const { hostId, workspaceId } = useScope();
  const { setPref } = usePrefs();
  const [selectedRepo] = useSelectedRepository();
  const workspaceDir = useWorkspace(workspaceId, (workspace) => workspace.directory);
  const { view, setView } = useView();
  const live = useWorkspaceViewer();
  const lastSavedSeq = useRef(0);
  const switchingRef = useRef(false);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  useReconnectRefresh();
  useDiffTabShortcuts();

  // Validate any persisted or reload-hydrated target with a positive repository match. On web, `readStoredRepo`
  // bridges reloads when this Diff tab opens standalone; on native (where `readStoredRepo` returns null), run
  // discovery to resolve single-repository workspaces and suppress ambiguous or mismatched restored targets.
  const explicitLive = workspaceDir !== null && live.seq > 0 && !live.hydrated;
  const restoredCandidate = workspaceDir !== null && !explicitLive ? (live.hydrated ? live.target : view.viewerTarget) : null;
  const restoredCwd = restoredCandidate?.cwd ?? null;
  const knownRepo = selectedRepo ?? readStoredRepo(hostId, workspaceId);
  const discoveryInput = workspaceDir !== null && knownRepo === null && restoredCwd !== null ? { cwd: workspaceDir, includeParent: true } : null;
  const discovery = useGitQuery(repoDiscoverRpc, discoveryInput, { enabled: discoveryInput !== null });
  const discoveredRepos = discovery.data
    ? discovery.data.parent
      ? [...discovery.data.repositories, discovery.data.parent]
      : discovery.data.repositories
    : null;
  const resolvedRepo = knownRepo ?? (discoveredRepos !== null && discoveredRepos.length === 1 ? discoveredRepos[0].root : null);
  const restoredMatched = restoredCwd !== null && resolvedRepo !== null && restoredCwd === resolvedRepo;
  const restoredMismatch =
    restoredCwd !== null &&
    ((resolvedRepo !== null && restoredCwd !== resolvedRepo) ||
      (discoveredRepos !== null && !discoveredRepos.some((repo) => repo.root === restoredCwd)));

  useEffect(() => {
    if (workspaceDir === null) {
      evictWorkspaceViewer(hostId, workspaceId);
      writeStoredRepo(hostId, workspaceId, null);
      if (view.viewerTarget !== null) setView({ viewerTarget: null });
      return;
    }
    if (live.hydrated && restoredMismatch) {
      clearWorkspaceViewer(hostId, workspaceId);
      if (view.viewerTarget !== null) setView({ viewerTarget: null });
    } else if (live.seq === 0 && restoredMismatch && view.viewerTarget !== null) {
      setView({ viewerTarget: null });
    }
  }, [workspaceDir, live.hydrated, live.seq, restoredMismatch, hostId, workspaceId, view.viewerTarget, setView]);

  // Hydrate a positively matched reload target into the shared viewer store once so Explorer highlights the active file.
  useEffect(() => {
    if (live.seq === 0 && restoredMatched && restoredCandidate !== null) {
      hydrateWorkspaceViewer(hostId, workspaceId, restoredCandidate);
    }
  }, [live.seq, restoredMatched, restoredCandidate, hostId, workspaceId]);

  useEffect(() => {
    if (workspaceDir === null) return;
    if (live.seq > 0 && live.seq !== lastSavedSeq.current && (!live.hydrated || restoredMatched)) {
      lastSavedSeq.current = live.seq;
      if (!sameViewerTarget(view.viewerTarget, live.target)) {
        setView({ viewerTarget: live.target });
      }
    }
  }, [workspaceDir, live.seq, live.target, live.hydrated, restoredMatched, view.viewerTarget, setView]);

  const target = workspaceDir === null ? null : explicitLive ? live.target : restoredMatched ? restoredCandidate : null;
  const hasSiblings = target !== null && live.seq > 0 && live.siblings.length > 1 && live.index >= 0;

  // Share FileDiffView's cached repoStatus query so the header badge & rename label reflect live status (e.g. M → D).
  const workingFile = target?.kind === "file" && isWorking(target.source) ? target : null;
  const liveStatus = useGitQuery(repoStatusRpc, workingFile ? { cwd: workingFile.cwd } : null, { enabled: workingFile !== null });
  const displayFile =
    workingFile !== null
      ? (liveStatus.data !== undefined ? findListed(liveStatus.data, workingFile.source, workingFile.file) : undefined) ?? workingFile.file
      : target?.kind === "file"
        ? target.file
        : null;
  const { setTitle } = tab;
  useEffect(() => {
    if (!target) {
      setTitle(null);
      return () => setTitle(null);
    }
    const path = target.kind === "file" ? (displayFile ?? target.file).path : target.path;
    const name = path.replace(/[\\/]+$/, "").split(/[\\/]/).pop() ?? path;
    let title = name;
    if (target.kind === "conflict") title = `${t("detail.header.conflict")} · ${name}`;
    else if (target.kind === "blame") title = `${t("detail.header.blame")} · ${name}`;
    else if (target.source.kind === "commit") title = `${name} · ${shortRev(target.source.hash)}`;
    setTitle(title);
    return () => setTitle(null);
  }, [displayFile, setTitle, t, target]);

  const switchToPanelMode = async () => {
    if (switchingRef.current) return;
    switchingRef.current = true;
    const seqBefore = live.seq;
    const targetBefore = target;
    const fileBefore = displayFile;
    try {
      const ok = await setPref("diffPlacement", "panel");
      if (!ok || !mountedRef.current) return;
      // Abort handoff if the user opened another diff, switched repositories, or cleared the viewer while saving.
      if (getWorkspaceViewer(hostId, workspaceId).seq !== seqBefore) return;
      const currentRepo = getSelection(hostId, workspaceId).repository;
      if (targetBefore !== null && currentRepo !== null && currentRepo !== targetBefore.cwd) return;
      if (targetBefore) {
        storeRepository(hostId, workspaceId, targetBefore.cwd);
        writeStoredRepo(hostId, workspaceId, targetBefore.cwd);
        if (targetBefore.kind === "file") storeDetail(hostId, workspaceId, { kind: "file", source: targetBefore.source, file: fileBefore ?? targetBefore.file });
        else if (targetBefore.kind === "conflict") storeDetail(hostId, workspaceId, { kind: "conflict", path: targetBefore.path });
        else storeDetail(hostId, workspaceId, targetBefore.rev === undefined ? { kind: "blame", path: targetBefore.path } : { kind: "blame", path: targetBefore.path, rev: targetBefore.rev });
      }
      clearWorkspaceViewer(hostId, workspaceId);
      setView({ viewerTarget: null });
      openMainWorkspacePanel(workspaceId);
    } finally {
      switchingRef.current = false;
    }
  };

  if (!target) {
    return (
      <View style={{ flex: 1, minHeight: 0, backgroundColor: th.c.surface0 }}>
        <View
          testID="ag-diff-tab-header"
          style={{
            flexDirection: "row",
            alignItems: "center",
            gap: th.space.sm,
            minHeight: th.row + 8,
            paddingHorizontal: th.space.sm,
            backgroundColor: th.c.surface1,
            borderBottomWidth: 1,
            borderColor: th.c.border,
          }}
        >
          <Button variant="ghost" small icon="ChevronLeft" label={t("diff.tabBack")} onPress={() => openMainWorkspacePanel(workspaceId)} testID="ag-diff-tab-back" />
          <View style={{ flex: 1 }} />
          <IconButton icon="PanelRight" label={t("diff.switchToPanelMode")} onPress={() => void switchToPanelMode()} testID="ag-diff-tab-inline-mode" />
        </View>
        {discoveryInput !== null && discovery.isPending ? (
          <Loading />
        ) : (
          <EmptyState icon="FileDiff" title={t("diff.tabEmpty")} body={t("diff.tabEmptyHint")} testID="ag-diff-tab-empty" />
        )}
      </View>
    );
  }

  const filePath = target.kind === "file" ? target.file.path : target.path;
  const { name, folder } = splitPath(filePath);
  const shownFile = displayFile ?? (target.kind === "file" ? target.file : null);
  const where = shownFile !== null && shownFile.from !== undefined ? `${shownFile.from} → ${shownFile.path}` : folder;
  const tag = (() => {
    if (target.kind === "conflict") return t("detail.header.conflict");
    if (target.kind === "blame") return target.rev !== undefined ? `${t("detail.header.blame")} · ${shortRev(target.rev)}` : t("detail.header.blame");
    const { source } = target;
    const file = shownFile ?? target.file;
    switch (source.kind) {
      case "commit":
        return shortRev(source.hash);
      case "incoming":
        return t("detail.source.incoming");
      case "outgoing":
        return t("detail.source.outgoing");
      case "stash":
        return t("detail.source.stash");
      case "compare":
        return t("detail.source.compare", { from: shortRev(source.from), to: shortRev(source.to) });
      case "staged":
        return file.status === "D" ? t("detail.source.deleted") : t("detail.source.staged");
      case "changes":
        return file.status === "D" ? t("detail.source.deleted") : file.status === "?" ? t("detail.source.untracked") : t("detail.source.workingTree");
    }
  })();

  const targetKey = JSON.stringify(target);
  return (
    <View style={{ flex: 1, minHeight: 0, backgroundColor: th.c.surface0 }}>
      <View
        testID="ag-diff-tab-header"
        style={{
          flexDirection: "row",
          alignItems: "center",
          gap: th.space.sm,
          minHeight: th.row + 8,
          paddingHorizontal: th.space.sm,
          backgroundColor: th.c.surface1,
          borderBottomWidth: 1,
          borderColor: th.c.border,
        }}
      >
        <Button variant="ghost" small icon="ChevronLeft" label={t("diff.tabBack")} onPress={() => openMainWorkspacePanel(workspaceId)} testID="ag-diff-tab-back" />
        <View style={{ width: 1, height: 16, backgroundColor: th.c.border }} />
        <View style={{ flex: 1, flexDirection: "row", alignItems: "center", gap: th.space.sm, minWidth: 0 }} testID="ag-diff-tab-title">
          <FileIcon path={filePath} size={16} />
          <T weight="600" lines={1} selectable style={{ flexShrink: 1 }}>
            {name}
          </T>
          <View
            style={{
              flexShrink: 0,
              maxWidth: "40%",
              paddingHorizontal: th.space.sm,
              paddingVertical: 1,
              borderRadius: th.radius.sm,
              backgroundColor: th.c.surface2,
            }}
          >
            <T size={th.small} tone="muted" lines={1}>
              {tag}
            </T>
          </View>
          {where !== "" && (
            <T size={th.small} tone="muted" lines={1} selectable style={{ flexShrink: 1000, minWidth: 0 }}>
              {where}
            </T>
          )}
        </View>
        {hasSiblings && (
          <View style={{ flexDirection: "row", alignItems: "center", gap: 2 }}>
            <IconButton
              icon="ChevronLeft"
              label={t("diff.previousFile")}
              disabled={live.index <= 0}
              onPress={() => void stepWorkspaceViewer(hostId, workspaceId, -1)}
              testID="ag-diff-tab-prev-file"
            />
            <T size={th.small} tone="muted" testID="ag-diff-tab-file-position">
              {t("diff.filePosition", { current: live.index + 1, total: live.siblings.length })}
            </T>
            <IconButton
              icon="ChevronRight"
              label={t("diff.nextFile")}
              disabled={live.index >= live.siblings.length - 1}
              onPress={() => void stepWorkspaceViewer(hostId, workspaceId, 1)}
              testID="ag-diff-tab-next-file"
            />
          </View>
        )}
        <IconButton icon="PanelRight" label={t("diff.switchToPanelMode")} onPress={() => void switchToPanelMode()} testID="ag-diff-tab-inline-mode" />
      </View>
      <View key={targetKey} style={{ flex: 1, minHeight: 0 }}>
        {target.kind === "file" ? (
          <FileDiffView cwd={target.cwd} source={target.source} file={target.file} />
        ) : target.kind === "conflict" ? (
          <ConflictView cwd={target.cwd} path={target.path} />
        ) : (
          <BlameView cwd={target.cwd} path={target.path} rev={target.rev} />
        )}
      </View>
    </View>
  );
}
