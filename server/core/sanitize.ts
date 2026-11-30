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
const JWT_TOKEN = /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g;
const GOOGLE_API_KEY = /\bAIza[0-9A-Za-z_-]{35}\b/g;
const STRIPE_KEY = /\b(?:sk|pk|rk)_(?:live|test)_[0-9A-Za-z]{16,}\b/g;

// Quoted or structured JSON/YAML/TOML/.env/code secret assignments (e.g. `"api_key": "..."`, `password: "..."`,
// `secret: supersecret123`, `DATABASE_URL = "..."`). Keeps key name visible while masking the literal value.
const SECRET_FIELD_NAME =
  "(?:(?:access|auth|private|refresh|id|api|client|signing|webhook|session|csrf|jwt|encryption|master|db|database)[_-]?)?(?:token|password|passwd|pwd|secret(?:[_-]?key)?|api[_-]?key|access[_-]?key(?:[_-]?id)?|private[_-]?key|credential|dsn|connection[_-]?string)";

const SECRET_ASSIGNMENT_PREFIX = `(["'\`]?\\b${SECRET_FIELD_NAME}\\b["'\`]?[ \\t]*[:=][ \\t]*)`;
const YAML_TAG_PREFIX = "(?:(?:!![^\\s]+|![^\\s]*|&[^\\s]+)[ \\t]+)*";

const YAML_BLOCK_SECRET_LINE = new RegExp(
  `^([ \\t]*(?:-[ \\t]+)?["'\`]?\\b${SECRET_FIELD_NAME}\\b["'\`]?[ \\t]*:[ \\t]*${YAML_TAG_PREFIX})([|>](?:[+-][1-9]?|[1-9][+-]?)?)(?:[ \\t]+#.*)?[ \\t]*$`,
  "i",
);
const YAML_EMPTY_SECRET_LINE = new RegExp(
  `^([ \\t]*(?:-[ \\t]+)?["'\`]?\\b${SECRET_FIELD_NAME}\\b["'\`]?[ \\t]*:[ \\t]*${YAML_TAG_PREFIX})(?:#.*)?$`,
  "i",
);
const YAML_PLAIN_SECRET_LINE = new RegExp(
  `^([ \\t]*(?:-[ \\t]+)?["'\`]?\\b${SECRET_FIELD_NAME}\\b["'\`]?[ \\t]*:[ \\t]*${YAML_TAG_PREFIX})([^\\s#"'\`,;{}[\\]()<>|>][^\\r\\n]*)$`,
  "i",
);
const SECRET_QUOTED_START = new RegExp(`${SECRET_ASSIGNMENT_PREFIX}${YAML_TAG_PREFIX}("""|'''|"|'|\`)`, "gi");
const YAML_MAPPING_KEY_LINE = /^[ \t]*(?:-[ \t]+)?(?:["'`][^"'`\r\n]+["'`]|[A-Za-z0-9_.-]+)[ \t]*:(?:[ \t]|$)/;
const DIFF_HEADER_LINE = /^(?:diff --git |index |--- |\+\+\+ |@@ |\\ No newline)/;

type QuoteDelimiter = '"""' | "'''" | '"' | "'" | "`";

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
 * Linear-time multiline secret redactor covering YAML block scalars (`|`, `|-`, `|+`, `>`, `>-`, `>+`, `|2`, etc.),
 * YAML indented plain-scalar continuations, and multiline quoted/triple-quoted credential values across both raw
 * files and unified diffs (including scalars truncated at EOF/clip boundaries).
 */
function redactMultilineSecretValues(text: string): string {
  const isDiff = /^(?:diff --git |@@ |--- [^\n]+\n\+\+\+ )/m.test(text);
  const rawLines = text.split("\n");
  const outLines: string[] = [];

  type MultilineState =
    | { kind: "none" }
    | { kind: "yaml-block"; keyIndent: number; sourceMarker: string }
    | { kind: "yaml-plain"; keyIndent: number; sourceMarker: string }
    | { kind: "quoted"; quote: QuoteDelimiter; sourceMarker: string };

  let state: MultilineState = { kind: "none" };

  for (let lineIdx = 0; lineIdx < rawLines.length; lineIdx++) {
    const rawLine = rawLines[lineIdx]!;
    const cr = rawLine.endsWith("\r") ? "\r" : "";
    const line = cr ? rawLine.slice(0, -1) : rawLine;

    if (isDiff && DIFF_HEADER_LINE.test(line)) {
      state = { kind: "none" };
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
      if (body.trim() === "") {
        state = { kind: "none" };
        outLines.push(rawLine);
        continue;
      }
      const { width, ws } = indentInfo(body);
      if (width > state.keyIndent && !YAML_MAPPING_KEY_LINE.test(body)) {
        outLines.push(`${marker}${ws}${MASK}${cr}`);
        continue;
      }
      state = { kind: "none" };
    } else if (state.kind === "quoted") {
      const { ws } = indentInfo(body);
      const closeIdx = findClosingQuoteIndex(body, 0, state.quote);
      if (closeIdx !== -1) {
        const tail = body.slice(closeIdx + state.quote.length);
        outLines.push(`${marker}${ws}${MASK}${state.quote}${tail}${cr}`);
        state = { kind: "none" };
      } else {
        outLines.push(`${marker}${ws}${MASK}${cr}`);
      }
      continue;
    }

    // State 0: detect multiline secret starts on `body`.
    const blockMatch = YAML_BLOCK_SECRET_LINE.exec(body);
    if (blockMatch) {
      const keyIndent = yamlKeyIndent(body);
      outLines.push(`${marker}${blockMatch[1]!}${MASK}${cr}`);
      state = { kind: "yaml-block", keyIndent, sourceMarker: marker };
      continue;
    }

    // Check quoted / triple-quoted secret starts (handling multiple assignments on a single line).
    SECRET_QUOTED_START.lastIndex = 0;
    let workingBody = body;
    let enteredQuoted = false;
    let qMatch = SECRET_QUOTED_START.exec(workingBody);
    while (qMatch) {
      const quote = qMatch[2] as QuoteDelimiter;
      const valStart = qMatch.index + qMatch[0].length;
      const closeIdx = findClosingQuoteIndex(workingBody, valStart, quote);
      if (closeIdx === -1) {
        outLines.push(`${marker}${workingBody.slice(0, valStart)}${MASK}${cr}`);
        state = { kind: "quoted", quote, sourceMarker: marker };
        enteredQuoted = true;
        break;
      }
      if (quote === '"""' || quote === "'''") {
        const inner = workingBody.slice(valStart, closeIdx);
        if (inner.length >= 4 && !SAFE_PLACEHOLDER_VALUE.test(inner.trim())) {
          const replacement = `${workingBody.slice(0, valStart)}${MASK}${quote}${workingBody.slice(closeIdx + quote.length)}`;
          const nextPos = valStart + MASK.length + quote.length;
          workingBody = replacement;
          SECRET_QUOTED_START.lastIndex = nextPos;
        } else {
          SECRET_QUOTED_START.lastIndex = closeIdx + quote.length;
        }
      } else {
        SECRET_QUOTED_START.lastIndex = closeIdx + quote.length;
      }
      qMatch = SECRET_QUOTED_START.exec(workingBody);
    }
    if (enteredQuoted) continue;

    if (workingBody !== body) {
      outLines.push(`${marker}${workingBody}${cr}`);
      continue;
    }

    const emptyMatch = YAML_EMPTY_SECRET_LINE.exec(body);
    if (emptyMatch) {
      const keyIndent = yamlKeyIndent(body);
      outLines.push(rawLine);
      state = { kind: "yaml-plain", keyIndent, sourceMarker: marker };
      continue;
    }

    const plainMatch = YAML_PLAIN_SECRET_LINE.exec(body);
    if (plainMatch) {
      const rawVal = plainMatch[2]!.trim();
      if (!SAFE_PLACEHOLDER_VALUE.test(rawVal) && !/[{}[\]();]/.test(rawVal)) {
        const keyIndent = yamlKeyIndent(body);
        // Look ahead one line to see if this plain scalar continues onto an indented non-mapping line.
        const nextRaw = rawLines[lineIdx + 1];
        if (nextRaw !== undefined) {
          const nextLine = nextRaw.endsWith("\r") ? nextRaw.slice(0, -1) : nextRaw;
          if (!(isDiff && DIFF_HEADER_LINE.test(nextLine))) {
            const nextSplit = splitLineMarker(nextLine, isDiff);
            if (
              markerAllowsContinuation(isDiff, marker, nextSplit.marker) &&
              nextSplit.body.trim() !== "" &&
              indentInfo(nextSplit.body).width > keyIndent &&
              !YAML_MAPPING_KEY_LINE.test(nextSplit.body)
            ) {
              outLines.push(`${marker}${plainMatch[1]!}${MASK}${cr}`);
              state = { kind: "yaml-plain", keyIndent, sourceMarker: marker };
              continue;
            }
          }
        }
      }
    }

    outLines.push(rawLine);
  }

  return outLines.join("\n");
}

// Delimiter-aware quoted secret matchers with proper escape handling so apostrophes inside double-quoted JSON values,
// escaped quotes (`\"`, `\'`, `` \` ``), and YAML doubled single quotes (`''`) are consumed in full without leaking suffixes.
const QUOTED_SECRET_DELIMITERS: ReadonlyArray<{ quote: string; closed: RegExp; unterminated: RegExp }> = [
  {
    quote: '"',
    closed: new RegExp(`${SECRET_ASSIGNMENT_PREFIX}"((?:\\\\[^\\r\\n]|[^"\\\\\\r\\n])+)"`, "gi"),
    unterminated: new RegExp(`${SECRET_ASSIGNMENT_PREFIX}"((?:\\\\[^\\r\\n]|[^"\\\\\\r\\n])+\\\\?|\\\\)$`, "gim"),
  },
  {
    quote: "'",
    closed: new RegExp(`${SECRET_ASSIGNMENT_PREFIX}'((?:\\\\[^\\r\\n]|''|[^'\\\\\\r\\n])+)'`, "gi"),
    unterminated: new RegExp(`${SECRET_ASSIGNMENT_PREFIX}'((?:\\\\[^\\r\\n]|''|[^'\\\\\\r\\n])+\\\\?|\\\\)$`, "gim"),
  },
  {
    quote: "`",
    closed: new RegExp(`${SECRET_ASSIGNMENT_PREFIX}\`((?:\\\\[^\\r\\n]|[^\`\\\\\\r\\n])+)\``, "gi"),
    unterminated: new RegExp(`${SECRET_ASSIGNMENT_PREFIX}\`((?:\\\\[^\\r\\n]|[^\`\\\\\\r\\n])+\\\\?|\\\\)$`, "gim"),
  },
];

const UNQUOTED_YAML_ENV_SECRET = new RegExp(
  `(^[+\\- \\t]*)(${SECRET_FIELD_NAME})([ \\t]*[:=][ \\t]*)([^\\s#"'\`,;{}[\\]()<>]{6,})`,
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

/**
 * Stricter outbound redaction for file contents and diffs sent to an AI provider: covers everything in `redact()`
 * plus PEM private key blocks, JWTs, cloud/payment tokens, and JSON/YAML/TOML/env credential assignments.
 */
export function redactContent(text: string): string {
  if (text === "") return text;
  let out = text.replace(PEM_PRIVATE_KEY, `[REDACTED PRIVATE KEY ${MASK}]`);
  out = out.replace(PEM_UNTERMINATED, `[REDACTED PRIVATE KEY ${MASK}]`);
  out = redactMultilineSecretValues(out);
  for (const { quote, closed, unterminated } of QUOTED_SECRET_DELIMITERS) {
    out = out.replace(closed, (match, prefix: string, value: string) => {
      if (value.length < 4) return match;
      const trimmed = value.trim();
      if (SAFE_PLACEHOLDER_VALUE.test(trimmed)) return match;
      return `${prefix}${quote}${MASK}${quote}`;
    });
    out = out.replace(unterminated, (match, prefix: string, value: string) => {
      const trimmed = value.trim();
      if (SAFE_PLACEHOLDER_VALUE.test(trimmed)) return match;
      return `${prefix}${quote}${MASK}`;
    });
  }
  out = redact(out);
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

/** A remote's URL as it may be shown: without a password or token, in its user part or its query. */
export function redactUrl(url: string): string {
  return redact(url);
}
