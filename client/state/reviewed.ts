// React hooks over ./reviewedStore.ts with optional browser localStorage persistence via client/web.ts.

import { useCallback, useMemo, useSyncExternalStore } from "react";
import type { DiffSource, FileChange } from "../../shared/schemas.ts";
import { readStoredJson, writeStoredJson } from "../web.ts";
import { useHost } from "./host.ts";
import {
  clearReviewedScope,
  configureReviewedPersistence,
  fileReviewSignature,
  getReviewedBucket,
  getReviewedVersion,
  reviewedPathsFor,
  reviewScopeKey,
  subscribeReviewed,
  toggleFileReviewed,
} from "./reviewedStore.ts";

const STORAGE_KEY = "gitflux:reviewed:v1";

configureReviewedPersistence({
  read: () => readStoredJson<Record<string, Record<string, string>>>(STORAGE_KEY),
  write: (snapshot) => writeStoredJson(STORAGE_KEY, Object.keys(snapshot).length === 0 ? null : snapshot),
});

/** Tracks reviewed status for a single file diff (toggleable from FileDiffView's toolbar). */
export function useFileReviewed(cwd: string, source: DiffSource, file: FileChange, revision?: string): { reviewed: boolean; toggle: () => void } {
  const { id: hostId } = useHost();
  const scope = reviewScopeKey(source);
  const signature = fileReviewSignature(file, revision);
  const version = useSyncExternalStore(subscribeReviewed, getReviewedVersion, getReviewedVersion);
  const reviewed = useMemo(() => {
    void version;
    return getReviewedBucket(hostId, cwd, scope).get(file.path) === signature;
  }, [hostId, cwd, scope, file.path, signature, version]);
  const toggle = useCallback(() => {
    toggleFileReviewed(hostId, cwd, scope, file.path, signature);
  }, [hostId, cwd, scope, file.path, signature]);
  return { reviewed, toggle };
}

/** Tracks reviewed file paths and progress count for a file list (Changes, Commit, Compare). */
export function useReviewedFiles(
  cwd: string,
  source: DiffSource,
  files: readonly FileChange[],
  revision?: string,
): { reviewedPaths: ReadonlySet<string>; reviewedCount: number; clear: () => void } {
  const { id: hostId } = useHost();
  const scope = reviewScopeKey(source);
  const version = useSyncExternalStore(subscribeReviewed, getReviewedVersion, getReviewedVersion);
  const reviewedPaths = useMemo(() => {
    void version;
    return reviewedPathsFor(getReviewedBucket(hostId, cwd, scope), files, revision);
  }, [hostId, cwd, scope, files, revision, version]);
  const clear = useCallback(() => clearReviewedScope(hostId, cwd, scope), [hostId, cwd, scope]);
  return { reviewedPaths, reviewedCount: reviewedPaths.size, clear };
}
