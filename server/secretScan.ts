// Pure, linear-time local secret scanner for pre-commit checks (`git.ai.scan-secrets`).
//
// Runs strictly in memory on added diff lines (and never returns raw secret values: every matched span is replaced
// with `***` before an additional pass through `redact` + `redactContent` and safe snippet clipping).

import { AI_SECRET_FINDINGS_MAX } from "../shared/limits.ts";
import type { AiSecretFinding, AiSecretFindingKind, AiSecretSeverity } from "../shared/rpc/ai.ts";
import { redact, redactContent } from "./core/sanitize.ts";

export interface AddedDiffLine {
  line: number;
  text: string;
}

export interface SecretScanFileInput {
  path: string;
  source: "staged" | "changes";
  sensitivePath?: boolean;
  addedLines: readonly AddedDiffLine[];
}

export interface SecretScanResult {
  findings: AiSecretFinding[];
  truncated: boolean;
}

interface SecretRule {
  kind: AiSecretFindingKind;
  severity: AiSecretSeverity;
  pattern: RegExp;
  /** Optional custom masker returning the line with the sensitive portion replaced by `***`. */
  mask?: (line: string, match: RegExpExecArray) => string;
  /** Optional predicate to filter obvious non-secret placeholders. */
  accept?: (match: RegExpExecArray, line: string) => boolean;
}

const MASK = "***";
const SNIPPET_MAX = 160;
const PEM_EDGE = "-".repeat(5);
const PEM_BEGIN_RE = new RegExp(`${PEM_EDGE}BEGIN [A-Z0-9 ]*PRIVATE KEY${PEM_EDGE}`);

const PLACEHOLDER_VALUE_RE =
  /^(?:changeme|change[_-]?me|replace[_-]?me|example|sample|placeholder|dummy|fake|test(?:ing)?|todo|fixme|none|null|true|false|undefined|empty|redacted|masked|secret|password|passwd|token|api[_-]?key|your[_-][a-z0-9_-]*|my[_-][a-z0-9_-]*|<[^>\r\n]+>|\*+|x+|0+|12345678(?:90)?)$/i;

const INTERPOLATION_RE = /^(?:\$\{|\$[A-Za-z_][A-Za-z0-9_]*|\{\{|process\.env\.|import\.meta\.env\.|os\.environ|os\.getenv|env\.)/;

const TS_TYPE_VALUE_RE =
  /^(?:string|number|boolean|null|undefined|unknown|never|any|void)(?:[ \t]*\|[ \t]*(?:string|number|boolean|null|undefined|unknown|never|any|void))*$/i;

const ASSIGNMENT_FIELD =
  "(?:(?:aws|access|auth|private|refresh|id|api|client|signing|webhook|session|csrf|jwt|encryption|master|db|database)[_-]?)?(?:token|session[_-]?token|password|passwd|pwd|secret(?:[_-]?key|[_-]?access[_-]?key)?|api[_-]?key|access[_-]?key(?:[_-]?id)?|private[_-]?key)";

const SECRET_ASSIGNMENT_RE = new RegExp(
  `(["'\`]?\\b${ASSIGNMENT_FIELD}\\b["'\`]?[ \\t]*[:=][ \\t]*)(?:"([^"\\r\\n]{8,256})"|'([^'\\r\\n]{8,256})'|\`([^\`\\r\\n]{8,256})\`|([^\\s"'\\x60,;{}[\\]()<>]{8,256}))`,
  "i",
);

const URL_CREDENTIAL_RE = /\b([a-z][a-z0-9+.-]{0,30}:\/\/)([^:\s/?#@]{1,128}):([^\s/?#@]{4,256})@/i;

function isPlaceholderCredential(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return true;
  if (trimmed.includes(MASK)) return true;
  if (INTERPOLATION_RE.test(trimmed)) return true;
  if (trimmed.includes("${") || trimmed.includes("{{")) return true;
  if (TS_TYPE_VALUE_RE.test(trimmed)) return true;
  if (PLACEHOLDER_VALUE_RE.test(trimmed)) return true;
  // Require at least 3 distinct characters so repeated filler like "aaaaaaaa" is skipped.
  const distinct = new Set(trimmed);
  if (distinct.size < 3) return true;
  return false;
}

const RULES: readonly SecretRule[] = [
  { kind: "private-key", severity: "high", pattern: PEM_BEGIN_RE },
  { kind: "github-token", severity: "high", pattern: /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})/ },
  { kind: "gitlab-token", severity: "high", pattern: /\bgl(?:pat|dt|rt|ptt|cbt|imt|oas|ft|soat)-[A-Za-z0-9_-]{20,}/ },
  { kind: "bitbucket-token", severity: "high", pattern: /\bATBB[A-Za-z0-9_=.-]{20,}/ },
  { kind: "atlassian-token", severity: "high", pattern: /\bATATT[A-Za-z0-9_=.-]{20,}/ },
  { kind: "aws-access-key", severity: "high", pattern: /\b(?:AKIA|ASIA|AGPA|AIDA|AROA|AIPA|ANPA|ANVA)[A-Z0-9]{16}\b/ },
  { kind: "slack-token", severity: "high", pattern: /\bxox[abposr]-[A-Za-z0-9-]{10,}/ },
  { kind: "npm-token", severity: "high", pattern: /\bnpm_[A-Za-z0-9]{36}\b/ },
  { kind: "stripe-key", severity: "high", pattern: /\b(?:sk|rk)_(?:live|test)_[0-9A-Za-z]{16,}\b/ },
  { kind: "google-api-key", severity: "high", pattern: /\bAIza[0-9A-Za-z_-]{35}\b/ },
  { kind: "api-key", severity: "high", pattern: /\bsk-(?:proj-|ant-)?(?=[A-Za-z_-]{0,200}[0-9])[A-Za-z0-9_-]{20,}/ },
  { kind: "jwt", severity: "high", pattern: /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/ },
  {
    kind: "auth-header",
    severity: "high",
    pattern: /\b((?:proxy-)?authorization[ \t]*:[ \t]*(?:basic|bearer|token|aws4-hmac-sha256)[ \t]+)([^\s"'`\r\n]{8,})/i,
    accept: (match) => !isPlaceholderCredential(match[2] ?? ""),
    mask: (line, match) => {
      const start = match.index;
      const prefix = match[1] ?? "";
      return `${line.slice(0, start)}${prefix}${MASK}${line.slice(start + match[0].length)}`;
    },
  },
  {
    kind: "url-credential",
    severity: "high",
    pattern: URL_CREDENTIAL_RE,
    accept: (match) => {
      const pass = match[3] ?? "";
      if (/^(?:pass|password|pwd|secret|token|example|changeme)$/i.test(pass)) return false;
      return !isPlaceholderCredential(pass);
    },
    mask: (line, match) => {
      const start = match.index;
      const scheme = match[1] ?? "";
      return `${line.slice(0, start)}${scheme}${MASK}@${line.slice(start + match[0].length)}`;
    },
  },
  {
    kind: "secret-assignment",
    severity: "medium",
    pattern: SECRET_ASSIGNMENT_RE,
    accept: (match) => {
      const bare = match[5];
      const value = match[2] ?? match[3] ?? match[4] ?? bare ?? "";
      if (isPlaceholderCredential(value)) return false;
      // Unquoted code identifiers like `password = config.userPassword` or `token = getToken` are references, not literals.
      if (bare !== undefined) {
        if (/^[A-Za-z_$][A-Za-z0-9_$.]*$/.test(bare) && !/[0-9]/.test(bare)) return false;
        if (bare.startsWith("http://") || bare.startsWith("https://")) return false;
      }
      // Require mixed character classes or high length to suppress ordinary English prose labels.
      const hasDigit = /[0-9]/.test(value);
      const hasSymbol = /[^A-Za-z0-9\s]/.test(value);
      if (/\s/.test(value)) return false;
      return hasDigit || hasSymbol || value.length >= 24;
    },
    mask: (line, match) => {
      const start = match.index;
      const prefix = match[1] ?? "";
      return `${line.slice(0, start)}${prefix}${MASK}${line.slice(start + match[0].length)}`;
    },
  },
];

function formatRedactedSnippet(line: string, match: RegExpExecArray, rule: SecretRule): string {
  const replaced = rule.mask
    ? rule.mask(line, match)
    : `${line.slice(0, match.index)}${MASK}${line.slice(match.index + match[0].length)}`;
  // Defense in depth: mask any other credentials sharing the same line and trim/re-redact after clipping.
  const sanitized = redactContent(redact(replaced), { mode: "config" }).trim().replace(/\s+/g, " ");
  if (sanitized.length <= SNIPPET_MAX) return sanitized;
  const clipped = `${sanitized.slice(0, SNIPPET_MAX - 1)}…`;
  return redactContent(redact(clipped), { mode: "config" });
}

const HUNK_HEADER_RE = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/;

/** Extracts newly added (`+`) lines with their 1-based new-file line numbers from a unified diff patch. */
export function extractUnifiedAddedLines(diffLines: readonly string[]): AddedDiffLine[] {
  const added: AddedDiffLine[] = [];
  let inHunk = false;
  let newLine = 0;
  for (const line of diffLines) {
    if (line.startsWith("@@ ")) {
      const match = HUNK_HEADER_RE.exec(line);
      if (match) {
        inHunk = true;
        newLine = Number(match[1]);
      } else {
        inHunk = false;
      }
      continue;
    }
    if (!inHunk) continue;
    if (line.startsWith("diff --git ")) {
      inHunk = false;
      continue;
    }
    if (line.startsWith("+") && !line.startsWith("+++ ")) {
      added.push({ line: newLine, text: line.slice(1) });
      newLine += 1;
    } else if (line.startsWith(" ")) {
      newLine += 1;
    }
  }
  return added;
}

/**
 * Scans normalized changed files for sensitive paths and potential hardcoded secrets on added lines.
 * Reports at most one highest-priority finding per line and caps total findings at `maxFindings`.
 */
export function scanFilesForSecrets(
  files: readonly SecretScanFileInput[],
  maxFindings: number = AI_SECRET_FINDINGS_MAX,
): SecretScanResult {
  const cap = Math.max(1, maxFindings);
  const findings: AiSecretFinding[] = [];
  let truncated = false;

  for (const file of files) {
    if (file.sensitivePath) {
      if (findings.length >= cap) {
        truncated = true;
        break;
      }
      findings.push({
        path: file.path,
        source: file.source,
        line: null,
        kind: "sensitive-file",
        severity: "high",
        snippet: redact(file.path),
      });
      continue;
    }
    for (const entry of file.addedLines) {
      if (entry.text.trim() === "") continue;
      for (const rule of RULES) {
        const match = rule.pattern.exec(entry.text);
        if (!match) continue;
        if (rule.accept && !rule.accept(match, entry.text)) continue;
        if (findings.length >= cap) {
          truncated = true;
          return { findings, truncated };
        }
        findings.push({
          path: file.path,
          source: file.source,
          line: entry.line,
          kind: rule.kind,
          severity: rule.severity,
          snippet: formatRedactedSnippet(entry.text, match, rule),
        });
        break;
      }
    }
  }

  return { findings, truncated };
}
