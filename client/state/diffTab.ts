// React hooks over ./diffTabStore.ts and `prefs.diffPlacement`: routes file diffs, conflicts and blame either to
// Paseo's main workspace Diff tab (`"workspace"`, the default) or to GitFlux's inline detail column (`"panel"`).

import { createContext, useCallback, useContext, useSyncExternalStore } from "react";
import type { DiffSource, FileChange } from "../../shared/schemas.ts";
import type { DiffPlacement } from "../../shared/settings.ts";
import { getWorkspaceViewer, openMainWorkspacePanel, openWorkspaceViewer, subscribeWorkspaceViewer } from "./diffTabStore.ts";
import type { ViewerState, ViewerTarget } from "./diffTabStore.ts";
import { usePrefs } from "./prefs.ts";
import { useDetail, useScope } from "./selection.ts";
import type { DetailOptions } from "./selection.ts";
import { setDetail as storeDetail, setRepository as storeRepository } from "./selectionStore.ts";
import { writeStoredRepo } from "../web.ts";

/** True inside the dedicated main-window `gitflux-diff` panel, so inspector navigation focuses the main GitFlux panel. */
export const DiffTabSurfaceContext = createContext(false);

/** Subscribes to the main-window Diff tab's active target for this host and workspace. */
export function useWorkspaceViewer(): ViewerState {
  const { hostId, workspaceId } = useScope();
  const read = useCallback(() => getWorkspaceViewer(hostId, workspaceId), [hostId, workspaceId]);
  return useSyncExternalStore(subscribeWorkspaceViewer, read, read);
}

export interface ViewerOpener {
  diffPlacement: DiffPlacement;
  /** The active target in the main-window Diff tab (null when cleared or unopened). */
  viewerTarget: ViewerTarget | null;
  openFileDiff(cwd: string, source: DiffSource, file: FileChange, siblings?: readonly ViewerTarget[]): void;
  openConflict(cwd: string, path: string, siblings?: readonly ViewerTarget[]): void;
  openBlame(cwd: string, path: string, rev?: string, options?: DetailOptions): void;
  /** Opens a commit in the inspector for `cwd` (focusing the main panel when called from inside the Diff tab). */
  openCommit(cwd: string, hash: string, options?: DetailOptions): void;
  /** Opens a file's history in the inspector for `cwd` (focusing the main panel when called from inside the Diff tab). */
  openFileHistory(cwd: string, path: string, options?: DetailOptions): void;
  /** The currently highlighted file path for a working/staged section, matching whichever placement is active. */
  selectedFileIn(cwd: string, sourceKind: "staged" | "changes"): string | null;
  /** The currently highlighted conflict path, matching whichever placement is active. */
  selectedConflictIn(cwd: string): string | null;
}

export function useOpenViewer(): ViewerOpener {
  const { hostId, workspaceId } = useScope();
  const { prefs } = usePrefs();
  const [detail, setDetail] = useDetail();
  const viewer = useWorkspaceViewer();
  const inDiffTab = useContext(DiffTabSurfaceContext);
  const diffPlacement = prefs.diffPlacement;

  const openFileDiff = useCallback(
    (cwd: string, source: DiffSource, file: FileChange, siblings?: readonly ViewerTarget[]) => {
      if (diffPlacement === "workspace") {
        openWorkspaceViewer(hostId, workspaceId, { kind: "file", cwd, source, file }, siblings);
      } else if (inDiffTab) {
        storeRepository(hostId, workspaceId, cwd);
        writeStoredRepo(hostId, workspaceId, cwd);
        storeDetail(hostId, workspaceId, { kind: "file", source, file });
        openMainWorkspacePanel(workspaceId);
      } else {
        setDetail({ kind: "file", source, file });
      }
    },
    [diffPlacement, hostId, workspaceId, inDiffTab, setDetail],
  );

  const openConflict = useCallback(
    (cwd: string, path: string, siblings?: readonly ViewerTarget[]) => {
      if (diffPlacement === "workspace") {
        openWorkspaceViewer(hostId, workspaceId, { kind: "conflict", cwd, path }, siblings);
      } else if (inDiffTab) {
        storeRepository(hostId, workspaceId, cwd);
        writeStoredRepo(hostId, workspaceId, cwd);
        storeDetail(hostId, workspaceId, { kind: "conflict", path });
        openMainWorkspacePanel(workspaceId);
      } else {
        setDetail({ kind: "conflict", path });
      }
    },
    [diffPlacement, hostId, workspaceId, inDiffTab, setDetail],
  );

  const openBlame = useCallback(
    (cwd: string, path: string, rev?: string, options?: DetailOptions) => {
      const next = rev === undefined ? ({ kind: "blame", path } as const) : ({ kind: "blame", path, rev } as const);
      const nav = options ?? { push: true };
      if (diffPlacement === "workspace") {
        openWorkspaceViewer(hostId, workspaceId, rev === undefined ? { kind: "blame", cwd, path } : { kind: "blame", cwd, path, rev });
      } else if (inDiffTab) {
        storeRepository(hostId, workspaceId, cwd);
        writeStoredRepo(hostId, workspaceId, cwd);
        storeDetail(hostId, workspaceId, next, nav);
        openMainWorkspacePanel(workspaceId);
      } else {
        setDetail(next, nav);
      }
    },
    [diffPlacement, hostId, workspaceId, inDiffTab, setDetail],
  );

  const openCommit = useCallback(
    (cwd: string, hash: string, options?: DetailOptions) => {
      storeRepository(hostId, workspaceId, cwd);
      writeStoredRepo(hostId, workspaceId, cwd);
      storeDetail(hostId, workspaceId, { kind: "commit", hash }, options ?? { push: true });
      if (inDiffTab) openMainWorkspacePanel(workspaceId);
    },
    [hostId, workspaceId, inDiffTab],
  );

  const openFileHistory = useCallback(
    (cwd: string, path: string, options?: DetailOptions) => {
      storeRepository(hostId, workspaceId, cwd);
      writeStoredRepo(hostId, workspaceId, cwd);
      storeDetail(hostId, workspaceId, { kind: "fileHistory", path }, options ?? { push: true });
      if (inDiffTab) openMainWorkspacePanel(workspaceId);
    },
    [hostId, workspaceId, inDiffTab],
  );

  const selectedFileIn = useCallback(
    (cwd: string, sourceKind: "staged" | "changes"): string | null => {
      if (diffPlacement === "workspace") {
        const target = viewer.target;
        if (target?.kind === "file" && target.cwd === cwd && target.source.kind === sourceKind) return target.file.path;
        return null;
      }
      if (detail.kind === "file" && detail.source.kind === sourceKind) return detail.file.path;
      return null;
    },
    [diffPlacement, viewer.target, detail],
  );

  const selectedConflictIn = useCallback(
    (cwd: string): string | null => {
      if (diffPlacement === "workspace") {
        const target = viewer.target;
        if (target?.kind === "conflict" && target.cwd === cwd) return target.path;
        return null;
      }
      return detail.kind === "conflict" ? detail.path : null;
    },
    [diffPlacement, viewer.target, detail],
  );

  return { diffPlacement, viewerTarget: viewer.target, openFileDiff, openConflict, openBlame, openCommit, openFileHistory, selectedFileIn, selectedConflictIn };
}
