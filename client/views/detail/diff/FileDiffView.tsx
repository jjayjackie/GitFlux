// One file's diff: in the detail column, or embedded under the file list of a commit, a stash or a comparison
// (client-seams.md). A compact toolbar (split / unified / hunks, wrap, fold unchanged, whitespace, previous and next
// change, and a menu) over the body: VS Code's diff (./DiffBody.tsx), one side of a file as itself, or, for the working
// tree and the index, its hunks to stage, unstage or discard line by line (./HunkView.tsx).
//
// Adapted from upstream's paseo-source-control: client/Diff.tsx (Diff, compared) onto git.diff.file, the kit, the host's view
// preferences and the translations. Words follow VS Code's where it has them.

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { View } from "react-native";
import { gitErrorFrom } from "../../../../shared/errors.ts";
import { changesApplyHunksRpc, changesDiscardRpc, changesHunksRpc, changesStageRpc, changesUnstageRpc } from "../../../../shared/rpc/changes.ts";
import { diffFileRpc } from "../../../../shared/rpc/diff.ts";
import type { FileDiff } from "../../../../shared/rpc/diff.ts";
import { repoStatusRpc } from "../../../../shared/rpc/repo.ts";
import type { DiffSource, FileChange, Status } from "../../../../shared/schemas.ts";
import { useT } from "../../../i18n/messages.ts";
import type { Translate } from "../../../i18n/messages.ts";
import { useOpenViewer } from "../../../state/diffTab.ts";
import { usePrefs } from "../../../state/prefs.ts";
import { useFileReviewed } from "../../../state/reviewed.ts";
import { useGitMutation, useGitQuery } from "../../../state/rpc.ts";
import { useCommand, useDetail } from "../../../state/selection.ts";
import { useViewExtra } from "../../../state/view.ts";
import {
  Badge,
  Banner,
  Button,
  codicon,
  copyText,
  EmptyState,
  ErrorNotice,
  FileIcon,
  IconButton,
  Loading,
  MoreButton,
  Segmented,
  separator,
  T,
  useDialogs,
  useErrorToast,
  useOpenFile,
  useTheme,
  useToast,
} from "../../../ui/index.ts";
import type { MenuItem, SegmentedOption } from "../../../ui/index.ts";
import { DiffBody } from "./DiffBody.tsx";
import type { DiffLinePicker, DiffNavigator, Found } from "./DiffBody.tsx";
import {
  countSelected,
  describeSelected,
  diffLineKey,
  indexHunkLines,
  isSelected,
  NO_SELECTION,
  prune,
  selectRange,
  toggleLine,
  toRequest,
} from "./hunkSelection.ts";
import type { LinePoint, LineSelection } from "./hunkSelection.ts";
import { HunkView } from "./HunkView.tsx";

export interface FileDiffViewProps {
  /** The repository's root. */
  cwd: string;
  source: DiffSource;
  file: FileChange;
  /** Under another pane's file list: no title of its own, only the compact toolbar (which then names the file). */
  embedded?: boolean;
}

/**
 * Below this width the diff is drawn inline whatever the preference says. VS Code switches at 900 pixels
 * (diffEditor.renderSideBySideInlineBreakpoint) for a whole editor; the detail column is a share of the panel, so the
 * panel switches lower, where two halves of code still hold some forty columns each.
 */
export const SPLIT_MIN = 600;

/** How often a diff of the working tree or the index is read again: they change under the panel. */
const WORKING_REFRESH_MS = 3000;

type Layout = "split" | "unified" | "hunks";
const MODES = ["diff", "hunks"] as const;

/** Whether `source` compares the working tree or the index: those change, and their hunks can be staged. */
export const isWorking = (source: DiffSource) => source.kind === "changes" || source.kind === "staged";

/** The current status entry for a working/staged file, so restored tabs never send a stale status (e.g. M after delete). */
export function findListed(status: Status, source: DiffSource, file: FileChange): FileChange | undefined {
  const lists = source.kind === "staged" ? [status.staged] : [status.changes, status.conflicts];
  for (const list of lists) {
    const match = list.find((entry) => entry.path === file.path);
    if (match) return match;
  }
  return undefined;
}

/** A number of bytes as people read them. */
export function formatSize(tx: Translate, bytes: number): string {
  if (bytes < 1024) return tx("diff.size.bytes", { count: bytes });
  if (bytes < 1024 * 1024) return tx("diff.size.kilobytes", { size: (bytes / 1024).toFixed(1) });
  return tx("diff.size.megabytes", { size: (bytes / (1024 * 1024)).toFixed(1) });
}

/** A file's name, and the folder it is in ("" at the root). */
export function splitPath(path: string): { name: string; folder: string } {
  const slash = path.lastIndexOf("/");
  return slash === -1 ? { name: path, folder: "" } : { name: path.slice(slash + 1), folder: path.slice(0, slash) };
}

export function FileDiffView({ cwd, source, file, embedded = false }: FileDiffViewProps) {
  const th = useTheme();
  const { t, tx } = useT();
  const { prefs, setPref } = usePrefs();
  const working = isWorking(source);
  const [mode, setMode] = useViewExtra<(typeof MODES)[number]>("diff.mode", "diff", MODES);
  const hunks = working && mode === "hunks";
  const [width, setWidth] = useState(0);
  const narrow = width > 0 && width < SPLIT_MIN;
  const sideBySide = prefs.diffMode === "split" && !narrow;

  // The file may leave the list it was opened from (committed, staged, discarded) or change status (e.g. M → D).
  const status = useGitQuery(repoStatusRpc, { cwd }, { enabled: working, refetchInterval: (data) => (data?.cutAt ? false : WORKING_REFRESH_MS) });
  const currentEntry = working && status.data !== undefined ? findListed(status.data, source, file) : undefined;
  const gone = working && status.data !== undefined && status.data.cutAt === null && currentEntry === undefined;
  const statusFailed = working && status.data === undefined && status.error !== null;
  const waitingStatus = working && status.data === undefined && !statusFailed;
  const activeFile = currentEntry ?? file;

  const fixed = !working; // commits never change; the working tree keeps changing
  const fileId = JSON.stringify([cwd, source, activeFile.path, activeFile.status, activeFile.from ?? null]);
  const staged = source.kind === "staged";
  const query = useGitQuery(
    diffFileRpc,
    hunks || gone || waitingStatus || statusFailed ? null : { cwd, source, file: activeFile, highlight: prefs.syntaxHighlight, whitespace: prefs.diffWhitespace },
    { staleTime: fixed ? Infinity : 2_500, refetchInterval: false, keepPrevious: true },
  );
  // Read git's exact hunks alongside split/unified working diffs so lines can be staged directly via the gutter.
  const hunksQuery = useGitQuery(
    changesHunksRpc,
    working && !hunks && !gone && !waitingStatus && !statusFailed ? { cwd, file: activeFile, staged } : null,
    { staleTime: 2_500, refetchInterval: false, keepPrevious: true },
  );
  // Refresh working diffs in step with the shared repoStatus poll instead of running a separate blind timer.
  const lastStatusTick = useRef(status.dataUpdatedAt);
  const refetchDiff = query.refetch;
  const refetchHunks = hunksQuery.refetch;
  useEffect(() => {
    if (!working || hunks || gone || status.dataUpdatedAt === 0) return;
    if (lastStatusTick.current === status.dataUpdatedAt) return;
    lastStatusTick.current = status.dataUpdatedAt;
    void refetchDiff();
    void refetchHunks();
  }, [working, hunks, gone, status.dataUpdatedAt, refetchDiff, refetchHunks]);

  const toast = useToast();
  const toastError = useErrorToast();
  const dialogs = useDialogs();
  const hunkList = useMemo(() => (working && !hunksQuery.data?.binary ? (hunksQuery.data?.hunks ?? []) : []), [working, hunksQuery.data]);
  const lineIndex = useMemo(() => indexHunkLines(hunkList), [hunkList]);
  const [chosen, setChosen] = useState<LineSelection>(NO_SELECTION);
  const anchor = useRef<LinePoint | null>(null);
  useEffect(() => {
    setChosen(NO_SELECTION);
    anchor.current = null;
  }, [fileId, hunks]);
  const lineSelection = useMemo(() => prune(chosen, hunkList), [chosen, hunkList]);
  const selectedLineCount = useMemo(() => countSelected(lineSelection), [lineSelection]);
  const selectedRequest = useMemo(() => toRequest(lineSelection, hunkList), [lineSelection, hunkList]);

  const handleStaleHunks = useCallback(() => {
    setChosen(NO_SELECTION);
    anchor.current = null;
    void refetchHunks();
    toast.show(t("diff.hunks.stale"), { variant: "warning" });
  }, [refetchHunks, toast, t]);
  const onHunkError = useCallback(
    (error: unknown) => (gitErrorFrom(error).code === "STALE_STATE" ? handleStaleHunks() : toastError(error)),
    [handleStaleHunks, toastError],
  );
  const stageLines = useGitMutation(changesApplyHunksRpc, { cwd, label: "staging", onError: onHunkError });
  const unstageLines = useGitMutation(changesApplyHunksRpc, { cwd, label: "unstaging", onError: onHunkError });
  const discardLines = useGitMutation(changesApplyHunksRpc, { cwd, label: "discarding" });
  const lineBusy = staged ? unstageLines : stageLines;

  const clearLineSelection = useCallback(() => {
    setChosen(NO_SELECTION);
    anchor.current = null;
  }, []);
  const applyLineSelection = (action: "stage" | "unstage" | "discard") => {
    if (selectedRequest.length === 0) return;
    const base = { path: activeFile.path, from: activeFile.from };
    if (action === "stage") {
      void stageLines.run({ ...base, hunks: selectedRequest, action: "stage" }).then((result) => result.status === "ok" && clearLineSelection());
      return;
    }
    if (action === "unstage") {
      void unstageLines.run({ ...base, hunks: selectedRequest, action: "unstage" }).then((result) => result.status === "ok" && clearLineSelection());
      return;
    }
    const lost = describeSelected(lineSelection, hunkList);
    void dialogs.confirm({
      title: t("diff.hunks.discardTitle", { name: activeFile.path }),
      body: t("diff.hunks.discardBody", { count: lost.length }),
      lost,
      confirmLabel: t("diff.hunks.discardConfirm"),
      danger: true,
      testID: "ag-diff-discard-lines-confirm",
      onConfirm: async () => {
        try {
          await discardLines.runAsync({ ...base, hunks: selectedRequest, action: "discard", confirm: true });
          clearLineSelection();
        } catch (error) {
          if (gitErrorFrom(error).code === "STALE_STATE") {
            clearLineSelection();
            void refetchHunks();
          }
          throw error;
        }
      },
    });
  };
  const linePicker = useMemo<DiffLinePicker | undefined>(() => {
    if (!working || lineIndex.size === 0) return undefined;
    return {
      canPick: (kind, line) => lineIndex.has(diffLineKey(kind, line)),
      isSelected: (kind, line) => {
        const hit = lineIndex.get(diffLineKey(kind, line));
        return hit !== undefined && isSelected(lineSelection, hit.hunk.id, hit.index);
      },
      onToggle: (kind, line, shift) => {
        const hit = lineIndex.get(diffLineKey(kind, line));
        if (!hit) return;
        const point: LinePoint = { id: hit.hunk.id, index: hit.index };
        setChosen((current) =>
          shift && anchor.current ? selectRange(prune(current, hunkList), hunkList, anchor.current, point) : toggleLine(prune(current, hunkList), hit.hunk, hit.index),
        );
        anchor.current = point;
      },
    };
  }, [working, lineIndex, lineSelection, hunkList]);
  const review = useFileReviewed(cwd, source, activeFile);
  // While new options load, the answer for the old ones stays: only if it was this file's.
  const shown = useRef<{ id: string; data: FileDiff } | null>(null);
  if (query.data && !query.isPlaceholderData) shown.current = { id: fileId, data: query.data };
  const data = query.data && (!query.isPlaceholderData || shown.current?.id === fileId) ? query.data : undefined;
  const stale = query.error !== null && gitErrorFrom(query.error).code === "STALE_STATE";

  const navigator = useRef<DiffNavigator | null>(null);
  const [position, setPosition] = useState({ current: 0, total: 0 });
  const onPosition = (current: number, total: number) => setPosition((was) => (was.current === current && was.total === total ? was : { current, total }));
  // F7 / Shift+F7 step through the changes of exactly one diff: the detail column's own (the router mounts a
  // non-embedded view only while it shows a file); an embedded one only while the column shows something else, under
  // which it is the one diff in view (each pane embeds one, and the most recently mounted handler takes a command).
  const [detail] = useDetail();
  const steps = !embedded || detail.kind !== "file";
  useCommand(steps ? ["diff-step"] : [], (command) => {
    if (command.type === "diff-step") navigator.current?.go(command.delta);
  });

  const layout: Layout = hunks ? "hunks" : sideBySide ? "split" : "unified";
  const options: SegmentedOption<Layout>[] = [
    { value: "split", label: t("diff.split"), hint: narrow ? t("diff.splitTooNarrow") : t("diff.splitHint"), disabled: narrow },
    { value: "unified", label: t("diff.unified"), hint: t("diff.unifiedHint") },
    ...(working ? [{ value: "hunks" as const, label: t("diff.hunks.mode"), hint: t("diff.hunks.modeHint") }] : []),
  ];
  const choose = (next: Layout) => {
    if (next === "hunks") return setMode("hunks");
    setMode("diff");
    if (next !== prefs.diffMode) void setPref("diffMode", next);
  };
  const isDiff = !hunks && data?.kind === "diff";
  const actions = useFileActions(cwd, source, activeFile, currentEntry);

  const body = (() => {
    if (gone || stale) return <NoLongerChanged cwd={cwd} source={source} file={activeFile} status={status.data} embedded={embedded} />;
    if (statusFailed) return <ErrorNotice error={status.error} onRetry={() => void status.refetch()} testID="ag-diff-error" />;
    if (waitingStatus) return <Loading />;
    if (hunks) {
      if (currentEntry === undefined) return <NoLongerChanged cwd={cwd} source={source} file={activeFile} status={status.data} embedded={embedded} />;
      return <HunkView cwd={cwd} file={currentEntry} staged={source.kind === "staged"} fontSize={prefs.codeFontSize} wrap={prefs.diffWrap} refreshTick={status.dataUpdatedAt} navigator={navigator} onPosition={onPosition} />;
    }
    if (query.error) return <ErrorNotice error={query.error} onRetry={() => void query.refetch()} testID="ag-diff-error" />;
    if (!data || !width) return <Loading />;
    if (data.kind === "binary")
      return (
        <EmptyState
          icon={codicon.file}
          title={t("diff.binary")}
          body={data.size !== undefined ? t("diff.binarySize", { size: formatSize(tx, data.size) }) : undefined}
          testID="ag-diff-binary"
        />
      );
    if (data.kind === "too-large")
      return (
        <EmptyState
          icon={codicon.file}
          title={t("diff.tooLarge", { size: formatSize(tx, data.bytes) })}
          body={t("diff.tooLargeHint")}
          action={actions.openFile ? <Button label={t("diff.openFile")} icon={codicon.goToFile} onPress={actions.openFile} testID="ag-diff-too-large-open" /> : undefined}
          testID="ag-diff-too-large"
        />
      );
    if (data.kind === "diff" && data.changes.length === 0 && working && sameText(data)) return <NoLongerChanged cwd={cwd} source={source} file={activeFile} status={status.data} embedded={embedded} />;
    return (
      <>
        {data.truncated && <Banner tone="warning" text={t("diff.truncated")} testID="ag-diff-truncated" />}
        {data.kind === "diff" && data.hitTimeout && <Banner tone="info" text={t("diff.hitTimeout")} testID="ag-diff-timeout" />}
        <DiffBody
          key={`${fileId}:${sideBySide}`}
          found={data as Found}
          sideBySide={sideBySide}
          collapse={prefs.diffHideUnchanged}
          wrap={prefs.diffWrap}
          fontSize={prefs.codeFontSize}
          navigator={navigator}
          onPosition={onPosition}
          linePicker={linePicker}
          testID="ag-diff-body"
        />
      </>
    );
  })();
  const navigable = !(gone || stale) && (hunks || isDiff) && position.total > 0;

  return (
    <View
      testID={embedded ? "ag-diff-embedded" : "ag-diff"}
      style={{ flex: 1, minHeight: 0 }}
      onLayout={(event) => {
        const next = event.nativeEvent.layout.width;
        if (next) setWidth(next); // hidden with its tab: it keeps the size it had
      }}
    >
      <View
        style={{
          flexDirection: "row",
          flexWrap: "wrap",
          alignItems: "center",
          gap: th.space.sm,
          minHeight: th.row + 6,
          paddingHorizontal: th.space.md,
          paddingVertical: th.space.xs,
          backgroundColor: th.c.surface1,
          borderBottomWidth: 1,
          borderColor: th.c.border,
        }}
      >
        {embedded && <PathLabel file={activeFile} />}
        <Segmented label={t("diff.layout")} value={layout} options={options} onChange={choose} testID="ag-diff-layout" />
        {!hunks && prefs.diffMode === "split" && narrow && (
          <Badge text={t("diff.inlineNarrow")} tone="muted" hint={t("diff.splitTooNarrow")} testID="ag-diff-inline-narrow" />
        )}
        <IconButton icon="WrapText" label={t("diff.wrap")} toggled={prefs.diffWrap} onPress={() => void setPref("diffWrap", !prefs.diffWrap)} testID="ag-diff-wrap" />
        {!hunks && (
          <IconButton
            icon={codicon.map}
            label={t("diff.collapseUnchanged")}
            toggled={prefs.diffHideUnchanged}
            onPress={() => void setPref("diffHideUnchanged", !prefs.diffHideUnchanged)}
            testID="ag-diff-fold"
          />
        )}
        {!hunks && (
          <IconButton
            icon="Pilcrow"
            label={prefs.diffWhitespace === "show" ? t("diff.whitespaceShown") : t("diff.whitespaceIgnored")}
            hint={t("diff.whitespaceHint")}
            toggled={prefs.diffWhitespace === "show"}
            onPress={() => void setPref("diffWhitespace", prefs.diffWhitespace === "show" ? "ignore-trim" : "show")}
            testID="ag-diff-whitespace"
          />
        )}
        <View style={{ flex: 1 }} />
        {navigable && (
          <View style={{ flexDirection: "row", alignItems: "center", gap: 2 }}>
            <IconButton icon="ArrowUp" label={t("diff.previousChange")} onPress={() => navigator.current?.go(-1)} disabled={position.current <= 1} testID="ag-diff-previous" />
            <T size={th.small} tone="muted" testID="ag-diff-position">
              {position.current === 0 ? t("diff.changeCount", { count: position.total }) : t("diff.position", { current: position.current, total: position.total })}
            </T>
            <IconButton icon="ArrowDown" label={t("diff.nextChange")} onPress={() => navigator.current?.go(1)} disabled={position.current >= position.total} testID="ag-diff-next" />
          </View>
        )}
        {!(gone || stale) && (
          <Button
            small
            variant={review.reviewed ? "secondary" : "ghost"}
            icon={codicon.check}
            label={review.reviewed ? t("diff.reviewed") : t("diff.markReviewed")}
            onPress={review.toggle}
            testID="ag-diff-reviewed"
          />
        )}
        {actions.inline}
        <MoreButton items={actions.menu} testID="ag-diff-more" />
      </View>
      {working && !hunks && selectedLineCount > 0 && !(gone || stale) && (
        <View
          testID="ag-diff-selection-bar"
          style={{
            flexDirection: "row",
            flexWrap: "wrap",
            alignItems: "center",
            gap: th.space.sm,
            paddingHorizontal: th.space.md,
            paddingVertical: th.space.xs,
            backgroundColor: th.c.surface2,
            borderBottomWidth: 1,
            borderColor: th.c.border,
          }}
        >
          <T size={th.small + 1} weight="600" style={{ flex: 1, minWidth: 100 }} testID="ag-diff-selection-count">
            {t("diff.hunks.selected", { count: selectedLineCount })}
          </T>
          <Button
            small
            variant="primary"
            icon={staged ? codicon.remove : codicon.add}
            label={staged ? t("diff.hunks.unstageLines") : t("diff.hunks.stageLines")}
            disabled={lineBusy.disabled}
            reason={lineBusy.reason}
            busy={lineBusy.pending}
            onPress={() => applyLineSelection(staged ? "unstage" : "stage")}
            testID={staged ? "ag-diff-unstage-selected" : "ag-diff-stage-selected"}
          />
          {!staged && (
            <Button
              small
              variant="danger"
              icon={codicon.discard}
              label={t("diff.hunks.discardLines")}
              disabled={discardLines.disabled}
              reason={discardLines.reason}
              onPress={() => applyLineSelection("discard")}
              testID="ag-diff-discard-selected"
            />
          )}
          <Button small variant="ghost" label={t("diff.hunks.clear")} onPress={clearLineSelection} testID="ag-diff-clear-selected" />
        </View>
      )}
      {body}
    </View>
  );
}

/** Whether a diff's two sides are the same text: what the working tree shows once a file is no longer changed there. */
function sameText(diff: Extract<FileDiff, { kind: "diff" }>): boolean {
  return diff.original.length === diff.modified.length && diff.original.every((line, n) => line === diff.modified[n]);
}

/** The file's name, its folder dimmed after it, and a rename's old path. */
function PathLabel({ file }: { file: FileChange }) {
  const th = useTheme();
  const { name, folder } = splitPath(file.path);
  const where = file.from !== undefined ? `${file.from} → ${file.path}` : folder;
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: th.space.sm, flexShrink: 1, minWidth: 80 }}>
      <FileIcon path={file.path} size={th.small + 4} />
      <T weight="600" lines={1} selectable style={{ flexShrink: 1 }}>
        {name}
      </T>
      {where !== "" && (
        <T size={th.small} tone="muted" lines={1} style={{ flexShrink: 1000, minWidth: 0 }}>
          {where}
        </T>
      )}
    </View>
  );
}

/**
 * Shown when the file was opened from the working tree or the index and is no longer changed there: it was committed,
 * staged, unstaged or discarded. Neutral, not a failure; the other list is offered when the file is in it now.
 */
function NoLongerChanged({ cwd, source, file, status, embedded }: { cwd: string; source: DiffSource; file: FileChange; status: Status | undefined; embedded: boolean }) {
  const { t } = useT();
  const { openFileDiff } = useOpenViewer();
  const other: DiffSource | null = source.kind === "staged" ? { kind: "changes" } : source.kind === "changes" ? { kind: "staged" } : null;
  const there = other && status ? (other.kind === "staged" ? status.staged : status.changes).find((entry) => entry.path === file.path) : undefined;
  return (
    <EmptyState
      icon={codicon.check}
      title={source.kind === "staged" ? t("diff.noLongerStaged") : t("diff.noLongerChanged")}
      body={t("diff.noLongerChangedHint")}
      action={
        there && other && !embedded ? (
          <Button
            label={other.kind === "staged" ? t("diff.showStaged") : t("diff.showChanges")}
            onPress={() => openFileDiff(cwd, other, there)}
            testID="ag-diff-show-other"
          />
        ) : undefined
      }
      testID="ag-diff-unchanged"
    />
  );
}

/**
 * What can be done with the file shown: open it, its history and blame, copy its path, and for the working tree and
 * the index, stage, unstage or discard it whole. Inline buttons for the main ones, and the menu for all.
 */
function useFileActions(cwd: string, source: DiffSource, file: FileChange, confirmedEntry: FileChange | undefined) {
  const { t } = useT();
  const toast = useToast();
  const dialogs = useDialogs();
  const open = useOpenFile();
  const { prefs, setPref } = usePrefs();
  const { openBlame, openFileHistory } = useOpenViewer();
  const stage = useGitMutation(changesStageRpc, { cwd, label: "staging" });
  const unstage = useGitMutation(changesUnstageRpc, { cwd, label: "unstaging" });
  const discard = useGitMutation(changesDiscardRpc, { cwd, label: "discarding" });
  // Require the current repoStatus entry to confirm path/from/status before running working-tree or index mutations.
  const target = isWorking(source) ? confirmedEntry : undefined;
  const stageDisabled = stage.disabled || target === undefined;
  const unstageDisabled = unstage.disabled || target === undefined;
  const discardDisabled = discard.disabled || target === undefined;
  const deleted = file.status === "D";

  const openFile = open && !(isWorking(source) && deleted) ? () => open(`${cwd.replace(/[\\/]+$/, "")}/${file.path}`) : null;
  const copyPath = () => {
    copyText(file.path).then(
      () => toast.show(t("common.copied"), { variant: "success" }),
      () => toast.error(t("common.copyFailed")),
    );
  };
  const stageFile = () => {
    if (!target) return;
    void stage.run({ files: [target] });
  };
  const unstageFile = () => {
    if (!target) return;
    void unstage.run({ files: [target] });
  };
  const discardFile = () => {
    if (!target) return;
    const targetFile = target;
    const { name } = splitPath(targetFile.path);
    const send = async () => {
      const output = await discard.runAsync({ files: [targetFile], trash: true, confirm: true });
      if (output.trashFailed) toast.show(t("diff.trashFailed", { path: targetFile.path }), { variant: "warning" });
    };
    if (!prefs.confirmDiscard) {
      void discard.run({ files: [targetFile], trash: true, confirm: true }).then((result) => {
        if (result.status === "ok" && result.output.trashFailed) toast.show(t("diff.trashFailed", { path: targetFile.path }), { variant: "warning" });
      });
      return;
    }
    void dialogs.confirm({
      title: t("diff.discardFile.title", { name }),
      body: targetFile.status === "?" ? t("diff.discardFile.untracked", { name }) : t("diff.discardFile.body", { name }),
      lost: [targetFile.path],
      confirmLabel: targetFile.status === "?" ? t("diff.discardFile.confirmUntracked") : t("diff.discardFile.confirm"),
      danger: true,
      onConfirm: send,
      testID: "ag-diff-discard-confirm",
    });
  };

  const menu: MenuItem[] = [
    { id: "open", label: t("diff.openFile"), icon: codicon.goToFile, disabled: openFile === null, reason: open ? null : t("diff.openFileUnavailable"), onPress: openFile ?? undefined },
    { id: "history", label: t("diff.fileHistory"), icon: codicon.history, onPress: () => openFileHistory(cwd, file.path) },
    { id: "blame", label: t("diff.blame"), icon: codicon.account, onPress: () => openBlame(cwd, file.path, source.kind === "commit" ? source.hash : undefined) },
    { id: "copy", label: t("diff.copyPath"), icon: codicon.copy, onPress: copyPath },
    separator("view"),
    { id: "syntax", label: t("diff.syntaxColours"), checked: prefs.syntaxHighlight, onPress: () => void setPref("syntaxHighlight", !prefs.syntaxHighlight) },
  ];
  if (source.kind === "changes")
    menu.push(
      separator("working"),
      { id: "stage", label: t("diff.stageFile"), icon: codicon.add, disabled: stageDisabled, reason: stage.reason, onPress: stageFile },
      { id: "discard", label: t("diff.discardFile.action"), icon: codicon.discard, danger: true, disabled: discardDisabled, reason: discard.reason, onPress: discardFile },
    );
  if (source.kind === "staged")
    menu.push(separator("working"), { id: "unstage", label: t("diff.unstageFile"), icon: codicon.remove, disabled: unstageDisabled, reason: unstage.reason, onPress: unstageFile });

  const inline =
    source.kind === "changes" ? (
      <View style={{ flexDirection: "row", gap: 2 }}>
        <IconButton icon={codicon.discard} label={t("diff.discardFile.action")} disabled={discardDisabled} reason={discard.reason} onPress={discardFile} testID="ag-diff-discard" />
        <IconButton icon={codicon.add} label={t("diff.stageFile")} disabled={stageDisabled} reason={stage.reason} onPress={stageFile} testID="ag-diff-stage" />
      </View>
    ) : source.kind === "staged" ? (
      <IconButton icon={codicon.remove} label={t("diff.unstageFile")} disabled={unstageDisabled} reason={unstage.reason} onPress={unstageFile} testID="ag-diff-unstage" />
    ) : null;

  return { menu, inline, openFile };
}
