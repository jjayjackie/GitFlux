// Read-only Git diff & workspace context collector for AI commit message generation.
//
// Never writes to the Git index or working tree, never takes the repository write lock, always passes
// `--no-ext-diff --no-textconv --no-color --find-renames`, filters sensitive files and noisy lockfiles/minified
// artifacts before asking Git for patches, reads untracked files symlink-safely via `resolveInside` + `lstat`,
// redacts secrets with `redact()`, and computes a content-sensitive SHA-1 fingerprint so stale suggestions are detected.

import { createHash } from "node:crypto";
import { lstat, open } from "node:fs/promises";
import { basename } from "node:path";
import {
  AI_COLLECT_TIMEOUT_MS,
  AI_DETAILED_FILES_MAX,
  AI_DIFF_MAX_CHARS,
  AI_FILE_MAX_CHARS,
  AI_RECENT_COMMITS_MAX,
  BINARY_SNIFF_BYTES,
  MESSAGE_MAX,
} from "../shared/limits.ts";
import type { AiResolvedScope } from "../shared/rpc/ai.ts";
import type { AiCommitScope } from "../shared/settings.ts";
import type { PromptFileEntry } from "./aiPrompt.ts";
import { GitError } from "./core/errors.ts";
import { chunkPaths, type GitTools } from "./core/exec.ts";
import { redact } from "./core/sanitize.ts";
import { resolveInside } from "./core/validate.ts";
import { parseStatusRecords, readPorcelain } from "./repo.ts";

// --- pure path classifiers & scope resolution (unit-tested) ---------------------------------------

const SAFE_ENV_SUFFIX = /\.(?:example|sample|template|dist|schema)$/i;
const SENSITIVE_NAME = /^(?:\.env(?:\..+)?|\.npmrc|\.pypirc|\.netrc|id_(?:rsa|ed25519|ecdsa|dsa)(?:\.pub)?|credentials\.json|secrets?\.[a-z0-9]+)$/i;
const SENSITIVE_EXT = /\.(?:pem|key|p12|pfx|jks|keystore|kdbx|tfvars)$/i;
const SENSITIVE_SEGMENT = /(?:^|\/)(?:\.aws|\.ssh|secrets?|credentials?)(?:\/|$)/i;

/** Whether a repository-relative path looks like a secret/key file whose contents must never be sent to an LLM. */
export function isSensitivePath(repoPath: string): boolean {
  const normalized = repoPath.replace(/\\/g, "/");
  const name = basename(normalized);
  if (SAFE_ENV_SUFFIX.test(name)) return false;
  if (SENSITIVE_NAME.test(name)) return true;
  if (SENSITIVE_EXT.test(name)) return true;
  if (SENSITIVE_SEGMENT.test(normalized) && !/\.(?:md|txt|ts|tsx|js|jsx|test\.[a-z]+)$/i.test(name)) return true;
  if (/(?:secret|credential|private[_-]?key)/i.test(name) && /\.(?:json|ya?ml|toml|ini|env|conf|cfg|txt|properties)$/i.test(name)) return true;
  return false;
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

/** Splits unified `git diff` output into per-file sections while trimming git index noise. */
function splitDiffSections(rawPatch: string): Array<{ path: string; text: string }> {
  if (!rawPatch.trim()) return [];
  const sections: Array<{ path: string; text: string }> = [];
  const lines = rawPatch.split(/\r?\n/);
  let currentPath = "";
  let currentLines: string[] = [];
  const flush = () => {
    if (currentLines.length === 0) return;
    sections.push({ path: currentPath, text: currentLines.join("\n").trimEnd() });
    currentLines = [];
  };
  for (const line of lines) {
    if (line.startsWith("diff --git ")) {
      flush();
      const match = /^diff --git a\/(.+?) b\/(.+)$/.exec(line);
      currentPath = match ? match[2] : line;
      currentLines.push(line);
    } else if (currentLines.length > 0) {
      if (line.startsWith("index ") && currentLines.length <= 2) continue; // noisy hash line
      currentLines.push(line);
    }
  }
  flush();
  return sections;
}

/** Safely reads an untracked regular file inside `cwd`, skipping symlinks and binary files. */
async function readUntrackedPreview(
  cwd: string,
  repoPath: string,
): Promise<{ binary: boolean; content: string; statKey: string; lines: number } | null> {
  let abs: string;
  try {
    abs = await resolveInside(cwd, repoPath, { real: true, followLast: false });
  } catch {
    return null;
  }
  let info;
  try {
    info = await lstat(abs);
  } catch {
    return null;
  }
  if (!info.isFile() || info.isSymbolicLink()) return null;
  const statKey = `${info.size}:${Math.trunc(info.mtimeMs)}`;
  const maxRead = Math.max(BINARY_SNIFF_BYTES, AI_FILE_MAX_CHARS * 2);
  let fd;
  try {
    fd = await open(abs, "r");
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
    await fd?.close().catch(() => {});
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
  amend: boolean;
  includeUntrackedContent: boolean;
  signal?: AbortSignal;
  /** When false, collects metadata + fingerprint without full patches (for lightweight context preview RPC). */
  includePatches?: boolean;
}

const SAFE_DIFF_FLAGS = ["--no-ext-diff", "--no-textconv", "--no-color", "--find-renames"] as const;

export async function collectAiCommitContext(tools: GitTools, options: CollectOptions): Promise<CollectedAiContext> {
  const timeoutMs = AI_COLLECT_TIMEOUT_MS;
  const { signal } = options;
  const runRead = (args: readonly string[], accept: readonly number[] = []) =>
    tools.git(args, { kind: "read", accept, timeoutMs, signal });

  const { records } = await readPorcelain(tools, "all");
  const status = parseStatusRecords(records);
  const stagedCount = status.staged.length;
  const untrackedFiles = status.changes.filter((entry) => entry.status === "?");
  const unstagedCount = status.changes.length - untrackedFiles.length;
  const untrackedCount = untrackedFiles.length;

  const resolvedScope = resolveCommitScope(options.scope, options.amend, {
    stagedCount,
    unstagedCount,
    untrackedCount,
  });

  let emptyTree: string | null = null;
  const getEmptyTree = async () => {
    if (emptyTree === null) {
      emptyTree = (await tools.git(["hash-object", "-t", "tree", "--stdin"], { kind: "read", stdin: "", timeoutMs, signal })).stdout.trim();
    }
    return emptyTree;
  };

  let previousCommitMessage: string | null = null;
  let diffBaseArgs: string[] = [];
  let includeUntracked = false;

  if (resolvedScope === "amend") {
    if (status.head === null) {
      throw new GitError("NOTHING_TO_COMMIT", "There is no commit to amend yet");
    }
    previousCommitMessage = redact((await runRead(["log", "-1", "--format=%B", "HEAD", "--"])).stdout.trim().slice(0, MESSAGE_MAX));
    const parentHash = (await runRead(["rev-parse", "--verify", "--quiet", "HEAD^1"], [1])).stdout.trim();
    const base = parentHash || (await getEmptyTree());
    if (stagedCount > 0) {
      diffBaseArgs = ["diff", "--cached", ...SAFE_DIFF_FLAGS, base];
    } else if (options.scope === "all" && (unstagedCount > 0 || untrackedCount > 0)) {
      diffBaseArgs = ["diff", ...SAFE_DIFF_FLAGS, base];
      includeUntracked = true;
    } else {
      diffBaseArgs = ["diff", ...SAFE_DIFF_FLAGS, base, "HEAD"];
    }
  } else if (resolvedScope === "staged") {
    if (status.head === null) {
      diffBaseArgs = ["diff", "--cached", ...SAFE_DIFF_FLAGS, await getEmptyTree()];
    } else {
      diffBaseArgs = ["diff", "--cached", ...SAFE_DIFF_FLAGS];
    }
  } else if (resolvedScope === "unstaged") {
    diffBaseArgs = ["diff", ...SAFE_DIFF_FLAGS];
    includeUntracked = true;
  } else {
    // "all": single diff against HEAD (or empty tree) avoids double-counting files that are both staged and modified.
    const base = status.head ?? (await getEmptyTree());
    diffBaseArgs = ["diff", ...SAFE_DIFF_FLAGS, base];
    includeUntracked = true;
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
    const trackedPaths = new Set(allEntries.map((entry) => entry.path));
    for (const file of untrackedFiles) {
      if (!trackedPaths.has(file.path)) {
        allEntries.push({ path: file.path, status: "?", untracked: true });
      }
    }
  }

  const fingerprintHash = createHash("sha1");
  fingerprintHash.update(`${resolvedScope}\0${status.head ?? ""}\0${status.branch ?? ""}\0`);
  fingerprintHash.update(rawHashOut.stdout);

  // Include file mtime+size for working-tree files (where `git diff --raw` prints 0000... for the worktree side)
  // so fingerprints stay identical between `includePatches: false` and `includePatches: true` AND detect edits.
  const statForFingerprint = async (repoPath: string): Promise<string> => {
    try {
      const abs = await resolveInside(tools.cwd, repoPath, { real: true, followLast: false });
      const info = await lstat(abs);
      if (info.isFile() && !info.isSymbolicLink()) return `${info.size}:${Math.trunc(info.mtimeMs)}`;
      return info.isSymbolicLink() ? "symlink" : "other";
    } catch {
      return "missing";
    }
  };

  if (includeUntracked) {
    for (const entry of allEntries) {
      fingerprintHash.update(`W:${entry.status}:${entry.path}:${await statForFingerprint(entry.path)}\0`);
    }
  }

  let sensitiveSkipped = 0;
  let filesSummarized = 0;
  let truncated = false;

  const promptFiles: PromptFileEntry[] = [];
  const trackedForPatch: DiffEntry[] = [];
  const untrackedForPreview: DiffEntry[] = [];

  for (const entry of allEntries) {
    if (isSensitivePath(entry.path)) {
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
    };
    promptFiles.push(promptEntry);
    if (entry.untracked) {
      untrackedForPreview.push(entry);
    } else {
      trackedForPatch.push(entry);
    }
  }

  // Sort detailed candidates by priority (source code before docs/tests, smaller diffs before massive ones).
  const candidateEntries = [...trackedForPatch, ...untrackedForPreview].sort((a, b) => filePriority(a) - filePriority(b));
  const selectedSet = new Set(candidateEntries.slice(0, AI_DETAILED_FILES_MAX).map((entry) => entry.path));
  if (candidateEntries.length > AI_DETAILED_FILES_MAX) {
    truncated = true;
    filesSummarized += candidateEntries.length - AI_DETAILED_FILES_MAX;
  }

  const diffBlocks: string[] = [];
  let remainingBudget = AI_DIFF_MAX_CHARS;
  let filesIncluded = 0;

  if (options.includePatches !== false) {
    const selectedTrackedPaths = trackedForPatch.filter((entry) => selectedSet.has(entry.path)).map((entry) => entry.path);
    const patchByPath = new Map<string, string>();
    if (selectedTrackedPaths.length > 0) {
      for (const chunk of chunkPaths(selectedTrackedPaths)) {
        const res = await runRead([...diffBaseArgs, "-U3", "--", ...chunk]);
        for (const section of splitDiffSections(res.stdout)) {
          patchByPath.set(section.path, section.text);
        }
      }
    }

    for (const entry of candidateEntries) {
      if (!selectedSet.has(entry.path)) continue;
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
        const rawPreview = redact(preview.content);
        const cap = Math.min(AI_FILE_MAX_CHARS, remainingBudget);
        const clipped = rawPreview.length > cap ? `${rawPreview.slice(0, cap)}\n... [truncated]` : rawPreview;
        if (rawPreview.length > cap) truncated = true;
        const formatted = [
          `diff --git a/${entry.path} b/${entry.path}`,
          "new file (untracked)",
          ...clipped.split(/\r?\n/).map((line) => `+${line}`),
        ].join("\n");
        diffBlocks.push(formatted);
        remainingBudget -= formatted.length;
        filesIncluded++;
      } else {
        const rawPatch = patchByPath.get(entry.path);
        if (!rawPatch) continue;
        if (remainingBudget <= 0) {
          truncated = true;
          filesSummarized++;
          continue;
        }
        const safePatch = redact(rawPatch);
        const cap = Math.min(AI_FILE_MAX_CHARS, remainingBudget);
        const clipped = safePatch.length > cap ? `${safePatch.slice(0, cap)}\n... [truncated]` : safePatch;
        if (safePatch.length > cap) truncated = true;
        diffBlocks.push(clipped);
        remainingBudget -= clipped.length;
        filesIncluded++;
      }
    }
  } else {
    filesIncluded = selectedSet.size;
  }

  const recentCommits = recentOut.stdout
    .split(/\r?\n/)
    .map((line) => redact(line.trim()))
    .filter(Boolean)
    .slice(0, AI_RECENT_COMMITS_MAX);

  return {
    branch: status.branch,
    head: status.head,
    resolvedScope,
    fingerprint: fingerprintHash.digest("hex"),
    hasChanges: allEntries.length > 0,
    totalFiles: allEntries.length,
    stagedCount,
    unstagedCount,
    untrackedCount,
    filesIncluded,
    filesSummarized,
    sensitiveSkipped,
    truncated,
    previousCommitMessage,
    recentCommits,
    files: promptFiles,
    diffEvidence: diffBlocks.join("\n\n"),
  };
}
