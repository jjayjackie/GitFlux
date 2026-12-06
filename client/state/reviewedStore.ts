// Per-file "reviewed" progress tracking for Changes, Commit, Compare, and Stash views.
// Pure (no React or DOM imports) so Node unit tests exercise invalidation, scoping, and bounds directly.
// React hooks and optional web localStorage hydration live in ./reviewed.ts.

import type { DiffSource, FileChange } from "../../shared/schemas.ts";

export const REVIEWED_SCOPES_MAX = 40;
export const REVIEWED_FILES_PER_SCOPE_MAX = 500;

export interface ReviewedPersistence {
  read(): Record<string, Record<string, string>> | null;
  write(snapshot: Record<string, Record<string, string>>): void;
}

/** Normalizes a diff source into a stable review-scope identifier. */
export function reviewScopeKey(source: DiffSource): string {
  switch (source.kind) {
    case "changes":
    case "staged":
      return "working";
    case "commit":
      return `commit:${source.hash}`;
    case "compare":
      return `compare:${source.from}..${source.to}`;
    case "stash":
      return `stash:${source.hash}`;
    case "incoming":
      return "incoming";
    case "outgoing":
      return "outgoing";
  }
}

/**
 * Lightweight signature capturing a file's visible diff shape (`status`, rename source, and line counts when present).
 * When a file's status or stats change, the prior review checkmark invalidates automatically.
 */
export function fileReviewSignature(
  file: Pick<FileChange, "status" | "from" | "additions" | "deletions" | "binary">,
  revision?: string,
): string {
  const parts = [
    file.status,
    file.from ?? "",
    file.additions === undefined ? "" : String(file.additions),
    file.deletions === undefined ? "" : String(file.deletions),
    file.binary ? "b" : "",
    revision ?? "",
  ];
  return parts.join("|");
}

function bucketKey(hostId: string, cwd: string, scope: string): string {
  return `${hostId}\u0000${cwd}\u0000${scope}`;
}

const EMPTY_BUCKET: ReadonlyMap<string, string> = new Map();

// Insertion-ordered map so oldest scopes can be evicted past REVIEWED_SCOPES_MAX.
const buckets = new Map<string, Map<string, string>>();
const listeners = new Set<() => void>();
let persistence: ReviewedPersistence | null = null;
let hydrated = false;
let version = 0;

function emit(): void {
  version += 1;
  for (const listener of [...listeners]) listener();
}

function hydrateIfNeeded(): void {
  if (hydrated || !persistence) return;
  hydrated = true;
  const raw = persistence.read();
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return;
  for (const [key, entries] of Object.entries(raw)) {
    if (!entries || typeof entries !== "object" || Array.isArray(entries)) continue;
    const map = new Map<string, string>();
    for (const [path, sig] of Object.entries(entries)) {
      if (typeof sig === "string") {
        map.set(path, sig);
        if (map.size >= REVIEWED_FILES_PER_SCOPE_MAX) break;
      }
    }
    if (map.size > 0) buckets.set(key, map);
    if (buckets.size >= REVIEWED_SCOPES_MAX) break;
  }
}

function persist(): void {
  if (!persistence) return;
  const snapshot: Record<string, Record<string, string>> = {};
  for (const [key, map] of buckets) {
    if (map.size === 0) continue;
    snapshot[key] = Object.fromEntries(map);
  }
  persistence.write(snapshot);
}

/** Wires optional backing storage once at app startup (client/state/reviewed.ts). */
export function configureReviewedPersistence(adapter: ReviewedPersistence | null): void {
  persistence = adapter;
  hydrated = false;
  if (adapter) hydrateIfNeeded();
}

/** Resets all in-memory state (for deterministic unit tests). */
export function resetReviewedStore(): void {
  buckets.clear();
  hydrated = false;
  emit();
}

export function subscribeReviewed(listener: () => void): () => void {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}

export function getReviewedVersion(): number {
  hydrateIfNeeded();
  return version;
}

export function getReviewedBucket(hostId: string, cwd: string, scope: string): ReadonlyMap<string, string> {
  hydrateIfNeeded();
  return buckets.get(bucketKey(hostId, cwd, scope)) ?? EMPTY_BUCKET;
}

/** Whether `path` was reviewed at the exact matching `signature`. */
export function isFileReviewed(hostId: string, cwd: string, scope: string, path: string, signature: string): boolean {
  return getReviewedBucket(hostId, cwd, scope).get(path) === signature;
}

/** Marks or unmarks `path` at `signature`. Returns the new reviewed state (`true` = reviewed). */
export function setFileReviewed(hostId: string, cwd: string, scope: string, path: string, signature: string, reviewed: boolean): boolean {
  hydrateIfNeeded();
  const key = bucketKey(hostId, cwd, scope);
  const existing = buckets.get(key);
  if (reviewed) {
    if (existing?.get(path) === signature) return true;
    const next = new Map(existing);
    if (!next.has(path) && next.size >= REVIEWED_FILES_PER_SCOPE_MAX) {
      const oldestPath = next.keys().next().value;
      if (oldestPath !== undefined) next.delete(oldestPath);
    }
    next.set(path, signature);
    // Refresh recency order.
    buckets.delete(key);
    buckets.set(key, next);
    while (buckets.size > REVIEWED_SCOPES_MAX) {
      const oldestKey = buckets.keys().next().value;
      if (oldestKey !== undefined) buckets.delete(oldestKey);
    }
    persist();
    emit();
    return true;
  }
  if (!existing?.has(path)) return false;
  const next = new Map(existing);
  next.delete(path);
  if (next.size === 0) buckets.delete(key);
  else buckets.set(key, next);
  persist();
  emit();
  return false;
}

export function toggleFileReviewed(hostId: string, cwd: string, scope: string, path: string, signature: string): boolean {
  const current = isFileReviewed(hostId, cwd, scope, path, signature);
  return setFileReviewed(hostId, cwd, scope, path, signature, !current);
}

export function clearReviewedScope(hostId: string, cwd: string, scope: string): void {
  hydrateIfNeeded();
  const key = bucketKey(hostId, cwd, scope);
  if (!buckets.delete(key)) return;
  persist();
  emit();
}

/** Returns the subset of `files` whose current signature matches their recorded reviewed checkmark. */
export function reviewedPathsFor(
  bucket: ReadonlyMap<string, string>,
  files: readonly Pick<FileChange, "path" | "status" | "from" | "additions" | "deletions" | "binary">[],
  revision?: string,
): Set<string> {
  const out = new Set<string>();
  if (bucket.size === 0) return out;
  for (const file of files) {
    if (bucket.get(file.path) === fileReviewSignature(file, revision)) out.add(file.path);
  }
  return out;
}
