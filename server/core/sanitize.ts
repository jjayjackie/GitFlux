// Credential redaction for everything that leaves the daemon process: RPC results that carry URLs, error details and
// console output (architecture §6). Git authenticates with what the host has; the plugin never needs to show a secret.
//
// API
//   redact(text)      `text` with URL user-info that holds a secret, Authorization headers, bearer tokens,
//                     `token=`/`password=`/`secret=` values and token-shaped strings replaced by `***`.
//   redactUrl(url)    the same for a remote's URL, as `git.remote.list` shows it.
//
// Both are idempotent (redacting twice changes nothing more) and linear in the length of the text: every pattern is a
// single character class with a bounded or unanchored quantifier, never nested quantifiers (the user-info pattern
// backtracks at most 4096 characters per `://`). Ordinary text — commit hashes, paths, commit subjects,
// `ssh://git@host` and `git@host:org/repo` — is left alone.

const MASK = "***";

/** Strings with the shape of a known kind of token, wherever they appear. */
const TOKENS: readonly RegExp[] = [
  /\bgh[pousr]_[A-Za-z0-9]{20,}/g, // GitHub classic and app tokens
  /\bgithub_pat_[A-Za-z0-9_]{20,}/g, // GitHub fine-grained tokens
  /\bgl(?:pat|dt|rt|ptt|cbt|imt|oas|ft|soat)-[A-Za-z0-9_-]{20,}/g, // GitLab tokens
  /\bATBB[A-Za-z0-9_=.-]{20,}/g, // Bitbucket app passwords
  /\bATATT[A-Za-z0-9_=.-]{20,}/g, // Atlassian API tokens
  /\b(?:AKIA|ASIA|AGPA|AIDA|AROA|AIPA|ANPA|ANVA)[A-Z0-9]{16}\b/g, // AWS access key ids
  /\bxox[abposr]-[A-Za-z0-9-]{10,}/g, // Slack tokens
  /\bnpm_[A-Za-z0-9]{36}\b/g, // npm tokens
  // API secret keys. A digit is required somewhere, so a branch named `sk-some-long-feature-name` is left alone.
  /\bsk-(?:proj-|ant-)?(?=[A-Za-z_-]{0,200}[0-9])[A-Za-z0-9_-]{20,}/g,
];

/** Whether a URL's user part (no `:` in it) is a token rather than a user name. */
function tokenLike(user: string): boolean {
  if (TOKENS.some((pattern) => new RegExp(pattern.source).test(user))) return true;
  // A long run of letters and digits mixing both is what tokens look like and user names rarely do.
  return user.length >= 20 && /^[A-Za-z0-9_.~%+=-]+$/.test(user) && /[0-9]/.test(user) && /[A-Za-z]/.test(user);
}

// scheme://userinfo@ — the user part ends at the last `@` before the path, so a password holding `@` is covered.
const USERINFO = /\b([a-z][a-z0-9+.-]{0,30}:\/\/)([^\s/?#]{1,4096})@/gi;

// An Authorization header's value: a scheme and its credentials, or a value of 8 or more characters with no spaces
// (so "Authorization: header parsing" in a sentence is left alone).
const AUTHORIZATION = /\b((?:proxy-)?authorization[ \t]*:[ \t]*)(?:(basic|bearer|token|digest|negotiate|ntlm|aws4-hmac-sha256)[ \t]+[^\r\n]+|[^\s]{8,}[^\r\n]*)/gi;

const BEARER = /\b(bearer)[ \t]+[A-Za-z0-9._~+/=-]{8,}/gi;

// key=value pairs of query strings, config dumps and command lines. Only `=`: "token: refresh" is prose.
const KEY_VALUE =
  /\b((?:access_|auth_|private_|refresh_|id_|api_)?token|password|passwd|secret|client_secret|api_?key|access_key|secret_access_key|aws_secret_access_key|credentials?)=([^\s&;,"'<>]+)/gi;

// Additional patterns for outbound file/diff content sent to external AI providers (`redactContent`).
const PEM_EDGE = "-".repeat(5);
const PEM_PRIVATE_KEY = new RegExp(
  `${PEM_EDGE}BEGIN [A-Z0-9 ]*PRIVATE KEY${PEM_EDGE}[\\s\\S]*?${PEM_EDGE}END [A-Z0-9 ]*PRIVATE KEY${PEM_EDGE}`,
  "g",
);
const PEM_UNTERMINATED = new RegExp(
  `${PEM_EDGE}BEGIN [A-Z0-9 ]*PRIVATE KEY${PEM_EDGE}[\\s\\S]*$`,
  "g",
);
const PEM_BEGIN_LINE = new RegExp(`${PEM_EDGE}BEGIN [A-Z0-9 ]*PRIVATE KEY${PEM_EDGE}`);
const PEM_END_LINE = new RegExp(`${PEM_EDGE}END [A-Z0-9 ]*PRIVATE KEY${PEM_EDGE}`);
const JWT_TOKEN = /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g;
const GOOGLE_API_KEY = /\bAIza[0-9A-Za-z_-]{35}\b/g;
const STRIPE_KEY = /\b(?:sk|pk|rk)_(?:live|test)_[0-9A-Za-z]{16,}\b/g;

// Quoted or structured JSON/YAML/TOML/.env/code secret assignments (e.g. `"api_key": "..."`, `password: "..."`,
// `secret: supersecret123`, `DATABASE_URL = "..."`). Keeps key name visible while masking the literal value.
const SECRET_FIELD_NAME =
  "(?:(?:access|auth|private|refresh|id|api|client|signing|webhook|session|csrf|jwt|encryption|master|db|database)[_-]?)?(?:token|password|passwd|pwd|secret(?:[_-]?key)?|api[_-]?key|access[_-]?key(?:[_-]?id)?|private[_-]?key|credential|dsn|connection[_-]?string)";

const SECRET_ASSIGNMENT_PREFIX = `(["'\`]?\\b${SECRET_FIELD_NAME}\\b["'\`]?[ \\t]*[:=][ \\t]*)`;
const SECRET_ASSIGNMENT_RE = new RegExp(SECRET_ASSIGNMENT_PREFIX, "gi");
const YAML_KEY_PREFIX_RE = new RegExp(
  `^([ \\t]*(?:-[ \\t]+)?["'\`]?\\b${SECRET_FIELD_NAME}\\b["'\`]?[ \\t]*:[ \\t]*)`,
  "i",
);
const YAML_BLOCK_HEADER_RE = /^[|>](?:[+-][1-9]?|[1-9][+-]?)?(?:[ \t]+#.*)?[ \t]*$/;
const YAML_MAPPING_KEY_LINE = /^[ \t]*(?:-[ \t]+)?(?:["'`][^"'`\r\n]+["'`]|[A-Za-z0-9_.-]+)[ \t]*:(?:[ \t]|$)/;
const DIFF_HEADER_LINE = /^(?:diff --git |index |--- |\+\+\+ |@@ |\\ No newline)/;
const TS_TYPE_UNION =
  /^(?:string|number|boolean|null|undefined|unknown|never|any|void)(?:[ \t]*\|[ \t]*(?:string|number|boolean|null|undefined|unknown|never|any|void))*$/i;

type QuoteDelimiter = '"""' | "'''" | '"' | "'" | "`";
export type RedactMode = "config" | "code";

function indentInfo(body: string): { width: number; ws: string } {
  let width = 0;
  let i = 0;
  while (i < body.length) {
    const ch = body[i];
    if (ch === " ") {
      width += 1;
      i += 1;
    } else if (ch === "\t") {
      width += 2;
      i += 1;
    } else {
      break;
    }
  }
  return { width, ws: body.slice(0, i) };
}

function yamlKeyIndent(body: string): number {
  const lead = indentInfo(body);
  const rest = body.slice(lead.ws.length);
  const dash = /^-[ \t]+/.exec(rest);
  if (!dash) return lead.width;
  return lead.width + indentInfo(dash[0].replace("-", " ")).width;
}

/**
 * Forward-only O(n) scan over optional YAML node properties (tags like `!!str`, `!secret`, `!<tag:...>`,
 * anchors `&name`) and horizontal whitespace. Strictly linear — zero regex backtracking.
 * Only consumes a `!tag` / `&anchor` token when followed by whitespace and another token on the same line
 * (or when `allowTrailingProperty` is true and a standard YAML tag/anchor ends the line before an indented value),
 * so an unquoted password like `!SuperSecret99!` at end-of-line is never mistaken for an empty tag.
 */
function skipYamlNodeProperties(
  text: string,
  start: number,
  allowTrailingProperty: boolean,
): { pos: number; sawProperty: boolean } {
  let pos = start;
  let sawProperty = false;
  while (pos < text.length) {
    while (pos < text.length && (text[pos] === " " || text[pos] === "\t")) pos++;
    if (pos >= text.length) break;
    const ch = text[pos];
    if (ch !== "!" && ch !== "&") break;
    let end = pos + 1;
    while (end < text.length && text[end] !== " " && text[end] !== "\t" && text[end] !== "\r" && text[end] !== "\n") {
      end++;
    }
    const token = text.slice(pos, end);
    let afterWs = end;
    while (afterWs < text.length && (text[afterWs] === " " || text[afterWs] === "\t")) afterWs++;
    const hasFollowingToken = afterWs < text.length && text[afterWs] !== "\r" && text[afterWs] !== "\n" && text[afterWs] !== "#";
    const looksLikeYamlProp =
      ch === "&"
        ? /^&[A-Za-z0-9_.-]+$/.test(token)
        : /^!(?:![A-Za-z0-9_.-]+|<[^>\s]+>|[A-Za-z0-9_.-]*)$/.test(token);
    if (hasFollowingToken) {
      sawProperty = true;
      pos = afterWs;
      continue;
    }
    if (allowTrailingProperty && looksLikeYamlProp) {
      sawProperty = true;
      pos = afterWs;
      break;
    }
    break;
  }
  return { pos, sawProperty };
}

function readQuoteAt(text: string, pos: number): QuoteDelimiter | null {
  if (pos >= text.length) return null;
  if (text.startsWith('"""', pos)) return '"""';
  if (text.startsWith("'''", pos)) return "'''";
  const ch = text[pos];
  if (ch === '"' || ch === "'" || ch === "`") return ch;
  return null;
}

function findClosingQuoteIndex(body: string, start: number, quote: QuoteDelimiter): number {
  if (quote === '"""' || quote === "'''") {
    for (let i = start; i <= body.length - 3; i++) {
      if (quote === '"""' && body[i] === "\\") {
        i += 1;
        continue;
      }
      if (body.startsWith(quote, i)) return i;
    }
    return -1;
  }
  for (let i = start; i < body.length; i++) {
    const ch = body[i];
    if (ch === "\\") {
      i += 1;
      continue;
    }
    if (ch === quote) {
      if (quote === "'" && body[i + 1] === "'") {
        i += 1;
        continue;
      }
      return i;
    }
  }
  return -1;
}

function markerAllowsContinuation(isDiff: boolean, sourceMarker: string, currentMarker: string): boolean {
  if (!isDiff) return true;
  if (sourceMarker === "+" && currentMarker === "-") return false;
  if (sourceMarker === "-" && currentMarker === "+") return false;
  return true;
}

function splitLineMarker(line: string, isDiff: boolean): { marker: string; body: string } {
  if (isDiff && (line.startsWith("+") || line.startsWith("-") || line.startsWith(" "))) {
    return { marker: line[0]!, body: line.slice(1) };
  }
  return { marker: "", body: line };
}

/**
 * Checks whether the next non-blank line after `lineIdx` continues a YAML plain scalar (more indented than
 * `keyIndent` and not a nested YAML mapping key). Per YAML 1.2.2, blank lines fold into plain scalars.
 */
function hasIndentedPlainContinuation(
  rawLines: readonly string[],
  lineIdx: number,
  keyIndent: number,
  isDiff: boolean,
  sourceMarker: string,
): boolean {
  for (let j = lineIdx + 1; j < rawLines.length; j++) {
    const nextRaw = rawLines[j]!;
    const nextLine = nextRaw.endsWith("\r") ? nextRaw.slice(0, -1) : nextRaw;
    if (isDiff && DIFF_HEADER_LINE.test(nextLine)) return false;
    const nextSplit = splitLineMarker(nextLine, isDiff);
    if (!markerAllowsContinuation(isDiff, sourceMarker, nextSplit.marker)) return false;
    if (nextSplit.body.trim() === "") continue;
    return indentInfo(nextSplit.body).width > keyIndent && !YAML_MAPPING_KEY_LINE.test(nextSplit.body);
  }
  return false;
}

function updateFlowDepth(depth: number, text: string): number {
  let d = depth;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (ch === '"' || ch === "'" || ch === "`") {
      const closeIdx = findClosingQuoteIndex(text, i + 1, ch);
      if (closeIdx === -1) break;
      i = closeIdx;
      continue;
    }
    if (ch === "#" && (i === 0 || text[i - 1] === " " || text[i - 1] === "\t")) break;
    if (ch === "{" || ch === "[") d += 1;
    else if (ch === "}" || ch === "]") d = Math.max(0, d - 1);
  }
  return d;
}

function findFlowTerminatorIndex(text: string): number {
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (ch === "," || ch === "}" || ch === "]") return i;
  }
  return -1;
}

/**
 * Forward-only scan of credential assignments in a single line (or the tail remaining after a closing multiline quote
 * or flow terminator), including optional YAML tags/anchors. Handles BOTH quoted/triple-quoted values (redacting closed
 * values immediately and reporting `enteredQuote` when unclosed) AND unquoted flow-mapping credential values,
 * carrying `enteredFlowPlain` forward when an unquoted flow scalar wraps across lines before `,`, `}`, or `]`.
 */
function scanLineAssignments(
  input: string,
  mode: RedactMode,
  initialFlowDepth: number,
): { text: string; enteredQuote: QuoteDelimiter | null; enteredFlowPlain: boolean } {
  SECRET_ASSIGNMENT_RE.lastIndex = 0;
  let working = input;
  let aMatch = SECRET_ASSIGNMENT_RE.exec(working);
  while (aMatch) {
    const afterOp = aMatch.index + aMatch[0].length;
    const { pos: qStart } = skipYamlNodeProperties(working, afterOp, false);
    const quote = readQuoteAt(working, qStart);
    if (quote) {
      const valStart = qStart + quote.length;
      const closeIdx = findClosingQuoteIndex(working, valStart, quote);
      if (closeIdx === -1) {
        return { text: `${working.slice(0, valStart)}${MASK}`, enteredQuote: quote, enteredFlowPlain: false };
      }
      const inner = working.slice(valStart, closeIdx);
      if (inner.length >= 4 && !SAFE_PLACEHOLDER_VALUE.test(inner.trim())) {
        working = `${working.slice(0, valStart)}${MASK}${quote}${working.slice(closeIdx + quote.length)}`;
        SECRET_ASSIGNMENT_RE.lastIndex = valStart + MASK.length + quote.length;
      } else {
        SECRET_ASSIGNMENT_RE.lastIndex = closeIdx + quote.length;
      }
      aMatch = SECRET_ASSIGNMENT_RE.exec(working);
      continue;
    }

    // Unquoted scalar after `key:` / `key=` (e.g. YAML flow mapping entry on a closing line or inside `{ ... }`).
    if (mode === "config") {
      const prefixFlowDepth = updateFlowDepth(initialFlowDepth, working.slice(0, aMatch.index));
      const inFlowContext = prefixFlowDepth > 0;
      if (qStart >= working.length || working[qStart] === "#") {
        if (inFlowContext) {
          return { text: working, enteredQuote: null, enteredFlowPlain: true };
        }
      } else {
        const first = working[qStart]!;
        if (first !== "{" && first !== "[" && first !== "}" && first !== "]" && first !== "," && first !== ";" && first !== ")" && first !== "#") {
          let endIdx = qStart;
          while (endIdx < working.length) {
            const ch = working[endIdx]!;
            if (ch === "," || ch === "}" || ch === "]" || ch === "\r" || ch === "\n") break;
            if (ch === "#" && endIdx > qStart && (working[endIdx - 1] === " " || working[endIdx - 1] === "\t")) break;
            endIdx++;
          }
          const terminatedByFlow =
            endIdx < working.length && (working[endIdx] === "," || working[endIdx] === "}" || working[endIdx] === "]");
          let valEnd = endIdx;
          while (valEnd > qStart && (working[valEnd - 1] === " " || working[valEnd - 1] === "\t")) valEnd--;
          const trimmed = working.slice(qStart, valEnd).trim();
          const isRealValue =
            (trimmed.length >= 4 || (inFlowContext && !terminatedByFlow && trimmed.length > 0)) &&
            !SAFE_PLACEHOLDER_VALUE.test(trimmed) &&
            !TS_TYPE_UNION.test(trimmed);
          if (isRealValue) {
            working = `${working.slice(0, qStart)}${MASK}${working.slice(valEnd)}`;
            if (inFlowContext && !terminatedByFlow) {
              return { text: working, enteredQuote: null, enteredFlowPlain: true };
            }
            SECRET_ASSIGNMENT_RE.lastIndex = qStart + MASK.length;
            aMatch = SECRET_ASSIGNMENT_RE.exec(working);
            continue;
          }
        }
      }
    }

    SECRET_ASSIGNMENT_RE.lastIndex = afterOp;
    aMatch = SECRET_ASSIGNMENT_RE.exec(working);
  }
  return { text: working, enteredQuote: null, enteredFlowPlain: false };
}

/**
 * Linear-time 1-to-1 line-preserving multiline secret redactor covering:
 * - YAML block scalars (`|`, `|-`, `|+`, `>`, `>-`, `>+`, `|2`, optional tags/anchors/comments),
 * - YAML plain-scalar continuations across blank lines (YAML 1.2.2 folding rules) and single-line YAML scalars
 *   (including spaces and punctuation such as parentheses, semicolons, and commas in config/YAML mode),
 * - Single-line and multiline quoted/triple-quoted credential values (including after YAML tags/anchors and
 *   both quoted & unquoted/wrapped follow-on credentials in YAML flow mappings),
 * - Unterminated values truncated at EOF/clip boundaries.
 * Always returns an array of the exact same length as `rawLines`.
 */
function redactMultilineLines(rawLines: readonly string[], isDiff: boolean, mode: RedactMode): string[] {
  const outLines: string[] = [];

  type MultilineState =
    | { kind: "none" }
    | { kind: "yaml-block"; keyIndent: number; sourceMarker: string }
    | { kind: "yaml-plain"; keyIndent: number; sourceMarker: string }
    | { kind: "flow-plain"; sourceMarker: string }
    | { kind: "quoted"; quote: QuoteDelimiter; sourceMarker: string };

  let state: MultilineState = { kind: "none" };
  let flowDepth = 0;

  for (let lineIdx = 0; lineIdx < rawLines.length; lineIdx++) {
    const rawLine = rawLines[lineIdx]!;
    const cr = rawLine.endsWith("\r") ? "\r" : "";
    const line = cr ? rawLine.slice(0, -1) : rawLine;

    if (isDiff && DIFF_HEADER_LINE.test(line)) {
      state = { kind: "none" };
      flowDepth = 0;
      outLines.push(rawLine);
      continue;
    }

    const { marker, body } = splitLineMarker(line, isDiff);
    if (state.kind !== "none" && !markerAllowsContinuation(isDiff, state.sourceMarker, marker)) {
      state = { kind: "none" };
    }

    if (state.kind === "yaml-block") {
      if (body.trim() === "") {
        outLines.push(rawLine);
        continue;
      }
      const { width, ws } = indentInfo(body);
      if (width > state.keyIndent) {
        outLines.push(`${marker}${ws}${MASK}${cr}`);
        continue;
      }
      state = { kind: "none" };
    } else if (state.kind === "yaml-plain") {
      // YAML 1.2.2 preserves plain-scalar continuation across blank lines; only a non-blank line at
      // indent <= keyIndent or a nested YAML mapping key terminates the scalar.
      if (body.trim() === "") {
        outLines.push(rawLine);
        continue;
      }
      const { width, ws } = indentInfo(body);
      if (width > state.keyIndent && !YAML_MAPPING_KEY_LINE.test(body)) {
        outLines.push(`${marker}${ws}${MASK}${cr}`);
        continue;
      }
      state = { kind: "none" };
    } else if (state.kind === "flow-plain") {
      if (body.trim() === "") {
        outLines.push(rawLine);
        continue;
      }
      const { ws } = indentInfo(body);
      const termIdx = findFlowTerminatorIndex(body);
      if (termIdx !== -1) {
        const tail = body.slice(termIdx);
        const tailDepth = Math.max(flowDepth, 1);
        const scannedTail = scanLineAssignments(tail, mode, tailDepth);
        outLines.push(`${marker}${ws}${MASK}${scannedTail.text}${cr}`);
        flowDepth = updateFlowDepth(flowDepth, scannedTail.text);
        if (scannedTail.enteredQuote) {
          state = { kind: "quoted", quote: scannedTail.enteredQuote, sourceMarker: marker };
        } else if (scannedTail.enteredFlowPlain) {
          state = { kind: "flow-plain", sourceMarker: marker };
        } else {
          state = { kind: "none" };
        }
      } else {
        outLines.push(`${marker}${ws}${MASK}${cr}`);
      }
      continue;
    } else if (state.kind === "quoted") {
      const { ws } = indentInfo(body);
      const closeIdx = findClosingQuoteIndex(body, 0, state.quote);
      if (closeIdx !== -1) {
        const tail = body.slice(closeIdx + state.quote.length);
        const tailDepth = flowDepth > 0 || tail.trimStart().startsWith(",") ? Math.max(flowDepth, 1) : 0;
        const scannedTail = scanLineAssignments(tail, mode, tailDepth);
        outLines.push(`${marker}${ws}${MASK}${state.quote}${scannedTail.text}${cr}`);
        flowDepth = updateFlowDepth(flowDepth, scannedTail.text);
        if (scannedTail.enteredQuote) {
          state = { kind: "quoted", quote: scannedTail.enteredQuote, sourceMarker: marker };
        } else if (scannedTail.enteredFlowPlain) {
          state = { kind: "flow-plain", sourceMarker: marker };
        } else {
          state = { kind: "none" };
        }
      } else {
        outLines.push(`${marker}${ws}${MASK}${cr}`);
      }
      continue;
    }

    // State 0: inspect YAML key-at-line-start constructs first using forward-only tag/anchor scanning.
    const yamlKeyMatch = YAML_KEY_PREFIX_RE.exec(body);
    if (yamlKeyMatch && flowDepth === 0) {
      const keyIndent = yamlKeyIndent(body);
      const afterColon = yamlKeyMatch[0].length;
      const nextIsIndented = hasIndentedPlainContinuation(rawLines, lineIdx, keyIndent, isDiff, marker);
      const { pos: valStart } = skipYamlNodeProperties(body, afterColon, nextIsIndented);
      const rest = body.slice(valStart);

      if (YAML_BLOCK_HEADER_RE.test(rest)) {
        outLines.push(`${marker}${body.slice(0, valStart)}${MASK}${cr}`);
        state = { kind: "yaml-block", keyIndent, sourceMarker: marker };
        continue;
      }
      if (rest === "" || rest.startsWith("#")) {
        outLines.push(rawLine);
        state = { kind: "yaml-plain", keyIndent, sourceMarker: marker };
        continue;
      }
      const isCodePunctuation = mode === "code" && (/[{}[\]();]/.test(rest) || rest.trim().endsWith(","));
      if (readQuoteAt(body, valStart) === null && !/^[{}[\]]/.test(rest) && !isCodePunctuation) {
        const trimmed = rest.trim();
        if (!SAFE_PLACEHOLDER_VALUE.test(trimmed) && !TS_TYPE_UNION.test(trimmed)) {
          if (nextIsIndented) {
            outLines.push(`${marker}${body.slice(0, valStart)}${MASK}${cr}`);
            state = { kind: "yaml-plain", keyIndent, sourceMarker: marker };
            continue;
          }
          // In YAML/config mode mask the complete single-line scalar (including spaces, parentheses, semicolons,
          // and commas); JS/TS object/statement punctuation exceptions apply only in `mode === "code"`.
          if (trimmed.length >= 4) {
            outLines.push(`${marker}${body.slice(0, valStart)}${MASK}${cr}`);
            continue;
          }
        }
      }
    }

    const scanned = scanLineAssignments(body, mode, flowDepth);
    flowDepth = updateFlowDepth(flowDepth, scanned.text);
    if (scanned.enteredQuote) {
      outLines.push(`${marker}${scanned.text}${cr}`);
      state = { kind: "quoted", quote: scanned.enteredQuote, sourceMarker: marker };
      continue;
    }
    if (scanned.enteredFlowPlain) {
      outLines.push(`${marker}${scanned.text}${cr}`);
      state = { kind: "flow-plain", sourceMarker: marker };
      continue;
    }

    outLines.push(scanned.text !== body ? `${marker}${scanned.text}${cr}` : rawLine);
  }

  return outLines;
}

const UNQUOTED_YAML_ENV_SECRET = new RegExp(
  `(^[+\\- \\t]*)(${SECRET_FIELD_NAME})([ \\t]*[:=][ \\t]*)([^\\s#"'\`,;{}[\\]()<>]{6,})(?=[ \\t]*(?:#|$))`,
  "gim",
);

const SAFE_PLACEHOLDER_VALUE = /^(?:true|false|null|undefined|string|number|boolean|none|empty|changeme|placeholder|example|your[_-]?[a-z0-9_-]*|<[^>]+>|\$\{?[A-Za-z0-9_.-]+\}?|\*{3,})$/i;

export function redact(text: string): string {
  if (text === "") return text;
  let out = text.replace(USERINFO, (match, scheme: string, user: string) => (user.includes(":") || tokenLike(user) ? `${scheme}${MASK}@` : match));
  out = out.replace(AUTHORIZATION, (_match, header: string, scheme: string | undefined) => `${header}${scheme ? `${scheme} ` : ""}${MASK}`);
  out = out.replace(BEARER, (_match, word: string) => `${word} ${MASK}`);
  out = out.replace(KEY_VALUE, (_match, key: string) => `${key}=${MASK}`);
  for (const pattern of TOKENS) out = out.replace(pattern, MASK);
  return out;
}

function redactSingleLine(line: string): string {
  if (line === "") return line;
  let out = redact(line);
  out = out.replace(JWT_TOKEN, MASK);
  out = out.replace(GOOGLE_API_KEY, MASK);
  out = out.replace(STRIPE_KEY, MASK);
  out = out.replace(UNQUOTED_YAML_ENV_SECRET, (match, lead: string, key: string, sep: string, value: string) => {
    const trimmed = value.trim();
    if (SAFE_PLACEHOLDER_VALUE.test(trimmed)) return match;
    return `${lead}${key}${sep}${MASK}`;
  });
  return out;
}

/**
 * 1-to-1 line-preserving file redactor for independent per-side Git diff context analysis.
 * Scans a single file from line 1 (PEM private keys, YAML block/plain scalars, multiline & single-line quotes,
 * tokens, URLs) and returns an array with the exact same line count as `lines`.
 */
export function redactFileLines(lines: readonly string[], options?: { mode?: RedactMode }): string[] {
  if (lines.length === 0) return [];
  const mode: RedactMode = options?.mode ?? "config";
  const pemSafe: string[] = [];
  let inPem = false;
  for (const line of lines) {
    if (inPem) {
      pemSafe.push(`[REDACTED PRIVATE KEY ${MASK}]`);
      if (PEM_END_LINE.test(line)) inPem = false;
    } else if (PEM_BEGIN_LINE.test(line)) {
      pemSafe.push(`[REDACTED PRIVATE KEY ${MASK}]`);
      if (!PEM_END_LINE.test(line)) inPem = true;
    } else {
      pemSafe.push(line);
    }
  }
  return redactMultilineLines(pemSafe, false, mode).map(redactSingleLine);
}

/**
 * Stricter outbound redaction for file contents and diffs sent to an AI provider: covers everything in `redact()`
 * plus PEM private key blocks, JWTs, cloud/payment tokens, and JSON/YAML/TOML/env credential assignments.
 */
export function redactContent(text: string, options?: { mode?: RedactMode }): string {
  if (text === "") return text;
  const mode: RedactMode = options?.mode ?? "config";
  let out = text.replace(PEM_PRIVATE_KEY, `[REDACTED PRIVATE KEY ${MASK}]`);
  out = out.replace(PEM_UNTERMINATED, `[REDACTED PRIVATE KEY ${MASK}]`);
  const isDiff = /^(?:diff --git |@@ |--- [^\n]+\n\+\+\+ )/m.test(out);
  return redactMultilineLines(out.split("\n"), isDiff, mode).map(redactSingleLine).join("\n");
}

/** A remote's URL as it may be shown: without a password or token, in its user part or its query. */
export function redactUrl(url: string): string {
  return redact(url);
}
