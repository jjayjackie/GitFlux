// Builds the VS Code-parity categorized "⋯" menu for ToolbarView (top direct Pull / Push / Checkout to… / Fetch,
// followed by Commit, Changes, Pull/Push, Branch, Remote, Stash, Tags and Worktrees submenus, and panel controls).
// Reuses existing client/dialogs/refs/* dialogs and shared/rpc/* contracts through QuickPickDialog so branch, tag,
// worktree, remote, and stash lists are fetched lazily only when the menu or picker opens.

import { useRpc } from "@getpaseo/plugin/client";
import { useToast } from "@getpaseo/plugin/client/ui";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";
import { LIST_MAX } from "../../../shared/limits.ts";
import { branchListRpc } from "../../../shared/rpc/branch.ts";
import { remoteListRpc } from "../../../shared/rpc/remote.ts";
import { stashApplyRpc, stashListRpc, stashPopRpc, stashSaveRpc } from "../../../shared/rpc/stash.ts";
import type { StashList } from "../../../shared/rpc/stash.ts";
import { tagListRpc } from "../../../shared/rpc/tag.ts";
import { worktreeListRpc, worktreePruneRpc } from "../../../shared/rpc/worktree.ts";
import type { RemoteBranchEntry, RemoteEntry, Repository, StashEntry, TagEntry, WorktreeEntry } from "../../../shared/schemas.ts";
import { SnapshotsDialog } from "../../dialogs/history/SnapshotsDialog.tsx";
import { AddRemoteDialog } from "../../dialogs/refs/AddRemoteDialog.tsx";
import type { AddRemoteDialogProps } from "../../dialogs/refs/AddRemoteDialog.tsx";
import { AddWorktreeDialog } from "../../dialogs/refs/AddWorktreeDialog.tsx";
import type { AddWorktreeDialogProps } from "../../dialogs/refs/AddWorktreeDialog.tsx";
import { ClearStashesDialog } from "../../dialogs/refs/ClearStashesDialog.tsx";
import type { ClearStashesDialogProps } from "../../dialogs/refs/ClearStashesDialog.tsx";
import { CreateBranchDialog } from "../../dialogs/refs/CreateBranchDialog.tsx";
import type { CreateBranchDialogProps } from "../../dialogs/refs/CreateBranchDialog.tsx";
import { DeleteBranchDialog } from "../../dialogs/refs/DeleteBranchDialog.tsx";
import type { DeleteBranchDialogProps } from "../../dialogs/refs/DeleteBranchDialog.tsx";
import { DeleteRemoteBranchDialog } from "../../dialogs/refs/DeleteRemoteBranchDialog.tsx";
import type { DeleteRemoteBranchDialogProps } from "../../dialogs/refs/DeleteRemoteBranchDialog.tsx";
import { DeleteRemoteTagDialog } from "../../dialogs/refs/DeleteRemoteTagDialog.tsx";
import type { DeleteRemoteTagDialogProps } from "../../dialogs/refs/DeleteRemoteTagDialog.tsx";
import { DeleteTagDialog } from "../../dialogs/refs/DeleteTagDialog.tsx";
import type { DeleteTagDialogProps } from "../../dialogs/refs/DeleteTagDialog.tsx";
import { DropStashDialog } from "../../dialogs/refs/DropStashDialog.tsx";
import type { DropStashDialogProps } from "../../dialogs/refs/DropStashDialog.tsx";
import { EditRemoteUrlDialog } from "../../dialogs/refs/EditRemoteUrlDialog.tsx";
import type { EditRemoteUrlDialogProps } from "../../dialogs/refs/EditRemoteUrlDialog.tsx";
import { MergeDialog } from "../../dialogs/refs/MergeDialog.tsx";
import type { MergeDialogProps } from "../../dialogs/refs/MergeDialog.tsx";
import { PushTagDialog } from "../../dialogs/refs/PushTagDialog.tsx";
import type { PushTagDialogProps } from "../../dialogs/refs/PushTagDialog.tsx";
import { openRpcQuickPick, QuickPickDialog } from "../../dialogs/refs/QuickPickDialog.tsx";
import type { QuickPickOption } from "../../dialogs/refs/QuickPickDialog.tsx";
import { RebaseDialog } from "../../dialogs/refs/RebaseDialog.tsx";
import type { RebaseDialogProps } from "../../dialogs/refs/RebaseDialog.tsx";
import { RemoveRemoteDialog } from "../../dialogs/refs/RemoveRemoteDialog.tsx";
import type { RemoveRemoteDialogProps } from "../../dialogs/refs/RemoveRemoteDialog.tsx";
import { RemoveWorktreeDialog } from "../../dialogs/refs/RemoveWorktreeDialog.tsx";
import type { RemoveWorktreeDialogProps } from "../../dialogs/refs/RemoveWorktreeDialog.tsx";
import { RenameBranchDialog } from "../../dialogs/refs/RenameBranchDialog.tsx";
import type { RenameBranchDialogProps } from "../../dialogs/refs/RenameBranchDialog.tsx";
import { RenameRemoteDialog } from "../../dialogs/refs/RenameRemoteDialog.tsx";
import type { RenameRemoteDialogProps } from "../../dialogs/refs/RenameRemoteDialog.tsx";
import { SetUpstreamDialog } from "../../dialogs/refs/SetUpstreamDialog.tsx";
import type { SetUpstreamDialogProps } from "../../dialogs/refs/SetUpstreamDialog.tsx";
import { useT } from "../../i18n/messages.ts";
import { chordFor } from "../../shortcuts.ts";
import { useAiSettings } from "../../state/aiPrefs.ts";
import { useErrorToast } from "../../state/errors.ts";
import { useFormatTime } from "../../state/format.ts";
import { useHost } from "../../state/host.ts";
import { keys } from "../../state/keys.ts";
import { usePrefs } from "../../state/prefs.ts";
import { useGitMutation, useGitQuery } from "../../state/rpc.ts";
import { dropStashDetail, useDetail, useDispatch, useScope } from "../../state/selection.ts";
import { useViewExtra } from "../../state/view.ts";
import * as codicon from "../../ui/codicons.ts";
import { useDialogs } from "../../ui/Dialog.tsx";
import type { DialogProps } from "../../ui/Dialog.tsx";
import { separator } from "../../ui/floating/Menu.tsx";
import type { MenuItem } from "../../ui/floating/Menu.tsx";
import type { IconSource } from "../../ui/Glyph.tsx";
import { useTheme } from "../../ui/theme.ts";
import { useChangeActions } from "../changes/useChangeActions.ts";
import { repositoryAt, useGates } from "../nav/env.ts";
import { baseName, shortHash } from "../nav/model.ts";
import { PULL_MODES, SYNC_MODES } from "./useSync.ts";
import type { PullMode, Sync, SyncMode } from "./useSync.ts";

type ChangesMode = "tree" | "list";
const CHANGES_MODES: readonly ChangesMode[] = ["tree", "list"];

interface ScopedStashSnapshot {
  cwd: string;
  hostId: string;
  version: number;
  data: StashList;
}

export interface UseToolbarMenuInput {
  cwd: string;
  repository: Repository;
  repositories: readonly Repository[];
  sync: Sync;
}

interface PickedRef {
  /** Unambiguous full Git refname (refs/heads/…, refs/remotes/…). */
  ref: string;
  /** Short branch name for UI display. */
  label: string;
}

interface StartPointPickerProps {
  cwd: string;
  onPick: (startPoint: string) => void;
}

/** Lazily loads branches and tags when "Create Branch From…" opens. */
function StartPointPickerDialog({ open, onClose, cwd, onPick }: DialogProps & StartPointPickerProps) {
  const th = useTheme();
  const { t } = useT();
  const branches = useGitQuery(branchListRpc, { cwd });
  const tags = useGitQuery(tagListRpc, { cwd });
  const options = useMemo<QuickPickOption<string>[]>(() => {
    const local: QuickPickOption<string>[] = (branches.data?.local ?? []).map((branch) => ({
      key: `l:${branch.name}`,
      label: branch.name,
      description: branch.current ? t("branch.current") : branch.subject,
      icon: branch.current ? codicon.check : codicon.gitBranch,
      iconColor: branch.current ? th.c.accent : undefined,
      value: `refs/heads/${branch.name}`,
      testID: `ag-pick-start-branch-${branch.name}`,
    }));
    const remote: QuickPickOption<string>[] = (branches.data?.remote ?? []).map((branch) => ({
      key: `r:${branch.name}`,
      label: branch.name,
      description: branch.subject,
      icon: codicon.cloud,
      value: `refs/remotes/${branch.name}`,
      testID: `ag-pick-start-remote-${branch.name}`,
    }));
    const tagOptions: QuickPickOption<string>[] = (tags.data?.tags ?? []).map((tag) => ({
      key: `t:${tag.name}`,
      label: tag.name,
      description: tag.message ?? (tag.annotated ? t("tag.annotated") : t("tag.lightweight")),
      icon: codicon.tag,
      iconColor: tag.annotated ? th.c.accent : undefined,
      value: `refs/tags/${tag.name}`,
      testID: `ag-pick-start-tag-${tag.name}`,
    }));
    return [...local, ...remote, ...tagOptions];
  }, [branches.data, tags.data, t, th.c.accent]);

  return (
    <QuickPickDialog
      open={open}
      onClose={onClose}
      title={t("toolbar.picker.createBranchFromTitle")}
      icon={codicon.gitBranch}
      filterLabel={t("toolbar.picker.createBranchFromFilter")}
      empty={t("toolbar.picker.createBranchFromEmpty")}
      loading={branches.isLoading || tags.isLoading}
      error={branches.error ?? tags.error}
      onRetry={() => {
        void branches.refetch();
        void tags.refetch();
      }}
      options={options}
      onPick={onPick}
      testID="ag-pick-create-branch-from"
    />
  );
}

export function useToolbarMenu({ cwd, repository, repositories, sync }: UseToolbarMenuInput): {
  moreItems: () => MenuItem[];
  onMenuOpen: () => void;
} {
  const th = useTheme();
  const { t } = useT();
  const toast = useToast();
  const toastError = useErrorToast();
  const host = useHost();
  const { hostId, workspaceId } = useScope();
  const queryClient = useQueryClient();
  const callStashList = useRpc(stashListRpc);
  const callBranchList = useRpc(branchListRpc);
  const formatTime = useFormatTime();
  const changeActions = useChangeActions(cwd);
  const { ai } = useAiSettings();
  const { prefs, setPref } = usePrefs();
  const [changesMode, setChangesMode] = useViewExtra<ChangesMode>("changes.mode", "tree", CHANGES_MODES);
  const dialogs = useDialogs();
  const dispatch = useDispatch();
  const [, setDetail] = useDetail();
  const gate = useGates();

  // Direct per-open & click-time stash reads bypass TanStack Query in-flight dedup across repo switches.
  const [liveStash, setLiveStash] = useState<ScopedStashSnapshot | null>(null);
  const [readingStashList, setReadingStashList] = useState(false);
  const readingStashes = useRef(false);
  const stashReadSeq = useRef(0);
  const mounted = useRef(true);
  const scopeRef = useRef({ cwd, hostId: host.id, version: 0 });
  if (scopeRef.current.cwd !== cwd || scopeRef.current.hostId !== host.id) {
    scopeRef.current = { cwd, hostId: host.id, version: scopeRef.current.version + 1 };
    stashReadSeq.current += 1;
  }
  const isCurrentScope = (expectedCwd: string, expectedHostId: string, expectedVersion: number) =>
    mounted.current &&
    scopeRef.current.cwd === expectedCwd &&
    scopeRef.current.hostId === expectedHostId &&
    scopeRef.current.version === expectedVersion;
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const stashSave = useGitMutation(stashSaveRpc, { cwd, label: "stashing" });
  const stashApply = useGitMutation(stashApplyRpc, { cwd, label: "stashing" });
  const stashPop = useGitMutation(stashPopRpc, { cwd, label: "stashing" });
  const pruneWorktrees = useGitMutation(worktreePruneRpc, { cwd, label: "working", successMessage: t("worktree.pruned") });

  const status = sync.status;
  const branchName = status ? status.branch : repository.branch;
  const head = status ? status.head : repository.head;
  const detached = status ? status.detached : repository.branch === null && repository.head !== null;
  const upstream = status ? status.upstream : repository.upstream;
  const baseTarget = status?.base ?? upstream ?? null;
  const unstagedFiles = status?.changes ?? [];
  const stagedFiles = status?.staged ?? [];
  const conflictFiles = status?.conflicts ?? [];
  const hasConflicts = conflictFiles.length > 0;
  const operationActive = status?.operation !== null && status?.operation !== undefined;

  const branchReason = detached ? t("toolbar.detachedReason") : null;
  const blocked = (needsBranch: boolean) => sync.disabled || (needsBranch && detached);
  const why = (needsBranch: boolean) => (sync.disabled ? sync.reason : needsBranch && detached ? branchReason : null);

  const remoteDeleteGate = gate("allowRemoteDelete");
  const forceDeleteGate = gate("allowForceDelete");
  const noRemotes = sync.remotesLoaded && sync.remotes.length === 0;
  const noCommitsReason = head === null ? t("toolbar.noCommits") : null;
  const operationReason = operationActive ? t("commit.blocked.operation") : null;
  const conflictReason = hasConflicts ? t("commit.blocked.conflicts") : null;

  const stashBusy = {
    disabled: sync.disabled || readingStashList || stashSave.disabled || stashApply.disabled || stashPop.disabled,
    reason: sync.reason ?? (readingStashList ? t("host.busyOther") : null) ?? stashSave.reason ?? stashApply.reason ?? stashPop.reason,
  };
  const currentStashData =
    liveStash !== null &&
    liveStash.cwd === cwd &&
    liveStash.hostId === host.id &&
    liveStash.version === scopeRef.current.version
      ? liveStash.data
      : undefined;
  const stashesKnownEmpty =
    currentStashData !== undefined
      ? currentStashData.stashes.length === 0 && (status === undefined || status.cutAt !== null || status.stashCount === 0)
      : status !== undefined && status.cutAt === null && status.stashCount === 0;

  const stashesTruncated = currentStashData?.truncated === true;
  const stashTruncatedReason = stashesTruncated ? t("stash.clearDialog.truncated", { count: LIST_MAX }) : null;

  const refreshStashesOnOpen = () => {
    if (!host.online) return;
    const { cwd: expectedCwd, hostId: expectedHostId, version: expectedVersion } = scopeRef.current;
    const readSeq = ++stashReadSeq.current;
    callStashList({ cwd: expectedCwd })
      .then((fresh) => {
        if (!isCurrentScope(expectedCwd, expectedHostId, expectedVersion) || stashReadSeq.current !== readSeq) return;
        setLiveStash({ cwd: expectedCwd, hostId: expectedHostId, version: expectedVersion, data: fresh });
      })
      .catch(() => {
        // Leave liveStash unchanged on transient open-time errors so stash actions stay usable.
      });
  };

  const loadStashes = async (expectedCwd: string, expectedHostId: string, expectedVersion: number): Promise<StashList | null> => {
    if (!host.online) {
      toast.error(t("host.offlineAction", { host: host.label }));
      return null;
    }
    const readSeq = ++stashReadSeq.current;
    try {
      const fresh = await callStashList({ cwd: expectedCwd });
      if (!isCurrentScope(expectedCwd, expectedHostId, expectedVersion)) return null;
      if (stashReadSeq.current === readSeq) {
        setLiveStash({ cwd: expectedCwd, hostId: expectedHostId, version: expectedVersion, data: fresh });
      }
      return fresh;
    } catch (error) {
      if (isCurrentScope(expectedCwd, expectedHostId, expectedVersion)) toastError(error);
      return null;
    }
  };

  const withFreshStashes = async (action: (fresh: StashList) => Promise<void> | void) => {
    if (readingStashes.current) return;
    const { cwd: capturedCwd, hostId: capturedHostId, version: capturedVersion } = scopeRef.current;
    readingStashes.current = true;
    setReadingStashList(true);
    try {
      const fresh = await loadStashes(capturedCwd, capturedHostId, capturedVersion);
      if (fresh !== null && isCurrentScope(capturedCwd, capturedHostId, capturedVersion)) await action(fresh);
    } finally {
      readingStashes.current = false;
      if (mounted.current) setReadingStashList(false);
    }
  };

  const runStashSave = async (includeUntracked: boolean, staged: boolean) => {
    // server/stash.ts refuses --staged combined with --include-untracked.
    const result = await stashSave.run({ includeUntracked: staged ? false : includeUntracked, keepIndex: false, staged });
    if (result.status === "ok") {
      if (result.output.created) toast.show(t("stash.saveDialog.saved"), { variant: "success" });
      else toast.show(t("stash.saveDialog.nothing"), { variant: "info" });
    }
  };

  const applyStash = async (stash: StashEntry) => {
    const result = await stashApply.run({ hash: stash.hash });
    if (result.status === "ok") {
      toast.show(
        result.output.conflicted ? t("stash.conflicted", { ref: stash.ref }) : t("stash.applied", { ref: stash.ref }),
        { variant: result.output.conflicted ? "warning" : "success" },
      );
    }
  };

  const popStash = async (stash: StashEntry) => {
    const result = await stashPop.run({ hash: stash.hash });
    if (result.status === "ok") {
      if (result.output.conflicted) {
        toast.show(t("stash.conflicted", { ref: stash.ref }), { variant: "warning" });
      } else {
        dropStashDetail(hostId, workspaceId, stash.hash);
        toast.show(t("stash.popped", { ref: stash.ref }), { variant: "success" });
      }
    }
  };

  const runLatestStash = (verb: "apply" | "pop") =>
    withFreshStashes(async (fresh) => {
      const latest = fresh.stashes[0];
      if (!latest) {
        toast.show(t("stash.empty"), { variant: "info" });
        return;
      }
      if (verb === "apply") await applyStash(latest);
      else await popStash(latest);
    });

  const openClearStashes = () =>
    withFreshStashes((fresh) => {
      if (fresh.truncated) {
        toast.show(t("stash.clearDialog.truncated", { count: LIST_MAX }), { variant: "warning" });
        return;
      }
      if (fresh.stashes.length === 0) {
        toast.show(t("stash.empty"), { variant: "info" });
        return;
      }
      dialogs.open<ClearStashesDialogProps>(ClearStashesDialog, { cwd, stashes: fresh.stashes, truncated: fresh.truncated });
    });

  const mapStashOptions = (stashes: readonly StashEntry[], prefix: string): QuickPickOption<StashEntry>[] =>
    stashes.map((stash) => {
      const where = stash.branch ?? t("stash.detachedHead");
      return {
        key: `stash:${stash.hash}`,
        label: stash.message,
        description: `${stash.ref} · ${where} · ${formatTime(stash.time)}`,
        searchText: `${stash.ref} ${stash.branch ?? ""} ${stash.hash}`,
        icon: "Archive",
        value: stash,
        testID: `${prefix}-${stash.index}`,
      };
    });

  const pickStash = (title: string, testID: string, onPick: (stash: StashEntry) => void) =>
    openRpcQuickPick(dialogs, {
      contract: stashListRpc,
      input: { cwd },
      mapOptions: (data) => mapStashOptions(data.stashes, testID),
      title,
      icon: "Archive",
      filterLabel: t("toolbar.picker.filterStashes"),
      empty: t("stash.empty"),
      onPick,
      testID,
    });

  const pickBranchRef = (title: string, icon: IconSource, testID: string, onPick: (picked: PickedRef) => void) =>
    openRpcQuickPick(dialogs, {
      contract: branchListRpc,
      input: { cwd },
      mapOptions: (data) => [
        ...data.local
          .filter((branch) => !branch.current && branch.name !== branchName)
          .map((branch): QuickPickOption<PickedRef> => ({
            key: `l:${branch.name}`,
            label: branch.name,
            description: branch.subject,
            icon: codicon.gitBranch,
            value: { ref: `refs/heads/${branch.name}`, label: branch.name },
            testID: `${testID}-${branch.name}`,
          })),
        ...data.remote.map((branch): QuickPickOption<PickedRef> => ({
          key: `r:${branch.name}`,
          label: branch.name,
          description: branch.subject,
          icon: codicon.cloud,
          value: { ref: `refs/remotes/${branch.name}`, label: branch.name },
          testID: `${testID}-${branch.name}`,
        })),
      ],
      title,
      icon,
      filterLabel: t("branch.switcher.filter"),
      empty: t("branch.switcher.empty"),
      onPick,
      testID,
    });

  const pickRemote = (title: string, testID: string, onPick: (remote: RemoteEntry) => void) =>
    openRpcQuickPick(dialogs, {
      contract: remoteListRpc,
      input: { cwd },
      mapOptions: (data) =>
        data.remotes.map((remote): QuickPickOption<RemoteEntry> => ({
          key: `remote:${remote.name}`,
          label: remote.name,
          description: remote.fetchUrl,
          searchText: `${remote.fetchUrl} ${remote.pushUrl}`,
          icon: codicon.cloud,
          value: remote,
          testID: `${testID}-${remote.name}`,
        })),
      title,
      icon: "Cloud",
      filterLabel: t("toolbar.picker.filterRemotes"),
      empty: t("remote.empty"),
      onPick,
      testID,
    });

  const openRemoveRemote = async (remote: RemoteEntry) => {
    const { cwd: capturedCwd, hostId: capturedHostId, version: capturedVersion } = scopeRef.current;
    let branchCount = 0;
    try {
      const branches = await queryClient.fetchQuery({
        queryKey: keys.branches(capturedHostId, capturedCwd, {}),
        queryFn: () => callBranchList({ cwd: capturedCwd }),
        staleTime: 10_000,
      });
      branchCount = branches.remote.filter((branch) => branch.remote === remote.name).length;
    } catch {
      // Proceed without branch count if branch listing transiently fails; RemoveRemoteDialog still confirms the remote.
    }
    if (!isCurrentScope(capturedCwd, capturedHostId, capturedVersion)) return;
    dialogs.open<RemoveRemoteDialogProps>(RemoveRemoteDialog, { cwd: capturedCwd, remote, branchCount });
  };

  const pickTag = (title: string, testID: string, onPick: (tag: TagEntry) => void) =>
    openRpcQuickPick(dialogs, {
      contract: tagListRpc,
      input: { cwd },
      mapOptions: (data) =>
        data.tags.map((tag): QuickPickOption<TagEntry> => ({
          key: `tag:${tag.name}`,
          label: tag.name,
          description: tag.message ?? (tag.annotated ? t("tag.annotated") : t("tag.lightweight")),
          searchText: tag.tagger,
          icon: codicon.tag,
          iconColor: tag.annotated ? th.c.accent : undefined,
          value: tag,
          testID: `${testID}-${tag.name}`,
        })),
      title,
      icon: codicon.tag,
      filterLabel: t("toolbar.picker.filterTags"),
      empty: t("tag.empty"),
      onPick,
      testID,
    });

  const pickWorktreeToRemove = () =>
    openRpcQuickPick(dialogs, {
      contract: worktreeListRpc,
      input: { cwd },
      mapOptions: (data) =>
        data.worktrees
          .filter((worktree) => !worktree.main)
          .map((worktree): QuickPickOption<WorktreeEntry> => {
            const what = worktree.bare
              ? t("worktree.bare")
              : (worktree.branch ?? (worktree.head ? t("worktree.detached", { hash: shortHash(worktree.head) }) : ""));
            const removeReason = worktree.current ? t("worktree.current") : worktree.locked ? t("worktree.locked") : null;
            return {
              key: `wt:${worktree.path}`,
              label: baseName(worktree.path),
              description: what !== "" ? `${what} · ${worktree.path}` : worktree.path,
              searchText: `${worktree.path} ${worktree.branch ?? ""}`,
              icon: worktree.current ? codicon.check : "FolderGit2",
              iconColor: worktree.current ? th.c.accent : undefined,
              disabled: removeReason !== null,
              reason: removeReason,
              value: worktree,
              testID: `ag-pick-remove-worktree-${baseName(worktree.path)}`,
            };
          }),
      title: t("toolbar.picker.removeWorktreeTitle"),
      icon: "FolderGit2",
      filterLabel: t("toolbar.picker.filterWorktrees"),
      empty: t("toolbar.picker.removeWorktreeEmpty"),
      onPick: (worktree: WorktreeEntry) => {
        const discovered = repositoryAt(repositories, worktree.path);
        dialogs.open<RemoveWorktreeDialogProps>(RemoveWorktreeDialog, {
          cwd,
          path: worktree.path,
          dirty: discovered !== undefined && (discovered.changed || discovered.staged),
        });
      },
      testID: "ag-pick-remove-worktree",
    });

  const pullModeWord = (mode: PullMode) => (mode === "merge" ? t("toolbar.mode.merge") : mode === "rebase" ? t("toolbar.mode.rebase") : t("toolbar.mode.ffOnly"));
  const syncModeWord = (mode: SyncMode) => (mode === "merge" ? t("toolbar.mode.merge") : t("toolbar.mode.rebase"));

  const pullModeItems = (): MenuItem[] =>
    PULL_MODES.map((mode) => ({
      id: `pull-${mode}`,
      label: t("toolbar.pullWith", { mode: pullModeWord(mode) }),
      checked: mode === sync.pullMode,
      disabled: blocked(true),
      reason: why(true),
      onPress: () => void sync.pull(mode),
      testID: `ag-toolbar-pull-${mode}`,
    }));

  const syncModeItems = (): MenuItem[] =>
    SYNC_MODES.map((mode) => ({
      id: `sync-${mode}`,
      label: t("toolbar.syncWith", { mode: syncModeWord(mode) }),
      checked: mode === sync.syncMode,
      disabled: blocked(true),
      reason: why(true),
      onPress: () => void sync.sync(mode),
      testID: `ag-toolbar-sync-${mode}`,
    }));

  const forceItem = (): MenuItem => ({
    id: "force-push",
    label: t("toolbar.forcePush.label"),
    icon: "TriangleAlert",
    danger: true,
    disabled: blocked(true) || sync.noUpstream || upstream === null || !sync.forceGate.allowed,
    reason: why(true) ?? (sync.noUpstream || upstream === null ? t("toolbar.forcePush.noUpstream") : sync.forceGate.reason),
    onPress: () => void sync.forcePush(),
    testID: "ag-toolbar-force-push",
  });

  const mergeRebaseDisabled = sync.disabled || head === null || operationActive;
  const mergeRebaseReason = sync.reason ?? noCommitsReason ?? operationReason;
  const stashNothingReason = unstagedFiles.length === 0 && stagedFiles.length === 0 ? t("stash.saveDialog.nothing") : null;
  const noStagedReason = stagedFiles.length === 0 ? t("toolbar.menu.noStagedChanges") : null;
  const stashEmptyReason = stashesKnownEmpty ? t("stash.empty") : null;
  const stashApplyDisabled = stashBusy.disabled || hasConflicts || stashesKnownEmpty;
  const stashApplyReason = stashBusy.reason ?? conflictReason ?? stashEmptyReason;

  // Categorized VS Code-style "⋯" menu: top direct Pull / Push / Checkout to… / Fetch, then grouped submenus.
  const moreItems = (): MenuItem[] => [
    {
      id: "pull",
      label: t("toolbar.pull"),
      icon: codicon.repoPull,
      disabled: blocked(true),
      reason: why(true),
      onPress: () => void sync.pull(),
      testID: "ag-toolbar-pull",
    },
    sync.noUpstream
      ? {
          id: "push",
          label: t("toolbar.publish"),
          icon: codicon.cloudUpload,
          disabled: blocked(true),
          reason: why(true),
          onPress: () => void sync.publish(),
          testID: "ag-toolbar-push",
        }
      : {
          id: "push",
          label: t("toolbar.push"),
          icon: codicon.repoPush,
          shortcut: chordFor("push"),
          disabled: blocked(true),
          reason: why(true),
          onPress: () => void sync.push(),
          testID: "ag-toolbar-push",
        },
    {
      id: "checkout",
      label: t("toolbar.checkoutTo"),
      icon: codicon.gitBranch,
      shortcut: chordFor("switch-branch"),
      onPress: () => void dispatch({ type: "switch-branch" }),
      testID: "ag-toolbar-checkout",
    },
    {
      id: "fetch",
      label: t("toolbar.fetch"),
      icon: codicon.gitFetch,
      disabled: sync.disabled,
      reason: sync.reason,
      onPress: () => void sync.fetch(),
      testID: "ag-toolbar-fetch",
    },
    separator("groups-sep"),
    {
      id: "group-commit",
      label: t("toolbar.menu.commit"),
      icon: codicon.gitCommit,
      testID: "ag-toolbar-menu-commit",
      submenu: [
        {
          id: "commit-action",
          label: t("commit.commit"),
          icon: codicon.check,
          shortcut: chordFor("commit"),
          onPress: () => void dispatch({ type: "commit" }),
          testID: "ag-toolbar-commit",
        },
        ...(ai.enabled
          ? [
              {
                id: "commit-ai",
                label: t("toolbar.menu.generateCommit"),
                icon: "Sparkles" as const,
                shortcut: chordFor("generate-commit-message"),
                onPress: () => void dispatch({ type: "generate-commit-message" }),
                testID: "ag-toolbar-generate-commit",
              },
            ]
          : []),
      ],
    },
    {
      id: "group-changes",
      label: t("toolbar.menu.changes"),
      icon: codicon.file,
      testID: "ag-toolbar-menu-changes",
      submenu: [
        {
          id: "changes-mode",
          label: changesMode === "tree" ? t("changes.viewAsList") : t("changes.viewAsTree"),
          icon: changesMode === "tree" ? "List" : "ListTree",
          onPress: () => setChangesMode(changesMode === "tree" ? "list" : "tree"),
          testID: "ag-toolbar-changes-mode",
        },
        separator("changes-view-sep"),
        {
          id: "stage-all",
          label: t("changes.stageAll"),
          icon: codicon.add,
          disabled: changeActions.disabled || unstagedFiles.length === 0,
          reason: changeActions.reason,
          onPress: () => changeActions.stage(unstagedFiles),
          testID: "ag-toolbar-stage-all",
        },
        {
          id: "unstage-all",
          label: t("changes.unstageAll"),
          icon: codicon.remove,
          disabled: changeActions.disabled || stagedFiles.length === 0,
          reason: changeActions.reason,
          onPress: () => changeActions.unstage(stagedFiles),
          testID: "ag-toolbar-unstage-all",
        },
        separator("changes-discard-sep"),
        {
          id: "discard-all",
          label: t("changes.discardAll"),
          icon: codicon.discard,
          danger: true,
          disabled: changeActions.disabled || unstagedFiles.length === 0,
          reason: changeActions.reason,
          onPress: () => changeActions.discard(unstagedFiles),
          testID: "ag-toolbar-discard-all",
        },
      ],
    },
    {
      id: "group-sync",
      label: t("toolbar.menu.pullPush"),
      icon: codicon.sync,
      testID: "ag-toolbar-menu-sync",
      submenu: [
        ...syncModeItems(),
        separator("sync-pull-modes-sep"),
        ...pullModeItems(),
        separator("sync-fetch-all-sep"),
        {
          id: "fetch-all",
          label: t("toolbar.fetchAllPrune"),
          icon: codicon.gitFetch,
          disabled: sync.disabled,
          reason: sync.reason,
          onPress: () => void sync.fetch({ all: true, prune: true }),
          testID: "ag-toolbar-fetch-all",
        },
        separator("sync-force-sep"),
        forceItem(),
      ],
    },
    {
      id: "group-branch",
      label: t("toolbar.menu.branch"),
      icon: codicon.gitBranch,
      testID: "ag-toolbar-menu-branch",
      submenu: [
        {
          id: "merge-branch",
          label: t("toolbar.menu.mergeBranch"),
          icon: "GitMerge",
          disabled: mergeRebaseDisabled,
          reason: mergeRebaseReason,
          onPress: () =>
            pickBranchRef(t("toolbar.picker.mergeTitle"), "GitMerge", "ag-pick-merge", (picked) =>
              dialogs.open<MergeDialogProps>(MergeDialog, { cwd, revision: picked.ref, label: picked.label, current: branchName }),
            ),
          testID: "ag-toolbar-merge-branch",
        },
        {
          id: "rebase-branch",
          label: t("toolbar.menu.rebaseBranch"),
          icon: codicon.gitBranch,
          disabled: mergeRebaseDisabled,
          reason: mergeRebaseReason,
          onPress: () =>
            pickBranchRef(t("toolbar.picker.rebaseTitle"), codicon.gitBranch, "ag-pick-rebase", (picked) =>
              dialogs.open<RebaseDialogProps>(RebaseDialog, { cwd, onto: picked.ref, label: picked.label, current: branchName }),
            ),
          testID: "ag-toolbar-rebase-branch",
        },
        separator("branch-create-sep"),
        {
          id: "create-branch",
          label: t("toolbar.createBranch"),
          icon: codicon.add,
          shortcut: chordFor("create-branch"),
          disabled: sync.disabled,
          reason: sync.reason,
          onPress: () => void dispatch({ type: "create-branch" }),
          testID: "ag-toolbar-create-branch",
        },
        {
          id: "create-branch-from",
          label: t("toolbar.menu.createBranchFrom"),
          icon: codicon.add,
          disabled: sync.disabled || head === null,
          reason: sync.reason ?? noCommitsReason,
          onPress: () =>
            dialogs.open<StartPointPickerProps>(StartPointPickerDialog, {
              cwd,
              onPick: (startPoint) => dialogs.open<CreateBranchDialogProps>(CreateBranchDialog, { cwd, startPoint }),
            }),
          testID: "ag-toolbar-create-branch-from",
        },
        {
          id: "switch-branch",
          label: t("toolbar.menu.switchBranch"),
          icon: codicon.gitBranch,
          shortcut: chordFor("switch-branch"),
          disabled: sync.disabled,
          reason: sync.reason,
          onPress: () => void dispatch({ type: "switch-branch" }),
          testID: "ag-toolbar-switch-branch",
        },
        {
          id: "compare-base",
          label: baseTarget ? t("toolbar.menu.compareWithBaseNamed", { base: baseTarget }) : t("toolbar.menu.compareWithBase"),
          icon: "FileDiff",
          disabled: !baseTarget || head === null,
          reason: !baseTarget || head === null ? t("toolbar.menu.noBaseBranch") : null,
          onPress: () => {
            if (baseTarget) setDetail({ kind: "compare", from: baseTarget, to: "HEAD", mode: "merge-base" });
          },
          testID: "ag-toolbar-compare-base",
        },
        separator("branch-manage-sep"),
        {
          id: "rename-branch",
          label: t("toolbar.menu.renameBranch"),
          disabled: sync.disabled,
          reason: sync.reason,
          onPress: () =>
            openRpcQuickPick(dialogs, {
              contract: branchListRpc,
              input: { cwd },
              mapOptions: (data) =>
                [...data.local]
                  .sort((a, b) => Number(b.current) - Number(a.current))
                  .map((branch): QuickPickOption<string> => ({
                    key: `l:${branch.name}`,
                    label: branch.name,
                    description: branch.current ? t("branch.current") : branch.subject,
                    icon: branch.current ? codicon.check : codicon.gitBranch,
                    iconColor: branch.current ? th.c.accent : undefined,
                    disabled: branch.protected,
                    reason: branch.protected ? t("branch.protected") : null,
                    value: branch.name,
                    testID: `ag-pick-rename-branch-${branch.name}`,
                  })),
              title: t("toolbar.picker.renameBranchTitle"),
              icon: codicon.gitBranch,
              filterLabel: t("branch.switcher.filter"),
              empty: t("branch.empty"),
              onPick: (name: string) => dialogs.open<RenameBranchDialogProps>(RenameBranchDialog, { cwd, name }),
              testID: "ag-pick-rename-branch",
            }),
          testID: "ag-toolbar-rename-branch",
        },
        {
          id: "delete-branch",
          label: t("toolbar.menu.deleteBranch"),
          icon: "Trash2",
          danger: true,
          disabled: sync.disabled,
          reason: sync.reason,
          onPress: () =>
            openRpcQuickPick(dialogs, {
              contract: branchListRpc,
              input: { cwd },
              mapOptions: (data) =>
                data.local
                  .filter((branch) => !branch.current && branch.name !== branchName)
                  .map((branch): QuickPickOption<string> => {
                    const deleteReason =
                      branch.worktree !== null
                        ? t("branch.otherWorktree", { path: branch.worktree })
                        : branch.protected
                          ? t("branch.protected")
                          : null;
                    return {
                      key: `l:${branch.name}`,
                      label: branch.name,
                      description: branch.subject,
                      icon: codicon.gitBranch,
                      disabled: deleteReason !== null,
                      reason: deleteReason,
                      value: branch.name,
                      testID: `ag-pick-delete-branch-${branch.name}`,
                    };
                  }),
              title: t("toolbar.picker.deleteBranchTitle"),
              icon: "Trash2",
              filterLabel: t("branch.switcher.filter"),
              empty: t("toolbar.picker.deleteBranchEmpty"),
              onPick: (name: string) => dialogs.open<DeleteBranchDialogProps>(DeleteBranchDialog, { cwd, name }),
              testID: "ag-pick-delete-branch",
            }),
          testID: "ag-toolbar-delete-branch",
        },
        {
          id: "delete-remote-branch",
          label: t("toolbar.menu.deleteRemoteBranch"),
          icon: "Trash2",
          danger: true,
          disabled: sync.disabled || !remoteDeleteGate.allowed || noRemotes,
          reason: sync.reason ?? (!remoteDeleteGate.allowed ? remoteDeleteGate.reason : noRemotes ? t("remote.empty") : null),
          onPress: () =>
            openRpcQuickPick(dialogs, {
              contract: branchListRpc,
              input: { cwd },
              mapOptions: (data) =>
                data.remote.map((branch): QuickPickOption<RemoteBranchEntry> => {
                  const branchGate = gate("allowRemoteDelete", branch.branch);
                  return {
                    key: `r:${branch.name}`,
                    label: branch.name,
                    description: branch.subject,
                    icon: codicon.cloud,
                    disabled: !branchGate.allowed,
                    reason: branchGate.reason,
                    value: branch,
                    testID: `ag-pick-delete-remote-branch-${branch.name}`,
                  };
                }),
              title: t("toolbar.picker.deleteRemoteBranchTitle"),
              icon: "Trash2",
              filterLabel: t("toolbar.picker.deleteRemoteBranchFilter"),
              empty: t("toolbar.picker.deleteRemoteBranchEmpty"),
              onPick: (branch: RemoteBranchEntry) =>
                dialogs.open<DeleteRemoteBranchDialogProps>(DeleteRemoteBranchDialog, {
                  cwd,
                  remote: branch.remote,
                  branch: branch.branch,
                }),
              testID: "ag-pick-delete-remote-branch",
            }),
          testID: "ag-toolbar-delete-remote-branch",
        },
        separator("branch-publish-sep"),
        {
          id: "publish-branch",
          label: t("toolbar.menu.publishBranch"),
          icon: codicon.cloudUpload,
          disabled: blocked(true) || branchName === null,
          reason: why(true) ?? (branchName === null ? t("toolbar.detachedReason") : null),
          onPress: () => void sync.publish(),
          testID: "ag-toolbar-publish-branch",
        },
        {
          id: "set-upstream",
          label: t("branch.setUpstream"),
          icon: codicon.cloud,
          disabled: blocked(true) || branchName === null,
          reason: why(true) ?? (branchName === null ? t("toolbar.detachedReason") : null),
          onPress: () => {
            if (branchName !== null) {
              dialogs.open<SetUpstreamDialogProps>(SetUpstreamDialog, { cwd, name: branchName, upstream });
            }
          },
          testID: "ag-toolbar-set-upstream",
        },
      ],
    },
    {
      id: "group-remote",
      label: t("toolbar.menu.remote"),
      icon: "Cloud",
      testID: "ag-toolbar-menu-remote",
      submenu: [
        {
          id: "add-remote",
          label: t("remote.add"),
          icon: codicon.add,
          disabled: sync.disabled,
          reason: sync.reason,
          onPress: () => dialogs.open<AddRemoteDialogProps>(AddRemoteDialog, { cwd }),
          testID: "ag-toolbar-add-remote",
        },
        {
          id: "rename-remote",
          label: t("remote.rename"),
          disabled: sync.disabled || noRemotes,
          reason: sync.reason ?? (noRemotes ? t("remote.empty") : null),
          onPress: () =>
            pickRemote(t("toolbar.picker.renameRemoteTitle"), "ag-pick-rename-remote", (remote) =>
              dialogs.open<RenameRemoteDialogProps>(RenameRemoteDialog, { cwd, name: remote.name }),
            ),
          testID: "ag-toolbar-rename-remote",
        },
        {
          id: "edit-remote-url",
          label: t("remote.editUrl"),
          disabled: sync.disabled || noRemotes,
          reason: sync.reason ?? (noRemotes ? t("remote.empty") : null),
          onPress: () =>
            pickRemote(t("toolbar.picker.editRemoteUrlTitle"), "ag-pick-edit-remote-url", (remote) =>
              dialogs.open<EditRemoteUrlDialogProps>(EditRemoteUrlDialog, { cwd, remote }),
            ),
          testID: "ag-toolbar-edit-remote-url",
        },
        {
          id: "remove-remote",
          label: t("remote.remove"),
          icon: "Trash2",
          danger: true,
          disabled: sync.disabled || noRemotes,
          reason: sync.reason ?? (noRemotes ? t("remote.empty") : null),
          onPress: () => pickRemote(t("toolbar.picker.removeRemoteTitle"), "ag-pick-remove-remote", (remote) => void openRemoveRemote(remote)),
          testID: "ag-toolbar-remove-remote",
        },
        separator("remote-fetch-sep"),
        {
          id: "remote-fetch-all",
          label: t("toolbar.fetchAllPrune"),
          icon: codicon.gitFetch,
          disabled: sync.disabled,
          reason: sync.reason,
          onPress: () => void sync.fetch({ all: true, prune: true }),
          testID: "ag-toolbar-remote-fetch-all",
        },
      ],
    },
    {
      id: "group-stash",
      label: t("toolbar.menu.stash"),
      icon: "Archive",
      testID: "ag-toolbar-menu-stash",
      submenu: [
        {
          id: "stash",
          label: t("toolbar.stash"),
          icon: "Archive",
          shortcut: chordFor("stash"),
          disabled: stashBusy.disabled,
          reason: stashBusy.reason,
          onPress: () => void dispatch({ type: "stash" }),
          testID: "ag-toolbar-stash",
        },
        {
          id: "stash-untracked",
          label: t("toolbar.menu.stashIncludeUntracked"),
          icon: "Archive",
          disabled: stashBusy.disabled || head === null || hasConflicts || stashNothingReason !== null,
          reason: stashBusy.reason ?? noCommitsReason ?? conflictReason ?? stashNothingReason,
          onPress: () => void runStashSave(true, false),
          testID: "ag-toolbar-stash-untracked",
        },
        {
          id: "stash-staged",
          label: t("toolbar.menu.stashStaged"),
          icon: "Archive",
          disabled: stashBusy.disabled || head === null || hasConflicts || noStagedReason !== null,
          reason: stashBusy.reason ?? noCommitsReason ?? conflictReason ?? noStagedReason,
          onPress: () => void runStashSave(false, true),
          testID: "ag-toolbar-stash-staged",
        },
        separator("stash-apply-sep"),
        {
          id: "stash-apply-latest",
          label: t("toolbar.menu.stashApplyLatest"),
          icon: "ArchiveRestore",
          disabled: stashApplyDisabled,
          reason: stashApplyReason,
          onPress: () => void runLatestStash("apply"),
          testID: "ag-toolbar-stash-apply-latest",
        },
        {
          id: "stash-apply",
          label: t("toolbar.menu.stashApply"),
          icon: "ArchiveRestore",
          disabled: stashApplyDisabled,
          reason: stashApplyReason,
          onPress: () => pickStash(t("toolbar.picker.applyStashTitle"), "ag-pick-apply-stash", (stash) => void applyStash(stash)),
          testID: "ag-toolbar-stash-apply",
        },
        separator("stash-pop-sep"),
        {
          id: "stash-pop-latest",
          label: t("toolbar.menu.stashPopLatest"),
          icon: "ArrowUpFromLine",
          disabled: stashApplyDisabled,
          reason: stashApplyReason,
          onPress: () => void runLatestStash("pop"),
          testID: "ag-toolbar-stash-pop-latest",
        },
        {
          id: "stash-pop",
          label: t("toolbar.menu.stashPop"),
          icon: "ArrowUpFromLine",
          disabled: stashApplyDisabled,
          reason: stashApplyReason,
          onPress: () => pickStash(t("toolbar.picker.popStashTitle"), "ag-pick-pop-stash", (stash) => void popStash(stash)),
          testID: "ag-toolbar-stash-pop",
        },
        separator("stash-drop-sep"),
        {
          id: "stash-drop",
          label: t("stash.drop"),
          icon: "Trash2",
          danger: true,
          disabled: stashBusy.disabled || stashesKnownEmpty,
          reason: stashBusy.reason ?? stashEmptyReason,
          onPress: () =>
            pickStash(t("toolbar.picker.dropStashTitle"), "ag-pick-drop-stash", (stash) =>
              dialogs.open<DropStashDialogProps>(DropStashDialog, {
                cwd,
                stash,
                onDropped: () => dropStashDetail(hostId, workspaceId, stash.hash),
              }),
            ),
          testID: "ag-toolbar-stash-drop",
        },
        {
          id: "stash-drop-all",
          label: t("toolbar.menu.stashDropAll"),
          icon: "Trash2",
          danger: true,
          disabled: stashBusy.disabled || !forceDeleteGate.allowed || stashesKnownEmpty || stashesTruncated,
          reason: stashBusy.reason ?? (!forceDeleteGate.allowed ? forceDeleteGate.reason : (stashTruncatedReason ?? stashEmptyReason)),
          onPress: () => void openClearStashes(),
          testID: "ag-toolbar-stash-drop-all",
        },
        separator("stash-view-sep"),
        {
          id: "stash-view",
          label: t("toolbar.menu.stashView"),
          icon: "FileDiff",
          disabled: !host.online || stashesKnownEmpty,
          reason: !host.online ? t("host.offlineAction", { host: host.label }) : stashEmptyReason,
          onPress: () =>
            pickStash(t("toolbar.picker.viewStashTitle"), "ag-pick-view-stash", (stash) =>
              setDetail({ kind: "stash", hash: stash.hash }),
            ),
          testID: "ag-toolbar-stash-view",
        },
      ],
    },
    {
      id: "group-tags",
      label: t("toolbar.menu.tags"),
      icon: codicon.tag,
      testID: "ag-toolbar-menu-tags",
      submenu: [
        {
          id: "create-tag",
          label: t("tag.create"),
          icon: codicon.add,
          disabled: sync.disabled,
          reason: sync.reason,
          onPress: () => void dispatch({ type: "create-tag" }),
          testID: "ag-toolbar-create-tag",
        },
        {
          id: "push-tag",
          label: t("tag.push"),
          icon: codicon.repoPush,
          disabled: sync.disabled || noRemotes,
          reason: sync.reason ?? (noRemotes ? t("remote.empty") : null),
          onPress: () =>
            pickTag(t("toolbar.picker.pushTagTitle"), "ag-pick-push-tag", (tag) =>
              dialogs.open<PushTagDialogProps>(PushTagDialog, { cwd, name: tag.name }),
            ),
          testID: "ag-toolbar-push-tag",
        },
        separator("tags-delete-sep"),
        {
          id: "delete-tag",
          label: t("tag.delete"),
          icon: "Trash2",
          danger: true,
          disabled: sync.disabled,
          reason: sync.reason,
          onPress: () =>
            pickTag(t("toolbar.picker.deleteTagTitle"), "ag-pick-delete-tag", (tag) =>
              dialogs.open<DeleteTagDialogProps>(DeleteTagDialog, { cwd, name: tag.name }),
            ),
          testID: "ag-toolbar-delete-tag",
        },
        {
          id: "delete-remote-tag",
          label: t("tag.deleteRemote"),
          icon: "Trash2",
          danger: true,
          disabled: sync.disabled || !remoteDeleteGate.allowed || noRemotes,
          reason: sync.reason ?? (!remoteDeleteGate.allowed ? remoteDeleteGate.reason : noRemotes ? t("remote.empty") : null),
          onPress: () =>
            pickTag(t("toolbar.picker.deleteRemoteTagTitle"), "ag-pick-delete-remote-tag", (tag) =>
              dialogs.open<DeleteRemoteTagDialogProps>(DeleteRemoteTagDialog, { cwd, name: tag.name }),
            ),
          testID: "ag-toolbar-delete-remote-tag",
        },
      ],
    },
    {
      id: "group-worktrees",
      label: t("toolbar.menu.worktrees"),
      icon: "FolderGit2",
      testID: "ag-toolbar-menu-worktrees",
      submenu: [
        {
          id: "add-worktree",
          label: t("worktree.add"),
          icon: codicon.add,
          disabled: sync.disabled,
          reason: sync.reason,
          onPress: () => dialogs.open<AddWorktreeDialogProps>(AddWorktreeDialog, { cwd }),
          testID: "ag-toolbar-add-worktree",
        },
        {
          id: "remove-worktree",
          label: t("worktree.remove"),
          icon: "Trash2",
          danger: true,
          disabled: sync.disabled,
          reason: sync.reason,
          onPress: pickWorktreeToRemove,
          testID: "ag-toolbar-remove-worktree",
        },
        {
          id: "prune-worktrees",
          label: t("toolbar.menu.pruneWorktrees"),
          icon: "Scissors",
          disabled: pruneWorktrees.disabled,
          reason: pruneWorktrees.reason,
          onPress: () => void pruneWorktrees.run({}),
          testID: "ag-toolbar-prune-worktrees",
        },
      ],
    },
    separator("panel-sep"),
    {
      id: "diff-placement",
      label: t("toolbar.openDiffInWorkspace"),
      checked: prefs.diffPlacement === "workspace",
      onPress: () => void setPref("diffPlacement", prefs.diffPlacement === "workspace" ? "panel" : "workspace"),
      testID: "ag-toolbar-diff-placement",
    },
    {
      id: "refresh",
      label: t("common.refresh"),
      icon: codicon.refresh,
      shortcut: chordFor("refresh"),
      onPress: () => void dispatch({ type: "refresh" }),
      testID: "ag-toolbar-refresh",
    },
    {
      id: "snapshots",
      label: t("graph.snapshots"),
      icon: codicon.history,
      onPress: () => dialogs.open(SnapshotsDialog, { cwd }),
      testID: "ag-toolbar-snapshots",
    },
    {
      id: "shortcuts",
      label: t("toolbar.shortcuts"),
      icon: "Keyboard",
      shortcut: chordFor("show-shortcuts"),
      onPress: () => void dispatch({ type: "show-shortcuts" }),
      testID: "ag-toolbar-shortcuts",
    },
  ];

  return {
    moreItems,
    onMenuOpen: refreshStashesOnOpen,
  };
}
