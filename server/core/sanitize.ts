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

interface CodeLexState {
  inBlockComment: boolean;
  templateBraceDepths: number[];
}

function emptyCodeLexState(): CodeLexState {
  return { inBlockComment: false, templateBraceDepths: [] };
}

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

function canPrecedeRegex(text: string, slashIdx: number): boolean {
  let j = slashIdx - 1;
  while (j >= 0) {
    while (j >= 0 && (text[j] === " " || text[j] === "\t")) j--;
    if (j < 0) return true;
    // Skip backwards over an inline `/* ... */` block comment to inspect the real preceding token.
    if (text[j] === "/" && j > 0 && text[j - 1] === "*") {
      const openBc = text.lastIndexOf("/*", j - 2);
      if (openBc === -1) return false;
      j = openBc - 1;
      continue;
    }
    break;
  }
  if (j < 0) return true;
  const prev = text[j]!;
  // Postfix `++` and `--` end an expression (prefix `++/re/` is a JS syntax error), so a following `/` is division.
  if ((prev === "+" || prev === "-") && j > 0 && text[j - 1] === prev) return false;
  if ("([{,;:!=?&|^~+-*%<>/".includes(prev)) return true;
  if (/[A-Za-z0-9_$]/.test(prev)) {
    let w = j;
    while (w > 0 && /[A-Za-z0-9_$]/.test(text[w - 1]!)) w--;
    return REGEX_PRECEDING_KEYWORDS.has(text.slice(w, j + 1));
  }
  return false;
}

/**
 * Walks past a balanced `${ ... }` JS/TS template interpolation starting at `interpStart` (pointing at `$`) on a
 * single line. Returns the index immediately after the matching `}`, or `-1` if the interpolation does not close
 * on this line.
 */
function findTemplateInterpolationEnd(text: string, interpStart: number): number {
  let j = interpStart + 2;
  let brace = 1;
  let innerQ: '"' | "'" | "`" | null = null;
  while (j < text.length && brace > 0) {
    const c = text[j]!;
    if (innerQ !== null) {
      if (c === "\\") {
        j += 2;
        continue;
      }
      if (c === innerQ) innerQ = null;
      j += 1;
      continue;
    }
    if (c === '"' || c === "'" || c === "`") {
      innerQ = c;
      j += 1;
      continue;
    }
    if (c === "{") brace += 1;
    else if (c === "}") brace -= 1;
    j += 1;
  }
  return brace === 0 ? j : -1;
}

function hasUnclosedTemplateInterpolation(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (ch === "\\") {
      i += 1;
      continue;
    }
    if (ch === "$" && text[i + 1] === "{") {
      const end = findTemplateInterpolationEnd(text, i);
      if (end === -1) return true;
      i = end - 1;
    }
  }
  return false;
}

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

interface FlowScanState {
  depth: number;
  quote: '"' | "'" | "`" | null;
  inComment: boolean;
  inBlockComment: boolean;
  templateBraceDepths: number[];
  /** Closing `/` index of an active JS/TS regex literal when a match fell inside it (`-1` otherwise). */
  regexEndPos: number;
  /** True once a regex scan reached EOL without finding a closing `/`, keeping total regex scanning O(line.length). */
  noClosingSlash: boolean;
}

function advanceFlowState(state: FlowScanState, text: string, from: number, to: number, mode: RedactMode): void {
  if (state.inComment) return;
  if (mode === "code") {
    for (let i = from; i < to; i++) {
      const ch = text[i]!;
      if (state.inBlockComment) {
        if (ch === "*" && i + 1 < to && text[i + 1] === "/") {
          state.inBlockComment = false;
          i += 1;
        }
        continue;
      }
      if (state.quote !== null) {
        if (ch === "\\") {
          if (i + 1 < to) i += 1;
          continue;
        }
        if (ch === state.quote) {
          state.quote = null;
        }
        continue;
      }
      const tmplDepths = state.templateBraceDepths;
      if (tmplDepths.length > 0 && tmplDepths[tmplDepths.length - 1] === 0) {
        if (ch === "\\") {
          if (i + 1 < to) i += 1;
          continue;
        }
        if (ch === "$" && i + 1 < to && text[i + 1] === "{") {
          tmplDepths[tmplDepths.length - 1] = 1;
          i += 1;
          continue;
        }
        if (ch === "`") {
          tmplDepths.pop();
        }
        continue;
      }
      // Outside quotes, block comments, and template text: `//` starts a line comment anywhere even when touching
      // the preceding token (`foo();// password: ...`); `/*` starts a block comment; `/.../` skips JS regex literals
      // so backticks inside regexes (`/`/`) never enter template state; `# ` starts a shell/Ruby comment.
      if (ch === "/" && i + 1 < to && text[i + 1] === "/") {
        state.inComment = true;
        return;
      }
      if (ch === "/" && i + 1 < to && text[i + 1] === "*") {
        state.inBlockComment = true;
        i += 1;
        continue;
      }
      if (ch === "/" && !state.noClosingSlash && canPrecedeRegex(text, i)) {
        const endSlash = findRegexLiteralEnd(text, i);
        if (endSlash !== -1) {
          if (endSlash >= to) {
            state.regexEndPos = endSlash;
            return;
          }
          i = endSlash;
          continue;
        }
        state.noClosingSlash = true;
      }
      if (ch === "#" && i + 1 < to && (text[i + 1] === " " || text[i + 1] === "\t")) {
        state.inComment = true;
        return;
      }
      if (ch === '"' || ch === "'") {
        state.quote = ch;
        continue;
      }
      if (ch === "`") {
        tmplDepths.push(0);
        continue;
      }
      if (ch === "{") {
        if (tmplDepths.length > 0) tmplDepths[tmplDepths.length - 1]! += 1;
        state.depth += 1;
        continue;
      }
      if (ch === "}") {
        if (tmplDepths.length > 0 && tmplDepths[tmplDepths.length - 1]! > 0) {
          tmplDepths[tmplDepths.length - 1]! -= 1;
        }
        state.depth = Math.max(0, state.depth - 1);
        continue;
      }
      if (ch === "[") state.depth += 1;
      else if (ch === "]") state.depth = Math.max(0, state.depth - 1);
    }
    return;
  }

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
 * Strictly linear O(line.length) forward-only scan of credential assignments in a single line (or the tail remaining
 * after a closing multiline quote or flow terminator), accumulating chunks without string reallocation and carrying
 * flow nesting depth & JS/TS multiline lexical state (`/* ... *\/`, template literals, regex literals) incrementally
 * without prefix rescans. Handles quoted/triple-quoted values, unquoted flow-mapping credential values, embedded
 * config passphrases inside JS/TS template text, and commented-out credential assignments (with cached block-comment
 * terminator lookups so single-line documented JSON examples stay strictly O(line.length)).
 */
function scanLineAssignments(
  input: string,
  mode: RedactMode,
  initialFlowDepth: number,
  nextLineContinuesFlow: boolean,
  initialCodeLex?: CodeLexState,
): {
  text: string;
  enteredQuote: QuoteDelimiter | null;
  enteredFlowPlain: boolean;
  endFlowDepth: number;
  endCodeLex: CodeLexState;
} {
  SECRET_ASSIGNMENT_RE.lastIndex = 0;
  const out: string[] = [];
  let emitPos = 0;
  let depthPos = 0;
  // Cached index of `*/` for the current block-comment segment (`-2` = uncomputed, `-1` = none before EOL).
  let cachedBlockCommentEnd = -2;
  const flowState: FlowScanState = {
    depth: initialFlowDepth,
    quote: null,
    inComment: false,
    inBlockComment: mode === "code" ? (initialCodeLex?.inBlockComment ?? false) : false,
    templateBraceDepths: mode === "code" ? [...(initialCodeLex?.templateBraceDepths ?? [])] : [],
    regexEndPos: -1,
    noClosingSlash: false,
  };
  const snapshotCodeLex = (): CodeLexState => ({
    inBlockComment: flowState.inBlockComment,
    templateBraceDepths: [...flowState.templateBraceDepths],
  });

  let aMatch = SECRET_ASSIGNMENT_RE.exec(input);
  while (aMatch) {
    if (aMatch.index > depthPos) {
      advanceFlowState(flowState, input, depthPos, aMatch.index, mode);
      if (flowState.regexEndPos >= aMatch.index) {
        const afterRegex = flowState.regexEndPos + 1;
        flowState.regexEndPos = -1;
        depthPos = afterRegex;
        SECRET_ASSIGNMENT_RE.lastIndex = afterRegex;
        aMatch = SECRET_ASSIGNMENT_RE.exec(input);
        continue;
      }
      depthPos = aMatch.index;
    }
    const afterOp = aMatch.index + aMatch[0].length;
    const { pos: qStart } = skipYamlNodeProperties(input, afterOp, false);
    if (qStart > depthPos) {
      advanceFlowState(flowState, input, depthPos, qStart, mode);
      if (flowState.regexEndPos >= qStart) {
        const afterRegex = flowState.regexEndPos + 1;
        flowState.regexEndPos = -1;
        depthPos = afterRegex;
        SECRET_ASSIGNMENT_RE.lastIndex = afterRegex;
        aMatch = SECRET_ASSIGNMENT_RE.exec(input);
        continue;
      }
      depthPos = qStart;
    }
    const inAnyComment = flowState.inComment || flowState.inBlockComment;
    let commentLimit = -1;
    if (flowState.inBlockComment) {
      if (cachedBlockCommentEnd !== -1 && cachedBlockCommentEnd < qStart) {
        cachedBlockCommentEnd = input.indexOf("*/", qStart);
      }
      commentLimit = cachedBlockCommentEnd;
    }
    const commentEnd = commentLimit !== -1 ? commentLimit : input.length;

    const quote = readQuoteAt(input, qStart);
    if (quote) {
      const valStart = qStart + quote.length;
      const closeIdx = findClosingQuoteIndex(input, valStart, quote);
      if (closeIdx === -1 || (flowState.inBlockComment && closeIdx >= commentEnd)) {
        if (inAnyComment) {
          // Unclosed quote inside a comment: mask up to comment end without entering multiline `quoted` state.
          let endPos = commentEnd;
          while (endPos > valStart && (input[endPos - 1] === " " || input[endPos - 1] === "\t")) endPos--;
          const inner = input.slice(valStart, endPos).trim();
          if (inner.length >= 4 && !SAFE_PLACEHOLDER_VALUE.test(inner)) {
            out.push(input.slice(emitPos, valStart), MASK);
            emitPos = endPos;
          }
          if (flowState.inBlockComment && commentLimit !== -1) {
            const afterBc = commentLimit + 2;
            flowState.inBlockComment = false;
            cachedBlockCommentEnd = -2;
            depthPos = afterBc;
            SECRET_ASSIGNMENT_RE.lastIndex = afterBc;
            aMatch = SECRET_ASSIGNMENT_RE.exec(input);
            continue;
          }
          break;
        }
        out.push(input.slice(emitPos, valStart), MASK);
        return {
          text: out.join(""),
          enteredQuote: quote,
          enteredFlowPlain: false,
          endFlowDepth: flowState.depth,
          endCodeLex: snapshotCodeLex(),
        };
      }
      const inner = input.slice(valStart, closeIdx);
      const nextPos = closeIdx + quote.length;
      if (inner.length >= 4 && !SAFE_PLACEHOLDER_VALUE.test(inner.trim())) {
        out.push(input.slice(emitPos, valStart), MASK, quote);
        emitPos = nextPos;
      }
      // Quoted value is closed; flow depth is invariant across quoted string contents.
      depthPos = nextPos;
      SECRET_ASSIGNMENT_RE.lastIndex = nextPos;
      aMatch = SECRET_ASSIGNMENT_RE.exec(input);
      continue;
    }

    // Commented-out unquoted credential assignment (line `#`/`//` or block `/* ... */`):
    // mask independently of YAML/flow state without entering multiline state or altering flowDepth.
    if (inAnyComment) {
      if (qStart < commentEnd) {
        const first = input[qStart]!;
        if (first !== "{" && first !== "[" && first !== "}" && first !== "]" && first !== "," && first !== ";" && first !== ")" && first !== "#") {
          let valEnd = commentEnd;
          while (valEnd > qStart && (input[valEnd - 1] === " " || input[valEnd - 1] === "\t")) valEnd--;
          const trimmed = input.slice(qStart, valEnd).trim();
          const alreadyMasked = /^\*{3,}$/.test(trimmed);
          if (!alreadyMasked && trimmed.length >= 4 && !SAFE_PLACEHOLDER_VALUE.test(trimmed) && !TS_TYPE_UNION.test(trimmed)) {
            out.push(input.slice(emitPos, qStart), MASK);
            emitPos = valEnd;
            if (flowState.inBlockComment && commentLimit !== -1) {
              const afterBc = commentLimit + 2;
              flowState.inBlockComment = false;
              cachedBlockCommentEnd = -2;
              depthPos = afterBc;
              SECRET_ASSIGNMENT_RE.lastIndex = afterBc;
              aMatch = SECRET_ASSIGNMENT_RE.exec(input);
              continue;
            }
            break;
          }
        }
      }
      SECRET_ASSIGNMENT_RE.lastIndex = afterOp;
      aMatch = SECRET_ASSIGNMENT_RE.exec(input);
      continue;
    }

    // Embedded configuration passphrase inside JS/TS multiline template literal text (e.g. YAML inside `` `...` ``):
    // mask unquoted credential values (stepping through balanced `${...}` interpolations so `${prefix}private-suffix`
    // is masked completely) up to the first unescaped `` ` `` or `#` comment while keeping template lexical tracking
    // active for any closing `` ` `` and trailing `//` comment on the same line.
    const inTemplateText =
      mode === "code" &&
      flowState.templateBraceDepths.length > 0 &&
      flowState.templateBraceDepths[flowState.templateBraceDepths.length - 1] === 0;
    if (inTemplateText && qStart < input.length) {
      const first = input[qStart]!;
      if (first !== "`" && first !== "{" && first !== "[" && first !== "}" && first !== "]" && first !== "," && first !== ";" && first !== ")" && first !== "#") {
        let endIdx = qStart;
        while (endIdx < input.length) {
          const ch = input[endIdx]!;
          if (ch === "\\") {
            endIdx += 2;
            continue;
          }
          if (ch === "`" || ch === "\r" || ch === "\n") break;
          if (ch === "$" && input[endIdx + 1] === "{") {
            const interpEnd = findTemplateInterpolationEnd(input, endIdx);
            if (interpEnd === -1) break;
            endIdx = interpEnd;
            continue;
          }
          if (ch === "#" && endIdx > qStart && (input[endIdx - 1] === " " || input[endIdx - 1] === "\t")) break;
          endIdx++;
        }
        let valEnd = endIdx;
        while (valEnd > qStart && (input[valEnd - 1] === " " || input[valEnd - 1] === "\t")) valEnd--;
        const trimmed = input.slice(qStart, valEnd).trim();
        const alreadyMasked = /^\*{3,}$/.test(trimmed);
        if (!alreadyMasked && trimmed.length >= 4 && !SAFE_PLACEHOLDER_VALUE.test(trimmed) && !TS_TYPE_UNION.test(trimmed)) {
          out.push(input.slice(emitPos, qStart), MASK);
          emitPos = valEnd;
          depthPos = valEnd;
          SECRET_ASSIGNMENT_RE.lastIndex = valEnd;
          aMatch = SECRET_ASSIGNMENT_RE.exec(input);
          continue;
        }
      }
    }

    // Unquoted scalar after `key:` / `key=` (e.g. YAML flow mapping entry on a closing line or inside `{ ... }`).
    if (mode === "config") {
      const inFlowContext = flowState.depth > 0;
      if (qStart >= input.length || input[qStart] === "#") {
        if (inFlowContext) {
          if (qStart < input.length && input[qStart] === "#") {
            const commentTail = scanLineAssignments(input.slice(qStart), mode, 0, false).text;
            if (commentTail !== input.slice(qStart)) {
              out.push(input.slice(emitPos, qStart), commentTail);
              return {
                text: out.join(""),
                enteredQuote: null,
                enteredFlowPlain: true,
                endFlowDepth: flowState.depth,
                endCodeLex: snapshotCodeLex(),
              };
            }
          }
          if (emitPos === 0) {
            return {
              text: input,
              enteredQuote: null,
              enteredFlowPlain: true,
              endFlowDepth: flowState.depth,
              endCodeLex: snapshotCodeLex(),
            };
          }
          out.push(input.slice(emitPos));
          return {
            text: out.join(""),
            enteredQuote: null,
            enteredFlowPlain: true,
            endFlowDepth: flowState.depth,
            endCodeLex: snapshotCodeLex(),
          };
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
              const safeTail = tail.includes("#") ? scanLineAssignments(tail, mode, 0, false).text : tail;
              out.push(safeTail);
              return {
                text: out.join(""),
                enteredQuote: null,
                enteredFlowPlain: true,
                endFlowDepth: flowState.depth,
                endCodeLex: snapshotCodeLex(),
              };
            }
            SECRET_ASSIGNMENT_RE.lastIndex = valEnd;
            aMatch = SECRET_ASSIGNMENT_RE.exec(input);
            continue;
          }
        }
      }
    }

    SECRET_ASSIGNMENT_RE.lastIndex = afterOp;
    aMatch = SECRET_ASSIGNMENT_RE.exec(input);
  }
  if (depthPos < input.length) {
    advanceFlowState(flowState, input, depthPos, input.length, mode);
  }
  if (emitPos === 0) {
    return {
      text: input,
      enteredQuote: null,
      enteredFlowPlain: false,
      endFlowDepth: flowState.depth,
      endCodeLex: snapshotCodeLex(),
    };
  }
  out.push(input.slice(emitPos));
  return {
    text: out.join(""),
    enteredQuote: null,
    enteredFlowPlain: false,
    endFlowDepth: flowState.depth,
    endCodeLex: snapshotCodeLex(),
  };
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
  mode: RedactMode,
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

  const hasIndentedPlainContinuation = (
    lineIdx: number,
    keyIndent: number,
    sourceMarker: string,
    stopAtBacktick = false,
  ): boolean => {
    const nextIdx = getNextSubstantiveIdx(lineIdx, sourceMarker);
    if (nextIdx === -1) return false;
    if (stopAtBacktick && nextSubstantive.lineFirstChar[nextIdx] === 96 /* ` */) return false;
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
  let codeLex: CodeLexState = emptyCodeLexState();
  let codeLexMarker = "";

  for (let lineIdx = 0; lineIdx < rawLines.length; lineIdx++) {
    const rawLine = rawLines[lineIdx]!;
    const cr = rawLine.endsWith("\r") ? "\r" : "";
    const line = cr ? rawLine.slice(0, -1) : rawLine;

    if (isDiff && DIFF_HEADER_LINE.test(line)) {
      state = { kind: "none" };
      publicBlock = null;
      flowDepth = 0;
      codeLex = emptyCodeLexState();
      codeLexMarker = "";
      outLines.push(rawLine);
      continue;
    }

    const { marker, body } = splitLineMarker(line, isDiff);
    if (state.kind !== "none" && !markerAllowsContinuation(isDiff, state.sourceMarker, marker)) {
      state = { kind: "none" };
    }
    if (
      mode === "code" &&
      (codeLex.inBlockComment || codeLex.templateBraceDepths.length > 0) &&
      !markerAllowsContinuation(isDiff, codeLexMarker, marker)
    ) {
      codeLex = emptyCodeLexState();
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
      mode === "config" &&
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
      const redactedInner = redactMultilineLines(innerLines, isDiff, mode, false);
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
        if (mode === "code" && codeLex.templateBraceDepths.length > 0 && body.includes("`")) {
          const tickIdx = findClosingQuoteIndex(body, 0, "`");
          if (tickIdx !== -1) {
            const tail = body.slice(tickIdx);
            const scannedTail = scanLineAssignments(tail, mode, flowDepth, false, codeLex);
            const hasBeforeTick = body.slice(0, tickIdx).trim() !== "";
            outLines.push(`${marker}${ws}${hasBeforeTick ? MASK : ""}${scannedTail.text}${cr}`);
            flowDepth = scannedTail.endFlowDepth;
            codeLex = scannedTail.endCodeLex;
            codeLexMarker = marker;
            state = scannedTail.enteredQuote
              ? { kind: "quoted", quote: scannedTail.enteredQuote, sourceMarker: marker }
              : { kind: "none" };
            continue;
          }
        }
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
        const safeComment = scanLineAssignments(body, "config", 0, false).text;
        outLines.push(safeComment !== body ? `${marker}${safeComment}${cr}` : rawLine);
        continue;
      }
      const { width, ws } = indentInfo(body);
      if (width > state.keyIndent && !YAML_MAPPING_KEY_LINE.test(body)) {
        if (mode === "code" && codeLex.templateBraceDepths.length > 0 && body.includes("`")) {
          const tickIdx = findClosingQuoteIndex(body, 0, "`");
          if (tickIdx !== -1) {
            const tail = body.slice(tickIdx);
            const scannedTail = scanLineAssignments(tail, mode, flowDepth, false, codeLex);
            const hasBeforeTick = body.slice(0, tickIdx).trim() !== "";
            outLines.push(`${marker}${ws}${hasBeforeTick ? MASK : ""}${scannedTail.text}${cr}`);
            flowDepth = scannedTail.endFlowDepth;
            codeLex = scannedTail.endCodeLex;
            codeLexMarker = marker;
            state = scannedTail.enteredQuote
              ? { kind: "quoted", quote: scannedTail.enteredQuote, sourceMarker: marker }
              : { kind: "none" };
            continue;
          }
        }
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
        const safeComment = scanLineAssignments(body, "config", 0, false).text;
        outLines.push(safeComment !== body ? `${marker}${safeComment}${cr}` : rawLine);
        continue;
      }
      const { ws } = indentInfo(body);
      const termIdx = findFlowTerminatorIndex(body);
      if (termIdx !== -1) {
        const tail = body.slice(termIdx);
        const tailDepth = Math.max(flowDepth, 1);
        const nextFlowCont = hasNonEmptyFlowContinuation(lineIdx, marker);
        const scannedTail = scanLineAssignments(tail, mode, tailDepth, nextFlowCont, codeLex);
        const hasValueBeforeTerm = body.slice(0, termIdx).trim() !== "";
        outLines.push(`${marker}${ws}${hasValueBeforeTerm ? MASK : ""}${scannedTail.text}${cr}`);
        flowDepth = scannedTail.endFlowDepth;
        codeLex = scannedTail.endCodeLex;
        codeLexMarker = marker;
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
        const scannedTail = scanLineAssignments(tail, mode, tailDepth, nextFlowCont, codeLex);
        outLines.push(`${marker}${ws}${MASK}${state.quote}${scannedTail.text}${cr}`);
        flowDepth = scannedTail.endFlowDepth;
        codeLex = scannedTail.endCodeLex;
        codeLexMarker = marker;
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

    // State 0: inspect YAML key-at-line-start constructs first (in `code` mode while inside a multiline template
    // literal's text, allow embedded YAML block & plain scalars whenever this line has no closing backtick or
    // unclosed `${` interpolation so JS/TS lexical closing tokens on this line are never bypassed).
    const inCodeTemplateText =
      mode === "code" &&
      !codeLex.inBlockComment &&
      codeLex.templateBraceDepths.length > 0 &&
      codeLex.templateBraceDepths[codeLex.templateBraceDepths.length - 1] === 0;
    const inCodeMultilineLex = mode === "code" && (codeLex.inBlockComment || codeLex.templateBraceDepths.length > 0);
    const allowTemplateYaml = inCodeTemplateText && !body.includes("`") && !hasUnclosedTemplateInterpolation(body);
    const yamlKeyMatch = !inCodeMultilineLex || allowTemplateYaml ? YAML_KEY_PREFIX_RE.exec(body) : null;
    if (yamlKeyMatch) {
      const keyIndent = yamlKeyIndent(body);
      const afterColon = yamlKeyMatch[0].length;
      const nextIsIndented = hasIndentedPlainContinuation(lineIdx, keyIndent, marker, allowTemplateYaml);
      const { pos: valStart } = skipYamlNodeProperties(body, afterColon, nextIsIndented);
      const rest = body.slice(valStart);

      if (YAML_BLOCK_HEADER_RE.test(rest)) {
        outLines.push(`${marker}${body.slice(0, valStart)}${MASK}${cr}`);
        state = { kind: "yaml-block", keyIndent, sourceMarker: marker };
        continue;
      }
      if ((!inCodeMultilineLex && flowDepth === 0) || allowTemplateYaml) {
        if (rest === "" || rest.startsWith("#")) {
          const safeRest = rest.startsWith("#") ? scanLineAssignments(rest, "config", 0, false).text : rest;
          outLines.push(safeRest !== rest ? `${marker}${body.slice(0, valStart)}${safeRest}${cr}` : rawLine);
          state = { kind: "yaml-plain", keyIndent, sourceMarker: marker };
          continue;
        }
        const isCodePunctuation = mode === "code" && !allowTemplateYaml && (/[{}[\]();]/.test(rest) || rest.trim().endsWith(","));
        if (readQuoteAt(body, valStart) === null && !/^[{}[\]]/.test(rest) && !isCodePunctuation) {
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
    // `{api_key: SECRET}: |`, `]: |`, `- |`, etc.) in config mode so literal `{`/`[` inside public blocks never
    // corrupt `flowDepth` for subsequent secret fields while scanning the header key itself for credentials.
    if (mode === "config" && publicBlock === null) {
      const publicBlockIndent = detectPublicYamlBlockIndent(body, flowDepth);
      if (publicBlockIndent !== null) {
        const safeHeader = scanLineAssignments(body, mode, flowDepth, false).text;
        outLines.push(safeHeader !== body ? `${marker}${safeHeader}${cr}` : rawLine);
        flowDepth = 0;
        publicBlock = { keyIndent: publicBlockIndent, sourceMarker: marker };
        continue;
      }
    }

    const nextFlowCont =
      mode === "config" && (flowDepth > 0 || body.includes("{") || body.includes("["))
        ? hasNonEmptyFlowContinuation(lineIdx, marker)
        : false;
    const scanned = scanLineAssignments(body, mode, flowDepth, nextFlowCont, codeLex);
    flowDepth = scanned.endFlowDepth;
    codeLex = scanned.endCodeLex;
    codeLexMarker = marker;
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
