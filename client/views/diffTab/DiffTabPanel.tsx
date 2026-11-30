// The main-window Diff workspace panel (`gitflux-diff`, locations: ["workspace"]): shows full-width diffs, merge
// conflicts, and blame alongside Paseo's Explorer sidebar (or as a dedicated main workspace tab), so narrow sidebars
// stay focused on files and commit lists. Persists the last target in the tab's state so reloading Paseo restores it.

import type { PluginTab, PluginWorkspacePanelProps } from "@getpaseo/plugin/client";
import { useTabState } from "@getpaseo/plugin/client";
import { useEffect, useMemo } from "react";
import { View } from "react-native";
import { z } from "zod";
import { diffSourceSchema, fileSchema } from "../../../shared/schemas.ts";
import { useT } from "../../i18n/messages.ts";
import { LayoutModeContext } from "../../layout/pane.ts";
import { allowedInInput, findShortcut } from "../../shortcuts.ts";
import { useWorkspaceViewer } from "../../state/diffTab.ts";
import { openMainWorkspacePanel, stepWorkspaceViewer } from "../../state/diffTabStore.ts";
import type { ViewerTarget } from "../../state/diffTabStore.ts";
import { HostProvider, useReconnectRefresh } from "../../state/host.ts";
import { usePrefs } from "../../state/prefs.ts";
import { ScopeProvider, useDetail, useScope } from "../../state/selection.ts";
import { deliver } from "../../state/selectionStore.ts";
import { ViewProvider } from "../../state/view.ts";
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
import { registerShortcuts } from "../../web.ts";
import { BlameView } from "../detail/blame/BlameView.tsx";
import { ConflictView } from "../detail/conflict/ConflictView.tsx";
import { FileDiffView, splitPath } from "../detail/diff/FileDiffView.tsx";
import { shortRev } from "../detail/index.tsx";

const viewerTargetSchema: z.ZodType<ViewerTarget> = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("file"), cwd: z.string(), source: diffSourceSchema, file: fileSchema }),
  z.object({ kind: z.literal("conflict"), cwd: z.string(), path: z.string() }),
  z.object({ kind: z.literal("blame"), cwd: z.string(), path: z.string(), rev: z.string().optional() }),
]);

const diffTabPersistedSchema = z
  .object({
    target: viewerTargetSchema.nullable().catch(null),
  })
  .catch({ target: null });

export function DiffTabPanel({ theme, layout, host, workspaceId, tab }: PluginWorkspacePanelProps) {
  const value = useMemo(() => ({ theme, layout, host: { id: host.id, label: host.label } }), [theme, layout, host.id, host.label]);
  return (
    <HostProvider value={value}>
      <PanelRoot testID="ag-diff-panel">
        <ScopeProvider key={host.id} workspaceId={workspaceId}>
          <ViewProvider tab={tab}>
            <LayoutModeContext.Provider value="wide">
              <DialogHost>
                <FileOpener>
                  <DiffTabBody tab={tab} />
                </FileOpener>
              </DialogHost>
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
  const [, setDetail] = useDetail();
  const live = useWorkspaceViewer();
  const [saved, writeSaved] = useTabState(tab, diffTabPersistedSchema, { target: null });
  useReconnectRefresh();
  useDiffTabShortcuts();

  useEffect(() => {
    if (live.seq > 0 && live.target !== null) {
      writeSaved({ target: live.target });
    }
  }, [live.seq, live.target, writeSaved]);

  const target = live.seq > 0 ? live.target : saved.target;
  const hasSiblings = live.seq > 0 && live.siblings.length > 1 && live.index >= 0;

  const switchToPanelMode = () => {
    if (target) {
      if (target.kind === "file") setDetail({ kind: "file", source: target.source, file: target.file });
      else if (target.kind === "conflict") setDetail({ kind: "conflict", path: target.path });
      else setDetail(target.rev === undefined ? { kind: "blame", path: target.path } : { kind: "blame", path: target.path, rev: target.rev });
    }
    void setPref("diffPlacement", "panel");
    openMainWorkspacePanel(workspaceId);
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
          <IconButton icon="PanelRight" label={t("diff.switchToPanelMode")} onPress={switchToPanelMode} testID="ag-diff-tab-inline-mode" />
        </View>
        <EmptyState icon="FileDiff" title={t("diff.tabEmpty")} body={t("diff.tabEmptyHint")} testID="ag-diff-tab-empty" />
      </View>
    );
  }

  const filePath = target.kind === "file" ? target.file.path : target.path;
  const { name, folder } = splitPath(filePath);
  const where = target.kind === "file" && target.file.from !== undefined ? `${target.file.from} → ${target.file.path}` : folder;
  const tag = (() => {
    if (target.kind === "conflict") return t("detail.header.conflict");
    if (target.kind === "blame") return target.rev !== undefined ? `${t("detail.header.blame")} · ${shortRev(target.rev)}` : t("detail.header.blame");
    const { source, file } = target;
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
        <IconButton icon="PanelRight" label={t("diff.switchToPanelMode")} onPress={switchToPanelMode} testID="ag-diff-tab-inline-mode" />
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
