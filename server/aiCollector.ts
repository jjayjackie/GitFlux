// Read-only Git diff & workspace context collector for AI commit message generation.
//
// Never writes to the Git index or working tree, never takes the repository write lock, always passes
// `--no-ext-diff --no-textconv --no-color --find-renames`, filters sensitive files and noisy lockfiles/minified
// artifacts before asking Git for patches, reads untracked files symlink-safely via `resolveInside` + `lstat`,
// redacts secrets with `redact()`, and computes a content-sensitive SHA-1 fingerprint so stale suggestions are detected.

import { createHash } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import type { BigIntStats, Stats } from "node:fs";
import { lstat, open, readlink, realpath } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { basename, join } from "node:path";
import {
  AI_COLLECT_TIMEOUT_MS,
  AI_DETAILED_FILES_MAX,
  AI_DIFF_MAX_CHARS,
  AI_FILE_MAX_CHARS,
  AI_FILE_PATCH_MAX_BYTES,
  AI_RANGE_COMMITS_MAX,
  AI_RECENT_COMMITS_MAX,
  AI_SECRET_FINDINGS_MAX,
  AI_SECRET_SCAN_FILES_MAX,
  AI_SECRET_SCAN_FILE_BYTES,
  BINARY_SNIFF_BYTES,
  MESSAGE_MAX,
} from "../shared/limits.ts";
import type { AiExplainTarget, AiResolvedScope, AiSecretFinding } from "../shared/rpc/ai.ts";
import type { AiCommitScope } from "../shared/settings.ts";
import type { PromptFileEntry } from "./aiPrompt.ts";
import { GitError, isGitError } from "./core/errors.ts";
import type { GitTools } from "./core/exec.ts";
import { redactContent, redactFileLines, type RedactMode } from "./core/sanitize.ts";
import { assertRevision, realOrSelf, resolveInside, samePathText } from "./core/validate.ts";
import { parseStatusRecords, readPorcelain } from "./repo.ts";
import { extractUnifiedAddedLines, scanFilesForSecrets, type AddedDiffLine, type SecretScanFileInput } from "./secretScan.ts";

// --- pure path classifiers & scope resolution (unit-tested) ---------------------------------------

const SAFE_ENV_SUFFIX = /\.(?:example|sample|template|dist|schema)$/i;
const SENSITIVE_NAME = /^(?:\.env(?:\..+)?|\.npmrc|\.pypirc|\.netrc|id_(?:rsa|ed25519|ecdsa|dsa)(?:\.pub)?|credentials\.json)$/i;
const SENSITIVE_EXT = /\.(?:pem|key|p12|pfx|jks|keystore|kdbx|tfvars)$/i;
const SENSITIVE_DIR = /(?:^|\/)(?:\.aws|\.ssh|\.gnupg|secrets?|credentials?)\//i;

/** Whether a repository-relative path looks like a secret/key file whose contents must never be sent to an LLM. */
export function isSensitivePath(repoPath: string): boolean {
  const normalized = repoPath.replace(/\\/g, "/");
  const name = basename(normalized);
  // Sensitive directories always take precedence over ordinary file extensions (e.g. secrets/production.txt).
  if (SENSITIVE_DIR.test(normalized)) return true;
  if (SAFE_ENV_SUFFIX.test(name)) return false;
  if (SENSITIVE_NAME.test(name)) return true;
  if (SENSITIVE_EXT.test(name)) return true;
  if (/(?:secret|credential|private[_-]?key)/i.test(name) && /\.(?:json|ya?ml|toml|ini|env|conf|cfg|txt|properties|xml|plist)$/i.test(name)) return true;
  return false;
}

/** Screens both destination and source paths (e.g. renames/copies out of sensitive paths). */
export function isSensitiveEntry(entry: { path: string; from?: string }): boolean {
  return isSensitivePath(entry.path) || (entry.from !== undefined && isSensitivePath(entry.from));
}

const LOCKFILE_NAMES = new Set([
  "package-lock.json",
  "pnpm-lock.yaml",
  "yarn.lock",
  "bun.lockb",
  "bun.lock",
  "cargo.lock",
  "gemfile.lock",
  "poetry.lock",
  "composer.lock",
  "go.sum",
  "pipfile.lock",
  "uv.lock",
  "flake.lock",
]);

/** Whether a file is high-volume generated/lock output that should be summarized by stats rather than patched inline. */
export function isSummaryOnlyPath(repoPath: string): boolean {
  const normalized = repoPath.replace(/\\/g, "/");
  const lower = normalized.toLowerCase();
  const name = basename(lower);
  if (LOCKFILE_NAMES.has(name)) return true;
  if (/\.(?:min\.js|min\.css|map|snap|svg|woff2?|ttf|eot|ico|png|jpe?g|gif|webp|pdf|zip|gz|tar|tgz|wasm)$/.test(name)) return true;
  if (/^(?:dist|build|vendor|node_modules)\//.test(lower)) return true;
  return false;
}

/** Resolves the requested scope (`auto` prefers staged changes if present, otherwise all changes). */
export function resolveCommitScope(
  requested: AiCommitScope,
  amend: boolean,
  counts: { stagedCount: number; unstagedCount: number; untrackedCount: number },
): AiResolvedScope {
  if (amend) return "amend";
  if (requested === "auto") return counts.stagedCount > 0 ? "staged" : "all";
  return requested;
}

/** Priority score for deciding which files receive detailed diff budget first (lower = higher priority). */
function filePriority(file: PromptFileEntry): number {
  const lower = file.path.toLowerCase();
  const churn = (file.additions ?? 0) + (file.deletions ?? 0);
  const isDocOrTest = /(?:^|\/)(?:test|tests|__tests__|e2e|docs?|media)\/|\.(?:test|spec)\.[a-z]+$|\.(?:md|txt)$/i.test(lower);
  return (isDocOrTest ? 100_000 : 0) + Math.min(churn, 50_000);
}

// --- git diff parsing helpers ---------------------------------------------------------------------

interface DiffEntry {
  path: string;
  from?: string;
  status: string;
  additions?: number;
  deletions?: number;
  binary?: boolean;
  untracked?: boolean;
  note?: string;
}

/** Parses `git diff --name-status -z`. */
function parseNameStatusZ(output: string): DiffEntry[] {
  const tokens = output.split("\0");
  const entries: DiffEntry[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const code = tokens[i];
    if (!code) continue;
    const kind = code[0] ?? "M";
    if (kind === "R" || kind === "C") {
      const from = tokens[++i];
      const path = tokens[++i];
      if (path) entries.push({ status: kind, from, path });
    } else {
      const path = tokens[++i];
      if (path) entries.push({ status: kind, path });
    }
  }
  return entries;
}

/** Parses `git diff --numstat -z`, returning stats keyed by destination path. */
function parseNumstatZ(output: string): Map<string, { additions?: number; deletions?: number; binary: boolean }> {
  const tokens = output.split("\0");
  const stats = new Map<string, { additions?: number; deletions?: number; binary: boolean }>();
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (!token) continue;
    const firstTab = token.indexOf("\t");
    if (firstTab === -1) continue;
    const secondTab = token.indexOf("\t", firstTab + 1);
    if (secondTab === -1) continue;
    const addedRaw = token.slice(0, firstTab);
    const deletedRaw = token.slice(firstTab + 1, secondTab);
    const rest = token.slice(secondTab + 1);
    let path = rest;
    if (rest === "") {
      // Rename in `-z` numstat: empty path followed by NUL oldPath NUL newPath.
      i++; // skip oldPath
      path = tokens[++i] ?? "";
    }
    if (!path) continue;
    if (addedRaw === "-" || deletedRaw === "-") {
      stats.set(path, { binary: true });
    } else {
      stats.set(path, {
        additions: Number(addedRaw) || 0,
        deletions: Number(deletedRaw) || 0,
        binary: false,
      });
    }
  }
  return stats;
}

const CODE_SOURCE_EXT_RE =
  /\.(?:[cm]?[jt]sx?|go|rs|java|kt|kts|swift|c|cc|cpp|cxx|h|hpp|cs|rb|php|scala|dart|zig|lua|sh|bash|zsh|ps1|sql|graphql|gql|css|scss|less|html|vue|svelte)$/i;

function redactModeForPath(repoPath: string): RedactMode {
  return CODE_SOURCE_EXT_RE.test(repoPath) ? "code" : "config";
}

/** Clips already-redacted text cleanly to `cap` (preferring a newline boundary) and re-redacts any split edge. */
function clipRedactedText(rawText: string, cap: number, mode: RedactMode = "config"): { text: string; clipped: boolean } {
  const safe = redactContent(rawText, { mode });
  if (safe.length <= cap) return { text: safe, clipped: false };
  const slice = safe.slice(0, cap);
  const lastNewline = slice.lastIndexOf("\n");
  const bounded = lastNewline > Math.floor(cap / 2) ? slice.slice(0, lastNewline) : slice;
  return { text: redactContent(bounded, { mode }), clipped: true };
}

type DiffSideSpec = { kind: "empty" } | { kind: "revision"; rev: string } | { kind: "worktree" };

const DIFF_CONTEXT_SCAN_MAX_BYTES = 256 * 1024;
const HUNK_HEADER_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;
const COMBINED_DIFF_LINE = /^(?:diff --cc |diff --combined |@@@)/;
const SAFE_METADATA_DIFF_LINE =
  /^(?:diff --git |old mode |new mode |deleted file mode |new file mode |copy from |copy to |rename from |rename to |similarity index |dissimilarity index |Binary files |index |--- |\+\+\+ )/;

interface ScannedSide {
  rawLines: string[];
  redactedLines: string[];
  verifiedLineCount: number;
  failed: boolean;
}

/**
 * Reads one side of a tracked diff from line 1 up to `DIFF_CONTEXT_SCAN_MAX_BYTES` and runs full-file
 * line-preserving redaction (`redactFileLines`) independently of the other side, so edits far below a multiline
 * credential header or edits to closing quotes can never lose parser context.
 */
async function scanDiffSide(
  tools: GitTools,
  side: DiffSideSpec,
  repoPath: string,
  remainingMs: () => number,
  signal?: AbortSignal,
): Promise<ScannedSide> {
  if (side.kind === "empty") {
    return { rawLines: [], redactedLines: [], verifiedLineCount: 0, failed: false };
  }
  if (side.kind === "worktree") {
    const mode = redactModeForPath(repoPath);
    const opened = await openVerifiedRegularFile(tools.cwd, repoPath);
    if (opened.kind === "missing") {
      return { rawLines: [], redactedLines: [], verifiedLineCount: 0, failed: false };
    }
    if (opened.kind === "symlink") {
      const target = await readlink(opened.abs).catch(() => null);
      if (target === null) return { rawLines: [], redactedLines: [], verifiedLineCount: 0, failed: true };
      const rawLines = [target];
      return { rawLines, redactedLines: redactFileLines(rawLines, { mode }), verifiedLineCount: 1, failed: false };
    }
    if (opened.kind !== "file") {
      return { rawLines: [], redactedLines: [], verifiedLineCount: 0, failed: true };
    }
    const { fd, stat: info } = opened;
    try {
      const complete = info.size <= DIFF_CONTEXT_SCAN_MAX_BYTES;
      const toRead = Math.min(info.size, DIFF_CONTEXT_SCAN_MAX_BYTES);
      const buf = Buffer.alloc(toRead);
      let offset = 0;
      while (offset < toRead) {
        const { bytesRead } = await fd.read(buf, offset, toRead - offset, offset);
        if (bytesRead <= 0) break;
        offset += bytesRead;
      }
      const text = buf.subarray(0, offset).toString("utf8");
      const rawLines = text === "" ? [] : text.split("\n").map((l) => (l.endsWith("\r") ? l.slice(0, -1) : l));
      const redactedLines = redactFileLines(rawLines, { mode });
      const verifiedLineCount = complete ? rawLines.length : Math.max(0, rawLines.length - 1);
      return { rawLines, redactedLines, verifiedLineCount, failed: false };
    } catch {
      return { rawLines: [], redactedLines: [], verifiedLineCount: 0, failed: true };
    } finally {
      await fd.close().catch(() => {});
    }
  }

  const mode = redactModeForPath(repoPath);
  const rawLines: string[] = [];
  let totalBytes = 0;
  try {
    await tools.stream(["cat-file", "blob", `${side.rev}:${repoPath}`], {
      kind: "read",
      delimiter: "\n",
      timeoutMs: remainingMs(),
      maxBytes: DIFF_CONTEXT_SCAN_MAX_BYTES + 64 * 1024,
      signal,
      onRecord: (rawLine) => {
        const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
        const lineBytes = Buffer.byteLength(line, "utf8") + 1;
        if (totalBytes + lineBytes > DIFF_CONTEXT_SCAN_MAX_BYTES) {
          return false;
        }
        rawLines.push(line);
        totalBytes += lineBytes;
        return true;
      },
    });
  } catch (error) {
    if (!isGitError(error) || error.code !== "OUTPUT_TOO_LARGE") {
      return { rawLines: [], redactedLines: [], verifiedLineCount: 0, failed: true };
    }
  }
  const redactedLines = redactFileLines(rawLines, { mode });
  return { rawLines, redactedLines, verifiedLineCount: rawLines.length, failed: false };
}

/**
 * Rebuilds unified diff hunks strictly from independently redacted old-side and new-side full-file scans.
 * Any hunk whose old/new context cannot be established within budget (or whose lines drifted concurrently)
 * is omitted fail-closed, and hunk header function-context suffixes after the closing `@@` are stripped.
 */
function redactUnifiedDiffWithSides(
  diffLines: readonly string[],
  oldSide: ScannedSide,
  newSide: ScannedSide,
): { lines: string[]; omittedHunk: boolean } {
  const out: string[] = [];
  let omittedHunk = false;
  let i = 0;

  while (i < diffLines.length && !diffLines[i]!.startsWith("@@ ")) {
    const line = diffLines[i]!;
    if (COMBINED_DIFF_LINE.test(line) || !SAFE_METADATA_DIFF_LINE.test(line)) {
      return { lines: ["... [hunk omitted: combined or unverified diff format]"], omittedHunk: true };
    }
    out.push(redactContent(line));
    i += 1;
  }

  while (i < diffLines.length) {
    const header = diffLines[i]!;
    i += 1;
    const bodyStart = i;
    while (i < diffLines.length && !diffLines[i]!.startsWith("@@ ")) {
      i += 1;
    }
    const hunkBody = diffLines.slice(bodyStart, i);
    const match = HUNK_HEADER_RE.exec(header);
    if (!match) {
      omittedHunk = true;
      out.push("... [hunk omitted: context exceeds redaction budget]");
      continue;
    }
    const safeHeader = `@@ -${match[1]!}${match[2] !== undefined ? `,${match[2]}` : ""} +${match[3]!}${match[4] !== undefined ? `,${match[4]}` : ""} @@`;
    let oldLine = Number(match[1]!);
    let newLine = Number(match[3]!);
    let verified = true;
    const safeBody: string[] = [];

    for (const line of hunkBody) {
      if (line.startsWith("\\")) {
        safeBody.push(line);
        continue;
      }
      if (line.startsWith("-")) {
        const raw = line.slice(1);
        if (oldSide.failed || oldLine < 1 || oldLine > oldSide.verifiedLineCount || oldSide.rawLines[oldLine - 1] !== raw) {
          verified = false;
          break;
        }
        safeBody.push(`-${oldSide.redactedLines[oldLine - 1]!}`);
        oldLine += 1;
      } else if (line.startsWith("+")) {
        const raw = line.slice(1);
        if (newSide.failed || newLine < 1 || newLine > newSide.verifiedLineCount || newSide.rawLines[newLine - 1] !== raw) {
          verified = false;
          break;
        }
        safeBody.push(`+${newSide.redactedLines[newLine - 1]!}`);
        newLine += 1;
      } else if (line.startsWith(" ")) {
        const raw = line.slice(1);
        if (
          oldSide.failed ||
          newSide.failed ||
          oldLine < 1 ||
          newLine < 1 ||
          oldLine > oldSide.verifiedLineCount ||
          newLine > newSide.verifiedLineCount ||
          oldSide.rawLines[oldLine - 1] !== raw ||
          newSide.rawLines[newLine - 1] !== raw
        ) {
          verified = false;
          break;
        }
        const oldRed = oldSide.redactedLines[oldLine - 1]!;
        const newRed = newSide.redactedLines[newLine - 1]!;
        let chosen: string;
        if (oldRed === newRed) {
          chosen = newRed;
        } else if (oldRed === raw) {
          chosen = newRed;
        } else if (newRed === raw) {
          chosen = oldRed;
        } else {
          // Both sides masked different portions of this context line; mask the entire line body so text
          // masked by either side never leaks.
          const lead = /^[\t ]*/.exec(raw)?.[0] ?? "";
          chosen = `${lead}***`;
        }
        safeBody.push(` ${chosen}`);
        oldLine += 1;
        newLine += 1;
      } else {
        verified = false;
        break;
      }
    }

    if (verified) {
      out.push(safeHeader, ...safeBody);
    } else {
      omittedHunk = true;
      out.push("... [hunk omitted: context exceeds redaction budget]");
    }
  }

  return { lines: out, omittedHunk };
}

/**
 * Streams a single tracked file's patch from Git, independently scans both diff sides from line 1 to determine
 * full-file sensitive ranges (omitting hunks whose context exceeds budget), and clips safely to `charCap`.
 */
async function streamFilePatch(
  tools: GitTools,
  diffBaseArgs: readonly string[],
  diffSides: { oldSide: DiffSideSpec; newSide: DiffSideSpec },
  entry: DiffEntry,
  charCap: number,
  remainingMs: () => number,
  signal?: AbortSignal,
): Promise<{ text: string; truncated: boolean; rawDigest: string }> {
  const literalPaths = entry.from && entry.from !== entry.path ? [entry.from, entry.path] : [entry.path];
  const args = [
    "-c",
    "core.quotepath=false",
    "-c",
    "diff.suppressBlankEmpty=false",
    "--literal-pathspecs",
    ...diffBaseArgs,
    "-U3",
    "--",
    ...literalPaths,
  ];
  const readBudget = charCap + 2_048;
  const lines: string[] = [];
  // Daemon-local digest of EVERY streamed line (including `index` and any line tripping `readBudget`) so edits
  // inside omitted or long-line truncated hunks still produce a distinct local fingerprint.
  const rawPatchHash = createHash("sha1");
  let sawAnyLine = false;
  let chars = 0;
  let clipped = false;
  try {
    const { stopped } = await tools.stream(args, {
      kind: "read",
      delimiter: "\n",
      timeoutMs: remainingMs(),
      maxBytes: Math.max(AI_FILE_PATCH_MAX_BYTES, readBudget * 4),
      signal,
      onRecord: (rawLine) => {
        const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
        sawAnyLine = true;
        rawPatchHash.update(line);
        rawPatchHash.update("\n");
        if (line.startsWith("index ") && lines.length <= 2) return true;
        const nextChars = chars + line.length + 1;
        if (nextChars > readBudget) {
          clipped = true;
          return false;
        }
        lines.push(line);
        chars = nextChars;
        return true;
      },
    });
    if (stopped) clipped = true;
  } catch (error) {
    if (isGitError(error) && error.code === "OUTPUT_TOO_LARGE") {
      clipped = true;
    } else {
      throw error;
    }
  }
  const rawDigest = sawAnyLine ? rawPatchHash.digest("hex") : "";
  if (lines.length === 0) return { text: "", truncated: clipped, rawDigest };

  const mode = redactModeForPath(entry.path);
  let safeText: string;
  let omittedHunk = false;
  const isCombinedOrConflict = entry.status === "U" || lines.some((line) => COMBINED_DIFF_LINE.test(line));
  if (isCombinedOrConflict) {
    omittedHunk = true;
    safeText = `diff --git a/${entry.from ?? entry.path} b/${entry.path}\n... [hunk omitted: combined or unverified diff format]`;
  } else if (lines.some((line) => line.startsWith("@@ "))) {
    const effectiveOldSide: DiffSideSpec = entry.status === "A" ? { kind: "empty" } : diffSides.oldSide;
    const effectiveNewSide: DiffSideSpec = entry.status === "D" ? { kind: "empty" } : diffSides.newSide;
    const [oldScanned, newScanned] = await Promise.all([
      scanDiffSide(tools, effectiveOldSide, entry.from ?? entry.path, remainingMs, signal),
      scanDiffSide(tools, effectiveNewSide, entry.path, remainingMs, signal),
    ]);
    const rebuilt = redactUnifiedDiffWithSides(lines, oldScanned, newScanned);
    omittedHunk = rebuilt.omittedHunk;
    safeText = rebuilt.lines.join("\n").trimEnd();
  } else if (lines.every((line) => SAFE_METADATA_DIFF_LINE.test(line))) {
    safeText = lines.map((line) => redactContent(line, { mode })).join("\n").trimEnd();
  } else {
    omittedHunk = true;
    safeText = `diff --git a/${entry.from ?? entry.path} b/${entry.path}\n... [hunk omitted: combined or unverified diff format]`;
  }
  if (!safeText) return { text: "", truncated: clipped || omittedHunk, rawDigest };
  const result = clipRedactedText(safeText, charCap, mode);
  return { text: result.text, truncated: clipped || omittedHunk || result.clipped, rawDigest };
}

const OPEN_NOFOLLOW_FLAGS =
  fsConstants.O_RDONLY |
  (typeof fsConstants.O_NOFOLLOW === "number" ? fsConstants.O_NOFOLLOW : 0) |
  (typeof fsConstants.O_NONBLOCK === "number" ? fsConstants.O_NONBLOCK : 0);

type VerifiedOpenResult =
  | { kind: "file"; fd: FileHandle; stat: Stats; abs: string }
  | { kind: "symlink"; abs: string }
  | { kind: "directory"; abs: string }
  | { kind: "outside" }
  | { kind: "missing" }
  | { kind: "unreadable" }
  | { kind: "other" };

/**
 * Opens a regular file inside `cwd` without following symlinks (`O_NOFOLLOW` where supported), then verifies
 * descriptor identity (`dev`/`ino`, regular file) and post-open canonical containment so a concurrent symlink swap
 * can never cause bytes from outside the repository to be read.
 */
async function openVerifiedRegularFile(cwd: string, repoPath: string): Promise<VerifiedOpenResult> {
  let abs: string;
  try {
    abs = await resolveInside(cwd, repoPath, { real: true, followLast: false });
  } catch {
    return { kind: "outside" };
  }
  let before: Stats;
  try {
    before = await lstat(abs);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    if (code === "ENOENT" || code === "ENOTDIR") return { kind: "missing" };
    return { kind: "unreadable" };
  }
  if (before.isSymbolicLink()) return { kind: "symlink", abs };
  if (before.isDirectory()) return { kind: "directory", abs };
  if (!before.isFile()) return { kind: "other" };

  let fd: FileHandle | undefined;
  try {
    fd = await open(abs, OPEN_NOFOLLOW_FLAGS);
    const after = await fd.stat();
    if (!after.isFile() || after.isSymbolicLink()) {
      await fd.close().catch(() => {});
      return { kind: "other" };
    }
    if ((before.ino !== 0 || after.ino !== 0) && (before.dev !== after.dev || before.ino !== after.ino)) {
      await fd.close().catch(() => {});
      return { kind: "other" };
    }
    const postAbs = await resolveInside(cwd, repoPath, { real: true, followLast: false });
    const postLstat = await lstat(postAbs);
    if (
      postAbs !== abs ||
      !postLstat.isFile() ||
      postLstat.isSymbolicLink() ||
      ((postLstat.ino !== 0 || after.ino !== 0) && (postLstat.dev !== after.dev || postLstat.ino !== after.ino))
    ) {
      await fd.close().catch(() => {});
      return { kind: "other" };
    }
    return { kind: "file", fd, stat: after, abs };
  } catch (error) {
    await fd?.close().catch(() => {});
    const code = (error as NodeJS.ErrnoException | null)?.code;
    if (code === "ELOOP") return { kind: "symlink", abs };
    if (code === "ENOENT" || code === "ENOTDIR") return { kind: "missing" };
    return { kind: "unreadable" };
  }
}

const OPEN_DIR_NOFOLLOW_FLAGS =
  typeof fsConstants.O_DIRECTORY === "number" && process.platform !== "win32"
    ? fsConstants.O_RDONLY |
      fsConstants.O_DIRECTORY |
      (typeof fsConstants.O_NOFOLLOW === "number" ? fsConstants.O_NOFOLLOW : 0) |
      (typeof fsConstants.O_NONBLOCK === "number" ? fsConstants.O_NONBLOCK : 0)
    : null;

export interface NestedDirectoryHooks {
  /** Test-only hook invoked after initial directory pinning, before `.git` metadata lookup. */
  afterPin?: () => Promise<void>;
  /** Test-only hook invoked after `.git` marker check, before invoking `git -C`. */
  beforeGitRead?: () => Promise<void>;
  /** Test-only hook invoked after `git -C` completes, before final identity verification. */
  afterGitRead?: () => Promise<void>;
}

/**
 * Directory-only verification helper for opted-out untracked directory entries (`path/`):
 * uses `resolveInside` + `lstat` ONLY — never calls `open()` on regular files or `readlink()` — so a concurrent
 * directory-to-file or directory-to-symlink swap can never bypass the untracked-content opt-out.
 */
export async function inspectDirectoryOnly(
  cwd: string,
  repoPath: string,
): Promise<{ kind: "directory"; abs: string } | { kind: "type-changed" | "missing" | "outside" | "unreadable" }> {
  let abs: string;
  try {
    abs = await resolveInside(cwd, repoPath, { real: true, followLast: false });
  } catch {
    return { kind: "outside" };
  }
  let st: Stats;
  try {
    st = await lstat(abs);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    if (code === "ENOENT" || code === "ENOTDIR") return { kind: "missing" };
    return { kind: "unreadable" };
  }
  if (!st.isDirectory()) return { kind: "type-changed" };
  return { kind: "directory", abs };
}

/**
 * Resolves a `.git` gitfile `gitdir:` target against the worktree's canonical path while preserving the raw
 * component sequence (e.g. `symlink/..`) so `realpath()` traverses symlinks in exact filesystem order like Git's
 * `abspath.c`, and qualifying Windows drive-rooted paths (`\admin`, `/admin`) with the worktree's volume so
 * `realpath()` never resolves them against the daemon's current working drive.
 */
export function resolveGitfileTargetPath(
  worktreeRealAbs: string,
  rawTarget: string,
  platform: NodeJS.Platform = process.platform,
): string {
  if (platform !== "win32") {
    if (rawTarget.startsWith("/")) return rawTarget;
    return `${worktreeRealAbs.endsWith("/") ? worktreeRealAbs : `${worktreeRealAbs}/`}${rawTarget}`;
  }
  // 1. Windows UNC or device path (`\\server\share`, `//server/share`, `\/server/share`, `/\server\share`, `\\?\...`, `\\.\...`):
  //    Git for Windows recognizes ANY pair of leading `/` or `\` separators as a UNC/device prefix.
  const isWinSep = (ch: string | undefined): boolean => ch === "\\" || ch === "/";
  if (isWinSep(rawTarget[0]) && isWinSep(rawTarget[1])) return rawTarget;
  // 2. Full drive-absolute path (`D:\...` or `D:/...`).
  if (/^[A-Za-z]:[\\/]/.test(rawTarget)) return rawTarget;
  // 3. Drive-rooted / volume-relative path (`\admin` or `/admin`): qualify with the worktree's volume.
  if (isWinSep(rawTarget[0])) {
    const extUnc = /^[\\/]{2}\?[\\/]UNC[\\/][^\\/]+[\\/][^\\/]+/i.exec(worktreeRealAbs);
    if (extUnc) return `${extUnc[0]}${rawTarget}`;
    const extDrive = /^[\\/]{2}\?[\\/][A-Za-z]:/.exec(worktreeRealAbs);
    if (extDrive) return `${extDrive[0]}${rawTarget}`;
    const drive = /^[A-Za-z]:/.exec(worktreeRealAbs);
    if (drive) return `${drive[0]}${rawTarget}`;
    const uncRoot = /^[\\/]{2}[^\\/]+[\\/][^\\/]+/.exec(worktreeRealAbs);
    if (uncRoot) return `${uncRoot[0]}${rawTarget}`;
    return rawTarget;
  }
  // 4. Drive-relative path (`D:sub\dir`) referencing the worktree's own drive.
  const relDrive = /^([A-Za-z]):(.*)$/.exec(rawTarget);
  if (relDrive) {
    const wtDrive = /^(?:\\\\\?\\)?([A-Za-z]):/.exec(worktreeRealAbs);
    if (wtDrive && wtDrive[1]!.toLowerCase() === relDrive[1]!.toLowerCase()) {
      const suffix = relDrive[2]!;
      if (!suffix) return worktreeRealAbs;
      return `${worktreeRealAbs.endsWith("\\") || worktreeRealAbs.endsWith("/") ? worktreeRealAbs : `${worktreeRealAbs}\\`}${suffix}`;
    }
    return rawTarget;
  }
  // 5. Ordinary relative path (`..\real-gitdir`, `link\..\real-gitdir`).
  return `${worktreeRealAbs.endsWith("\\") || worktreeRealAbs.endsWith("/") ? worktreeRealAbs : `${worktreeRealAbs}\\`}${rawTarget}`;
}

/**
 * Pins BOTH the directory inside `cwd` (`O_RDONLY | O_DIRECTORY | O_NOFOLLOW` on POSIX, `lstat` on Windows)
 * AND its `.git` marker (`O_RDONLY | O_NOFOLLOW` on POSIX, `lstat` on Windows) so regular files and symlinks can
 * never be opened/followed, then reads `--show-prefix`, `--show-toplevel`, `--absolute-git-dir`, and `HEAD`
 * independently (preserving embedded newlines and trailing spaces in valid POSIX paths) while verifying nanosecond
 * `dev`/`ino`/`ctimeNs`/`mtimeNs` + live `nlink > 0n` on BOTH the directory AND `.git` across every phase.
 * Any disappearance, symlink swap, directory replacement, or `.git` replacement returns `{ ok: false }` fail-closed.
 */
export async function fingerprintNestedDirectory(
  cwd: string,
  repoPath: string,
  runRead: (args: readonly string[], allowExit?: readonly number[]) => Promise<{ stdout: string }>,
  signal?: AbortSignal,
  hooks?: NestedDirectoryHooks,
): Promise<{ ok: true; token: string } | { ok: false; token: string }> {
  let abs: string;
  try {
    abs = await resolveInside(cwd, repoPath, { real: true, followLast: false });
  } catch {
    return { ok: false, token: "outside" };
  }

  // On POSIX, Git terminates `rev-parse` path output with a single `\n`, so a directory name ending in a literal
  // `\r` must preserve that `\r` (only Windows strips `\r\n`).
  const stripTrailingLineEnd = (s: string): string =>
    process.platform === "win32" && s.endsWith("\r\n") ? s.slice(0, -2) : s.endsWith("\n") ? s.slice(0, -1) : s;

  let dirFd: FileHandle | undefined;
  let gitMarkerFd: FileHandle | undefined;
  let gitDirFd: FileHandle | undefined;
  let pinnedDirStat: BigIntStats;
  let pinnedGitStat: BigIntStats | null = null;
  let pinnedTargetGitDirStat: BigIntStats | null = null;
  let resolvedTargetGitDir: string | null = null;
  let expectedRealGitDir: string | null = null;
  const gitMarkerPath = join(abs, ".git");

  try {
    if (OPEN_DIR_NOFOLLOW_FLAGS !== null) {
      dirFd = await open(abs, OPEN_DIR_NOFOLLOW_FLAGS);
      pinnedDirStat = await dirFd.stat({ bigint: true });
      if (!pinnedDirStat.isDirectory() || pinnedDirStat.isSymbolicLink()) {
        return { ok: false, token: "type-changed" };
      }
    } else {
      pinnedDirStat = await lstat(abs, { bigint: true });
      if (!pinnedDirStat.isDirectory() || pinnedDirStat.isSymbolicLink()) {
        return { ok: false, token: "type-changed" };
      }
    }

    const expectedRealAbs = await realpath(abs);
    const verifyIdentity = async (): Promise<boolean> => {
      let postAbs: string;
      let postSt: BigIntStats;
      try {
        postAbs = await resolveInside(cwd, repoPath, { real: true, followLast: false });
        postSt = await lstat(postAbs, { bigint: true });
      } catch {
        return false;
      }
      if (postAbs !== abs || !postSt.isDirectory() || postSt.isSymbolicLink()) return false;
      if ((pinnedDirStat.ino !== 0n || postSt.ino !== 0n) && (pinnedDirStat.dev !== postSt.dev || pinnedDirStat.ino !== postSt.ino)) {
        return false;
      }
      if (pinnedDirStat.ctimeNs !== postSt.ctimeNs || pinnedDirStat.mtimeNs !== postSt.mtimeNs) {
        return false;
      }
      if (dirFd === undefined && pinnedDirStat.birthtimeNs !== postSt.birthtimeNs) {
        return false;
      }
      if (dirFd !== undefined) {
        try {
          const live = await dirFd.stat({ bigint: true });
          if (
            !live.isDirectory() ||
            live.nlink === 0n ||
            live.dev !== postSt.dev ||
            live.ino !== postSt.ino ||
            live.ctimeNs !== pinnedDirStat.ctimeNs ||
            live.mtimeNs !== pinnedDirStat.mtimeNs
          ) {
            return false;
          }
        } catch {
          return false;
        }
      }
      try {
        const currentReal = await realpath(postAbs);
        if (!samePathText(currentReal, expectedRealAbs)) return false;
      } catch {
        return false;
      }

      if (pinnedGitStat !== null) {
        let postGitSt: BigIntStats;
        try {
          postGitSt = await lstat(gitMarkerPath, { bigint: true });
        } catch {
          return false;
        }
        if (
          postGitSt.isSymbolicLink() ||
          postGitSt.isDirectory() !== pinnedGitStat.isDirectory() ||
          postGitSt.isFile() !== pinnedGitStat.isFile() ||
          ((pinnedGitStat.ino !== 0n || postGitSt.ino !== 0n) &&
            (pinnedGitStat.dev !== postGitSt.dev || pinnedGitStat.ino !== postGitSt.ino)) ||
          postGitSt.size !== pinnedGitStat.size ||
          postGitSt.ctimeNs !== pinnedGitStat.ctimeNs ||
          postGitSt.mtimeNs !== pinnedGitStat.mtimeNs
        ) {
          return false;
        }
        if (gitMarkerFd === undefined && pinnedGitStat.birthtimeNs !== postGitSt.birthtimeNs) {
          return false;
        }
        if (gitMarkerFd !== undefined) {
          try {
            const liveGit = await gitMarkerFd.stat({ bigint: true });
            if (
              liveGit.nlink === 0n ||
              liveGit.dev !== postGitSt.dev ||
              liveGit.ino !== postGitSt.ino ||
              liveGit.ctimeNs !== pinnedGitStat.ctimeNs ||
              liveGit.mtimeNs !== pinnedGitStat.mtimeNs
            ) {
              return false;
            }
          } catch {
            return false;
          }
        }
      }

      if (pinnedTargetGitDirStat !== null && expectedRealGitDir !== null && resolvedTargetGitDir !== null) {
        let postTargetReal: string;
        let postTargetSt: BigIntStats;
        try {
          postTargetReal = await realpath(resolvedTargetGitDir);
          if (!samePathText(postTargetReal, expectedRealGitDir)) return false;
          postTargetSt = await lstat(expectedRealGitDir, { bigint: true });
        } catch {
          return false;
        }
        if (
          !postTargetSt.isDirectory() ||
          postTargetSt.isSymbolicLink() ||
          ((pinnedTargetGitDirStat.ino !== 0n || postTargetSt.ino !== 0n) &&
            (pinnedTargetGitDirStat.dev !== postTargetSt.dev || pinnedTargetGitDirStat.ino !== postTargetSt.ino)) ||
          postTargetSt.ctimeNs !== pinnedTargetGitDirStat.ctimeNs ||
          postTargetSt.mtimeNs !== pinnedTargetGitDirStat.mtimeNs
        ) {
          return false;
        }
        if (gitDirFd === undefined && pinnedTargetGitDirStat.birthtimeNs !== postTargetSt.birthtimeNs) {
          return false;
        }
        if (gitDirFd !== undefined) {
          try {
            const liveTarget = await gitDirFd.stat({ bigint: true });
            if (
              !liveTarget.isDirectory() ||
              liveTarget.nlink === 0n ||
              liveTarget.dev !== postTargetSt.dev ||
              liveTarget.ino !== postTargetSt.ino ||
              liveTarget.ctimeNs !== pinnedTargetGitDirStat.ctimeNs ||
              liveTarget.mtimeNs !== pinnedTargetGitDirStat.mtimeNs
            ) {
              return false;
            }
          } catch {
            return false;
          }
        }
      }
      return true;
    };

    if (!(await verifyIdentity())) {
      return { ok: false, token: "type-changed" };
    }

    if (hooks?.afterPin) await hooks.afterPin();

    // Pin the `.git` marker itself (directory OR regular gitfile) nonblockingly with `O_NOFOLLOW | O_NONBLOCK`
    // on POSIX (`lstat` on Windows) so a FIFO cannot block the worker and replacing `.git` is detected immediately.
    try {
      if (OPEN_DIR_NOFOLLOW_FLAGS !== null) {
        gitMarkerFd = await open(gitMarkerPath, OPEN_NOFOLLOW_FLAGS);
        pinnedGitStat = await gitMarkerFd.stat({ bigint: true });
      } else {
        pinnedGitStat = await lstat(gitMarkerPath, { bigint: true });
      }
      if (pinnedGitStat.isSymbolicLink() || (!pinnedGitStat.isDirectory() && !pinnedGitStat.isFile())) {
        return { ok: false, token: "type-changed" };
      }
      if (pinnedGitStat.isDirectory()) {
        expectedRealGitDir = await realpath(gitMarkerPath);
      } else {
        // Regular `.git` gitfile (submodules & linked worktrees): always read strictly bounded bytes through a
        // verified regular-file handle (on Windows too, never unbounded `readFile`), parse per Git's exact
        // `setup.c:read_gitfile` rules (`gitdir: ` prefix + strip trailing `\r`/`\n` only from EOF), and pin
        // the resolved administrative directory so retargeting or replacing it fails closed.
        const GITFILE_MAX_BYTES = 8 * 1024;
        if (pinnedGitStat.size > BigInt(GITFILE_MAX_BYTES)) {
          return { ok: false, token: "dir-unreadable" };
        }
        if (gitMarkerFd === undefined) {
          gitMarkerFd = await open(gitMarkerPath, OPEN_NOFOLLOW_FLAGS);
          const openedGitStat = await gitMarkerFd.stat({ bigint: true });
          if (
            !openedGitStat.isFile() ||
            openedGitStat.isSymbolicLink() ||
            openedGitStat.size > BigInt(GITFILE_MAX_BYTES) ||
            ((pinnedGitStat.ino !== 0n || openedGitStat.ino !== 0n) &&
              (pinnedGitStat.dev !== openedGitStat.dev || pinnedGitStat.ino !== openedGitStat.ino)) ||
            openedGitStat.size !== pinnedGitStat.size ||
            openedGitStat.birthtimeNs !== pinnedGitStat.birthtimeNs ||
            openedGitStat.ctimeNs !== pinnedGitStat.ctimeNs ||
            openedGitStat.mtimeNs !== pinnedGitStat.mtimeNs
          ) {
            return { ok: false, token: "type-changed" };
          }
        }
        const buf = Buffer.alloc(GITFILE_MAX_BYTES + 1);
        let off = 0;
        while (off < buf.length) {
          const { bytesRead } = await gitMarkerFd.read(buf, off, buf.length - off, off);
          if (bytesRead <= 0) break;
          off += bytesRead;
        }
        if (off > GITFILE_MAX_BYTES) {
          return { ok: false, token: "dir-unreadable" };
        }
        const postReadGitStat = await gitMarkerFd.stat({ bigint: true });
        if (
          BigInt(off) !== postReadGitStat.size ||
          postReadGitStat.size !== pinnedGitStat.size ||
          postReadGitStat.ctimeNs !== pinnedGitStat.ctimeNs ||
          postReadGitStat.mtimeNs !== pinnedGitStat.mtimeNs
        ) {
          return { ok: false, token: "type-changed" };
        }
        const gitfileText = buf.subarray(0, off).toString("utf8");
        let end = gitfileText.length;
        while (end > 0 && (gitfileText[end - 1] === "\n" || gitfileText[end - 1] === "\r")) {
          end -= 1;
        }
        const strippedGitfile = gitfileText.slice(0, end);
        if (!strippedGitfile.startsWith("gitdir: ")) {
          return { ok: false, token: "dir-unreadable" };
        }
        const rawTarget = strippedGitfile.slice("gitdir: ".length);
        if (!rawTarget) {
          return { ok: false, token: "dir-unreadable" };
        }
        // Preserve the raw component sequence (e.g. `symlink/..`) without lexical `path.resolve` collapsing, and
        // qualify Windows drive-rooted targets (`\admin`, `/admin`) with the worktree's volume before `realpath()`.
        resolvedTargetGitDir = resolveGitfileTargetPath(expectedRealAbs, rawTarget);
        expectedRealGitDir = await realpath(resolvedTargetGitDir);
        if (OPEN_DIR_NOFOLLOW_FLAGS !== null) {
          gitDirFd = await open(expectedRealGitDir, OPEN_DIR_NOFOLLOW_FLAGS);
          pinnedTargetGitDirStat = await gitDirFd.stat({ bigint: true });
        } else {
          pinnedTargetGitDirStat = await lstat(expectedRealGitDir, { bigint: true });
        }
        if (!pinnedTargetGitDirStat.isDirectory() || pinnedTargetGitDirStat.isSymbolicLink()) {
          return { ok: false, token: "type-changed" };
        }
      }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null)?.code;
      if (code === "ENOTDIR" || code === "ELOOP") {
        return { ok: false, token: "type-changed" };
      }
      if (pinnedGitStat === null && code === "ENOENT") {
        // `.git` marker itself does not exist -> handled below after identity re-verification.
      } else {
        return { ok: false, token: "dir-unreadable" };
      }
    }

    if (pinnedGitStat === null) {
      // Re-verify pinned directory identity before accepting `D:plain`: if the directory disappeared or was
      // swapped during `.git` lookup, `ENOENT` must fail closed instead of returning a complete fingerprint.
      if (!(await verifyIdentity())) {
        return { ok: false, token: "type-changed" };
      }
      return { ok: true, token: "D:plain" };
    }

    if (hooks?.beforeGitRead) await hooks.beforeGitRead();
    if (!(await verifyIdentity())) {
      return { ok: false, token: "type-changed" };
    }

    try {
      // Query `--show-prefix`, `--show-toplevel`, and `--absolute-git-dir` independently and strip ONLY Git's single
      // terminating line break so valid POSIX pathnames containing newlines, trailing spaces, or `\r` stay verbatim.
      const [prefixOut, topOut, gitDirOut] = await Promise.all([
        runRead(["-C", abs, "rev-parse", "--show-prefix"]),
        runRead(["-C", abs, "rev-parse", "--show-toplevel"]),
        runRead(["-C", abs, "rev-parse", "--absolute-git-dir"]),
      ]);
      const rawPrefix = stripTrailingLineEnd(prefixOut.stdout);
      const rawTop = stripTrailingLineEnd(topOut.stdout);
      const rawGitDir = stripTrailingLineEnd(gitDirOut.stdout);
      if (!rawTop || !rawGitDir) return { ok: false, token: "dir-unreadable" };
      if (rawPrefix !== "") {
        if (!(await verifyIdentity())) return { ok: false, token: "type-changed" };
        return { ok: true, token: "D:plain" };
      }
      const gitRealTop = await realOrSelf(rawTop);
      if (!samePathText(gitRealTop, expectedRealAbs)) {
        return { ok: false, token: "type-changed" };
      }
      if (expectedRealGitDir === null) {
        return { ok: false, token: "dir-unreadable" };
      }
      const gitRealDir = await realOrSelf(rawGitDir);
      if (!samePathText(gitRealDir, expectedRealGitDir)) {
        return { ok: false, token: "type-changed" };
      }

      // Allow exit 1 ONLY for a valid nested repo with an unborn HEAD; exit 128 (corrupt/unreadable `.git`
      // or safe.directory refusal) throws and marks the fingerprint incomplete fail-closed.
      const nestedHead = stripTrailingLineEnd((await runRead(["-C", abs, "rev-parse", "--verify", "--quiet", "HEAD"], [1])).stdout);
      if (hooks?.afterGitRead) await hooks.afterGitRead();
      if (!(await verifyIdentity())) {
        return { ok: false, token: "type-changed" };
      }
      return { ok: true, token: nestedHead ? `D:${nestedHead}` : "D:unborn" };
    } catch (error) {
      if (signal?.aborted || (isGitError(error) && error.code === "TIMEOUT")) throw error;
      return { ok: false, token: "dir-unreadable" };
    }
  } catch (error) {
    if (signal?.aborted || (isGitError(error) && error.code === "TIMEOUT")) throw error;
    const code = (error as NodeJS.ErrnoException | null)?.code;
    if (code === "ENOTDIR" || code === "ELOOP") return { ok: false, token: "type-changed" };
    if (code === "ENOENT") return { ok: false, token: "missing" };
    return { ok: false, token: "dir-unreadable" };
  } finally {
    await gitDirFd?.close().catch(() => {});
    await gitMarkerFd?.close().catch(() => {});
    await dirFd?.close().catch(() => {});
  }
}

/** Safely reads an untracked regular file inside `cwd`, skipping symlinks and binary files. */
async function readUntrackedPreview(
  cwd: string,
  repoPath: string,
): Promise<{ binary: boolean; content: string; statKey: string; lines: number } | null> {
  const opened = await openVerifiedRegularFile(cwd, repoPath);
  if (opened.kind !== "file") return null;
  const { fd, stat: info } = opened;
  const statKey = `${info.size}:${Math.trunc(info.mtimeMs)}`;
  const maxRead = Math.max(BINARY_SNIFF_BYTES, AI_FILE_MAX_CHARS * 2);
  try {
    const buffer = Buffer.alloc(Math.min(Math.max(info.size, 1), maxRead));
    const { bytesRead } = await fd.read(buffer, 0, buffer.length, 0);
    const slice = buffer.subarray(0, bytesRead);
    const sniffEnd = Math.min(slice.length, BINARY_SNIFF_BYTES);
    for (let i = 0; i < sniffEnd; i++) {
      if (slice[i] === 0) return { binary: true, content: "", statKey, lines: 0 };
    }
    const decoded = slice.toString("utf8");
    const lines = decoded === "" ? 0 : decoded.split(/\r?\n/).length;
    return { binary: false, content: decoded, statKey, lines };
  } catch {
    return null;
  } finally {
    await fd.close().catch(() => {});
  }
}

export interface CollectedAiContext {
  branch: string | null;
  head: string | null;
  resolvedScope: AiResolvedScope;
  fingerprint: string;
  hasChanges: boolean;
  totalFiles: number;
  stagedCount: number;
  unstagedCount: number;
  untrackedCount: number;
  filesIncluded: number;
  filesSummarized: number;
  sensitiveSkipped: number;
  truncated: boolean;
  previousCommitMessage: string | null;
  recentCommits: string[];
  files: PromptFileEntry[];
  diffEvidence: string;
}

export interface CollectOptions {
  scope: AiCommitScope;
  /** Optional UI-displayed effective scope; rejects with STALE_STATE before collecting diffs if the index drifted. */
  expectedResolvedScope?: AiResolvedScope;
  amend: boolean;
  includeUntrackedContent: boolean;
  signal?: AbortSignal;
  /** Shared collection budget in ms (defaults to AI_COLLECT_TIMEOUT_MS). */
  timeoutMs?: number;
  /** When false, collects metadata + file-level fingerprint without bounded diff patches. Defaults to true. */
  includePatches?: boolean;
  /** Lightweight index/scope count probe only: skips file content hashing, untracked previews, and diff patches. */
  scopeOnly?: boolean;
}

const SAFE_DIFF_FLAGS = ["--no-ext-diff", "--no-textconv", "--no-color", "--find-renames"] as const;

export async function collectAiCommitContext(tools: GitTools, options: CollectOptions): Promise<CollectedAiContext> {
  const deadlineAt = Date.now() + Math.max(500, options.timeoutMs ?? AI_COLLECT_TIMEOUT_MS);
  const { signal } = options;
  const remainingMs = (): number => {
    if (signal?.aborted) throw new GitError("AI_CANCELLED", "Commit message generation was cancelled");
    const left = deadlineAt - Date.now();
    if (left <= 0) throw new GitError("TIMEOUT", "Timed out while collecting Git diff context");
    return left;
  };
  const runRead = (args: readonly string[], accept: readonly number[] = []) =>
    tools.git(["-c", "core.quotepath=false", ...args], { kind: "read", accept, timeoutMs: remainingMs(), signal });

  const { records, cut: statusCut } = await readPorcelain(tools, "all", { timeoutMs: remainingMs(), signal });
  const status = parseStatusRecords(records);
  let stagedCount = status.staged.length;
  const untrackedFiles = status.changes.filter((entry) => entry.status === "?");
  const unstagedCount = status.changes.length - untrackedFiles.length;
  const untrackedCount = untrackedFiles.length;

  // Independently verify staged index presence when status hit the 10k cap (or on auto resolution)
  // so an overflowing untracked tree never hides staged changes and expands Auto -> All.
  if (stagedCount === 0 && (statusCut || options.scope === "auto")) {
    if (status.head !== null) {
      const probe = await runRead(["diff", "--cached", "--quiet"], [1]);
      if (probe.code === 1) stagedCount = 1;
    } else {
      const stagedOut = await runRead(["ls-files", "--cached", "-z"]);
      if (stagedOut.stdout.length > 0) stagedCount = 1;
    }
  }

  const resolvedScope = resolveCommitScope(options.scope, options.amend, {
    stagedCount,
    unstagedCount,
    untrackedCount,
  });

  if (options.expectedResolvedScope !== undefined && resolvedScope !== options.expectedResolvedScope) {
    throw new GitError(
      "STALE_STATE",
      `Commit scope changed from ${options.expectedResolvedScope} to ${resolvedScope}; refresh and try again`,
    );
  }

  let emptyTree: string | null = null;
  const getEmptyTree = async () => {
    if (emptyTree === null) {
      emptyTree = (await tools.git(["hash-object", "-t", "tree", "--stdin"], { kind: "read", stdin: "", timeoutMs: remainingMs(), signal })).stdout.trim();
    }
    return emptyTree;
  };

  let previousCommitMessage: string | null = null;
  let diffBaseArgs: string[] = [];
  let diffSides: { oldSide: DiffSideSpec; newSide: DiffSideSpec } = { oldSide: { kind: "empty" }, newSide: { kind: "worktree" } };
  let includeUntracked = false;

  if (resolvedScope === "amend") {
    if (status.head === null) {
      throw new GitError("NOTHING_TO_COMMIT", "There is no commit to amend yet");
    }
    previousCommitMessage = redactContent((await runRead(["log", "-1", "--format=%B", "HEAD", "--"])).stdout.trim().slice(0, MESSAGE_MAX));
    const parentHash = (await runRead(["rev-parse", "--verify", "--quiet", "HEAD^1"], [1])).stdout.trim();
    const base = parentHash || (await getEmptyTree());
    const amendOldSide: DiffSideSpec = parentHash ? { kind: "revision", rev: parentHash } : { kind: "empty" };
    if (stagedCount > 0) {
      diffBaseArgs = ["diff", "--cached", ...SAFE_DIFF_FLAGS, base];
      diffSides = { oldSide: amendOldSide, newSide: { kind: "revision", rev: "" } };
    } else if (options.scope === "all" && (unstagedCount > 0 || untrackedCount > 0)) {
      diffBaseArgs = ["diff", ...SAFE_DIFF_FLAGS, base];
      diffSides = { oldSide: amendOldSide, newSide: { kind: "worktree" } };
      includeUntracked = true;
    } else {
      diffBaseArgs = ["diff", ...SAFE_DIFF_FLAGS, base, "HEAD"];
      diffSides = { oldSide: amendOldSide, newSide: { kind: "revision", rev: "HEAD" } };
    }
  } else if (resolvedScope === "staged") {
    if (status.head === null) {
      diffBaseArgs = ["diff", "--cached", ...SAFE_DIFF_FLAGS, await getEmptyTree()];
      diffSides = { oldSide: { kind: "empty" }, newSide: { kind: "revision", rev: "" } };
    } else {
      diffBaseArgs = ["diff", "--cached", ...SAFE_DIFF_FLAGS];
      diffSides = { oldSide: { kind: "revision", rev: "HEAD" }, newSide: { kind: "revision", rev: "" } };
    }
  } else if (resolvedScope === "unstaged") {
    diffBaseArgs = ["diff", ...SAFE_DIFF_FLAGS];
    diffSides = { oldSide: { kind: "revision", rev: "" }, newSide: { kind: "worktree" } };
    includeUntracked = true;
  } else {
    // "all": single diff against HEAD (or empty tree) avoids double-counting files that are both staged and modified.
    const base = status.head ?? (await getEmptyTree());
    diffBaseArgs = ["diff", ...SAFE_DIFF_FLAGS, base];
    diffSides = {
      oldSide: status.head ? { kind: "revision", rev: status.head } : { kind: "empty" },
      newSide: { kind: "worktree" },
    };
    includeUntracked = true;
  }

  if (options.scopeOnly) {
    const nameStatusOut = await runRead([...diffBaseArgs, "--name-status", "-z"]);
    const trackedEntries = parseNameStatusZ(nameStatusOut.stdout);
    let totalFiles = trackedEntries.length;
    if (includeUntracked) {
      const trackedPaths = new Set(trackedEntries.map((entry) => entry.path));
      for (const file of untrackedFiles) {
        if (!trackedPaths.has(file.path)) totalFiles++;
      }
    }
    return {
      branch: status.branch,
      head: status.head,
      resolvedScope,
      fingerprint: "",
      hasChanges: totalFiles > 0,
      totalFiles,
      stagedCount: resolvedScope === "staged" ? trackedEntries.length : status.staged.length > 0 ? status.staged.length : stagedCount,
      unstagedCount,
      untrackedCount,
      filesIncluded: 0,
      filesSummarized: 0,
      sensitiveSkipped: 0,
      truncated: statusCut,
      previousCommitMessage,
      recentCommits: [],
      files: [],
      diffEvidence: "",
    };
  }

  const [nameStatusOut, numstatOut, rawHashOut, recentOut] = await Promise.all([
    runRead([...diffBaseArgs, "--name-status", "-z"]),
    runRead([...diffBaseArgs, "--numstat", "-z"]),
    runRead([...diffBaseArgs, "--raw", "-z"]),
    status.head !== null
      ? runRead(["log", `-n${AI_RECENT_COMMITS_MAX}`, "--format=%s"], [128])
      : Promise.resolve({ stdout: "", stderr: "", code: 0 }),
  ]);

  const trackedEntries = parseNameStatusZ(nameStatusOut.stdout);
  const numstats = parseNumstatZ(numstatOut.stdout);
  const allEntries: DiffEntry[] = trackedEntries.map((entry) => {
    const st = numstats.get(entry.path);
    return {
      ...entry,
      additions: st?.additions,
      deletions: st?.deletions,
      binary: st?.binary,
    };
  });

  if (includeUntracked) {
    const byPath = new Map<string, number>();
    for (let i = 0; i < allEntries.length; i++) byPath.set(allEntries[i].path, i);
    for (const file of untrackedFiles) {
      const existingIdx = byPath.get(file.path);
      if (existingIdx === undefined) {
        byPath.set(file.path, allEntries.length);
        allEntries.push({ path: file.path, status: "?", untracked: true });
      } else if (allEntries[existingIdx].status === "D") {
        // Staged deletion whose path was recreated on disk: represent the replacement file instead of a pure deletion.
        allEntries[existingIdx] = {
          path: file.path,
          status: "M",
          untracked: true,
          note: "recreated in working tree",
        };
      }
    }
  }

  const fingerprintHash = createHash("sha1");
  fingerprintHash.update(`${resolvedScope}\0${status.head ?? ""}\0${status.branch ?? ""}\0${options.includeUntrackedContent ? "1" : "0"}\0`);
  fingerprintHash.update(rawHashOut.stdout);

  // Stream-hash complete working-tree file contents (and exact symlink targets) through the verified O_NOFOLLOW
  // descriptor where `git diff --raw` prints 0000..., subject to per-file (16 MiB) and aggregate (32 MiB) budgets.
  // Any unreadable entry, failed readlink, premature EOF / concurrent size change, truncated untracked status list,
  // or exceeded byte budget marks verification incomplete (`""`) and stops hashing immediately so generation still
  // retains bounded diff evidence while Apply prompts for explicit confirmation.
  const FINGERPRINT_FULL_HASH_MAX_BYTES = 16 * 1024 * 1024;
  const FINGERPRINT_TOTAL_MAX_BYTES = 32 * 1024 * 1024;
  const FINGERPRINT_CHUNK_BYTES = 64 * 1024;
  let fingerprintIncomplete = includeUntracked && statusCut;
  let totalFingerprintBytes = 0;

  const directoryOnlyFingerprint = async (repoPath: string): Promise<string> => {
    if (fingerprintIncomplete) return "skipped";
    remainingMs();
    if (signal?.aborted) throw new GitError("UNKNOWN", "AI commit context collection was cancelled");
    const res = await fingerprintNestedDirectory(tools.cwd, repoPath, runRead, signal);
    if (!res.ok) fingerprintIncomplete = true;
    return res.token;
  };

  const contentFingerprint = async (repoPath: string): Promise<string> => {
    if (fingerprintIncomplete) return "skipped";
    remainingMs();
    if (signal?.aborted) throw new GitError("UNKNOWN", "AI commit context collection was cancelled");
    const opened = await openVerifiedRegularFile(tools.cwd, repoPath);
    if (opened.kind === "missing") return "missing";
    if (opened.kind === "directory") return directoryOnlyFingerprint(repoPath);
    if (opened.kind === "symlink") {
      try {
        const target = await readlink(opened.abs);
        return `L:${target}`;
      } catch {
        fingerprintIncomplete = true;
        return "unreadable";
      }
    }
    if (opened.kind !== "file") {
      fingerprintIncomplete = true;
      return opened.kind;
    }
    const { fd, stat: info } = opened;
    try {
      if (info.size > FINGERPRINT_FULL_HASH_MAX_BYTES || totalFingerprintBytes + info.size > FINGERPRINT_TOTAL_MAX_BYTES) {
        fingerprintIncomplete = true;
        return "oversized";
      }
      totalFingerprintBytes += info.size;
      const hash = createHash("sha1");
      hash.update(`${info.size}:`);
      const buf = Buffer.allocUnsafe(Math.min(Math.max(info.size, 1), FINGERPRINT_CHUNK_BYTES));
      let offset = 0;
      while (offset < info.size) {
        remainingMs();
        if (signal?.aborted) throw new GitError("UNKNOWN", "AI commit context collection was cancelled");
        const toRead = Math.min(buf.length, info.size - offset);
        const { bytesRead } = await fd.read(buf, 0, toRead, offset);
        if (bytesRead <= 0) {
          fingerprintIncomplete = true;
          return "incomplete";
        }
        hash.update(buf.subarray(0, bytesRead));
        offset += bytesRead;
      }
      const postStat = await fd.stat();
      if (offset !== info.size || postStat.size !== info.size) {
        fingerprintIncomplete = true;
        return "incomplete";
      }
      return `F:${info.size}:${hash.digest("hex")}`;
    } catch (error) {
      if (isGitError(error)) throw error;
      fingerprintIncomplete = true;
      return "unreadable";
    } finally {
      await fd.close().catch(() => {});
    }
  };

  if (includeUntracked && !fingerprintIncomplete) {
    for (const entry of allEntries) {
      if (fingerprintIncomplete) break;
      if (entry.untracked && !options.includeUntrackedContent) {
        if (entry.path.endsWith("/")) {
          // Opted-out untracked nested repo directories (`path/`) hash only their directory gitlink `HEAD`
          // via a directory-only check (never opening regular files if replaced concurrently).
          fingerprintHash.update(`U:${entry.status}:${entry.path}:${await directoryOnlyFingerprint(entry.path)}\0`);
        } else {
          // Opted-out untracked regular files appear in the manifest by path only; never open/hash their bodies.
          fingerprintHash.update(`U:${entry.status}:${entry.path}\0`);
        }
        continue;
      }
      fingerprintHash.update(`W:${entry.status}:${entry.path}:${await contentFingerprint(entry.path)}\0`);
    }
  }

  let sensitiveSkipped = 0;
  let filesSummarized = 0;
  let truncated = statusCut;

  const promptFiles: PromptFileEntry[] = [];
  const trackedForPatch: DiffEntry[] = [];
  const untrackedForPreview: DiffEntry[] = [];

  for (const entry of allEntries) {
    if (isSensitiveEntry(entry)) {
      sensitiveSkipped++;
      promptFiles.push({
        path: entry.path,
        from: entry.from,
        status: entry.status,
        note: "sensitive file omitted",
      });
      continue;
    }
    if (entry.binary || isSummaryOnlyPath(entry.path)) {
      filesSummarized++;
      promptFiles.push({
        path: entry.path,
        from: entry.from,
        status: entry.status,
        additions: entry.additions,
        deletions: entry.deletions,
        binary: entry.binary,
        note: entry.binary ? "binary" : "summary only",
      });
      continue;
    }
    const promptEntry: PromptFileEntry = {
      path: entry.path,
      from: entry.from,
      status: entry.status,
      additions: entry.additions,
      deletions: entry.deletions,
      ...(entry.note ? { note: entry.note } : {}),
    };
    promptFiles.push(promptEntry);
    if (entry.untracked) {
      if (options.includeUntrackedContent) {
        untrackedForPreview.push(entry);
      } else {
        filesSummarized++;
      }
    } else {
      trackedForPatch.push(entry);
    }
  }

  // Sort detailed candidates by priority (source code before docs/tests, smaller diffs before massive ones).
  const candidateEntries = [...trackedForPatch, ...untrackedForPreview].sort((a, b) => filePriority(a) - filePriority(b));
  const selectedCandidates = candidateEntries.slice(0, AI_DETAILED_FILES_MAX);
  if (candidateEntries.length > AI_DETAILED_FILES_MAX) {
    truncated = true;
    filesSummarized += candidateEntries.length - AI_DETAILED_FILES_MAX;
  }

  const diffBlocks: string[] = [];
  const rawPatchDigests: string[] = [];
  let remainingBudget = AI_DIFF_MAX_CHARS;
  let filesIncluded = 0;

  if (options.includePatches !== false) {
    for (const entry of selectedCandidates) {
      remainingMs();
      if (entry.untracked) {
        const preview = options.includeUntrackedContent ? await readUntrackedPreview(tools.cwd, entry.path) : null;
        if (!options.includeUntrackedContent || !preview) {
          filesSummarized++;
          continue;
        }
        if (preview.binary) {
          filesSummarized++;
          const matching = promptFiles.find((item) => item.path === entry.path);
          if (matching) {
            matching.binary = true;
            matching.note = "binary";
          }
          continue;
        }
        const matching = promptFiles.find((item) => item.path === entry.path);
        if (matching) matching.additions = preview.lines;
        if (remainingBudget <= 0) {
          truncated = true;
          filesSummarized++;
          continue;
        }
        const cap = Math.min(AI_FILE_MAX_CHARS, remainingBudget);
        const bounded = clipRedactedText(preview.content, cap, redactModeForPath(entry.path));
        const clipped = bounded.clipped ? `${bounded.text}\n... [truncated]` : bounded.text;
        if (bounded.clipped) truncated = true;
        const formatted = [
          `diff --git a/${entry.path} b/${entry.path}`,
          entry.note ? `file (${entry.note})` : "new file (untracked)",
          ...clipped.split(/\r?\n/).map((line) => `+${line}`),
        ].join("\n");
        diffBlocks.push(formatted);
        remainingBudget -= formatted.length;
        filesIncluded++;
      } else {
        if (remainingBudget <= 0) {
          truncated = true;
          filesSummarized++;
          continue;
        }
        const cap = Math.min(AI_FILE_MAX_CHARS, remainingBudget);
        const streamed = await streamFilePatch(tools, diffBaseArgs, diffSides, entry, cap, remainingMs, signal);
        if (streamed.rawDigest) rawPatchDigests.push(`${entry.path}:${streamed.rawDigest}`);
        if (streamed.truncated) truncated = true;
        if (!streamed.text) {
          if ((entry.additions ?? 0) > 0 || (entry.deletions ?? 0) > 0) {
            truncated = true;
          }
          filesSummarized++;
          continue;
        }
        const clipped = streamed.truncated ? `${streamed.text}\n... [truncated]` : streamed.text;
        diffBlocks.push(clipped);
        remainingBudget -= clipped.length;
        filesIncluded++;
      }
    }
  } else {
    filesIncluded = selectedCandidates.length;
  }

  const diffEvidence = diffBlocks.join("\n\n");
  // Fold both the bounded evidence and daemon-local raw patch digests into the fingerprint so same-length edits
  // inside middle hunks OR inside omitted hunks (>256 KiB / combined conflicts) always invalidate stale suggestions.
  fingerprintHash.update(`\0E:${diffEvidence}\0R:${rawPatchDigests.join("\0")}`);

  const recentCommits = recentOut.stdout
    .split(/\r?\n/)
    .map((line) => redactContent(line.trim()))
    .filter(Boolean)
    .slice(0, AI_RECENT_COMMITS_MAX);

  return {
    branch: status.branch,
    head: status.head,
    resolvedScope,
    fingerprint: fingerprintIncomplete ? "" : fingerprintHash.digest("hex"),
    hasChanges: allEntries.length > 0,
    totalFiles: allEntries.length,
    stagedCount: status.staged.length > 0 ? status.staged.length : stagedCount,
    unstagedCount,
    untrackedCount,
    filesIncluded,
    filesSummarized,
    sensitiveSkipped,
    truncated,
    previousCommitMessage,
    recentCommits,
    files: promptFiles,
    diffEvidence,
  };
}

export interface SecretScanScopeResult {
  resolvedScope: "staged" | "all" | "unstaged";
  filesScanned: number;
  truncated: boolean;
  findings: AiSecretFinding[];
}

async function readAddedLinesForTrackedFile(
  tools: GitTools,
  diffBaseArgs: readonly string[],
  entry: DiffEntry,
  remainingMs: () => number,
  signal?: AbortSignal,
): Promise<{ addedLines: AddedDiffLine[]; truncated: boolean }> {
  const literalPaths = entry.from && entry.from !== entry.path ? [entry.from, entry.path] : [entry.path];
  const args = [
    "-c",
    "core.quotepath=false",
    "-c",
    "diff.suppressBlankEmpty=false",
    "--literal-pathspecs",
    ...diffBaseArgs,
    "-U0",
    "--",
    ...literalPaths,
  ];
  const lines: string[] = [];
  let bytes = 0;
  let clipped = false;
  try {
    const { stopped } = await tools.stream(args, {
      kind: "read",
      delimiter: "\n",
      timeoutMs: remainingMs(),
      maxBytes: AI_SECRET_SCAN_FILE_BYTES + 16 * 1024,
      signal,
      onRecord: (rawLine) => {
        const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
        const lineBytes = Buffer.byteLength(line, "utf8") + 1;
        if (bytes + lineBytes > AI_SECRET_SCAN_FILE_BYTES) {
          clipped = true;
          return false;
        }
        bytes += lineBytes;
        lines.push(line);
        return true;
      },
    });
    if (stopped) clipped = true;
  } catch (error) {
    if (isGitError(error) && error.code === "OUTPUT_TOO_LARGE") {
      clipped = true;
    } else {
      throw error;
    }
  }
  return { addedLines: extractUnifiedAddedLines(lines), truncated: clipped };
}

async function readUntrackedLinesForSecretScan(
  cwd: string,
  repoPath: string,
): Promise<{ addedLines: AddedDiffLine[]; truncated: boolean } | null> {
  const opened = await openVerifiedRegularFile(cwd, repoPath);
  if (opened.kind !== "file") return null;
  const { fd, stat: info } = opened;
  const toRead = Math.min(info.size, AI_SECRET_SCAN_FILE_BYTES);
  const clipped = info.size > AI_SECRET_SCAN_FILE_BYTES;
  try {
    if (toRead === 0) return { addedLines: [], truncated: false };
    const buf = Buffer.alloc(toRead);
    let offset = 0;
    while (offset < toRead) {
      const { bytesRead } = await fd.read(buf, offset, toRead - offset, offset);
      if (bytesRead <= 0) break;
      offset += bytesRead;
    }
    const slice = buf.subarray(0, offset);
    const sniffEnd = Math.min(slice.length, BINARY_SNIFF_BYTES);
    for (let i = 0; i < sniffEnd; i++) {
      if (slice[i] === 0) return { addedLines: [], truncated: false };
    }
    const decoded = slice.toString("utf8");
    const rawLines = decoded.split("\n").map((line) => (line.endsWith("\r") ? line.slice(0, -1) : line));
    return {
      addedLines: rawLines.map((text, idx) => ({ line: idx + 1, text })),
      truncated: clipped,
    };
  } catch {
    return null;
  } finally {
    await fd.close().catch(() => {});
  }
}

/**
 * Scans added diff lines and sensitive paths strictly inside the daemon (zero LLM calls, zero raw secrets returned).
 * Works even when AI commit generation is disabled or no Paseo AI provider is configured.
 */
export async function scanSecretsForScope(
  tools: GitTools,
  options: { scope: AiCommitScope; includeUntracked: boolean; timeoutMs?: number; signal?: AbortSignal },
): Promise<SecretScanScopeResult> {
  const deadlineAt = Date.now() + Math.max(500, options.timeoutMs ?? AI_COLLECT_TIMEOUT_MS);
  const { signal } = options;
  const remainingMs = (): number => {
    if (signal?.aborted) throw new GitError("AI_CANCELLED", "Secret scan was cancelled");
    const left = deadlineAt - Date.now();
    if (left <= 0) throw new GitError("TIMEOUT", "Timed out while scanning changes for secrets");
    return left;
  };
  const runRead = (args: readonly string[], accept: readonly number[] = []) =>
    tools.git(["-c", "core.quotepath=false", ...args], { kind: "read", accept, timeoutMs: remainingMs(), signal });

  const { records, cut: statusCut } = await readPorcelain(tools, "all", { timeoutMs: remainingMs(), signal });
  const status = parseStatusRecords(records);
  let stagedCount = status.staged.length;
  const untrackedFiles = status.changes.filter((entry) => entry.status === "?");
  const unstagedCount = status.changes.length - untrackedFiles.length;
  const untrackedCount = untrackedFiles.length;

  if (stagedCount === 0 && (statusCut || options.scope === "auto")) {
    if (status.head !== null) {
      const probe = await runRead(["diff", "--cached", "--quiet"], [1]);
      if (probe.code === 1) stagedCount = 1;
    } else {
      const stagedOut = await runRead(["ls-files", "--cached", "-z"]);
      if (stagedOut.stdout.length > 0) stagedCount = 1;
    }
  }

  const resolvedScope = resolveCommitScope(options.scope, false, {
    stagedCount,
    unstagedCount,
    untrackedCount,
  }) as "staged" | "all" | "unstaged";

  const scanInputs: SecretScanFileInput[] = [];
  let truncated = statusCut;
  let filesScanned = 0;

  const canScanMore = (): boolean => {
    if (filesScanned >= AI_SECRET_SCAN_FILES_MAX) {
      truncated = true;
      return false;
    }
    return true;
  };

  if (resolvedScope === "staged" || resolvedScope === "all") {
    let stagedBaseArgs: string[];
    if (status.head === null) {
      const emptyTree = (
        await tools.git(["hash-object", "-t", "tree", "--stdin"], {
          kind: "read",
          stdin: "",
          timeoutMs: remainingMs(),
          signal,
        })
      ).stdout.trim();
      stagedBaseArgs = ["diff", "--cached", ...SAFE_DIFF_FLAGS, emptyTree];
    } else {
      stagedBaseArgs = ["diff", "--cached", ...SAFE_DIFF_FLAGS];
    }
    const stagedNames = parseNameStatusZ((await runRead([...stagedBaseArgs, "--name-status", "-z"])).stdout);
    for (const entry of stagedNames) {
      if (entry.status === "D") continue;
      if (!canScanMore()) break;
      filesScanned += 1;
      if (isSensitiveEntry(entry)) {
        scanInputs.push({ path: entry.path, source: "staged", sensitivePath: true, addedLines: [] });
        continue;
      }
      const patch = await readAddedLinesForTrackedFile(tools, stagedBaseArgs, entry, remainingMs, signal);
      if (patch.truncated) truncated = true;
      scanInputs.push({ path: entry.path, source: "staged", addedLines: patch.addedLines });
    }
  }

  if (resolvedScope === "unstaged" || resolvedScope === "all") {
    const unstagedBaseArgs = ["diff", ...SAFE_DIFF_FLAGS];
    const unstagedNames = parseNameStatusZ((await runRead([...unstagedBaseArgs, "--name-status", "-z"])).stdout);
    for (const entry of unstagedNames) {
      if (entry.status === "D") continue;
      if (!canScanMore()) break;
      filesScanned += 1;
      if (isSensitiveEntry(entry)) {
        scanInputs.push({ path: entry.path, source: "changes", sensitivePath: true, addedLines: [] });
        continue;
      }
      const patch = await readAddedLinesForTrackedFile(tools, unstagedBaseArgs, entry, remainingMs, signal);
      if (patch.truncated) truncated = true;
      scanInputs.push({ path: entry.path, source: "changes", addedLines: patch.addedLines });
    }
    if (options.includeUntracked) {
      for (const file of untrackedFiles) {
        if (file.path.endsWith("/")) continue;
        if (!canScanMore()) break;
        filesScanned += 1;
        if (isSensitivePath(file.path)) {
          scanInputs.push({ path: file.path, source: "changes", sensitivePath: true, addedLines: [] });
          continue;
        }
        const read = await readUntrackedLinesForSecretScan(tools.cwd, file.path);
        if (!read) continue;
        if (read.truncated) truncated = true;
        scanInputs.push({ path: file.path, source: "changes", addedLines: read.addedLines });
      }
    }
  }

  const scanned = scanFilesForSecrets(scanInputs, AI_SECRET_FINDINGS_MAX);
  return {
    resolvedScope,
    filesScanned,
    truncated: truncated || scanned.truncated,
    findings: scanned.findings,
  };
}

export interface CollectedAiHistoryContext {
  kind: "commit" | "compare";
  label: string;
  base?: string;
  commitHeader?: string;
  commitMessage?: string;
  commits: string[];
  commitCount: number;
  files: PromptFileEntry[];
  totalFiles: number;
  filesIncluded: number;
  filesSummarized: number;
  sensitiveSkipped: number;
  truncated: boolean;
  diffEvidence: string;
}

/**
 * Collects bounded, two-sided full-file redacted Git history context for a single commit or a revision comparison
 * (`direct` or `merge-base`), skipping sensitive files and summarizing binary/lockfile artifacts.
 */
export async function collectAiHistoryContext(
  tools: GitTools,
  options: { target: AiExplainTarget; timeoutMs?: number; signal?: AbortSignal },
): Promise<CollectedAiHistoryContext> {
  const deadlineAt = Date.now() + Math.max(500, options.timeoutMs ?? AI_COLLECT_TIMEOUT_MS);
  const { signal, target } = options;
  const remainingMs = (): number => {
    if (signal?.aborted) throw new GitError("AI_CANCELLED", "AI analysis was cancelled");
    const left = deadlineAt - Date.now();
    if (left <= 0) throw new GitError("TIMEOUT", "Timed out while collecting Git history context");
    return left;
  };
  const runRead = (args: readonly string[], accept: readonly number[] = []) =>
    tools.git(["-c", "core.quotepath=false", ...args], { kind: "read", accept, timeoutMs: remainingMs(), signal });

  let diffBaseArgs: string[];
  let diffSides: { oldSide: DiffSideSpec; newSide: DiffSideSpec };
  let label: string;
  let base: string | undefined;
  let commitHeader: string | undefined;
  let commitMessage: string | undefined;
  let commits: string[] = [];
  let commitCount = 0;
  let truncated = false;

  if (target.kind === "commit") {
    const rev = await assertRevision(tools.cwd, target.hash);
    const resolved = (await runRead(["rev-parse", "--verify", "--quiet", "--end-of-options", `${rev}^{commit}`], [1])).stdout.trim();
    if (!resolved) {
      throw new GitError("INVALID_ARGUMENT", `Commit '${target.hash}' was not found`);
    }
    const parentHash = (await runRead(["rev-parse", "--verify", "--quiet", "--end-of-options", `${resolved}^1`], [1])).stdout.trim();
    const oldRev = parentHash
      ? parentHash
      : (await tools.git(["hash-object", "-t", "tree", "--stdin"], { kind: "read", stdin: "", timeoutMs: remainingMs(), signal })).stdout.trim();
    diffBaseArgs = ["diff", ...SAFE_DIFF_FLAGS, oldRev, resolved];
    diffSides = {
      oldSide: parentHash ? { kind: "revision", rev: parentHash } : { kind: "empty" },
      newSide: { kind: "revision", rev: resolved },
    };
    const metaOut = (await runRead(["show", "-s", "--format=%H%x00%an%x00%aI%x00%B", "--end-of-options", resolved])).stdout;
    const [fullHash = resolved, author = "", date = "", rawBody = ""] = metaOut.split("\0");
    label = fullHash.slice(0, 12);
    commitHeader = redactContent(`${fullHash.slice(0, 12)} · ${author} · ${date}`.trim());
    commitMessage = redactContent(rawBody.trim().slice(0, MESSAGE_MAX));
    const subject = commitMessage.split(/\r?\n/)[0]?.trim() ?? "";
    if (subject) commits = [`${fullHash.slice(0, 7)} ${subject}`];
    commitCount = 1;
  } else {
    const fromRev = await assertRevision(tools.cwd, target.from);
    const toRev = await assertRevision(tools.cwd, target.to);
    const [fromHash, toHash] = await Promise.all([
      runRead(["rev-parse", "--verify", "--quiet", "--end-of-options", `${fromRev}^{commit}`], [1]).then((r) => r.stdout.trim()),
      runRead(["rev-parse", "--verify", "--quiet", "--end-of-options", `${toRev}^{commit}`], [1]).then((r) => r.stdout.trim()),
    ]);
    if (!fromHash || !toHash) {
      throw new GitError("INVALID_ARGUMENT", "One or both compared revisions were not found");
    }
    let effectiveFrom = fromHash;
    if (target.mode === "merge-base") {
      const mergedBase = (await runRead(["merge-base", "--end-of-options", fromHash, toHash], [1])).stdout.trim();
      if (mergedBase) {
        effectiveFrom = mergedBase;
        base = mergedBase;
      }
    }
    diffBaseArgs = ["diff", ...SAFE_DIFF_FLAGS, effectiveFrom, toHash];
    diffSides = {
      oldSide: { kind: "revision", rev: effectiveFrom },
      newSide: { kind: "revision", rev: toHash },
    };
    label = `${target.from}..${target.to}`;
    const [countOut, logOut] = await Promise.all([
      runRead(["rev-list", "--count", "--end-of-options", `${effectiveFrom}..${toHash}`], [1]),
      runRead([
        "log",
        `--max-count=${AI_RANGE_COMMITS_MAX + 1}`,
        "--format=%h%x09%s",
        "--end-of-options",
        `${effectiveFrom}..${toHash}`,
      ], [1]),
    ]);
    const parsedLines = logOut.stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
    if (parsedLines.length > AI_RANGE_COMMITS_MAX) {
      truncated = true;
    }
    commits = parsedLines.slice(0, AI_RANGE_COMMITS_MAX).map((line) => redactContent(line.replace("\t", " ")));
    const exactCount = Number(countOut.stdout.trim());
    commitCount = Number.isFinite(exactCount) && exactCount >= 0 ? exactCount : commits.length;
  }

  const [nameStatusOut, numstatOut] = await Promise.all([
    runRead([...diffBaseArgs, "--name-status", "-z"]),
    runRead([...diffBaseArgs, "--numstat", "-z"]),
  ]);
  const trackedEntries = parseNameStatusZ(nameStatusOut.stdout);
  const numstats = parseNumstatZ(numstatOut.stdout);
  const allEntries: DiffEntry[] = trackedEntries.map((entry) => {
    const st = numstats.get(entry.path);
    return {
      ...entry,
      additions: st?.additions,
      deletions: st?.deletions,
      binary: st?.binary,
    };
  });

  let sensitiveSkipped = 0;
  let filesSummarized = 0;
  const promptFiles: PromptFileEntry[] = [];
  const patchCandidates: DiffEntry[] = [];

  for (const entry of allEntries) {
    if (isSensitiveEntry(entry)) {
      sensitiveSkipped += 1;
      promptFiles.push({
        path: entry.path,
        from: entry.from,
        status: entry.status,
        note: "sensitive file omitted",
      });
      continue;
    }
    if (entry.binary || isSummaryOnlyPath(entry.path)) {
      filesSummarized += 1;
      promptFiles.push({
        path: entry.path,
        from: entry.from,
        status: entry.status,
        additions: entry.additions,
        deletions: entry.deletions,
        binary: entry.binary,
        note: entry.binary ? "binary" : "summary only",
      });
      continue;
    }
    promptFiles.push({
      path: entry.path,
      from: entry.from,
      status: entry.status,
      additions: entry.additions,
      deletions: entry.deletions,
    });
    patchCandidates.push(entry);
  }

  patchCandidates.sort((a, b) => filePriority(a) - filePriority(b));
  const selected = patchCandidates.slice(0, AI_DETAILED_FILES_MAX);
  if (patchCandidates.length > AI_DETAILED_FILES_MAX) {
    truncated = true;
    filesSummarized += patchCandidates.length - AI_DETAILED_FILES_MAX;
  }

  const diffBlocks: string[] = [];
  let remainingBudget = AI_DIFF_MAX_CHARS;
  let filesIncluded = 0;

  for (const entry of selected) {
    remainingMs();
    if (remainingBudget <= 0) {
      truncated = true;
      filesSummarized += 1;
      continue;
    }
    const cap = Math.min(AI_FILE_MAX_CHARS, remainingBudget);
    const streamed = await streamFilePatch(tools, diffBaseArgs, diffSides, entry, cap, remainingMs, signal);
    if (streamed.truncated) truncated = true;
    if (!streamed.text) {
      if ((entry.additions ?? 0) > 0 || (entry.deletions ?? 0) > 0) truncated = true;
      filesSummarized += 1;
      continue;
    }
    const block = streamed.truncated ? `${streamed.text}\n... [truncated]` : streamed.text;
    diffBlocks.push(block);
    remainingBudget -= block.length;
    filesIncluded += 1;
  }

  return {
    kind: target.kind,
    label,
    ...(base ? { base } : {}),
    ...(commitHeader ? { commitHeader } : {}),
    ...(commitMessage ? { commitMessage } : {}),
    commits,
    commitCount,
    files: promptFiles,
    totalFiles: allEntries.length,
    filesIncluded,
    filesSummarized,
    sensitiveSkipped,
    truncated,
    diffEvidence: diffBlocks.join("\n\n"),
  };
}
