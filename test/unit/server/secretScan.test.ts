// Pure unit tests for the local daemon pre-commit secret scanner (server/secretScan.ts).
// Token-shaped samples are concatenated at run time so secret scanners never flag this test file.

import assert from "node:assert/strict";
import { test } from "node:test";
import { extractUnifiedAddedLines, scanFilesForSecrets } from "../../../server/secretScan.ts";

const ghToken = "gh" + "p_" + "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8";
const glToken = "gl" + "pat-" + "abcdefghij0123456789xy";
const awsKey = "AK" + "IA" + "IOSFODNN7EXAMPLE";
const stripeKey = "sk_" + "live_" + "1234567890abcdefABCDEF12";
const apiKey = "sk-" + "proj-" + "AbCdEfGhIj1234567890KlMnOpQr";
const jwtSample = "eyJ" + "hbGciOiJIUzI1NiJ9." + "eyJ" + "zdWIiOiIxMjM0NTY3ODkwIn0." + "SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c";
const pemHeader = "-".repeat(5) + "BEGIN RSA PRIVATE KEY" + "-".repeat(5);

test("extractUnifiedAddedLines tracks 1-based new-file line numbers and ignores deletions", () => {
  const diff = [
    "diff --git a/src/a.ts b/src/a.ts",
    "--- a/src/a.ts",
    "+++ b/src/a.ts",
    "@@ -10,4 +10,5 @@ function demo() {",
    " const keep = 1;",
    `-const removed = "${ghToken}";`,
    "+const addedA = 2;",
    "+const addedB = 3;",
    " const tail = 4;",
    "@@ -30,0 +31,1 @@",
    "+const secondHunk = 5;",
  ];
  assert.deepEqual(extractUnifiedAddedLines(diff), [
    { line: 11, text: "const addedA = 2;" },
    { line: 12, text: "const addedB = 3;" },
    { line: 31, text: "const secondHunk = 5;" },
  ]);
});

test("detects high-signal token classes and never leaks raw secrets in snippets", () => {
  const samples: Array<{ kind: string; text: string; secret: string }> = [
    { kind: "github-token", text: `const t = "${ghToken}";`, secret: ghToken },
    { kind: "gitlab-token", text: `TOKEN=${glToken}`, secret: glToken },
    { kind: "aws-access-key", text: `aws_id = "${awsKey}"`, secret: awsKey },
    { kind: "stripe-key", text: `stripe: "${stripeKey}"`, secret: stripeKey },
    { kind: "api-key", text: `key = "${apiKey}"`, secret: apiKey },
    { kind: "jwt", text: `const j = "${jwtSample}";`, secret: jwtSample },
    { kind: "private-key", text: pemHeader, secret: pemHeader },
    { kind: "auth-header", text: "Authorization: Bearer superSecretToken98765", secret: "superSecretToken98765" },
    { kind: "url-credential", text: "dsn = https://admin:R3alP4ssw0rd!@db.internal:5432/app", secret: "R3alP4ssw0rd!" },
    { kind: "secret-assignment", text: 'client_secret = "V3ry$ecretValue42"', secret: "V3ry$ecretValue42" },
  ];

  const result = scanFilesForSecrets([
    {
      path: "src/config.ts",
      source: "staged",
      addedLines: samples.map((item, idx) => ({ line: idx + 1, text: item.text })),
    },
  ]);

  assert.equal(result.truncated, false);
  assert.equal(result.findings.length, samples.length);
  for (let i = 0; i < samples.length; i++) {
    const finding = result.findings[i]!;
    const expected = samples[i]!;
    assert.equal(finding.kind, expected.kind);
    assert.equal(finding.line, i + 1);
    assert.equal(finding.source, "staged");
    assert.ok(!finding.snippet.includes(expected.secret), `raw secret leaked for ${expected.kind}: ${finding.snippet}`);
    assert.ok(finding.snippet.includes("***"), `expected mask for ${expected.kind}: ${finding.snippet}`);
  }
});

test("masks multiple secrets on the same line", () => {
  const result = scanFilesForSecrets([
    {
      path: "src/multi.ts",
      source: "changes",
      addedLines: [{ line: 7, text: `const both = "${ghToken}" + ":" + "${apiKey}";` }],
    },
  ]);
  assert.equal(result.findings.length, 1);
  const snippet = result.findings[0]!.snippet;
  assert.ok(!snippet.includes(ghToken));
  assert.ok(!snippet.includes(apiKey));
});

test("flags sensitive paths without requiring or echoing line contents", () => {
  const result = scanFilesForSecrets([
    {
      path: ".env.local",
      source: "changes",
      sensitivePath: true,
      addedLines: [{ line: 1, text: `SECRET=${ghToken}` }],
    },
  ]);
  assert.deepEqual(result.findings, [
    {
      path: ".env.local",
      source: "changes",
      line: null,
      kind: "sensitive-file",
      severity: "high",
      snippet: ".env.local",
    },
  ]);
});

test("ignores obvious placeholders, env interpolations, type annotations, and code references", () => {
  const benign = [
    'const api_key = "your_api_key_here";',
    'const password = "changeme";',
    "const token = ${process.env.API_TOKEN};",
    "password: string | null",
    "const secret = config.appSecret;",
    "DATABASE_URL=postgres://user:password@localhost:5432/dev",
    "Authorization: Bearer ${TOKEN}",
    "const api_key = process.env.API_KEY;",
    'const pwd = "aaaaaaaaaaaa";',
    "const branch = 'feature/sk-some-long-feature-branch-name';",
  ];
  const result = scanFilesForSecrets([
    {
      path: "src/safe.ts",
      source: "staged",
      addedLines: benign.map((text, idx) => ({ line: idx + 1, text })),
    },
  ]);
  assert.deepEqual(result.findings, []);
});

test("respects maxFindings cap and marks truncated", () => {
  const lines = Array.from({ length: 5 }, (_, idx) => ({
    line: idx + 1,
    text: `const t${idx} = "${ghToken}";`,
  }));
  const result = scanFilesForSecrets([{ path: "src/many.ts", source: "staged", addedLines: lines }], 2);
  assert.equal(result.findings.length, 2);
  assert.equal(result.truncated, true);
});

test("runs in linear time on long hostile inputs", () => {
  const hostile = [
    { line: 1, text: "a://".repeat(40_000) },
    { line: 2, text: "password=" + "=".repeat(120_000) },
    { line: 3, text: "sk-" + "a-".repeat(80_000) },
  ];
  const start = Date.now();
  scanFilesForSecrets([{ path: "src/big.txt", source: "changes", addedLines: hostile }]);
  assert.ok(Date.now() - start < 5_000);
});
