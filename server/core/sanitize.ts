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
// Exclude JS template interpolations (`${...}`) so code like `token=${tok}` is preserved intact.
const KEY_VALUE =
  /\b((?:access_|auth_|private_|refresh_|id_|api_)?token|password|passwd|secret|client_secret|api_?key|access_key|secret_access_key|aws_secret_access_key|credentials?)=(?!\$\{)([^\s&;,"'<>]+)/gi;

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
  "(?:(?:aws|access|auth|private|refresh|id|api|client|signing|webhook|session|csrf|jwt|encryption|master|db|database)[_-]?)?(?:token|session[_-]?token|password|passwd|pwd|secret(?:[_-]?key|[_-]?access[_-]?key)?|api[_-]?key|access[_-]?key(?:[_-]?id)?|private[_-]?key|credential|dsn|connection[_-]?string)";

const SECRET_ASSIGNMENT_PREFIX = `(["'\`]?\\b${SECRET_FIELD_NAME}\\b["'\`]?[ \\t]*[:=][ \\t]*)`;
const SECRET_ASSIGNMENT_RE = new RegExp(SECRET_ASSIGNMENT_PREFIX, "gi");
const YAML_KEY_PREFIX_RE = new RegExp(
  `^([ \\t]*(?:-[ \\t]+)?["'\`]?\\b${SECRET_FIELD_NAME}\\b["'\`]?[ \\t]*:[ \\t]*)`,
  "i",
);
const ENV_EQ_KEY_PREFIX_RE = new RegExp(
  `^([ \\t]*(?:export[ \\t]+)?["'\`]?\\b${SECRET_FIELD_NAME}\\b["'\`]?[ \\t]*=[ \\t]*)`,
  "i",
);
const MID_LINE_ENV_EQ_BEFORE_INTERP_RE = new RegExp(
  `((?:^|[\\s;,&(])["'\`]?\\b${SECRET_FIELD_NAME}\\b["'\`]?[ \\t]*=[ \\t]*)([^\\s"'\`,;{}[\\]()<>]*)$`,
  "i",
);
const PUBLIC_YAML_SEQ_BLOCK_RE = /^([ \t]*-[ \t]+)/;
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
    if (ch === "!" && text[pos + 1] === "<") {
      // Verbatim YAML tag `!<uri>`: stop at `>`, another `<` (guarantees pairwise-disjoint linear scans across
      // repeated `!<` entries on one line), flow braces, quotes, or whitespace.
      end = pos + 2;
      while (end < text.length) {
        const c = text[end]!;
        if (c === ">") {
          end += 1;
          break;
        }
        if (
          c === "<" ||
          c === " " ||
          c === "\t" ||
          c === "\r" ||
          c === "\n" ||
          c === "{" ||
          c === "}" ||
          c === '"' ||
          c === "'" ||
          c === "`"
        ) {
          break;
        }
        end += 1;
      }
    } else {
      // Anchor `&name` or shorthand tag `!tag` / `!!str` / `!e!tag`: YAML 1.2.2 §6.9.2 permits any non-whitespace
      // non-flow-indicator character (including `=`, `:`, etc.) in anchors (`ns-anchor-char ::= ns-char - c-flow-indicator`),
      // while stopping at whitespace and YAML flow delimiters (`,`, `{`, `}`, `[`, `]`) keeps scans strictly O(N).
      while (end < text.length) {
        const c = text[end]!;
        if (
          c === " " ||
          c === "\t" ||
          c === "\r" ||
          c === "\n" ||
          c === "," ||
          c === "{" ||
          c === "}" ||
          c === "[" ||
          c === "]"
        ) {
          break;
        }
        end += 1;
      }
    }
    const token = text.slice(pos, end);
    let afterWs = end;
    while (afterWs < text.length && (text[afterWs] === " " || text[afterWs] === "\t")) afterWs++;
    const followedByWs = afterWs > end;
    const atLineEndOrComment =
      afterWs >= text.length || text[afterWs] === "\r" || text[afterWs] === "\n" || text[afterWs] === "#";
    const hasFollowingToken =
      followedByWs &&
      !atLineEndOrComment &&
      text[afterWs] !== "," &&
      text[afterWs] !== "}" &&
      text[afterWs] !== "]";
    const looksLikeYamlProp =
      ch === "&"
        ? /^&[^\s,[\]{}]+$/.test(token)
        : /^!(?:![A-Za-z0-9_.-]+|<[^>\s]+>|[A-Za-z0-9_./:+=-]*(?:![A-Za-z0-9_./:+=-]+)?)$/.test(token);
    if (hasFollowingToken && looksLikeYamlProp) {
      sawProperty = true;
      pos = afterWs;
      continue;
    }
    if (allowTrailingProperty && atLineEndOrComment && looksLikeYamlProp) {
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
 * Precomputes in a single O(N) backwards pass the index of the next substantive (non-blank, non-comment) line
 * reachable from each line without crossing a diff header or incompatible diff marker, along with each
 * substantive line's cached indentation width, first non-whitespace char code, and mapping-key flag.
 * Guarantees O(1) integer-array lookups with zero repeated indentation scans (`O(B + W)` instead of `O(B * W)`).
 */
function buildNextSubstantiveIndex(
  rawLines: readonly string[],
  isDiff: boolean,
): {
  any: Int32Array;
  plus: Int32Array;
  minus: Int32Array;
  lineIndent: Int32Array;
  lineFirstChar: Int32Array;
  lineIsMappingKey: Uint8Array;
} {
  const n = rawLines.length;
  const any = new Int32Array(n);
  const plus = isDiff ? new Int32Array(n) : any;
  const minus = isDiff ? new Int32Array(n) : any;
  const lineIndent = new Int32Array(n);
  const lineFirstChar = new Int32Array(n);
  const lineIsMappingKey = new Uint8Array(n);
  let curAny = -1;
  let curPlus = -1;
  let curMinus = -1;
  for (let i = n - 1; i >= 0; i--) {
    any[i] = curAny;
    if (isDiff) {
      plus[i] = curPlus;
      minus[i] = curMinus;
    }
    const raw = rawLines[i]!;
    const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    if (isDiff && DIFF_HEADER_LINE.test(line)) {
      curAny = -1;
      curPlus = -1;
      curMinus = -1;
      continue;
    }
    const { marker, body } = splitLineMarker(line, isDiff);
    const info = indentInfo(body);
    const firstPos = info.ws.length;
    const isSubstantive = firstPos < body.length && body[firstPos] !== "#";
    if (isSubstantive) {
      lineIndent[i] = info.width;
      lineFirstChar[i] = body.charCodeAt(firstPos);
      lineIsMappingKey[i] = YAML_MAPPING_KEY_LINE.test(body) ? 1 : 0;
    }
    if (isDiff) {
      if (marker === "-") {
        curPlus = -1;
        if (isSubstantive) curMinus = i;
      } else if (marker === "+") {
        curMinus = -1;
        if (isSubstantive) curPlus = i;
      } else if (isSubstantive) {
        curPlus = i;
        curMinus = i;
      }
      if (isSubstantive) curAny = i;
    } else if (isSubstantive) {
      curAny = i;
    }
  }
  return { any, plus, minus, lineIndent, lineFirstChar, lineIsMappingKey };
}

/**
 * Strictly O(body.length) detector for public YAML block-scalar headers (`|`, `|-`, `|+`, `>`, `>-`, `>+`, `|2`),
 * covering bare sequence items (`- |`), quoted keys (`"a: b": |` or `"a":|`), explicit key values (`: |`),
 * inline or closing-line flow collection keys (`[region, service]: |`, `{a: b}: |-`, `]: |`), and arbitrary
 * unquoted YAML keys including spaces and Unicode (`release notes: |`, `说明: |-`).
 * Returns the block's parent `keyIndent` or `null` when the line does not start a block scalar.
 */
function detectPublicYamlBlockIndent(body: string, initialFlowDepth: number): number | null {
  const lead = indentInfo(body);
  if (lead.ws.length >= body.length) return null;
  const firstCh = body[lead.ws.length]!;
  if (firstCh === "#") return null;

  if (initialFlowDepth === 0) {
    const seqMatch = PUBLIC_YAML_SEQ_BLOCK_RE.exec(body);
    if (seqMatch) {
      const { pos: valStart } = skipYamlNodeProperties(body, seqMatch[0].length, false);
      if (YAML_BLOCK_HEADER_RE.test(body.slice(valStart))) {
        return lead.width;
      }
    }
  } else if (firstCh !== "]" && firstCh !== "}") {
    return null;
  }

  const keyIndent = initialFlowDepth === 0 ? yamlKeyIndent(body) : lead.width;
  let keyStart = lead.ws.length;
  if (initialFlowDepth === 0) {
    const dashPrefix = /^-[ \t]+/.exec(body.slice(keyStart));
    if (dashPrefix) keyStart += dashPrefix[0].length;
    if (keyStart >= body.length) return null;
  }

  const keyFirst = body[keyStart]!;
  if (keyFirst === "|" || keyFirst === ">" || keyFirst === "#" || keyFirst === ",") {
    return null;
  }

  // Track quotes and flow collection nesting so inner `:` inside quotes or `{a: 1}` is ignored while the outer
  // depth-0 mapping colon before the block scalar header is found in a single O(body.length) scan.
  let depth = initialFlowDepth;
  let activeQuote: '"' | "'" | "`" | null = null;
  let lastColon = -1;
  for (let i = keyStart; i < body.length; i++) {
    const ch = body[i]!;
    if (activeQuote !== null) {
      if (activeQuote !== "'" && ch === "\\") {
        if (i + 1 < body.length) i += 1;
        continue;
      }
      if (ch === activeQuote) {
        if (activeQuote === "'" && body[i + 1] === "'") {
          i += 1;
          continue;
        }
        activeQuote = null;
      }
      continue;
    }
    if (ch === "#" && (i === 0 || body[i - 1] === " " || body[i - 1] === "\t")) break;
    if (ch === '"' || ch === "'" || ch === "`") {
      activeQuote = ch;
      continue;
    }
    if (ch === "{" || ch === "[") {
      depth += 1;
      continue;
    }
    if (ch === "}" || ch === "]") {
      depth = Math.max(0, depth - 1);
      continue;
    }
    if (ch === ":" && depth === 0) {
      const nextCh = body[i + 1];
      const prevCh = i > keyStart ? body[i - 1] : "";
      const jsonLikePrev = prevCh === '"' || prevCh === "'" || prevCh === "`" || prevCh === "]" || prevCh === "}";
      if (jsonLikePrev || i === keyStart || nextCh === " " || nextCh === "\t") {
        lastColon = i;
      }
    }
  }
  if (lastColon === -1) return null;
  const { pos: valStart } = skipYamlNodeProperties(body, lastColon + 1, false);
  return YAML_BLOCK_HEADER_RE.test(body.slice(valStart)) ? keyIndent : null;
}

const CODE_SECRET_ASSIGNMENT_STICKY_RE = new RegExp(
  `((?:"\\b${SECRET_FIELD_NAME}\\b"|'\\b${SECRET_FIELD_NAME}\\b'|\\b${SECRET_FIELD_NAME}\\b)[ \\t]*[:=][ \\t]*)`,
  "iy",
);

const CONDITIONAL_KEYWORDS = new Set(["if", "while", "for", "with"]);

const REGEX_PRECEDING_KEYWORDS = new Set([
  "return",
  "throw",
  "case",
  "yield",
  "await",
  "typeof",
  "void",
  "delete",
  "in",
  "instanceof",
  "of",
  "new",
  "else",
  "do",
]);

function findRegexLiteralEnd(text: string, slashIdx: number): number {
  let inClass = false;
  for (let k = slashIdx + 1; k < text.length; k++) {
    const c = text[k]!;
    if (c === "\\") {
      k += 1;
      continue;
    }
    if (c === "\r" || c === "\n") return -1;
    if (inClass) {
      if (c === "]") inClass = false;
      continue;
    }
    if (c === "[") {
      inClass = true;
      continue;
    }
    if (c === "/") return k;
  }
  return -1;
}

/**
 * Strictly linear O(segment.length) redactor for an already-bounded comment slice (`// ...`, `/* ... *\/`, or `# ...`).
 * Handles both quoted (including unclosed) and unquoted credential assignments without mutating outer lexer state.
 */
function redactCommentSegment(text: string, start: number, end: number): string {
  if (start >= end) return "";
  const segment = text.slice(start, end);
  SECRET_ASSIGNMENT_RE.lastIndex = 0;
  const out: string[] = [];
  let emitPos = 0;
  let aMatch = SECRET_ASSIGNMENT_RE.exec(segment);
  while (aMatch) {
    const afterOp = aMatch.index + aMatch[0].length;
    const { pos: qStart } = skipYamlNodeProperties(segment, afterOp, false);
    const quote = readQuoteAt(segment, qStart);
    if (quote) {
      const valStart = qStart + quote.length;
      const closeIdx = findClosingQuoteIndex(segment, valStart, quote);
      if (closeIdx === -1) {
        let endPos = segment.length;
        while (endPos > valStart && (segment[endPos - 1] === " " || segment[endPos - 1] === "\t")) endPos--;
        const inner = segment.slice(valStart, endPos).trim();
        if (inner.length >= 4 && !SAFE_PLACEHOLDER_VALUE.test(inner)) {
          out.push(segment.slice(emitPos, valStart), MASK);
          emitPos = endPos;
        }
        break;
      }
      const inner = segment.slice(valStart, closeIdx);
      const nextPos = closeIdx + quote.length;
      if (inner.length >= 4 && !SAFE_PLACEHOLDER_VALUE.test(inner.trim())) {
        out.push(segment.slice(emitPos, valStart), MASK, quote);
        emitPos = nextPos;
      }
      SECRET_ASSIGNMENT_RE.lastIndex = nextPos;
      aMatch = SECRET_ASSIGNMENT_RE.exec(segment);
      continue;
    }
    if (qStart < segment.length) {
      const first = segment[qStart]!;
      if (first !== "{" && first !== "[" && first !== "}" && first !== "]" && first !== "," && first !== ";" && first !== ")" && first !== "#") {
        let valEnd = segment.length;
        while (valEnd > qStart && (segment[valEnd - 1] === " " || segment[valEnd - 1] === "\t")) valEnd--;
        const trimmed = segment.slice(qStart, valEnd).trim();
        const alreadyMasked = /^\*{3,}$/.test(trimmed);
        if (!alreadyMasked && trimmed.length >= 4 && !SAFE_PLACEHOLDER_VALUE.test(trimmed) && !TS_TYPE_UNION.test(trimmed)) {
          out.push(segment.slice(emitPos, qStart), MASK);
          emitPos = valEnd;
          break;
        }
        // SAFE_PLACEHOLDER_VALUE, TS_TYPE_UNION, `***`, and <4-char values can never contain a `key:`/`key=` pair.
        SECRET_ASSIGNMENT_RE.lastIndex = valEnd;
        aMatch = SECRET_ASSIGNMENT_RE.exec(segment);
        continue;
      }
    }
    SECRET_ASSIGNMENT_RE.lastIndex = afterOp;
    aMatch = SECRET_ASSIGNMENT_RE.exec(segment);
  }
  if (emitPos === 0) return segment;
  out.push(segment.slice(emitPos));
  return out.join("");
}

const EMBEDDED_STRING_SECRET_KEY_RE = new RegExp(
  `((?:\\\\"\\b${SECRET_FIELD_NAME}\\b\\\\"|\\"\\b${SECRET_FIELD_NAME}\\b\\"|\\\\'\\b${SECRET_FIELD_NAME}\\b\\\\'|'\\b${SECRET_FIELD_NAME}\\b'|\\b${SECRET_FIELD_NAME}\\b)[ \\t]*[:=][ \\t]*)`,
  "gi",
);

function findEscapedInnerQuoteEnd(text: string, start: number, quoteChar: '"' | "'"): number {
  for (let p = start; p < text.length; p++) {
    if (text[p] !== "\\") continue;
    // Count consecutive backslash pairs `\\` followed by either another `\\` or `\"` / `\'`:
    // Inside a JS string, `\\\\` is an escaped backslash and `\\\"` (4 chars) is an escaped quote inside JSON.
    if (text[p + 1] === "\\") {
      if (text[p + 2] === "\\" && (text[p + 3] === "\\" || text[p + 3] === quoteChar)) {
        p += 3;
      } else {
        p += 1;
      }
      continue;
    }
    if (text[p + 1] === quoteChar) return p;
    p += 1;
  }
  return -1;
}

/**
 * Finds the closing quote of a raw inner JSON/quoted string inside an outer JS string literal (e.g. `"..."` inside
 * `'...'` or `'...'` inside `"..."`): in JS source, `\\"` (2 backslashes) encodes JSON `\"` (escaped quote, does NOT
 * close), while `\\\\"` (4 backslashes) encodes JSON `\\"` (literal backslash + closing quote). More generally, a
 * raw inner quote closes iff preceded by `bs % 4 === 0` backslashes.
 */
function findRawInnerQuoteInJsString(text: string, start: number, quote: QuoteDelimiter): number {
  if (quote !== '"' && quote !== "'") return findClosingQuoteIndex(text, start, quote);
  for (let p = start; p < text.length; p++) {
    if (text[p] !== quote) continue;
    let bs = 0;
    for (let k = p - 1; k >= start && text[k] === "\\"; k--) bs += 1;
    if (bs % 4 === 0) return p;
  }
  return -1;
}

function endsWithLineContinuation(text: string): boolean {
  let bs = 0;
  for (let k = text.length - 1; k >= 0 && text[k] === "\\"; k--) bs += 1;
  return bs % 2 === 1;
}

interface EmbeddedStringState {
  outerQuote: QuoteDelimiter;
  innerSecretQuote: QuoteDelimiter | '\\"' | "\\'" | null;
  pendingInnerSecret: boolean;
  flowDepth: number;
  inInnerQuote: '"' | "'" | '\\"' | "\\'" | null;
}

/**
 * Stateful strictly O(segment.length) redactor for structured credentials serialized inside an ordinary bounded source
 * string literal — including single-line strings (`'{"password":"foo\\"bar"}'`, `"{\"password\":\"...\"}"`,
 * `'{password: literal-value}'`, `'password: "secret"'`) and backslash-newline JS string continuations — while
 * preserving plain UI labels (`"password: "`) and unquoted prose.
 */
function redactEmbeddedStringSegment(
  segment: string,
  state: EmbeddedStringState,
  continuing: boolean,
  atLineStart = false,
): string {
  const out: string[] = [];
  let scanPos = 0;

  // 1. Continue an open embedded secret quote carried across a backslash-newline JS string continuation.
  if (state.innerSecretQuote !== null) {
    const iq = state.innerSecretQuote;
    const closeIdx =
      iq === '\\"' || iq === "\\'"
        ? findEscapedInnerQuoteEnd(segment, 0, iq[1] as '"' | "'")
        : findRawInnerQuoteInJsString(segment, 0, iq);
    if (closeIdx === -1) {
      if (segment.trim() === "") return segment;
      return atLineStart ? `${indentInfo(segment).ws}${MASK}` : MASK;
    }
    const beforeClose = segment.slice(0, closeIdx);
    out.push(atLineStart ? `${indentInfo(beforeClose).ws}${MASK}${iq}` : `${MASK}${iq}`);
    scanPos = closeIdx + iq.length;
    state.innerSecretQuote = null;
    state.inInnerQuote = null;
  }

  // 2. Continue a pending embedded secret value whose key ended right before a backslash-newline continuation.
  if (state.pendingInnerSecret) {
    let p = scanPos;
    while (p < segment.length && (segment[p] === " " || segment[p] === "\t")) p++;
    if (p >= segment.length) {
      if (out.length > 0) {
        out.push(segment.slice(scanPos));
        return out.join("");
      }
      return segment;
    }
    state.pendingInnerSecret = false;
    const escapedDelim: '\\"' | "\\'" | null =
      state.outerQuote === '"' && segment.startsWith('\\"', p)
        ? '\\"'
        : state.outerQuote === "'" && segment.startsWith("\\'", p)
          ? "\\'"
          : null;
    if (escapedDelim !== null) {
      const valStart = p + 2;
      const closeIdx = findEscapedInnerQuoteEnd(segment, valStart, escapedDelim[1] as '"' | "'");
      if (closeIdx === -1) {
        const val = segment.slice(valStart).trim();
        if (continuing || (val.length >= 4 && !SAFE_PLACEHOLDER_VALUE.test(val))) {
          out.push(segment.slice(scanPos, valStart), MASK);
          if (continuing) state.innerSecretQuote = escapedDelim;
          return out.join("");
        }
      } else {
        const val = segment.slice(valStart, closeIdx);
        const nextPos = closeIdx + 2;
        if (val.length >= 4 && !SAFE_PLACEHOLDER_VALUE.test(val.trim())) {
          out.push(segment.slice(scanPos, valStart), MASK, escapedDelim);
        } else {
          out.push(segment.slice(scanPos, nextPos));
        }
        state.inInnerQuote = null;
        scanPos = nextPos;
      }
    } else {
      const rawQuote = readQuoteAt(segment, p);
      if (rawQuote !== null) {
        const valStart = p + rawQuote.length;
        const closeIdx = findRawInnerQuoteInJsString(segment, valStart, rawQuote);
        if (closeIdx === -1) {
          const val = segment.slice(valStart).trim();
          if (continuing || (val.length >= 4 && !SAFE_PLACEHOLDER_VALUE.test(val))) {
            out.push(segment.slice(scanPos, valStart), MASK);
            if (continuing) state.innerSecretQuote = rawQuote;
            return out.join("");
          }
        } else {
          const val = segment.slice(valStart, closeIdx);
          const nextPos = closeIdx + rawQuote.length;
          if (val.length >= 4 && !SAFE_PLACEHOLDER_VALUE.test(val.trim())) {
            out.push(segment.slice(scanPos, valStart), MASK, rawQuote);
          } else {
            out.push(segment.slice(scanPos, nextPos));
          }
          state.inInnerQuote = null;
          scanPos = nextPos;
        }
      }
    }
  }

  const tailSeg = scanPos === 0 ? segment : segment.slice(scanPos);
  let emitPos = 0;
  let depthPos = 0;

  const advanceInnerFlow = (to: number): void => {
    for (let p = depthPos; p < to; p++) {
      const c = tailSeg[p]!;
      if (state.inInnerQuote !== null) {
        if (state.inInnerQuote.length === 2) {
          if (c === "\\") {
            if (tailSeg[p + 1] === "\\") {
              if (tailSeg[p + 2] === "\\" && (tailSeg[p + 3] === "\\" || tailSeg[p + 3] === state.inInnerQuote[1])) {
                p += 3;
              } else {
                p += 1;
              }
              continue;
            }
            if (tailSeg[p + 1] === state.inInnerQuote[1]) {
              state.inInnerQuote = null;
              p += 1;
              continue;
            }
            p += 1;
          }
          continue;
        }
        if (c === state.inInnerQuote) {
          let bs = 0;
          for (let k = p - 1; k >= 0 && tailSeg[k] === "\\"; k--) bs += 1;
          if (bs % 4 === 0) state.inInnerQuote = null;
        }
        continue;
      }
      if (state.outerQuote === '"' && c === "\\" && tailSeg[p + 1] === '"') {
        state.inInnerQuote = '\\"';
        p += 1;
        continue;
      }
      if (state.outerQuote === "'" && c === "\\" && tailSeg[p + 1] === "'") {
        state.inInnerQuote = "\\'";
        p += 1;
        continue;
      }
      if (c === '"' || c === "'") {
        state.inInnerQuote = c;
        continue;
      }
      if (c === "{" || c === "[") state.flowDepth += 1;
      else if (c === "}" || c === "]") state.flowDepth = Math.max(0, state.flowDepth - 1);
    }
    depthPos = to;
  };

  EMBEDDED_STRING_SECRET_KEY_RE.lastIndex = 0;
  let m = EMBEDDED_STRING_SECRET_KEY_RE.exec(tailSeg);
  while (m) {
    if (m.index > depthPos) advanceInnerFlow(m.index);
    const afterOp = m.index + m[0].length;
    if (afterOp > depthPos) advanceInnerFlow(afterOp);

    if (afterOp >= tailSeg.length) {
      if (continuing) state.pendingInnerSecret = true;
      break;
    }

    // 1. Escaped JSON/serialized quote matching the outer JS string delimiter (`\"...\"` or `\'...\'`).
    const escapedDelim: '\\"' | "\\'" | null =
      state.outerQuote === '"' && tailSeg.startsWith('\\"', afterOp)
        ? '\\"'
        : state.outerQuote === "'" && tailSeg.startsWith("\\'", afterOp)
          ? "\\'"
          : null;
    if (escapedDelim !== null) {
      const valStart = afterOp + 2;
      const closeIdx = findEscapedInnerQuoteEnd(tailSeg, valStart, escapedDelim[1] as '"' | "'");
      if (closeIdx === -1) {
        const val = tailSeg.slice(valStart).trim();
        if (continuing || (val.length >= 4 && !SAFE_PLACEHOLDER_VALUE.test(val))) {
          out.push(tailSeg.slice(emitPos, valStart), MASK);
          emitPos = tailSeg.length;
          if (continuing) state.innerSecretQuote = escapedDelim;
        }
        break;
      }
      const val = tailSeg.slice(valStart, closeIdx);
      const nextPos = closeIdx + 2;
      if (val.length >= 4 && !SAFE_PLACEHOLDER_VALUE.test(val.trim())) {
        out.push(tailSeg.slice(emitPos, valStart), MASK, escapedDelim);
        emitPos = nextPos;
      }
      state.inInnerQuote = null;
      depthPos = nextPos;
      EMBEDDED_STRING_SECRET_KEY_RE.lastIndex = nextPos;
      m = EMBEDDED_STRING_SECRET_KEY_RE.exec(tailSeg);
      continue;
    }

    // 2. Raw inner quote (`"..."`, `'...'`, `` `...` ``, `"""..."""`, `'''...'''`), handling JS `\\"` JSON escapes.
    const rawQuote = readQuoteAt(tailSeg, afterOp);
    if (rawQuote !== null) {
      const valStart = afterOp + rawQuote.length;
      const closeIdx = findRawInnerQuoteInJsString(tailSeg, valStart, rawQuote);
      if (closeIdx === -1) {
        const val = tailSeg.slice(valStart).trim();
        if (continuing || (val.length >= 4 && !SAFE_PLACEHOLDER_VALUE.test(val))) {
          out.push(tailSeg.slice(emitPos, valStart), MASK);
          emitPos = tailSeg.length;
          if (continuing) state.innerSecretQuote = rawQuote;
        }
        break;
      }
      const val = tailSeg.slice(valStart, closeIdx);
      const nextPos = closeIdx + rawQuote.length;
      if (val.length >= 4 && !SAFE_PLACEHOLDER_VALUE.test(val.trim())) {
        out.push(tailSeg.slice(emitPos, valStart), MASK, rawQuote);
        emitPos = nextPos;
      }
      state.inInnerQuote = null;
      depthPos = nextPos;
      EMBEDDED_STRING_SECRET_KEY_RE.lastIndex = nextPos;
      m = EMBEDDED_STRING_SECRET_KEY_RE.exec(tailSeg);
      continue;
    }

    // 3. Unquoted value inside a serialized flow collection (`{password: literal-value, host: ok}`).
    if (state.flowDepth > 0 && afterOp < tailSeg.length) {
      const first = tailSeg[afterOp]!;
      if (first !== "{" && first !== "[" && first !== "}" && first !== "]" && first !== "," && first !== ";" && first !== ")" && first !== "#") {
        let endIdx = afterOp;
        while (endIdx < tailSeg.length) {
          const ch = tailSeg[endIdx]!;
          if (ch === "," || ch === "}" || ch === "]" || ch === "\r" || ch === "\n") break;
          if (ch === "#" && endIdx > afterOp && (tailSeg[endIdx - 1] === " " || tailSeg[endIdx - 1] === "\t")) break;
          endIdx++;
        }
        let valEnd = endIdx;
        while (valEnd > afterOp && (tailSeg[valEnd - 1] === " " || tailSeg[valEnd - 1] === "\t")) valEnd--;
        const trimmed = tailSeg.slice(afterOp, valEnd).trim();
        if (
          trimmed.length >= 4 &&
          !/^\*{3,}$/.test(trimmed) &&
          !SAFE_PLACEHOLDER_VALUE.test(trimmed) &&
          !TS_TYPE_UNION.test(trimmed)
        ) {
          out.push(tailSeg.slice(emitPos, afterOp), MASK);
          emitPos = valEnd;
          depthPos = valEnd;
          EMBEDDED_STRING_SECRET_KEY_RE.lastIndex = valEnd;
          m = EMBEDDED_STRING_SECRET_KEY_RE.exec(tailSeg);
          continue;
        }
        // SAFE_PLACEHOLDER_VALUE (`<[^<>:=]{1,128}>`), TS_TYPE_UNION, `***`, and <4-char values can never contain `:`/`=`.
        EMBEDDED_STRING_SECRET_KEY_RE.lastIndex = endIdx;
        m = EMBEDDED_STRING_SECRET_KEY_RE.exec(tailSeg);
        continue;
      }
    }

    EMBEDDED_STRING_SECRET_KEY_RE.lastIndex = afterOp;
    m = EMBEDDED_STRING_SECRET_KEY_RE.exec(tailSeg);
  }

  if (continuing && depthPos < tailSeg.length) {
    advanceInnerFlow(tailSeg.length);
  }
  if (out.length === 0 && emitPos === 0) return segment;
  out.push(tailSeg.slice(emitPos));
  return out.join("");
}

function redactEmbeddedStringCredentials(inner: string, outerQuote: QuoteDelimiter): string {
  if (inner.length < 8) return inner;
  const state: EmbeddedStringState = {
    outerQuote,
    innerSecretQuote: null,
    pendingInnerSecret: false,
    flowDepth: 0,
    inInnerQuote: null,
  };
  return redactEmbeddedStringSegment(inner, state, false, false);
}

interface FlowScanState {
  depth: number;
  quote: '"' | "'" | "`" | null;
  inComment: boolean;
}

function advanceFlowState(state: FlowScanState, text: string, from: number, to: number): void {
  if (state.inComment) return;
  for (let i = from; i < to; i++) {
    const ch = text[i]!;
    if (state.quote !== null) {
      if (state.quote !== "'" && ch === "\\") {
        if (i + 1 < to) i += 1;
        continue;
      }
      if (ch === state.quote) {
        if (state.quote === "'" && i + 1 < to && text[i + 1] === "'") {
          i += 1;
          continue;
        }
        state.quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      state.quote = ch;
      continue;
    }
    if (ch === "#" && (i === 0 || text[i - 1] === " " || text[i - 1] === "\t")) {
      state.inComment = true;
      return;
    }
    if (ch === "{" || ch === "[") state.depth += 1;
    else if (ch === "}" || ch === "]") state.depth = Math.max(0, state.depth - 1);
  }
}

function findFlowTerminatorIndex(text: string): number {
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    // YAML comments begin at `#` at start of line or preceded by horizontal whitespace; commas/braces inside
    // comments never terminate a flow scalar.
    if (ch === "#" && (i === 0 || text[i - 1] === " " || text[i - 1] === "\t")) return -1;
    if (ch === "," || ch === "}" || ch === "]") return i;
  }
  return -1;
}

/**
 * Strictly linear O(line.length) forward-only scan of credential assignments in a config/YAML/JSON/TOML line
 * (or the tail remaining after a closing multiline quote or flow terminator), accumulating chunks without string
 * reallocation and carrying flow nesting depth incrementally without prefix rescans.
 */
function scanLineAssignments(
  input: string,
  initialFlowDepth: number,
  nextLineContinuesFlow: boolean,
): {
  text: string;
  enteredQuote: QuoteDelimiter | null;
  enteredFlowPlain: boolean;
  endFlowDepth: number;
} {
  SECRET_ASSIGNMENT_RE.lastIndex = 0;
  const out: string[] = [];
  let emitPos = 0;
  let depthPos = 0;
  const flowState: FlowScanState = {
    depth: initialFlowDepth,
    quote: null,
    inComment: false,
  };

  let aMatch = SECRET_ASSIGNMENT_RE.exec(input);
  while (aMatch) {
    if (aMatch.index > depthPos) {
      advanceFlowState(flowState, input, depthPos, aMatch.index);
      depthPos = aMatch.index;
    }
    const afterOp = aMatch.index + aMatch[0].length;
    const { pos: qStart } = skipYamlNodeProperties(input, afterOp, false);
    if (qStart > depthPos) {
      advanceFlowState(flowState, input, depthPos, qStart);
      depthPos = qStart;
    }

    const quote = readQuoteAt(input, qStart);
    if (quote) {
      const valStart = qStart + quote.length;
      const closeIdx = findClosingQuoteIndex(input, valStart, quote);
      if (closeIdx === -1) {
        if (flowState.inComment) {
          let endPos = input.length;
          while (endPos > valStart && (input[endPos - 1] === " " || input[endPos - 1] === "\t")) endPos--;
          const inner = input.slice(valStart, endPos).trim();
          if (inner.length >= 4 && !SAFE_PLACEHOLDER_VALUE.test(inner)) {
            out.push(input.slice(emitPos, valStart), MASK);
            emitPos = endPos;
          }
          break;
        }
        out.push(input.slice(emitPos, valStart), MASK);
        return {
          text: out.join(""),
          enteredQuote: quote,
          enteredFlowPlain: false,
          endFlowDepth: flowState.depth,
        };
      }
      const inner = input.slice(valStart, closeIdx);
      const nextPos = closeIdx + quote.length;
      if (inner.length >= 4 && !SAFE_PLACEHOLDER_VALUE.test(inner.trim())) {
        out.push(input.slice(emitPos, valStart), MASK, quote);
        emitPos = nextPos;
      }
      depthPos = nextPos;
      SECRET_ASSIGNMENT_RE.lastIndex = nextPos;
      aMatch = SECRET_ASSIGNMENT_RE.exec(input);
      continue;
    }

    // Commented-out unquoted credential assignment (`# password: ...`): mask independently without mutating state.
    if (flowState.inComment) {
      if (qStart < input.length) {
        const first = input[qStart]!;
        if (first !== "{" && first !== "[" && first !== "}" && first !== "]" && first !== "," && first !== ";" && first !== ")" && first !== "#") {
          let valEnd = input.length;
          while (valEnd > qStart && (input[valEnd - 1] === " " || input[valEnd - 1] === "\t")) valEnd--;
          const trimmed = input.slice(qStart, valEnd).trim();
          const alreadyMasked = /^\*{3,}$/.test(trimmed);
          if (!alreadyMasked && trimmed.length >= 4 && !SAFE_PLACEHOLDER_VALUE.test(trimmed) && !TS_TYPE_UNION.test(trimmed)) {
            out.push(input.slice(emitPos, qStart), MASK);
            emitPos = valEnd;
            break;
          }
        }
      }
      SECRET_ASSIGNMENT_RE.lastIndex = afterOp;
      aMatch = SECRET_ASSIGNMENT_RE.exec(input);
      continue;
    }

    // Unquoted scalar after `key:` / `key=` (e.g. YAML flow mapping entry on a closing line or inside `{ ... }`).
    const inFlowContext = flowState.depth > 0;
    if (qStart >= input.length || input[qStart] === "#") {
      if (inFlowContext) {
        if (qStart < input.length && input[qStart] === "#") {
          const commentTail = redactCommentSegment(input, qStart, input.length);
          if (commentTail !== input.slice(qStart)) {
            out.push(input.slice(emitPos, qStart), commentTail);
            return {
              text: out.join(""),
              enteredQuote: null,
              enteredFlowPlain: true,
              endFlowDepth: flowState.depth,
            };
          }
        }
        if (emitPos === 0) {
          return { text: input, enteredQuote: null, enteredFlowPlain: true, endFlowDepth: flowState.depth };
        }
        out.push(input.slice(emitPos));
        return { text: out.join(""), enteredQuote: null, enteredFlowPlain: true, endFlowDepth: flowState.depth };
      }
    } else {
      const first = input[qStart]!;
      if (first !== "{" && first !== "[" && first !== "}" && first !== "]" && first !== "," && first !== ";" && first !== ")" && first !== "#") {
        let endIdx = qStart;
        while (endIdx < input.length) {
          const ch = input[endIdx]!;
          if (ch === "," || ch === "}" || ch === "]" || ch === "\r" || ch === "\n") break;
          if (ch === "#" && endIdx > qStart && (input[endIdx - 1] === " " || input[endIdx - 1] === "\t")) break;
          endIdx++;
        }
        const terminatedByFlow =
          endIdx < input.length && (input[endIdx] === "," || input[endIdx] === "}" || input[endIdx] === "]");
        let valEnd = endIdx;
        while (valEnd > qStart && (input[valEnd - 1] === " " || input[valEnd - 1] === "\t")) valEnd--;
        const trimmed = input.slice(qStart, valEnd).trim();
        const alreadyMasked = /^\*{3,}$/.test(trimmed);
        const continuesAcrossLines = inFlowContext && !terminatedByFlow && nextLineContinuesFlow;
        if (alreadyMasked && continuesAcrossLines) {
          const tail = input.slice(valEnd);
          const hashIdx = tail.indexOf("#");
          const safeTail =
            hashIdx !== -1 ? `${tail.slice(0, hashIdx)}${redactCommentSegment(tail, hashIdx, tail.length)}` : tail;
          if (emitPos === 0 && safeTail === tail) {
            return { text: input, enteredQuote: null, enteredFlowPlain: true, endFlowDepth: flowState.depth };
          }
          out.push(input.slice(emitPos, valEnd), safeTail);
          return { text: out.join(""), enteredQuote: null, enteredFlowPlain: true, endFlowDepth: flowState.depth };
        }
        // Defer placeholder exemption when the scalar wraps onto a subsequent line; only a complete
        // single-line scalar can be safely classified as a placeholder (e.g. `example`, `null`).
        const isRealValue =
          !alreadyMasked &&
          (continuesAcrossLines
            ? trimmed.length > 0
            : (trimmed.length >= 4 || (inFlowContext && !terminatedByFlow && trimmed.length > 0)) &&
              !SAFE_PLACEHOLDER_VALUE.test(trimmed) &&
              !TS_TYPE_UNION.test(trimmed));
        if (isRealValue) {
          out.push(input.slice(emitPos, qStart), MASK);
          emitPos = valEnd;
          depthPos = valEnd;
          if (inFlowContext && !terminatedByFlow) {
            const tail = input.slice(emitPos);
            const hashIdx = tail.indexOf("#");
            const safeTail = hashIdx !== -1 ? `${tail.slice(0, hashIdx)}${redactCommentSegment(tail, hashIdx, tail.length)}` : tail;
            out.push(safeTail);
            return { text: out.join(""), enteredQuote: null, enteredFlowPlain: true, endFlowDepth: flowState.depth };
          }
          SECRET_ASSIGNMENT_RE.lastIndex = valEnd;
          aMatch = SECRET_ASSIGNMENT_RE.exec(input);
          continue;
        }
        // SAFE_PLACEHOLDER_VALUE (`<[^<>:=]{1,128}>`), TS_TYPE_UNION, `***`, and <4-char values can never contain `:`/`=`.
        SECRET_ASSIGNMENT_RE.lastIndex = endIdx;
        aMatch = SECRET_ASSIGNMENT_RE.exec(input);
        continue;
      }
    }

    SECRET_ASSIGNMENT_RE.lastIndex = afterOp;
    aMatch = SECRET_ASSIGNMENT_RE.exec(input);
  }
  if (depthPos < input.length) {
    advanceFlowState(flowState, input, depthPos, input.length);
  }
  if (emitPos === 0) {
    return { text: input, enteredQuote: null, enteredFlowPlain: false, endFlowDepth: flowState.depth };
  }
  out.push(input.slice(emitPos));
  return { text: out.join(""), enteredQuote: null, enteredFlowPlain: false, endFlowDepth: flowState.depth };
}

/**
 * Single-pass strictly O(total chars) 1-to-1 line-preserving lexical redactor for source code (`mode === "code"`):
 * - Carries previous significant token class (`expr-end` vs `other`) across lines, whitespace, and comments so
 *   both same-line and continuation-line division (`counter++\n / scale // password: ...`) vs regex literals
 *   (`const re = /`/g;`, `return\n /`/`) are classified accurately without backtracking.
 * - Handles regex literals everywhere (including inside `${...}` template interpolations, so `/{/` inside a regex
 *   never breaks brace depth or triggers quadratic scans).
 * - Maintains a nested template-literal stack carrying per-template credential state (`maskAllText`, `yaml-plain`,
 *   `yaml-block`) across multiline & nested `${...}` interpolations so literal suffixes and indented continuations
 *   are completely redacted while adjacent public fields and closing-line comments remain accurately classified.
 * - Redacts single-line (`//`, `# `) and multiline (`/* ... *\/`) comments independently in O(comment.length).
 */
function redactCodeLines(rawLines: readonly string[], isDiff: boolean): string[] {
  const outLines: string[] = [];
  const nextSubstantive = buildNextSubstantiveIndex(rawLines, isDiff);

  const hasIndentedTemplateContinuation = (lineIdx: number, keyIndent: number, sourceMarker: string): boolean => {
    const nextIdx = !isDiff
      ? nextSubstantive.any[lineIdx]!
      : sourceMarker === "+"
        ? nextSubstantive.plus[lineIdx]!
        : sourceMarker === "-"
          ? nextSubstantive.minus[lineIdx]!
          : nextSubstantive.any[lineIdx]!;
    if (nextIdx === -1) return false;
    if (nextSubstantive.lineFirstChar[nextIdx] === 96 /* ` */) return false;
    return nextSubstantive.lineIndent[nextIdx]! > keyIndent && nextSubstantive.lineIsMappingKey[nextIdx] === 0;
  };

  const hasNonEmptyTemplateFlowContinuation = (lineIdx: number, sourceMarker: string): boolean => {
    const nextIdx = !isDiff
      ? nextSubstantive.any[lineIdx]!
      : sourceMarker === "+"
        ? nextSubstantive.plus[lineIdx]!
        : sourceMarker === "-"
          ? nextSubstantive.minus[lineIdx]!
          : nextSubstantive.any[lineIdx]!;
    if (nextIdx === -1) return false;
    const ch = nextSubstantive.lineFirstChar[nextIdx]!;
    return ch !== 0 && ch !== 96 /* ` */ && ch !== 44 /* , */ && ch !== 125 /* } */ && ch !== 93 /* ] */;
  };

  interface TemplateFrame {
    /** `0` when scanning this template's literal text; `>= 1` inside `${ ... }` interpolation braces. */
    braceDepth: number;
    /** True when the entire template literal belongs to a secret value (or nested inside a secret interpolation). */
    maskAllText: boolean;
    /** Active embedded YAML/config/quoted/flow/env credential state inside this template's literal text. */
    secretMode: "none" | "yaml-plain" | "yaml-block" | "quoted" | "flow-plain" | "env-line" | "env-token";
    secretKeyIndent: number;
    secretQuote: QuoteDelimiter | null;
    flowDepth: number;
    /** Active public YAML block scalar indent (e.g. `description: |`) so literal `{`/`[` inside it never corrupts `flowDepth`. */
    publicBlockIndent: number | null;
  }

  let inBlockComment = false;
  let secretQuote: QuoteDelimiter | null = null;
  let continuedString: EmbeddedStringState | null = null;
  let prevTokenKind: "expr-end" | "other" = "other";
  let templateStack: TemplateFrame[] = [];
  let parenStack: boolean[] = [];
  let pendingCondParen = false;
  let prevWasDot = false;
  let pendingSecretValue = false;
  let pendingTypeAnnotation = false;
  let typeGroupDepth = 0;
  let typeAngleDepth = 0;
  let activeMarker = "";

  const resetLexState = (): void => {
    inBlockComment = false;
    secretQuote = null;
    continuedString = null;
    prevTokenKind = "other";
    templateStack = [];
    parenStack = [];
    pendingCondParen = false;
    prevWasDot = false;
    pendingSecretValue = false;
    pendingTypeAnnotation = false;
    typeGroupDepth = 0;
    typeAngleDepth = 0;
    activeMarker = "";
  };

  for (let lineIdx = 0; lineIdx < rawLines.length; lineIdx++) {
    const rawLine = rawLines[lineIdx]!;
    const cr = rawLine.endsWith("\r") ? "\r" : "";
    const line = cr ? rawLine.slice(0, -1) : rawLine;

    if (isDiff && DIFF_HEADER_LINE.test(line)) {
      resetLexState();
      outLines.push(rawLine);
      continue;
    }

    const { marker, body } = splitLineMarker(line, isDiff);
    if (isDiff && activeMarker !== "" && !markerAllowsContinuation(true, activeMarker, marker)) {
      resetLexState();
    }
    activeMarker = marker;

    const out: string[] = [];
    let i = 0;
    let noClosingSlashOnLine = false;
    let justOpenedTemplate = false;
    let seenTokenOnLine = false;

    // Shared helper to consume a quoted or template-literal credential value (same line or after line break/comments).
    const consumeSecretQuotedValue = (prefixStart: number, quotePos: number, valQuote: QuoteDelimiter): boolean => {
      const valStart = quotePos + valQuote.length;
      if (valQuote === "`") {
        const closeIdx = findClosingQuoteIndex(body, valStart, "`");
        const singlePlain = closeIdx !== -1 && !body.slice(valStart, closeIdx).includes("${");
        if (singlePlain) {
          const inner = body.slice(valStart, closeIdx);
          const nextPos = closeIdx + 1;
          if (inner.length >= 4 && !SAFE_PLACEHOLDER_VALUE.test(inner.trim())) {
            out.push(body.slice(prefixStart, valStart), MASK, "`");
          } else {
            out.push(body.slice(prefixStart, nextPos));
          }
          i = nextPos;
          prevTokenKind = "expr-end";
          return false;
        }
        // Push a secret template frame for multiline OR interpolated template credentials so nested templates
        // and quoted fallbacks inside `${...}` stay redacted without prematurely terminating outer masking.
        out.push(body.slice(prefixStart, valStart));
        templateStack.push({
          braceDepth: 0,
          maskAllText: true,
          secretMode: "none",
          secretKeyIndent: 0,
          secretQuote: null,
          flowDepth: 0,
          publicBlockIndent: null,
        });
        justOpenedTemplate = true;
        i = valStart;
        return false;
      }
      const closeIdx = findClosingQuoteIndex(body, valStart, valQuote);
      if (closeIdx === -1) {
        out.push(body.slice(prefixStart, valStart), MASK);
        secretQuote = valQuote;
        i = body.length;
        return true;
      }
      const inner = body.slice(valStart, closeIdx);
      const nextPos = closeIdx + valQuote.length;
      if (inner.length >= 4 && !SAFE_PLACEHOLDER_VALUE.test(inner.trim())) {
        out.push(body.slice(prefixStart, valStart), MASK, valQuote);
      } else {
        out.push(body.slice(prefixStart, nextPos));
      }
      i = nextPos;
      prevTokenKind = "expr-end";
      return false;
    };

    // Update embedded YAML/env/public-block state at the start of a physical line when already in template literal text.
    if (!inBlockComment && secretQuote === null && continuedString === null && templateStack.length > 0) {
      const top = templateStack[templateStack.length - 1]!;
      if (top.braceDepth === 0 && !top.maskAllText) {
        if (top.publicBlockIndent !== null && body.trim() !== "" && indentInfo(body).width <= top.publicBlockIndent) {
          top.publicBlockIndent = null;
          top.flowDepth = 0;
          if (top.secretMode === "quoted" || top.secretMode === "flow-plain") {
            top.secretMode = "none";
            top.secretQuote = null;
          }
        }
        if (top.secretMode === "env-line" || top.secretMode === "env-token") {
          top.secretMode = "none";
        } else if (top.secretMode === "yaml-block") {
          if (body.trim() !== "" && indentInfo(body).width <= top.secretKeyIndent) {
            top.secretMode = "none";
          }
        } else if (top.secretMode === "yaml-plain") {
          const trimmed = body.trim();
          if (trimmed !== "" && !trimmed.startsWith("#")) {
            if (indentInfo(body).width <= top.secretKeyIndent || YAML_MAPPING_KEY_LINE.test(body)) {
              top.secretMode = "none";
            }
          }
        }
      }
    }

    while (i < body.length) {
      // 1. Inside a multiline quoted credential (`"..."`, `'...'`, `"""..."""`, `'''...'''`).
      if (secretQuote !== null) {
        const closeIdx = findClosingQuoteIndex(body, i, secretQuote);
        if (closeIdx === -1) {
          out.push(i === 0 ? `${indentInfo(body).ws}${MASK}` : MASK);
          i = body.length;
          break;
        }
        const beforeClose = body.slice(i, closeIdx);
        if (i === 0) {
          out.push(`${indentInfo(beforeClose).ws}${MASK}${secretQuote}`);
        } else {
          out.push(`${MASK}${secretQuote}`);
        }
        i = closeIdx + secretQuote.length;
        secretQuote = null;
        prevTokenKind = "expr-end";
        seenTokenOnLine = true;
        continue;
      }

      // 1.5. Inside an ordinary JS string literal continued across a backslash-newline `\` line continuation.
      if (continuedString !== null) {
        const outerCloseIdx = findClosingQuoteIndex(body, i, continuedString.outerQuote);
        const atLineStart = i === 0;
        if (outerCloseIdx === -1) {
          const hasCont = endsWithLineContinuation(body);
          const seg = hasCont ? body.slice(i, body.length - 1) : body.slice(i);
          const safeSeg = redactEmbeddedStringSegment(seg, continuedString, hasCont, atLineStart);
          out.push(hasCont ? `${safeSeg}\\` : safeSeg);
          if (!hasCont) continuedString = null;
          i = body.length;
          break;
        }
        const seg = body.slice(i, outerCloseIdx);
        const safeSeg = redactEmbeddedStringSegment(seg, continuedString, false, atLineStart);
        out.push(safeSeg, continuedString.outerQuote);
        i = outerCloseIdx + continuedString.outerQuote.length;
        continuedString = null;
        prevTokenKind = "expr-end";
        seenTokenOnLine = true;
        continue;
      }

      // 2. Inside a `/* ... */` block comment.
      if (inBlockComment) {
        const bcEnd = body.indexOf("*/", i);
        if (bcEnd === -1) {
          out.push(redactCommentSegment(body, i, body.length));
          i = body.length;
          break;
        }
        out.push(redactCommentSegment(body, i, bcEnd), "*/");
        i = bcEnd + 2;
        inBlockComment = false;
        continue;
      }

      // 3. Inside template literal text (`templateStack` non-empty and top `braceDepth === 0`).
      const topFrame = templateStack.length > 0 ? templateStack[templateStack.length - 1]! : null;
      if (topFrame !== null && topFrame.braceDepth === 0) {
        const chunkStart = i;
        let chunkEnd = i;
        let endedBy: "eol" | "backtick" | "interp" = "eol";
        while (chunkEnd < body.length) {
          const c = body[chunkEnd]!;
          if (c === "\\") {
            chunkEnd = Math.min(chunkEnd + 2, body.length);
            continue;
          }
          if (c === "`") {
            endedBy = "backtick";
            break;
          }
          if (c === "$" && body[chunkEnd + 1] === "{") {
            endedBy = "interp";
            break;
          }
          chunkEnd += 1;
        }

        const chunk = body.slice(chunkStart, chunkEnd);
        const atLineStart = chunkStart === 0;
        const canMatchYamlKey = atLineStart || justOpenedTemplate;
        justOpenedTemplate = false;
        const nextFlowCont =
          endedBy === "interp" || (endedBy === "eol" && hasNonEmptyTemplateFlowContinuation(lineIdx, marker));

        const applyScanResult = (res: ReturnType<typeof scanLineAssignments>): void => {
          out.push(res.text);
          if (topFrame.publicBlockIndent === null) {
            topFrame.flowDepth = res.endFlowDepth;
          }
          if (endedBy !== "backtick") {
            if (res.enteredQuote !== null) {
              topFrame.secretMode = "quoted";
              topFrame.secretQuote = res.enteredQuote;
            } else if (res.enteredFlowPlain) {
              topFrame.secretMode = "flow-plain";
            }
          }
        };

        if (topFrame.maskAllText) {
          if (chunk.trim() === "") {
            out.push(chunk);
          } else if (atLineStart) {
            out.push(`${indentInfo(chunk).ws}${MASK}`);
          } else {
            out.push(MASK);
          }
        } else if (topFrame.secretMode === "quoted" && topFrame.secretQuote !== null) {
          const closeIdx = findClosingQuoteIndex(chunk, 0, topFrame.secretQuote);
          if (closeIdx === -1) {
            if (chunk.trim() === "") {
              out.push(chunk);
            } else if (atLineStart) {
              out.push(`${indentInfo(chunk).ws}${MASK}`);
            } else {
              out.push(MASK);
            }
          } else {
            const q = topFrame.secretQuote;
            const beforeClose = chunk.slice(0, closeIdx);
            if (atLineStart) {
              out.push(`${indentInfo(beforeClose).ws}${MASK}${q}`);
            } else {
              out.push(`${MASK}${q}`);
            }
            topFrame.secretMode = "none";
            topFrame.secretQuote = null;
            const tail = chunk.slice(closeIdx + q.length);
            if (tail.length > 0) {
              const tailDepth =
                topFrame.publicBlockIndent === null && (topFrame.flowDepth > 0 || tail.trimStart().startsWith(","))
                  ? Math.max(topFrame.flowDepth, 1)
                  : 0;
              applyScanResult(scanLineAssignments(tail, tailDepth, nextFlowCont));
            }
          }
        } else if (topFrame.secretMode === "flow-plain") {
          if (chunk.trim() === "") {
            out.push(chunk);
          } else if (atLineStart && chunk.trimStart().startsWith("#")) {
            out.push(redactCommentSegment(chunk, 0, chunk.length));
          } else {
            const termIdx = findFlowTerminatorIndex(chunk);
            if (termIdx !== -1) {
              const beforeTerm = chunk.slice(0, termIdx);
              if (beforeTerm.trim() !== "") {
                out.push(atLineStart ? `${indentInfo(beforeTerm).ws}${MASK}` : MASK);
              } else {
                out.push(beforeTerm);
              }
              topFrame.secretMode = "none";
              const tail = chunk.slice(termIdx);
              const tailDepth = Math.max(topFrame.flowDepth, 1);
              applyScanResult(scanLineAssignments(tail, tailDepth, nextFlowCont));
            } else {
              let commentIdx = -1;
              for (let p = 0; p < chunk.length; p++) {
                if (chunk[p] === "#" && p > 0 && (chunk[p - 1] === " " || chunk[p - 1] === "\t")) {
                  commentIdx = p;
                  break;
                }
              }
              const valPart = commentIdx !== -1 ? chunk.slice(0, commentIdx) : chunk;
              const commentOut = commentIdx !== -1 ? redactCommentSegment(chunk, commentIdx, chunk.length) : "";
              if (valPart.trim() === "") {
                out.push(valPart, commentOut);
              } else {
                const trailWs = valPart.length - valPart.trimEnd().length;
                const trail = commentIdx !== -1 && trailWs > 0 ? valPart.slice(valPart.length - trailWs) : "";
                out.push(atLineStart ? `${indentInfo(valPart).ws}${MASK}${trail}${commentOut}` : `${MASK}${trail}${commentOut}`);
              }
            }
          }
        } else if (topFrame.secretMode === "env-line") {
          let commentIdx = -1;
          for (let p = 0; p < chunk.length; p++) {
            if (chunk[p] === "#" && p > 0 && (chunk[p - 1] === " " || chunk[p - 1] === "\t")) {
              commentIdx = p;
              break;
            }
          }
          const valPart = commentIdx !== -1 ? chunk.slice(0, commentIdx) : chunk;
          const commentOut = commentIdx !== -1 ? redactCommentSegment(chunk, commentIdx, chunk.length) : "";
          if (valPart.trim() === "") {
            out.push(valPart, commentOut);
          } else {
            const trailWs = valPart.length - valPart.trimEnd().length;
            const trail = commentIdx !== -1 && trailWs > 0 ? valPart.slice(valPart.length - trailWs) : "";
            out.push(atLineStart ? `${indentInfo(valPart).ws}${MASK}${trail}${commentOut}` : `${MASK}${trail}${commentOut}`);
          }
          if (commentIdx !== -1) {
            topFrame.secretMode = "none";
          }
        } else if (topFrame.secretMode === "env-token") {
          let delimIdx = -1;
          for (let p = 0; p < chunk.length; p++) {
            const c = chunk[p]!;
            if (
              c === " " ||
              c === "\t" ||
              c === ";" ||
              c === "&" ||
              c === "," ||
              c === ")" ||
              c === "}" ||
              c === "]" ||
              c === '"' ||
              c === "'"
            ) {
              delimIdx = p;
              break;
            }
          }
          if (delimIdx === 0) {
            topFrame.secretMode = "none";
            applyScanResult(
              scanLineAssignments(chunk, topFrame.publicBlockIndent === null ? topFrame.flowDepth : 0, nextFlowCont),
            );
          } else if (delimIdx > 0) {
            out.push(MASK);
            topFrame.secretMode = "none";
            applyScanResult(
              scanLineAssignments(
                chunk.slice(delimIdx),
                topFrame.publicBlockIndent === null ? topFrame.flowDepth : 0,
                nextFlowCont,
              ),
            );
          } else if (chunk.length > 0) {
            out.push(MASK);
          }
        } else if (topFrame.secretMode !== "none") {
          if (topFrame.secretMode === "yaml-plain" && atLineStart && chunk.trimStart().startsWith("#")) {
            out.push(redactCommentSegment(chunk, 0, chunk.length));
          } else if (chunk.trim() === "") {
            out.push(chunk);
          } else if (atLineStart) {
            out.push(`${indentInfo(chunk).ws}${MASK}`);
          } else {
            out.push(MASK);
          }
        } else {
          const effectiveFlowDepth = topFrame.publicBlockIndent === null ? topFrame.flowDepth : 0;
          const ym = canMatchYamlKey && effectiveFlowDepth === 0 ? YAML_KEY_PREFIX_RE.exec(chunk) : null;
          const em =
            !ym && canMatchYamlKey && effectiveFlowDepth === 0 ? ENV_EQ_KEY_PREFIX_RE.exec(chunk) : null;
          if (ym) {
            const keyIndent = atLineStart ? yamlKeyIndent(chunk) : 0;
            const nextIsIndented =
              endedBy !== "backtick" && hasIndentedTemplateContinuation(lineIdx, keyIndent, marker);
            const { pos: valStart } = skipYamlNodeProperties(chunk, ym[0].length, nextIsIndented && endedBy === "eol");
            const rest = chunk.slice(valStart);
            if (endedBy === "eol" && YAML_BLOCK_HEADER_RE.test(rest)) {
              out.push(`${chunk.slice(0, valStart)}${MASK}`);
              topFrame.secretMode = "yaml-block";
              topFrame.secretKeyIndent = keyIndent;
            } else if (endedBy === "eol" && (rest === "" || rest.startsWith("#"))) {
              out.push(rest.startsWith("#") ? `${chunk.slice(0, valStart)}${redactCommentSegment(rest, 0, rest.length)}` : chunk);
              topFrame.secretMode = "yaml-plain";
              topFrame.secretKeyIndent = keyIndent;
            } else if (readQuoteAt(chunk, valStart) !== null || rest.startsWith("{") || rest.startsWith("[")) {
              // Preserve actual quoted or flow-collection scalar mode BEFORE `endedBy === "interp"` so a quoted
              // password containing `${...}` and a subsequent `#`-prefixed line stays `"quoted"` rather than
              // reverting to `"yaml-plain"`.
              applyScanResult(scanLineAssignments(chunk, effectiveFlowDepth, nextFlowCont));
            } else if (endedBy === "interp") {
              out.push(`${chunk.slice(0, valStart)}${rest.trim() !== "" ? MASK : ""}`);
              // Carry secret state through the interpolation (whether single-line, multiline, or nested) so any
              // literal suffix after `}` and any indented continuation lines below stay masked.
              topFrame.secretMode = "yaml-plain";
              topFrame.secretKeyIndent = keyIndent;
            } else {
              let commentIdx = -1;
              for (let p = valStart; p < chunk.length; p++) {
                if (chunk[p] === "#" && p > valStart && (chunk[p - 1] === " " || chunk[p - 1] === "\t")) {
                  commentIdx = p;
                  break;
                }
              }
              const valRaw = commentIdx !== -1 ? chunk.slice(valStart, commentIdx) : rest;
              const commentOut = commentIdx !== -1 ? redactCommentSegment(chunk, commentIdx, chunk.length) : "";
              const trimmed = valRaw.trim();
              if (nextIsIndented) {
                const trailWs = valRaw.length - valRaw.trimEnd().length;
                const trail = commentIdx !== -1 && trailWs > 0 ? valRaw.slice(valRaw.length - trailWs) : "";
                out.push(`${chunk.slice(0, valStart)}${MASK}${trail}${commentOut}`);
                topFrame.secretMode = "yaml-plain";
                topFrame.secretKeyIndent = keyIndent;
              } else if (!SAFE_PLACEHOLDER_VALUE.test(trimmed) && !TS_TYPE_UNION.test(trimmed) && trimmed.length >= 4) {
                const trailWs = valRaw.length - valRaw.trimEnd().length;
                const trail = commentIdx !== -1 && trailWs > 0 ? valRaw.slice(valRaw.length - trailWs) : "";
                out.push(`${chunk.slice(0, valStart)}${MASK}${trail}${commentOut}`);
              } else {
                out.push(`${chunk.slice(0, valStart)}${valRaw}${commentOut}`);
              }
            }
          } else if (em) {
            const valStart = em[0].length;
            const rest = chunk.slice(valStart);
            if (readQuoteAt(chunk, valStart) !== null) {
              applyScanResult(scanLineAssignments(chunk, effectiveFlowDepth, nextFlowCont));
            } else if (endedBy === "interp") {
              out.push(`${chunk.slice(0, valStart)}${rest.trim() !== "" ? MASK : ""}`);
              topFrame.secretMode = "env-line";
            } else {
              applyScanResult(scanLineAssignments(chunk, effectiveFlowDepth, nextFlowCont));
            }
          } else {
            const pubBlockIndent =
              topFrame.publicBlockIndent === null && canMatchYamlKey && endedBy === "eol"
                ? detectPublicYamlBlockIndent(chunk, effectiveFlowDepth)
                : null;
            if (pubBlockIndent !== null) {
              out.push(scanLineAssignments(chunk, effectiveFlowDepth, false).text);
              topFrame.flowDepth = 0;
              topFrame.publicBlockIndent = pubBlockIndent;
            } else {
              const res = scanLineAssignments(chunk, effectiveFlowDepth, nextFlowCont);
              const midEq =
                endedBy === "interp" && res.enteredQuote === null && !res.enteredFlowPlain && res.endFlowDepth === 0
                  ? MID_LINE_ENV_EQ_BEFORE_INTERP_RE.exec(chunk)
                  : null;
              if (midEq) {
                const prefixVal = midEq[2]!;
                const head = chunk.slice(0, chunk.length - prefixVal.length);
                out.push(scanLineAssignments(head, effectiveFlowDepth, false).text, prefixVal.length > 0 ? MASK : "");
                topFrame.secretMode = "env-token";
              } else {
                applyScanResult(res);
              }
            }
          }
        }

        if (endedBy === "interp") {
          out.push("${");
          topFrame.braceDepth = 1;
          prevTokenKind = "other";
          seenTokenOnLine = true;
          i = chunkEnd + 2;
        } else if (endedBy === "backtick") {
          out.push("`");
          templateStack.pop();
          prevTokenKind = "expr-end";
          seenTokenOnLine = true;
          i = chunkEnd + 1;
        } else {
          i = body.length;
        }
        continue;
      }

      // 4. Normal source code (top-level or inside `${ ... }` interpolation).
      const ch = body[i]!;

      // Horizontal whitespace: preserves `prevTokenKind`, `pendingCondParen`, `prevWasDot`, `pendingSecretValue`, `pendingTypeAnnotation`.
      if (ch === " " || ch === "\t") {
        let j = i + 1;
        while (j < body.length && (body[j] === " " || body[j] === "\t")) j++;
        out.push(body.slice(i, j));
        i = j;
        continue;
      }

      // Single-line `//` comment: redact independently, preserving lookbehind flags.
      if (ch === "/" && body[i + 1] === "/") {
        out.push("//", redactCommentSegment(body, i + 2, body.length));
        i = body.length;
        break;
      }

      // Block `/* ... */` comment: redact inline or carry `inBlockComment` across lines, preserving lookbehind flags.
      if (ch === "/" && body[i + 1] === "*") {
        const bcEnd = body.indexOf("*/", i + 2);
        if (bcEnd === -1) {
          out.push("/*", redactCommentSegment(body, i + 2, body.length));
          inBlockComment = true;
          i = body.length;
          break;
        }
        out.push("/*", redactCommentSegment(body, i + 2, bcEnd), "*/");
        i = bcEnd + 2;
        continue;
      }

      // Shell/Ruby `# ` comment (space/tab after `#` keeps JS/TS `#privateField` intact).
      if (ch === "#" && (body[i + 1] === " " || body[i + 1] === "\t")) {
        out.push("#", redactCommentSegment(body, i + 1, body.length));
        i = body.length;
        break;
      }

      // Non-whitespace/non-comment token begins: snapshot and clear single-token lookbehind flags.
      const condParen = pendingCondParen;
      const afterDot = prevWasDot;
      const wasPendingSecret = pendingSecretValue;
      const hadTokenOnLine = seenTokenOnLine;
      pendingCondParen = false;
      prevWasDot = false;
      pendingSecretValue = false;
      seenTokenOnLine = true;

      // ASI boundary check: a new physical line starting with a fresh declaration/identifier after a completed
      // expression ends any uninitialized TS type annotation (`class Foo { password: string\n publicName = "..." }`).
      if (
        !hadTokenOnLine &&
        pendingTypeAnnotation &&
        typeGroupDepth === 0 &&
        typeAngleDepth === 0 &&
        prevTokenKind === "expr-end" &&
        ch !== "=" &&
        ch !== "|" &&
        ch !== "&" &&
        ch !== "[" &&
        ch !== "." &&
        ch !== "?" &&
        ch !== ":" &&
        ch !== "<" &&
        ch !== ">" &&
        ch !== ";" &&
        ch !== "," &&
        ch !== ")" &&
        ch !== "}"
      ) {
        pendingTypeAnnotation = false;
      }

      // `/` outside comments: regex literal when `prevTokenKind === "other"`, division when `prevTokenKind === "expr-end"`.
      if (ch === "/") {
        if (prevTokenKind === "other" && !noClosingSlashOnLine) {
          const endSlash = findRegexLiteralEnd(body, i);
          if (endSlash !== -1) {
            let flagEnd = endSlash + 1;
            while (flagEnd < body.length && /[A-Za-z]/.test(body[flagEnd]!)) flagEnd++;
            out.push(body.slice(i, flagEnd));
            i = flagEnd;
            prevTokenKind = "expr-end";
            continue;
          }
          noClosingSlashOnLine = true;
        }
        out.push("/");
        i += 1;
        prevTokenKind = "other";
        continue;
      }

      // Postfix/prefix `++` and `--`: neither can legally precede a JS/TS regex literal, so mark `"expr-end"`.
      if ((ch === "+" || ch === "-") && body[i + 1] === ch) {
        out.push(ch, ch);
        i += 2;
        prevTokenKind = "expr-end";
        continue;
      }

      // Function-type / arrow operator `=>` (consumed atomically so `>` never decrements `typeAngleDepth`).
      if (ch === "=" && body[i + 1] === ">") {
        out.push("=>");
        i += 2;
        prevTokenKind = "other";
        continue;
      }

      // Equality operators `==` / `===` (never an initializer `=`).
      if (ch === "=" && body[i + 1] === "=") {
        const len = body[i + 2] === "=" ? 3 : 2;
        out.push(body.slice(i, i + len));
        i += len;
        prevTokenKind = "other";
        continue;
      }

      // Typed TS credential initializer (`const password: string = "..."`, `function f(password: string = "...")`).
      if (ch === "=" && pendingTypeAnnotation && typeGroupDepth === 0 && typeAngleDepth === 0) {
        out.push("=");
        i += 1;
        prevTokenKind = "other";
        pendingTypeAnnotation = false;
        pendingSecretValue = true;
        continue;
      }

      // Credential assignment (`api_key = "..."`, `"client_secret": '...'`, `token = \`...\``) at word/quote boundary.
      // Backticks are excluded from key quotes here so template literals like `` `password: ${...}` `` always open a
      // TemplateFrame instead of being consumed as a quoted key.
      const prevCh = i > 0 ? body[i - 1]! : "";
      if ((ch === '"' || ch === "'" || /[A-Za-z_]/.test(ch)) && !/[A-Za-z0-9_$]/.test(prevCh)) {
        CODE_SECRET_ASSIGNMENT_STICKY_RE.lastIndex = i;
        const m = CODE_SECRET_ASSIGNMENT_STICKY_RE.exec(body);
        if (m) {
          const afterOp = i + m[0].length;
          const matchedColon = m[0].includes(":");
          const valQuote = readQuoteAt(body, afterOp);
          if (valQuote) {
            if (consumeSecretQuotedValue(i, afterOp, valQuote)) {
              pendingTypeAnnotation = false;
              typeGroupDepth = 0;
              typeAngleDepth = 0;
              break;
            }
            if (matchedColon && valQuote !== "`") {
              pendingTypeAnnotation = true;
              typeGroupDepth = 0;
              typeAngleDepth = 0;
            }
            continue;
          }
          out.push(m[0]);
          i = afterOp;
          prevTokenKind = "other";
          pendingSecretValue = true;
          if (matchedColon) {
            pendingTypeAnnotation = true;
            typeGroupDepth = 0;
            typeAngleDepth = 0;
          }
          continue;
        }
      }

      const enclosingFrame = templateStack.length > 0 ? templateStack[templateStack.length - 1]! : null;
      const inSecretInterp =
        enclosingFrame !== null && (enclosingFrame.maskAllText || enclosingFrame.secretMode !== "none");

      // Single/double-quoted (or Python triple-quoted) string literal.
      if (ch === '"' || ch === "'") {
        const q = readQuoteAt(body, i) ?? ch;
        if (wasPendingSecret) {
          if (consumeSecretQuotedValue(i, i, q)) {
            pendingTypeAnnotation = false;
            typeGroupDepth = 0;
            typeAngleDepth = 0;
            break;
          }
          continue;
        }
        const valStart = i + q.length;
        const closeIdx = findClosingQuoteIndex(body, valStart, q);
        if (inSecretInterp) {
          if (closeIdx === -1) {
            out.push(q, MASK);
            secretQuote = q;
            i = body.length;
            break;
          }
          const inner = body.slice(valStart, closeIdx);
          if (inner.trim().length > 0) {
            out.push(q, MASK, q);
          } else {
            out.push(body.slice(i, closeIdx + q.length));
          }
          i = closeIdx + q.length;
          prevTokenKind = "expr-end";
          continue;
        }
        if (closeIdx === -1) {
          if ((q === '"' || q === "'") && endsWithLineContinuation(body)) {
            const st: EmbeddedStringState = {
              outerQuote: q,
              innerSecretQuote: null,
              pendingInnerSecret: false,
              flowDepth: 0,
              inInnerQuote: null,
            };
            const seg = body.slice(valStart, body.length - 1);
            const safeSeg = redactEmbeddedStringSegment(seg, st, true, false);
            out.push(`${q}${safeSeg}\\`);
            continuedString = st;
            i = body.length;
            break;
          }
          const inner = body.slice(valStart);
          const safeInner = redactEmbeddedStringCredentials(inner, q);
          out.push(safeInner !== inner ? `${q}${safeInner}` : body.slice(i));
          i = body.length;
          prevTokenKind = "expr-end";
          break;
        }
        const inner = body.slice(valStart, closeIdx);
        const safeInner = redactEmbeddedStringCredentials(inner, q);
        out.push(safeInner !== inner ? `${q}${safeInner}${q}` : body.slice(i, closeIdx + q.length));
        i = closeIdx + q.length;
        prevTokenKind = "expr-end";
        continue;
      }

      // Backtick template literal (inherits `maskAllText` if pending secret value or nested inside a secret interpolation).
      if (ch === "`") {
        if (wasPendingSecret) {
          if (consumeSecretQuotedValue(i, i, "`")) break;
          continue;
        }
        out.push("`");
        templateStack.push({
          braceDepth: 0,
          maskAllText: inSecretInterp,
          secretMode: "none",
          secretKeyIndent: 0,
          secretQuote: null,
          flowDepth: 0,
          publicBlockIndent: null,
        });
        justOpenedTemplate = true;
        i += 1;
        continue;
      }

      // Parentheses: track whether `(...)` belongs to `if`/`while`/`for`/`with` so `if (ok) /re/` vs `(a + b) / c`
      // are both classified accurately, preserve `pendingSecretValue` across grouping `const password = ("...")`,
      // and track TS type-annotation grouping depth.
      if (ch === "(") {
        parenStack.push(condParen);
        if (wasPendingSecret) pendingSecretValue = true;
        if (pendingTypeAnnotation) typeGroupDepth += 1;
        out.push("(");
        i += 1;
        prevTokenKind = "other";
        continue;
      }
      if (ch === ")") {
        const wasCond = parenStack.length > 0 ? parenStack.pop()! : false;
        if (pendingTypeAnnotation) {
          if (typeGroupDepth > 0) {
            typeGroupDepth -= 1;
          } else {
            pendingTypeAnnotation = false;
            typeAngleDepth = 0;
          }
        }
        out.push(")");
        i += 1;
        prevTokenKind = wasCond ? "other" : "expr-end";
        continue;
      }

      // Braces: track `${ ... }` interpolation depth on the top template frame and TS type-annotation depth.
      if (ch === "{") {
        if (templateStack.length > 0) {
          templateStack[templateStack.length - 1]!.braceDepth += 1;
        }
        if (pendingTypeAnnotation) typeGroupDepth += 1;
        out.push("{");
        i += 1;
        prevTokenKind = "other";
        continue;
      }
      if (ch === "}") {
        if (templateStack.length > 0 && templateStack[templateStack.length - 1]!.braceDepth > 0) {
          templateStack[templateStack.length - 1]!.braceDepth -= 1;
        }
        if (pendingTypeAnnotation) {
          if (typeGroupDepth > 0) {
            typeGroupDepth -= 1;
          } else {
            pendingTypeAnnotation = false;
            typeAngleDepth = 0;
          }
        }
        out.push("}");
        i += 1;
        prevTokenKind = "other";
        continue;
      }

      // Brackets, generic angle brackets, and statement/property terminators for TS type annotations.
      if (pendingTypeAnnotation) {
        if (ch === "[") typeGroupDepth += 1;
        else if (ch === "]" && typeGroupDepth > 0) typeGroupDepth -= 1;
        else if (ch === "<") typeAngleDepth += 1;
        else if (ch === ">" && typeAngleDepth > 0) typeAngleDepth -= 1;
        else if (ch === ";" && typeGroupDepth === 0) {
          pendingTypeAnnotation = false;
          typeAngleDepth = 0;
        } else if (ch === "," && typeGroupDepth === 0 && typeAngleDepth === 0) {
          pendingTypeAnnotation = false;
        }
      }

      // TypeScript postfix non-null assertion (`value! / scale`) preserves `"expr-end"` on the same line, while unary
      // logical NOT (`!/re/.test(s)`) and `!=`/`!==` expect an expression next.
      if (ch === "!" && body[i + 1] !== "=") {
        out.push("!");
        i += 1;
        prevTokenKind = hadTokenOnLine && prevTokenKind === "expr-end" ? "expr-end" : "other";
        continue;
      }

      // Identifier or keyword (member properties after `.` like `metrics.new` are expressions, never keywords).
      if (/[A-Za-z_$]/.test(ch)) {
        let j = i + 1;
        while (j < body.length && /[A-Za-z0-9_$]/.test(body[j]!)) j++;
        const word = body.slice(i, j);
        out.push(word);
        i = j;
        pendingCondParen = !afterDot && CONDITIONAL_KEYWORDS.has(word);
        prevTokenKind = !afterDot && REGEX_PRECEDING_KEYWORDS.has(word) ? "other" : "expr-end";
        continue;
      }

      // Number literal.
      if (/[0-9]/.test(ch)) {
        let j = i + 1;
        while (j < body.length && /[0-9A-Za-z_.]/.test(body[j]!)) j++;
        out.push(body.slice(i, j));
        i = j;
        prevTokenKind = "expr-end";
        continue;
      }

      // Closing brackets end expressions; `.` marks member access; all other punctuation expects an expression next.
      if (ch === ".") prevWasDot = true;
      out.push(ch);
      i += 1;
      prevTokenKind = ch === "]" ? "expr-end" : "other";
    }

    const rebuilt = out.join("");
    outLines.push(rebuilt !== body ? `${marker}${rebuilt}${cr}` : rawLine);
  }

  return outLines;
}

/**
 * Linear-time 1-to-1 line-preserving multiline secret redactor covering:
 * - Public & secret YAML block scalars (`|`, `|-`, `|+`, `>`, `>-`, `>+`, `|2`) so literal `{`/`[` inside public
 *   descriptions can never corrupt flow nesting state for later secrets,
 * - YAML plain-scalar continuations across blank lines (YAML 1.2.2 folding rules) with deferred placeholder exemption
 *   and single-line YAML scalars (including spaces & punctuation in config/YAML mode),
 * - Single-line and multiline quoted/triple-quoted credential values (including after YAML tags/anchors and
 *   both quoted & unquoted/wrapped follow-on credentials in YAML flow mappings, ignoring comment delimiters),
 * - Unterminated values truncated at EOF/clip boundaries.
 * Always returns an array of the exact same length as `rawLines`.
 */
function redactMultilineLines(
  rawLines: readonly string[],
  isDiff: boolean,
  unwrapComments = true,
): string[] {
  const outLines: string[] = [];
  const nextSubstantive = buildNextSubstantiveIndex(rawLines, isDiff);

  const getNextSubstantiveIdx = (lineIdx: number, sourceMarker: string): number => {
    if (!isDiff) return nextSubstantive.any[lineIdx]!;
    if (sourceMarker === "+") return nextSubstantive.plus[lineIdx]!;
    if (sourceMarker === "-") return nextSubstantive.minus[lineIdx]!;
    return nextSubstantive.any[lineIdx]!;
  };

  const hasIndentedPlainContinuation = (lineIdx: number, keyIndent: number, sourceMarker: string): boolean => {
    const nextIdx = getNextSubstantiveIdx(lineIdx, sourceMarker);
    if (nextIdx === -1) return false;
    return nextSubstantive.lineIndent[nextIdx]! > keyIndent && nextSubstantive.lineIsMappingKey[nextIdx] === 0;
  };

  const hasNonEmptyFlowContinuation = (lineIdx: number, sourceMarker: string): boolean => {
    const nextIdx = getNextSubstantiveIdx(lineIdx, sourceMarker);
    if (nextIdx === -1) return false;
    const ch = nextSubstantive.lineFirstChar[nextIdx]!;
    return ch !== 0 && ch !== 44 /* , */ && ch !== 125 /* } */ && ch !== 93 /* ] */;
  };

  type MultilineState =
    | { kind: "none" }
    | { kind: "yaml-block"; keyIndent: number; sourceMarker: string }
    | { kind: "yaml-plain"; keyIndent: number; sourceMarker: string }
    | { kind: "flow-plain"; sourceMarker: string }
    | { kind: "quoted"; quote: QuoteDelimiter; sourceMarker: string };

  let state: MultilineState = { kind: "none" };
  let publicBlock: { keyIndent: number; sourceMarker: string } | null = null;
  let flowDepth = 0;

  for (let lineIdx = 0; lineIdx < rawLines.length; lineIdx++) {
    const rawLine = rawLines[lineIdx]!;
    const cr = rawLine.endsWith("\r") ? "\r" : "";
    const line = cr ? rawLine.slice(0, -1) : rawLine;

    if (isDiff && DIFF_HEADER_LINE.test(line)) {
      state = { kind: "none" };
      publicBlock = null;
      flowDepth = 0;
      outLines.push(rawLine);
      continue;
    }

    const { marker, body } = splitLineMarker(line, isDiff);
    if (state.kind !== "none" && !markerAllowsContinuation(isDiff, state.sourceMarker, marker)) {
      state = { kind: "none" };
    }
    if (publicBlock !== null) {
      if (!markerAllowsContinuation(isDiff, publicBlock.sourceMarker, marker)) {
        publicBlock = null;
        flowDepth = 0;
      } else if (body.trim() !== "" && indentInfo(body).width <= publicBlock.keyIndent) {
        // Exited the public YAML block scalar: discard any literal `{`/`[` or unclosed inline state from inside it
        // so prose/examples in `description: |` / `release notes: |` / `说明: |` / `[a, b]: |` never corrupt `flowDepth`.
        publicBlock = null;
        flowDepth = 0;
        if (state.kind === "quoted" || state.kind === "flow-plain") {
          state = { kind: "none" };
        }
      }
    }

    // Unwrap contiguous full-line `#` comment runs (including intervening blank lines without `#`) in config/YAML
    // mode and run the same multiline redactor on them (1-to-1, bounded depth) so commented-out multiline
    // credentials (`# password: |-` even across blank lines, `# password:\n#   secret`, `# api_key: "multi\n#   line"`)
    // are fully redacted while preserving harmless comments and outer parser state.
    if (
      unwrapComments &&
      (state.kind === "none" || state.kind === "yaml-plain" || state.kind === "flow-plain") &&
      /^[ \t]*#/.test(body)
    ) {
      const innerLines: string[] = [];
      const meta: Array<{ raw: string; marker: string; prefix: string | null; maskedPrefix: string; cr: string }> = [];
      let k = lineIdx;
      while (k < rawLines.length) {
        const kRaw = rawLines[k]!;
        const kCr = kRaw.endsWith("\r") ? "\r" : "";
        const kLine = kCr ? kRaw.slice(0, -1) : kRaw;
        if (isDiff && DIFF_HEADER_LINE.test(kLine)) break;
        const { marker: kMarker, body: kBody } = splitLineMarker(kLine, isDiff);
        if (state.kind !== "none" && !markerAllowsContinuation(isDiff, state.sourceMarker, kMarker)) break;
        if (publicBlock !== null) {
          if (!markerAllowsContinuation(isDiff, publicBlock.sourceMarker, kMarker)) break;
          if (k > lineIdx && kBody.trim() !== "" && indentInfo(kBody).width <= publicBlock.keyIndent) break;
        }
        if (kBody.trim() === "") {
          // Keep blank lines inside the comment run so commented YAML block/plain scalars carry state across paragraphs.
          innerLines.push(kRaw);
          meta.push({ raw: kRaw, marker: kMarker, prefix: null, maskedPrefix: "", cr: kCr });
          k++;
          continue;
        }
        const hashMatch = /^([ \t]*#+)/.exec(kBody);
        if (!hashMatch) break;
        const prefix = hashMatch[1]!;
        const maskedPrefix = prefix.replace(/#/g, " ");
        innerLines.push(`${kMarker}${maskedPrefix}${kBody.slice(prefix.length)}${kCr}`);
        meta.push({ raw: kRaw, marker: kMarker, prefix, maskedPrefix, cr: kCr });
        k++;
      }
      const redactedInner = redactMultilineLines(innerLines, isDiff, false);
      for (let idx = 0; idx < redactedInner.length; idx++) {
        const m = meta[idx]!;
        if (m.prefix === null) {
          outLines.push(m.raw);
          continue;
        }
        const rRaw = redactedInner[idx]!;
        const rNoCr = m.cr && rRaw.endsWith("\r") ? rRaw.slice(0, -1) : rRaw;
        const rBody = m.marker ? rNoCr.slice(m.marker.length) : rNoCr;
        if (rBody.startsWith(m.maskedPrefix)) {
          outLines.push(`${m.marker}${m.prefix}${rBody.slice(m.prefix.length)}${m.cr}`);
        } else {
          const rest = rBody.trimStart();
          outLines.push(`${m.marker}${m.prefix}${rest ? ` ${rest}` : ""}${m.cr}`);
        }
      }
      lineIdx = k - 1;
      continue;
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
      // YAML 1.2.2 preserves plain-scalar continuation across blank lines (and comments before a delayed value);
      // only a non-blank, non-comment line at indent <= keyIndent or a nested YAML mapping key terminates it.
      const trimmedPlain = body.trim();
      if (trimmedPlain === "") {
        outLines.push(rawLine);
        continue;
      }
      if (trimmedPlain.startsWith("#")) {
        const safeComment = redactCommentSegment(body, 0, body.length);
        outLines.push(safeComment !== body ? `${marker}${safeComment}${cr}` : rawLine);
        continue;
      }
      const { width, ws } = indentInfo(body);
      if (width > state.keyIndent && !YAML_MAPPING_KEY_LINE.test(body)) {
        outLines.push(`${marker}${ws}${MASK}${cr}`);
        continue;
      }
      state = { kind: "none" };
    } else if (state.kind === "flow-plain") {
      const trimmedFlow = body.trim();
      if (trimmedFlow === "") {
        outLines.push(rawLine);
        continue;
      }
      if (trimmedFlow.startsWith("#")) {
        // Full-line YAML comments inside a flow mapping never clear `flow-plain`, while still redacting
        // any commented-out credentials on that comment line independently.
        const safeComment = redactCommentSegment(body, 0, body.length);
        outLines.push(safeComment !== body ? `${marker}${safeComment}${cr}` : rawLine);
        continue;
      }
      const { ws } = indentInfo(body);
      const termIdx = findFlowTerminatorIndex(body);
      if (termIdx !== -1) {
        const tail = body.slice(termIdx);
        const tailDepth = Math.max(flowDepth, 1);
        const nextFlowCont = hasNonEmptyFlowContinuation(lineIdx, marker);
        const scannedTail = scanLineAssignments(tail, tailDepth, nextFlowCont);
        const hasValueBeforeTerm = body.slice(0, termIdx).trim() !== "";
        outLines.push(`${marker}${ws}${hasValueBeforeTerm ? MASK : ""}${scannedTail.text}${cr}`);
        flowDepth = scannedTail.endFlowDepth;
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
        const nextFlowCont = hasNonEmptyFlowContinuation(lineIdx, marker);
        const scannedTail = scanLineAssignments(tail, tailDepth, nextFlowCont);
        outLines.push(`${marker}${ws}${MASK}${state.quote}${scannedTail.text}${cr}`);
        flowDepth = scannedTail.endFlowDepth;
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
    if (yamlKeyMatch) {
      const keyIndent = yamlKeyIndent(body);
      const afterColon = yamlKeyMatch[0].length;
      const nextIsIndented = hasIndentedPlainContinuation(lineIdx, keyIndent, marker);
      const { pos: valStart } = skipYamlNodeProperties(body, afterColon, nextIsIndented);
      const rest = body.slice(valStart);

      if (YAML_BLOCK_HEADER_RE.test(rest)) {
        outLines.push(`${marker}${body.slice(0, valStart)}${MASK}${cr}`);
        state = { kind: "yaml-block", keyIndent, sourceMarker: marker };
        continue;
      }
      if (flowDepth === 0) {
        if (rest === "" || rest.startsWith("#")) {
          const safeRest = rest.startsWith("#") ? redactCommentSegment(rest, 0, rest.length) : rest;
          outLines.push(safeRest !== rest ? `${marker}${body.slice(0, valStart)}${safeRest}${cr}` : rawLine);
          state = { kind: "yaml-plain", keyIndent, sourceMarker: marker };
          continue;
        }
        if (readQuoteAt(body, valStart) === null && !/^[{}[\]]/.test(rest)) {
          const trimmed = rest.trim();
          // Defer placeholder exemption when the scalar continues on indented lines below (e.g. `password: example\n  secret-part-2`).
          if (nextIsIndented && !/^\*{3,}$/.test(trimmed)) {
            outLines.push(`${marker}${body.slice(0, valStart)}${MASK}${cr}`);
            state = { kind: "yaml-plain", keyIndent, sourceMarker: marker };
            continue;
          }
          if (!SAFE_PLACEHOLDER_VALUE.test(trimmed) && !TS_TYPE_UNION.test(trimmed) && trimmed.length >= 4) {
            outLines.push(`${marker}${body.slice(0, valStart)}${MASK}${cr}`);
            continue;
          }
        }
      }
    }

    // Track public YAML block scalars (`description: |`, `release notes: |`, `说明: |-`, `[region, service]: |`,
    // `{api_key: SECRET}: |`, `]: |`, `- |`, etc.) so literal `{`/`[` inside public blocks never corrupt
    // `flowDepth` for subsequent secret fields while scanning the header key itself for credentials.
    if (publicBlock === null) {
      const publicBlockIndent = detectPublicYamlBlockIndent(body, flowDepth);
      if (publicBlockIndent !== null) {
        const safeHeader = scanLineAssignments(body, flowDepth, false).text;
        outLines.push(safeHeader !== body ? `${marker}${safeHeader}${cr}` : rawLine);
        flowDepth = 0;
        publicBlock = { keyIndent: publicBlockIndent, sourceMarker: marker };
        continue;
      }
    }

    const nextFlowCont =
      flowDepth > 0 || body.includes("{") || body.includes("[") ? hasNonEmptyFlowContinuation(lineIdx, marker) : false;
    const scanned = scanLineAssignments(body, flowDepth, nextFlowCont);
    flowDepth = scanned.endFlowDepth;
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
  `(^[+\\- \\t]*(?:(?:#|//)[ \\t]*)?)(${SECRET_FIELD_NAME})([ \\t]*[:=][ \\t]*)([^\\s#"'\`,;{}[\\]()<>]{6,})(?=[ \\t]*(?:#|$))`,
  "gim",
);

const SAFE_PLACEHOLDER_VALUE = /^(?:true|false|null|undefined|string|number|boolean|none|empty|changeme|placeholder|example|your[_-]?[a-z0-9_-]*|<[^<>:=]{1,128}>|\$\{?[A-Za-z0-9_.-]+\}?|\*{3,})$/i;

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
  const multi = mode === "code" ? redactCodeLines(pemSafe, false) : redactMultilineLines(pemSafe, false);
  return multi.map(redactSingleLine);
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
  const split = out.split("\n");
  const multi = mode === "code" ? redactCodeLines(split, isDiff) : redactMultilineLines(split, isDiff);
  return multi.map(redactSingleLine).join("\n");
}

/** A remote's URL as it may be shown: without a password or token, in its user part or its query. */
export function redactUrl(url: string): string {
  return redact(url);
}
