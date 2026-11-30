// Compares two versions of a file as VS Code's diff editor does: with its own algorithm, from the vscode-diff package
// (the same results as VS Code 1.142's on the files tried), and the editor's defaults. A file that is there on one side
// only is shown as itself, as VS Code opens it.
//
// Each side is read up to DIFF_MAX_BYTES (`too-large` past it) and compared up to DIFF_MAX_LINES lines (`truncated`).
// A work-tree file is read only inside the repository's root: a symlink is shown as its target's name, as git shows it,
// never followed. With `highlight`, sides up to HIGHLIGHT_MAX_BYTES come with syntax tokens (server/highlight.ts).

import { createHash } from "node:crypto";
import { lstat, open, readlink } from "node:fs/promises";
import { DefaultLinesDiffComputer } from "vscode-diff";
import { BINARY_SNIFF_BYTES, DIFF_MAX_BYTES, DIFF_MAX_LINES, HIGHLIGHT_MAX_BYTES } from "../shared/limits.ts";
import { diffFileRpc, type FileDiff } from "../shared/rpc/diff.ts";
import type { DiffSource, FileChange, Tokens, WhitespaceMode } from "../shared/schemas.ts";
import { GitError, isGitError } from "./core/errors.ts";
import type { GitTools } from "./core/exec.ts";
import { handle, type Registrar, type ServerDeps } from "./core/handler.ts";
import { assertRevision, resolveInside } from "./core/validate.ts";
import { highlightLines, languageFor } from "./highlight.ts";

export function register(server: Registrar, deps: ServerDeps): void {
  handle(server, deps, diffFileRpc, { kind: "read" }, async (input, ctx) => {
    const source = input.source.kind === "compare" ? await resolveCompare(ctx, input.source.from, input.source.to) : input.source;
    return diffFile(ctx, source, input.file, { highlight: input.highlight, whitespace: input.whitespace });
  });
}

/** A compare source with both revisions resolved to commits, as the other sources carry them. */
async function resolveCompare(tools: GitTools, from: string, to: string): Promise<DiffSource> {
  const [fromHash, toHash] = await Promise.all([assertRevision(tools.cwd, from), assertRevision(tools.cwd, to)]);
  return { kind: "compare", from: fromHash, to: toHash };
}

// diffEditor.maxComputationTime and diffEditor.experimental.showMoves, as VS Code sets them.
const OPTIONS = { maxComputationTimeMs: 5000, computeMoves: false };

/** Where one side of a file is read: a revision of it ("" being the index), or the working tree. */
export type Side = { revision: string; path: string; fallback?: string } | { worktree: string };

type ReadSide = Side | { oid: string; path: string };

/** The two sides VS Code compares for a file; null where the file is not on that side. */
export function sides(source: DiffSource, file: FileChange): [Side | null, Side | null] {
  const { path, status } = file;
  const before = file.from ?? path; // a rename's old path
  const at = (revision: string, where = path): Side => ({ revision, path: where });
  const between = (from: string, to: Side): [Side | null, Side | null] =>
    status === "A" || status === "?" ? [null, to] : status === "D" ? [at(from, before), null] : [at(from, before), to];
  switch (source.kind) {
    case "changes":
      // An untracked file, and one in conflict with its markers, open as they are in the working tree.
      if (status === "?" || status === "U") return [null, { worktree: path }];
      return status === "D" ? [at("", before), null] : [at("", before), { worktree: path }];
    case "staged":
      return between("HEAD", at(""));
    case "commit":
      return between(`${source.hash}^1`, at(source.hash)); // a merge against its first parent
    case "stash":
      // Its tracked changes against the commit it was made on; an untracked file it kept is in its third parent.
      return between(`${source.hash}^1`, { revision: source.hash, path, fallback: `${source.hash}^3` });
    case "incoming":
    case "outgoing":
    case "compare":
      return between(source.from, at(source.to));
  }
}

type Content = { kind: "text"; bytes: Buffer } | { kind: "too-large"; size: number };

async function readBlob(tools: GitTools, spec: string, label: string): Promise<Content> {
  const size = Number((await tools.read(["cat-file", "-s", spec])).trim());
  if (!Number.isFinite(size)) throw new GitError("UNKNOWN", `git cat-file -s answered no size for ${label}`);
  if (size > DIFF_MAX_BYTES) return { kind: "too-large", size };
  const { stdout } = await tools.buffer(["cat-file", "blob", spec], { kind: "read", maxBytes: DIFF_MAX_BYTES + 1 });
  return { kind: "text", bytes: stdout };
}

async function readRevision(tools: GitTools, revision: string, path: string): Promise<Content> {
  return readBlob(tools, `${revision}:${path}`, path);
}

async function readWorktree(root: string, path: string): Promise<Content> {
  // The file itself may be a symlink (read as one); the folders on the way may not lead out of the root.
  const absolute = await resolveInside(root, path, { real: true, followLast: false });
  let info;
  try {
    info = await lstat(absolute);
  } catch {
    throw new GitError("STALE_STATE", `${path} is not in the working tree any more`);
  }
  if (info.isSymbolicLink()) return { kind: "text", bytes: Buffer.from(await readlink(absolute), "utf8") };
  if (!info.isFile()) throw new GitError("STALE_STATE", `${path} is not a file in the working tree`);
  if (info.size > DIFF_MAX_BYTES) return { kind: "too-large", size: info.size };
  const file = await open(absolute, "r");
  try {
    const buffer = Buffer.alloc(info.size);
    const { bytesRead } = await file.read(buffer, 0, info.size, 0);
    return { kind: "text", bytes: buffer.subarray(0, bytesRead) };
  } finally {
    await file.close().catch(() => {});
  }
}

async function read(tools: GitTools, side: ReadSide): Promise<Content> {
  if ("worktree" in side) return readWorktree(tools.cwd, side.worktree);
  if ("oid" in side) return readBlob(tools, side.oid, side.path);
  try {
    return await readRevision(tools, side.revision, side.path);
  } catch (error) {
    if (side.fallback === undefined || !isGitError(error)) throw error;
    return readRevision(tools, side.fallback, side.path);
  }
}

const isBinary = (bytes: Buffer) => bytes.subarray(0, BINARY_SNIFF_BYTES).includes(0); // git's own test
const splitLines = (text: string) => text.split(/\r\n|\r|\n/);

export interface DiffOptions {
  highlight: boolean;
  whitespace: WhitespaceMode;
}

const DIFF_CACHE_MAX = 48;
const DIFF_CACHE_MAX_BYTES = 2 * 1024 * 1024;
const DIFF_CACHE_TOTAL_MAX_BYTES = 16 * 1024 * 1024;
const HASH_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const diffCache = new Map<string, { value: FileDiff; bytes: number }>();
let diffCacheTotalBytes = 0;
const inFlightDiff = new Map<string, Promise<FileDiff>>();

function approxTokenBytes(tokens: Tokens | undefined): number {
  if (!tokens) return 0;
  let total = 0;
  for (const line of tokens) total += 32 + line.length * 48;
  return total;
}

function approxDiffBytes(diff: FileDiff): number {
  if (diff.kind === "binary" || diff.kind === "too-large") return 128;
  if (diff.kind === "file") {
    const textBytes = diff.lines.reduce((sum, line) => sum + 32 + line.length * 2, 0);
    return textBytes + approxTokenBytes(diff.tokens);
  }
  const origBytes = diff.original.reduce((sum, line) => sum + 32 + line.length * 2, 0);
  const modBytes = diff.modified.reduce((sum, line) => sum + 32 + line.length * 2, 0);
  const tokenBytes = diff.tokens ? approxTokenBytes(diff.tokens.original) + approxTokenBytes(diff.tokens.modified) : 0;
  return origBytes + modBytes + tokenBytes + diff.changes.length * 128;
}

function cacheGet(key: string): FileDiff | undefined {
  const hit = diffCache.get(key);
  if (hit === undefined) return undefined;
  diffCache.delete(key);
  diffCache.set(key, hit);
  return hit.value;
}

function cacheSet(key: string, value: FileDiff): void {
  const bytes = approxDiffBytes(value);
  if (bytes > DIFF_CACHE_MAX_BYTES) return;
  const previous = diffCache.get(key);
  if (previous !== undefined) {
    diffCacheTotalBytes -= previous.bytes;
    diffCache.delete(key);
  }
  while (diffCache.size >= DIFF_CACHE_MAX || diffCacheTotalBytes + bytes > DIFF_CACHE_TOTAL_MAX_BYTES) {
    const oldest = diffCache.entries().next();
    if (oldest.done) break;
    diffCache.delete(oldest.value[0]);
    diffCacheTotalBytes -= oldest.value[1].bytes;
  }
  diffCache.set(key, { value, bytes });
  diffCacheTotalBytes += bytes;
}

/**
 * Resolves an immutable cache key when both sides are fixed commit hashes or resolved staged blob OIDs.
 * For staged diffs, returns OID-pinned ReadSides so reading never races against concurrent index or HEAD updates.
 */
async function prepareDiffSides(
  tools: GitTools,
  source: DiffSource,
  file: FileChange,
  options: DiffOptions,
  from: Side | null,
  to: Side | null,
): Promise<{ key: string | null; readFrom: ReadSide | null; readTo: ReadSide | null }> {
  const suffix = `${options.highlight ? "1" : "0"}\0${options.whitespace}\0${file.path}\0${file.from ?? ""}\0${file.status}`;
  if ((source.kind === "commit" || source.kind === "stash") && HASH_RE.test(source.hash)) {
    return { key: `${tools.cwd}\0${source.kind}:${source.hash}\0${suffix}`, readFrom: from, readTo: to };
  }
  if ((source.kind === "incoming" || source.kind === "outgoing" || source.kind === "compare") && HASH_RE.test(source.from) && HASH_RE.test(source.to)) {
    return { key: `${tools.cwd}\0${source.kind}:${source.from}:${source.to}\0${suffix}`, readFrom: from, readTo: to };
  }
  if (source.kind === "staged") {
    const resolveSide = async (side: Side | null): Promise<{ keyPart: string; readSide: ReadSide | null } | null> => {
      if (side === null) return { keyPart: "none", readSide: null };
      if ("worktree" in side) return null;
      const oid = (await tools.read(["rev-parse", "--verify", "--quiet", `${side.revision}:${side.path}`], [1])).trim();
      if (!HASH_RE.test(oid)) return null;
      return { keyPart: oid, readSide: { oid, path: side.path } };
    };
    const [resolvedFrom, resolvedTo] = await Promise.all([resolveSide(from), resolveSide(to)]);
    if (resolvedFrom !== null && resolvedTo !== null) {
      return {
        key: `${tools.cwd}\0staged:${resolvedFrom.keyPart}:${resolvedTo.keyPart}\0${suffix}`,
        readFrom: resolvedFrom.readSide,
        readTo: resolvedTo.readSide,
      };
    }
  }
  return { key: null, readFrom: from, readTo: to };
}

const bytesDigest = (bytes: Buffer | null) => (bytes === null ? "null" : createHash("sha1").update(bytes).digest("hex"));

export async function diffFile(tools: GitTools, source: DiffSource, file: FileChange, options: DiffOptions): Promise<FileDiff> {
  const [from, to] = sides(source, file);
  const { key, readFrom, readTo } = await prepareDiffSides(tools, source, file, options, from, to);
  if (key !== null) {
    const cached = cacheGet(key);
    if (cached !== undefined) return cached;
    const inflight = inFlightDiff.get(key);
    if (inflight !== undefined) return inflight;
  }

  const run = computeDiffFile(tools, file, options, readFrom, readTo).then((result) => {
    if (key !== null) cacheSet(key, result);
    return result;
  });
  if (key === null) return run;
  inFlightDiff.set(key, run);
  try {
    return await run;
  } finally {
    if (inFlightDiff.get(key) === run) inFlightDiff.delete(key);
  }
}

async function computeDiffFile(tools: GitTools, file: FileChange, options: DiffOptions, from: ReadSide | null, to: ReadSide | null): Promise<FileDiff> {
  const [original, modified] = await Promise.all([from && read(tools, from), to && read(tools, to)]);
  const present = [original, modified].filter((side): side is Content => side !== null);
  const large = present.filter((side): side is { kind: "too-large"; size: number } => side.kind === "too-large");
  if (large.length > 0) return { kind: "too-large", bytes: Math.max(...large.map((side) => side.size)) };
  const texts = present as Array<{ kind: "text"; bytes: Buffer }>;
  if (texts.some((side) => isBinary(side.bytes))) return { kind: "binary", size: Math.max(0, ...texts.map((side) => side.bytes.length)) };

  const decode = (side: Content | null) => (side === null || side.kind !== "text" ? null : side.bytes);
  const [beforeBytes, afterBytes] = [decode(original), decode(modified)];
  const language = options.highlight ? languageFor(file.path) : null;
  const contentKey = `bytes:${bytesDigest(beforeBytes)}:${bytesDigest(afterBytes)}:${language ?? ""}:${options.whitespace}`;
  const contentHit = cacheGet(contentKey);
  if (contentHit !== undefined) return contentHit;

  let truncated = false;
  const linesOf = (bytes: Buffer) => {
    const lines = splitLines(bytes.toString("utf8"));
    if (lines.length <= DIFF_MAX_LINES) return lines;
    truncated = true;
    return lines.slice(0, DIFF_MAX_LINES);
  };
  const highlightable = language !== null && texts.every((side) => side.bytes.length <= HIGHLIGHT_MAX_BYTES);
  const tokensOf = (lines: string[]): Tokens | null => (highlightable && language !== null ? highlightLines(lines, language) : null);

  if (beforeBytes === null || afterBytes === null) {
    const lines = linesOf(beforeBytes ?? afterBytes ?? Buffer.alloc(0));
    const tokens = tokensOf(lines);
    const out: FileDiff = { kind: "file", lines, truncated, ...(tokens !== null && language !== null && { tokens, language }) };
    cacheSet(contentKey, out);
    return out;
  }

  const [before, after] = [linesOf(beforeBytes), linesOf(afterBytes)];
  const result = new DefaultLinesDiffComputer().computeDiff(before, after, { ...OPTIONS, ignoreTrimWhitespace: options.whitespace === "ignore-trim" });
  const range = (r: { startLineNumber: number; startColumn: number; endLineNumber: number; endColumn: number }) =>
    [r.startLineNumber, r.startColumn, r.endLineNumber, r.endColumn] as [number, number, number, number];
  const tokensBefore = tokensOf(before);
  const tokensAfter = tokensBefore === null ? null : tokensOf(after);
  const out: FileDiff = {
    kind: "diff",
    original: before,
    modified: after,
    hitTimeout: result.hitTimeout,
    changes: result.changes.map((change) => ({
      original: [change.original.startLineNumber, change.original.endLineNumberExclusive] as [number, number],
      modified: [change.modified.startLineNumber, change.modified.endLineNumberExclusive] as [number, number],
      inner: (change.innerChanges ?? []).map((inner) => ({ original: range(inner.originalRange), modified: range(inner.modifiedRange) })),
    })),
    truncated,
    ...(tokensBefore !== null && tokensAfter !== null && language !== null && { tokens: { original: tokensBefore, modified: tokensAfter }, language }),
  };
  cacheSet(contentKey, out);
  return out;
}
