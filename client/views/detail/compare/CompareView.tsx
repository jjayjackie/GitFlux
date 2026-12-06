// Two revisions compared in the detail column (`setDetail({ kind: "compare", from, to })`): git.history.compare's
// header — `from` ↔ `to` with a swap, and how many commits each has that the other lacks — then the files that differ
// over the selected file's diff (`{ kind: "compare", from, to }`). Opened from the graph (two commits selected,
// "Compare with HEAD", the rows of changes to pull or push) and from the navigation.

import { useMemo, useState } from "react";
import { View } from "react-native";
import { COMMIT_FILES_MAX } from "../../../../shared/limits.ts";
import { historyCompareRpc } from "../../../../shared/rpc/history.ts";
import type { CompareMode } from "../../../../shared/rpc/history.ts";
import type { FileChange } from "../../../../shared/schemas.ts";
import { useT } from "../../../i18n/messages.ts";
import { useAiSettings } from "../../../state/aiPrefs.ts";
import { useOpenViewer } from "../../../state/diffTab.ts";
import { buildFileSiblings } from "../../../state/diffTabStore.ts";
import { useHost } from "../../../state/host.ts";
import { useReviewedFiles } from "../../../state/reviewed.ts";
import { useGitQuery } from "../../../state/rpc.ts";
import { useDetail } from "../../../state/selection.ts";
import { Badge } from "../../../ui/Badge.tsx";
import { Button } from "../../../ui/Button.tsx";
import { useDialogs } from "../../../ui/Dialog.tsx";
import { EmptyState } from "../../../ui/EmptyState.tsx";
import { ErrorNotice } from "../../../ui/ErrorNotice.tsx";
import { IconButton } from "../../../ui/IconButton.tsx";
import { Segmented } from "../../../ui/Segmented.tsx";
import { Spinner } from "../../../ui/Spinner.tsx";
import { SplitPane } from "../../../ui/SplitPane.tsx";
import { T } from "../../../ui/Text.tsx";
import { useTheme } from "../../../ui/theme.ts";
import { FileTree } from "../../files/FileTree.tsx";
import { shortHash } from "../../graph/model.ts";
import { useFileMenu } from "../commit/fileMenu.ts";
import { useSplitSize } from "../commit/split.ts";
import { AiDraftNotesDialog, AiExplainDialog } from "../AiHistoryDialogs.tsx";
import { FileDiffView } from "../diff/FileDiffView.tsx";

const EMPTY_FILES: readonly FileChange[] = [];

export function CompareView({ cwd, from, to, mode = "direct" }: { cwd: string; from: string; to: string; mode?: CompareMode }) {
  const th = useTheme();
  const { t } = useT();
  const host = useHost();
  const dialogs = useDialogs();
  const { ai } = useAiSettings();
  const [, setDetail] = useDetail();
  const { diffPlacement, viewerTarget, openFileDiff } = useOpenViewer();
  const comparison = useGitQuery(historyCompareRpc, { cwd, from, to, mode });
  const [selectedPath, setSelectedPath] = useState<string | null>(null);
  const [filesSize, setFilesSize] = useSplitSize("detail.compareFiles");
  const data = comparison.data;
  const effectiveFrom = data?.base ?? data?.from ?? from;
  const effectiveTo = data?.to ?? to;
  const compareSource = useMemo(() => ({ kind: "compare" as const, from: effectiveFrom, to: effectiveTo }), [effectiveFrom, effectiveTo]);
  const review = useReviewedFiles(cwd, compareSource, data?.files ?? EMPTY_FILES);
  const fileMenu = useFileMenu(cwd, effectiveTo);

  const header = (
    <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: th.space.sm, paddingHorizontal: th.space.md, paddingVertical: th.space.xs, borderBottomWidth: 1, borderColor: th.c.border }}>
      <T mono size={th.small + 1} selectable testID="ag-compare-from">
        {shortHash(from)}
      </T>
      <IconButton icon="ArrowLeftRight" label={t("detail.comparePane.swap")} onPress={() => setDetail({ kind: "compare", from: to, to: from, mode }, { replace: true })} testID="ag-compare-swap" />
      <T mono size={th.small + 1} selectable testID="ag-compare-to">
        {shortHash(to)}
      </T>
      <Segmented<CompareMode>
        label={t("detail.comparePane.mode")}
        value={mode}
        options={[
          { value: "merge-base", label: t("detail.comparePane.modeMergeBase"), hint: t("detail.comparePane.modeMergeBaseHint") },
          { value: "direct", label: t("detail.comparePane.modeDirect"), hint: t("detail.comparePane.modeDirectHint") },
        ]}
        onChange={(next) => setDetail({ kind: "compare", from, to, mode: next }, { replace: true })}
        testID="ag-compare-mode"
      />
      {data && mode === "merge-base" && data.base && (
        <Badge text={t("detail.comparePane.baseAt", { hash: shortHash(data.base) })} tone="muted" testID="ag-compare-base" />
      )}
      {data && (
        <T size={th.small} tone="muted" style={{ flex: 1, minWidth: 120 }} testID="ag-compare-counts">
          {t("detail.comparePane.counts", { ahead: t("detail.comparePane.ahead", { count: data.ahead, name: shortHash(to) }), behind: t("detail.comparePane.behind", { count: data.behind, name: shortHash(from) }) })}
        </T>
      )}
      {data && ai.enabled && (
        <View style={{ flexDirection: "row", alignItems: "center", gap: th.space.xs }}>
          <Button
            small
            variant="ghost"
            icon="Sparkles"
            label={t("detail.ai.explainButton")}
            disabled={!host.online}
            reason={!host.online ? t("host.offlineAction", { host: host.label }) : null}
            onPress={() => dialogs.open(AiExplainDialog, { cwd, target: { kind: "compare", from, to, mode } })}
            testID="ag-compare-ai-explain"
          />
          <Button
            small
            variant="ghost"
            icon="FileDiff"
            label={t("detail.ai.draftButton")}
            disabled={!host.online}
            reason={!host.online ? t("host.offlineAction", { host: host.label }) : null}
            onPress={() => dialogs.open(AiDraftNotesDialog, { cwd, from, to, mode, initialKind: "pr" })}
            testID="ag-compare-ai-draft"
          />
        </View>
      )}
      {data && data.files.length > 0 && (
        <View style={{ flexDirection: "row", alignItems: "center", gap: th.space.xs }}>
          <Badge
            text={t("diff.reviewProgress", { reviewed: review.reviewedCount, total: data.files.length })}
            tone={review.reviewedCount === data.files.length ? "success" : "muted"}
            testID="ag-compare-reviewed"
          />
          {review.reviewedCount > 0 && (
            <IconButton icon="X" label={t("diff.clearReviewed")} onPress={review.clear} testID="ag-compare-reviewed-clear" />
          )}
        </View>
      )}
    </View>
  );

  if (comparison.error && !data)
    return (
      <View testID="ag-compare" style={{ flex: 1, minHeight: 0 }}>
        {header}
        <ErrorNotice error={comparison.error} onRetry={() => void comparison.refetch()} testID="ag-compare-error" />
      </View>
    );
  if (!data)
    return (
      <View testID="ag-compare" style={{ flex: 1, minHeight: 0 }}>
        {header}
        <Spinner label={t("common.loading")} />
      </View>
    );

  const workspaceMode = diffPlacement === "workspace";
  const liveComparePath =
    workspaceMode &&
    viewerTarget?.kind === "file" &&
    viewerTarget.cwd === cwd &&
    viewerTarget.source.kind === "compare" &&
    viewerTarget.source.from === effectiveFrom &&
    viewerTarget.source.to === effectiveTo
      ? viewerTarget.file.path
      : null;
  const selected = workspaceMode
    ? (data.files.find((file) => file.path === liveComparePath) ?? null)
    : (data.files.find((file) => file.path === selectedPath) ?? data.files[0] ?? null);
  const openCompareFile = (file: FileChange) => {
    setSelectedPath(file.path);
    if (workspaceMode) {
      openFileDiff(cwd, compareSource, file, buildFileSiblings(cwd, compareSource, data.files, file.path));
    }
  };
  const list = (
    <View style={{ flex: 1, minHeight: 0 }}>
      {workspaceMode && data.files.length > 0 && (
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            minHeight: th.row,
            paddingHorizontal: th.space.md,
            backgroundColor: th.c.surface1,
            borderBottomWidth: 1,
            borderColor: th.c.border,
          }}
        >
          <T size={th.small} tone="muted" lines={1} style={{ flex: 1, minWidth: 0 }}>
            {t("detail.commitPane.openInWorkspaceHint")}
          </T>
        </View>
      )}
      {data.truncated && (
        <T size={th.small} tone="warning" style={{ paddingHorizontal: th.space.md, paddingVertical: th.space.xs }}>
          {t("detail.comparePane.truncated", { count: COMMIT_FILES_MAX })}
        </T>
      )}
      <FileTree
        treeId={`compare-${effectiveFrom}-${effectiveTo}`}
        files={data.files}
        selectedPath={selected?.path ?? null}
        reviewedPaths={review.reviewedPaths}
        onOpen={openCompareFile}
        fileMenu={fileMenu}
        empty={<EmptyState compact title={t("detail.comparePane.noDifference")} />}
        testID="ag-compare-files"
      />
    </View>
  );
  return (
    <View testID="ag-compare" style={{ flex: 1, minHeight: 0 }}>
      {header}
      {workspaceMode ? (
        list
      ) : (
        <SplitPane
          direction="vertical"
          first={list}
          second={
            selected ? (
              <FileDiffView key={selected.path} embedded cwd={cwd} source={compareSource} file={selected} />
            ) : (
              <EmptyState compact title={t("detail.comparePane.selectFile")} />
            )
          }
          size={filesSize}
          onSize={setFilesSize}
          defaultRatio={0.35}
          min={th.row * 3}
          minOther={th.row * 4}
          label={t("detail.commitPane.resizeFiles")}
          hint={t("shell.resetSize")}
          testID="ag-compare-split"
        />
      )}
    </View>
  );
}
