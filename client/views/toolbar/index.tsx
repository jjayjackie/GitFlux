// VS Code Source Control-style repository header toolbar (architecture §9):
//   [repo] name   [branch*] [↻ 0↓ 3↑] [⋯]
//
// Keeps the top bar calm and uncluttered across desktop and narrow Explorer sidebars:
//   - Left: active repository identity (opens a quick repository picker when multiple repositories are discovered).
//   - Right: branch switcher with VS Code's codicon and dirty marks (* changed, + staged, ! conflict/operation),
//     unified Sync / Publish action displaying live "0↓ 3↑" counts (with distinct testIDs for the button and counters),
//     and a "⋯" button opening the full VS Code-style categorized menu (direct Pull / Push / Checkout to… / Fetch,
//     plus Commit, Changes, Pull/Push, Branch, Remote, Stash, Tags and Worktrees submenus).
//
// The sync operations themselves live in ./useSync.ts, shared with the command bus (./SyncActions.tsx).

import { useEffect, useRef, useState } from "react";
import { Pressable, View } from "react-native";
import type { PressableStateCallbackType } from "react-native";
import { worktreePruneRpc } from "../../../shared/rpc/worktree.ts";
import type { Repository } from "../../../shared/schemas.ts";
import { SnapshotsDialog } from "../../dialogs/history/SnapshotsDialog.tsx";
import { AddRemoteDialog } from "../../dialogs/refs/AddRemoteDialog.tsx";
import type { AddRemoteDialogProps } from "../../dialogs/refs/AddRemoteDialog.tsx";
import { AddWorktreeDialog } from "../../dialogs/refs/AddWorktreeDialog.tsx";
import type { AddWorktreeDialogProps } from "../../dialogs/refs/AddWorktreeDialog.tsx";
import { useT } from "../../i18n/messages.ts";
import { chordFor } from "../../shortcuts.ts";
import { useAiSettings } from "../../state/aiPrefs.ts";
import type { BusyLabel } from "../../state/busy.ts";
import { usePrefs } from "../../state/prefs.ts";
import { useGitMutation } from "../../state/rpc.ts";
import { useDetail, useDispatch } from "../../state/selection.ts";
import * as codicon from "../../ui/codicons.ts";
import { useDialogs } from "../../ui/Dialog.tsx";
import { MoreButton, separator, useMenu } from "../../ui/floating/Menu.tsx";
import type { MenuItem } from "../../ui/floating/Menu.tsx";
import { Tooltip, useHint } from "../../ui/floating/Tooltip.tsx";
import { Glyph } from "../../ui/Glyph.tsx";
import { Spinner } from "../../ui/Spinner.tsx";
import { T } from "../../ui/Text.tsx";
import { useTheme } from "../../ui/theme.ts";
import { useChangeActions } from "../changes/useChangeActions.ts";
import { branchDirtySuffix, branchVisualState, formatSyncCounts } from "./branchDisplay.ts";
import type { BranchStateInput } from "./branchDisplay.ts";
import { toolbarLayout } from "./breakpoints.ts";
import { PULL_MODES, SYNC_MODES, useSync } from "./useSync.ts";
import type { PullMode, SyncMode } from "./useSync.ts";

export interface ToolbarViewProps {
  /** The selected repository, as discovery read it (branch, upstream, ahead/behind, what is under way). */
  repository: Repository;
  /** All visible discovered repositories in this workspace (enables quick switching from the header when > 1). */
  repositories?: readonly Repository[];
  /** Switches the active repository when picked from the header switcher. */
  onSelectRepository?: (root: string) => void;
}

const SYNC_BUSY: ReadonlySet<BusyLabel> = new Set(["fetching", "pulling", "pushing", "syncing"]);

export function ToolbarView({ repository, repositories, onSelectRepository }: ToolbarViewProps) {
  const th = useTheme();
  const { t, tx } = useT();
  const cwd = repository.root;
  const sync = useSync(cwd);
  const changeActions = useChangeActions(cwd);
  const { ai } = useAiSettings();
  const { prefs, setPref } = usePrefs();
  const dialogs = useDialogs();
  const dispatch = useDispatch();
  const [, setDetail] = useDetail();
  const menu = useMenu();
  const closeMenuRef = useRef(menu.close);
  closeMenuRef.current = menu.close;
  // Close any open menu when this repository's toolbar unmounts so captured actions never outlive the active repo.
  useEffect(() => () => closeMenuRef.current(), []);
  const [width, setWidth] = useState(0);
  const layout = toolbarLayout(width);
  const pruneWorktrees = useGitMutation(worktreePruneRpc, { cwd, label: "working", successMessage: t("worktree.pruned") });
  const status = sync.status;

  const branchName = status ? status.branch : repository.branch;
  const head = status ? status.head : repository.head;
  const baseBranch = branchName ?? (head ? t("toolbar.detached", { hash: head.slice(0, 7) }) : t("toolbar.noCommits"));
  const ahead = status?.ahead ?? repository.ahead;
  const behind = status?.behind ?? repository.behind;
  const detached = status ? status.detached : repository.branch === null && repository.head !== null;
  const upstream = status ? status.upstream : repository.upstream;
  const baseTarget = status?.base ?? upstream ?? null;

  const branchState: BranchStateInput = status
    ? {
        branch: status.branch,
        changed: status.changes.length > 0,
        staged: status.staged.length > 0,
        merging: status.operation?.kind === "merge",
        conflicted: status.conflicts.length > 0,
        operation: status.operation?.kind ?? null,
      }
    : repository;

  const visualState = branchVisualState(branchState);
  const dirtySuffix = branchName !== null || head !== null ? branchDirtySuffix(branchState) : "";
  const branchGlyph =
    visualState === "detached"
      ? codicon.gitCommit
      : visualState === "conflict"
        ? codicon.gitBranchConflicts
        : visualState === "staged"
          ? codicon.gitBranchStagedChanges
          : visualState === "changed"
            ? codicon.gitBranchChanges
            : codicon.gitBranch;
  const branchIconColor =
    visualState === "conflict"
      ? th.c.statusDanger
      : visualState === "staged"
        ? th.c.statusSuccess
        : visualState === "changed"
          ? th.c.statusWarning
          : th.c.foregroundMuted;

  const branchMarks = [
    branchState.changed ? t("nav.repo.changed") : null,
    branchState.staged ? t("nav.repo.staged") : null,
    branchState.conflicted ? t("nav.repo.conflicted") : null,
    branchState.operation !== null ? tx(`nav.repo.operation.${branchState.operation}`) : null,
  ].filter((mark): mark is string => mark !== null);
  const branchTooltip = branchMarks.length > 0 ? `${baseBranch} · ${branchMarks.join(" · ")} — ${t("toolbar.switchBranchHint")}` : t("toolbar.switchBranchHint");
  const branchAccessibleName = branchMarks.length > 0 ? `${baseBranch}, ${branchMarks.join(", ")}` : baseBranch;
  const branchHint = useHint(branchTooltip);

  // What cannot be done here, and why: the repository is busy or offline, or HEAD is on no branch.
  const branchReason = detached ? t("toolbar.detachedReason") : null;
  const blocked = (needsBranch: boolean) => sync.disabled || (needsBranch && detached);
  const why = (needsBranch: boolean) => (sync.disabled ? sync.reason : needsBranch && detached ? branchReason : null);
  const running = sync.running;
  const syncRunning = running !== null && SYNC_BUSY.has(running);

  const pullModeWord = (mode: PullMode) => (mode === "merge" ? t("toolbar.mode.merge") : mode === "rebase" ? t("toolbar.mode.rebase") : t("toolbar.mode.ffOnly"));
  const syncModeWord = (mode: SyncMode) => (mode === "merge" ? t("toolbar.mode.merge") : t("toolbar.mode.rebase"));

  const syncCounts = formatSyncCounts(behind, ahead);
  const syncDisabled = blocked(true);
  const syncReason = why(true);
  const syncButtonLabel = sync.noUpstream ? t("toolbar.publish") : syncCounts ? `${t("toolbar.sync")} (${syncCounts})` : t("toolbar.sync");
  const syncTooltip =
    syncDisabled && syncReason
      ? syncReason
      : sync.noUpstream
        ? t("toolbar.publishHint")
        : syncCounts
          ? t("toolbar.syncCountsHint", { behind, ahead, mode: syncModeWord(sync.syncMode) })
          : t("toolbar.syncModeHint", { mode: syncModeWord(sync.syncMode) });

  const canSwitchRepo = repositories !== undefined && repositories.length > 1 && onSelectRepository !== undefined;
  const repoHint = useHint(canSwitchRepo ? t("toolbar.switchRepository") : undefined);
  const repoItems = (): MenuItem[] =>
    (repositories ?? []).map((entry) => ({
      id: `repo-${entry.root}`,
      label: entry.name,
      icon: entry.kind === "submodule" ? "Package" : entry.kind === "worktree" ? "FolderGit2" : entry.root === repository.root ? codicon.repoSelected : codicon.repo,
      checked: entry.root === repository.root,
      disabled: !entry.initialized,
      reason: !entry.initialized ? t("nav.repo.uninitialized") : null,
      onPress: () => onSelectRepository?.(entry.root),
      testID: `ag-toolbar-repo-${entry.name}`,
    }));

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

  const unstagedFiles = status?.changes ?? [];
  const stagedFiles = status?.staged ?? [];
  const showNav = () => void dispatch({ type: "show-tab", tab: "branches" });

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
    separator("groups"),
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
        separator("discard"),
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
        separator("pull-modes"),
        ...pullModeItems(),
        separator("s-fetch-all"),
        {
          id: "fetch-all",
          label: t("toolbar.fetchAllPrune"),
          icon: codicon.gitFetch,
          disabled: sync.disabled,
          reason: sync.reason,
          onPress: () => void sync.fetch({ all: true, prune: true }),
          testID: "ag-toolbar-fetch-all",
        },
        separator("force"),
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
          id: "create-branch",
          label: t("toolbar.createBranch"),
          icon: codicon.add,
          shortcut: chordFor("create-branch"),
          onPress: () => void dispatch({ type: "create-branch" }),
          testID: "ag-toolbar-create-branch",
        },
        {
          id: "switch-branch",
          label: t("toolbar.menu.switchBranch"),
          icon: codicon.gitBranch,
          shortcut: chordFor("switch-branch"),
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
        separator("branch-nav"),
        { id: "show-branches", label: t("toolbar.menu.showInNav"), icon: "PanelLeft", onPress: showNav },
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
          onPress: () => dialogs.open<AddRemoteDialogProps>(AddRemoteDialog, { cwd }),
          testID: "ag-toolbar-add-remote",
        },
        {
          id: "remote-fetch-all",
          label: t("toolbar.fetchAllPrune"),
          icon: codicon.gitFetch,
          disabled: sync.disabled,
          reason: sync.reason,
          onPress: () => void sync.fetch({ all: true, prune: true }),
        },
        separator("remote-nav"),
        { id: "show-remotes", label: t("toolbar.menu.showInNav"), icon: "PanelLeft", onPress: showNav },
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
          onPress: () => void dispatch({ type: "stash" }),
          testID: "ag-toolbar-stash",
        },
        separator("stash-nav"),
        { id: "show-stashes", label: t("toolbar.menu.showInNav"), icon: "PanelLeft", onPress: showNav },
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
          onPress: () => void dispatch({ type: "create-tag" }),
          testID: "ag-toolbar-create-tag",
        },
        separator("tags-nav"),
        { id: "show-tags", label: t("toolbar.menu.showInNav"), icon: "PanelLeft", onPress: showNav },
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
          onPress: () => dialogs.open<AddWorktreeDialogProps>(AddWorktreeDialog, { cwd }),
          testID: "ag-toolbar-add-worktree",
        },
        {
          id: "prune-worktrees",
          label: t("toolbar.menu.pruneWorktrees"),
          icon: codicon.discard,
          disabled: pruneWorktrees.disabled,
          reason: pruneWorktrees.reason,
          onPress: () => void pruneWorktrees.run({}),
          testID: "ag-toolbar-prune-worktrees",
        },
        separator("worktrees-nav"),
        { id: "show-worktrees", label: t("toolbar.menu.showInNav"), icon: "PanelLeft", onPress: showNav },
      ],
    },
    separator("panel"),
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

  const repoIcon = repository.kind === "submodule" ? "Package" : repository.kind === "worktree" ? "FolderGit2" : codicon.repo;
  const repoIdentity = (
    <View style={{ flexDirection: "row", alignItems: "center", gap: 6, minWidth: 0, flexShrink: 1 }}>
      <View style={{ flexShrink: 0 }}>
        <Glyph icon={repoIcon} size={th.icon - 1} color={th.c.foregroundMuted} />
      </View>
      <T lines={1} weight="600" style={{ flexShrink: 1, minWidth: 24 }} testID="ag-toolbar-repository">
        {repository.name}
      </T>
      {canSwitchRepo && (
        <View style={{ flexShrink: 0 }}>
          <Glyph icon={codicon.chevronDown} size={th.icon - 5} color={th.c.foregroundMuted} />
        </View>
      )}
    </View>
  );

  return (
    <View
      testID="ag-toolbar"
      onLayout={(event) => setWidth(event.nativeEvent.layout.width)}
      style={{
        flexDirection: layout.stacked ? "column" : "row",
        alignItems: layout.stacked ? "stretch" : "center",
        gap: layout.stacked ? 2 : 6,
        minHeight: th.row + 6,
        paddingLeft: 8,
        paddingRight: 4,
        paddingVertical: 2,
        borderRadius: th.radius.sm,
        backgroundColor: th.c.surface1,
        borderWidth: 1,
        borderColor: th.c.border,
        minWidth: 0,
      }}
    >
      <View style={{ flex: layout.stacked ? undefined : 1, minWidth: 0, flexDirection: "row", alignItems: "center", minHeight: th.row }}>
        {canSwitchRepo ? (
          <Pressable
            {...repoHint}
            accessibilityRole="button"
            accessibilityLabel={t("toolbar.switchRepository")}
            onPress={() => menu.open(repoHint.ref.current, repoItems)}
            testID="ag-toolbar-repository-button"
            style={({ pressed, hovered }: PressableStateCallbackType & { hovered?: boolean }) => ({
              flexDirection: "row",
              alignItems: "center",
              minHeight: th.row,
              paddingHorizontal: 4,
              marginLeft: -4,
              borderRadius: th.radius.sm,
              flexShrink: 1,
              minWidth: 0,
              backgroundColor: pressed ? th.c.surface2 : hovered ? th.hover : undefined,
            })}
          >
            {repoIdentity}
          </Pressable>
        ) : (
          repoIdentity
        )}
      </View>

      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          justifyContent: layout.stacked ? "flex-end" : "flex-start",
          gap: 2,
          minHeight: th.row,
          flexShrink: 1,
          minWidth: 0,
        }}
      >
        {running !== null && !syncRunning && (
          <View style={{ paddingRight: 4, flexShrink: 0 }}>
            <Spinner label={layout.busyLabel ? tx(`toolbar.busy.${running}`) : undefined} testID="ag-toolbar-busy" />
          </View>
        )}

        <Pressable
          {...branchHint}
          accessibilityRole="button"
          accessibilityLabel={t("toolbar.switchBranchLabel", { branch: branchAccessibleName })}
          onPress={() => void dispatch({ type: "switch-branch" })}
          testID="ag-toolbar-branch-button"
          style={({ pressed, hovered }: PressableStateCallbackType & { hovered?: boolean }) => ({
            flexDirection: "row",
            alignItems: "center",
            gap: 4,
            height: th.row,
            paddingHorizontal: 6,
            borderRadius: th.radius.sm,
            flexShrink: 1,
            minWidth: 0,
            maxWidth: layout.branchMaxWidth ?? undefined,
            backgroundColor: pressed ? th.c.surface2 : hovered ? th.hover : undefined,
          })}
        >
          <View style={{ flexShrink: 0 }}>
            <Glyph icon={branchGlyph} size={th.icon - 2} color={branchIconColor} />
          </View>
          <View style={{ flexDirection: "row", alignItems: "center", flexShrink: 1, minWidth: 0 }}>
            <T lines={1} size={th.small + 1} weight="500" style={{ flexShrink: 1, minWidth: 0 }} testID="ag-toolbar-branch">
              {baseBranch}
            </T>
            {dirtySuffix !== "" && (
              <T lines={1} size={th.small + 1} weight="600" color={branchIconColor} style={{ flexShrink: 0 }} testID="ag-toolbar-branch-marks">
                {dirtySuffix}
              </T>
            )}
          </View>
        </Pressable>

        {status?.upstreamGone && (
          <Tooltip text={t("toolbar.upstreamGone", { upstream: status.upstream ?? "" })} testID="ag-toolbar-upstream-gone" style={{ flexShrink: 0 }}>
            <View accessible accessibilityLabel={t("toolbar.upstreamGone", { upstream: status.upstream ?? "" })} style={{ paddingHorizontal: 2 }}>
              <Glyph icon="TriangleAlert" size={th.icon - 3} color={th.c.statusWarning} />
            </View>
          </Tooltip>
        )}

        <Tooltip text={syncTooltip} style={{ flexShrink: 0 }}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={syncButtonLabel}
            accessibilityHint={syncDisabled && syncReason ? syncReason : undefined}
            accessibilityState={{ disabled: syncDisabled, busy: syncRunning }}
            aria-disabled={syncDisabled}
            aria-busy={syncRunning}
            disabled={syncDisabled}
            onPress={() => void (sync.noUpstream ? sync.publish() : sync.sync())}
            testID="ag-toolbar-sync"
            style={({ pressed, hovered }: PressableStateCallbackType & { hovered?: boolean }) => ({
              flexDirection: "row",
              alignItems: "center",
              gap: 4,
              height: th.row,
              paddingHorizontal: syncCounts !== null || (syncRunning && layout.busyLabel) ? 6 : 4,
              borderRadius: th.radius.sm,
              opacity: syncDisabled && !syncRunning ? 0.45 : pressed ? 0.72 : 1,
              backgroundColor: !syncDisabled && hovered ? th.hover : syncCounts !== null ? th.c.surface2 : undefined,
            })}
          >
            {syncRunning ? (
              <Spinner label={layout.busyLabel && running !== null ? tx(`toolbar.busy.${running}`) : undefined} />
            ) : (
              <>
                <View style={{ flexShrink: 0 }}>
                  <Glyph
                    icon={sync.noUpstream ? codicon.cloudUpload : codicon.sync}
                    size={th.icon - 2}
                    color={syncCounts !== null || sync.noUpstream ? th.c.foreground : th.c.foregroundMuted}
                  />
                </View>
                {syncCounts !== null && (
                  <T size={th.small} weight="500" lines={1} style={{ fontVariant: ["tabular-nums"] }} testID="ag-toolbar-sync-counts">
                    {syncCounts}
                  </T>
                )}
              </>
            )}
          </Pressable>
        </Tooltip>

        <View style={{ flexShrink: 0 }}>
          <MoreButton items={moreItems} label={t("toolbar.more")} testID="ag-toolbar-more" />
        </View>
      </View>
    </View>
  );
}
