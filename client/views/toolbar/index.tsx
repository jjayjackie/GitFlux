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
import type { Repository } from "../../../shared/schemas.ts";
import { useT } from "../../i18n/messages.ts";
import type { BusyLabel } from "../../state/busy.ts";
import { useDispatch } from "../../state/selection.ts";
import * as codicon from "../../ui/codicons.ts";
import { MoreButton, useMenu } from "../../ui/floating/Menu.tsx";
import type { MenuItem } from "../../ui/floating/Menu.tsx";
import { Tooltip, useHint } from "../../ui/floating/Tooltip.tsx";
import { Glyph } from "../../ui/Glyph.tsx";
import { Spinner } from "../../ui/Spinner.tsx";
import { T } from "../../ui/Text.tsx";
import { useTheme } from "../../ui/theme.ts";
import { branchDirtySuffix, branchVisualState, formatSyncCounts } from "./branchDisplay.ts";
import type { BranchStateInput } from "./branchDisplay.ts";
import { toolbarLayout } from "./breakpoints.ts";
import { useSync } from "./useSync.ts";
import type { SyncMode } from "./useSync.ts";
import { useToolbarMenu } from "./useToolbarMenu.tsx";

export interface ToolbarViewProps {
  /** The selected repository, as discovery read it (branch, upstream, ahead/behind, what is under way). */
  repository: Repository;
  /** All visible discovered repositories in this workspace (enables quick switching from the header when > 1). */
  repositories?: readonly Repository[];
  /** Switches the active repository when picked from the header switcher. */
  onSelectRepository?: (root: string) => void;
}

const SYNC_BUSY: ReadonlySet<BusyLabel> = new Set(["fetching", "pulling", "pushing", "syncing"]);
const NO_REPOSITORIES: readonly Repository[] = [];

export function ToolbarView({ repository, repositories, onSelectRepository }: ToolbarViewProps) {
  const th = useTheme();
  const { t, tx } = useT();
  const cwd = repository.root;
  const sync = useSync(cwd);
  const dispatch = useDispatch();
  const [width, setWidth] = useState(0);
  const layout = toolbarLayout(width);
  const status = sync.status;

  const branchName = status ? status.branch : repository.branch;
  const head = status ? status.head : repository.head;
  const baseBranch = branchName ?? (head ? t("toolbar.detached", { hash: head.slice(0, 7) }) : t("toolbar.noCommits"));
  const ahead = status?.ahead ?? repository.ahead;
  const behind = status?.behind ?? repository.behind;
  const detached = status ? status.detached : repository.branch === null && repository.head !== null;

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
  const running = sync.running;
  const syncRunning = running !== null && SYNC_BUSY.has(running);
  const syncModeWord = (mode: SyncMode) => (mode === "merge" ? t("toolbar.mode.merge") : t("toolbar.mode.rebase"));

  const syncCounts = formatSyncCounts(behind, ahead);
  const syncDisabled = sync.disabled || detached;
  const syncReason = sync.disabled ? sync.reason : detached ? branchReason : null;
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
    (repositories ?? NO_REPOSITORIES).map((entry) => ({
      id: `repo-${entry.root}`,
      label: entry.name,
      icon: entry.kind === "submodule" ? "Package" : entry.kind === "worktree" ? "FolderGit2" : entry.root === repository.root ? codicon.repoSelected : codicon.repo,
      checked: entry.root === repository.root,
      disabled: !entry.initialized,
      reason: !entry.initialized ? t("nav.repo.uninitialized") : null,
      onPress: () => onSelectRepository?.(entry.root),
      testID: `ag-toolbar-repo-${entry.name}`,
    }));
  const menu = useMenu(repoItems);
  const closeMenuRef = useRef(menu.close);
  closeMenuRef.current = menu.close;
  // Close any open menu when this repository's toolbar unmounts so captured actions never outlive the active repo.
  useEffect(() => () => closeMenuRef.current(), []);

  const { moreItems, onMenuOpen } = useToolbarMenu({
    cwd,
    repository,
    repositories: repositories ?? NO_REPOSITORIES,
    sync,
  });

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
          <MoreButton items={moreItems} onOpen={onMenuOpen} label={t("toolbar.more")} testID="ag-toolbar-more" />
        </View>
      </View>
    </View>
  );
}
