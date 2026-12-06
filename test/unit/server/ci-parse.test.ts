import assert from "node:assert/strict";
import { test } from "node:test";
import { CI_RECENT_RUNS_PER_PAGE, CI_RUNS_MAX } from "../../../shared/limits.ts";
import { ciForge, parseCiBatch, parseCiStatus } from "../../../server/ciParse.ts";

const SHA = "a".repeat(40);
const OTHER_SHA = "b".repeat(40);

test("ciForge recognises public GitHub and GitLab fetch URLs and rejects unsafe ones", () => {
  assert.deepEqual(ciForge("https://github.com/owner/repo.git"), { host: "github.com", project: "owner/repo" });
  assert.deepEqual(ciForge("git@GitHub.com:owner/repo.git"), { host: "github.com", project: "owner/repo" });
  assert.deepEqual(ciForge("ssh://git@github.com/owner/repo/"), { host: "github.com", project: "owner/repo" });
  assert.deepEqual(ciForge("https://gitlab.com/org/sub/repo.git"), { host: "gitlab.com", project: "org/sub/repo" });
  assert.deepEqual(ciForge("git@gitlab.com:org/sub/repo"), { host: "gitlab.com", project: "org/sub/repo" });

  for (const bad of [
    "https://github.com/owner/sub/repo.git",
    "https://user:secret@github.com/owner/repo.git",
    "https://***@github.com/owner/repo.git",
    "https://github.com:8443/owner/repo.git",
    "https://github.com/owner/repo?foo=1",
    "https://github.com/owner/../repo",
    "https://example.com/owner/repo.git",
    "/tmp/local-bare.git",
  ]) {
    assert.equal(ciForge(bad), null, bad);
  }
});

test("parseCiStatus parses GitHub Actions runs with state priority and redaction", () => {
  const forge = { host: "github.com", project: "owner/repo" } as const;
  const token = `ghp_${"A1b2C3d4E5".repeat(3)}`;
  const stdout = JSON.stringify({
    total_count: 3,
    workflow_runs: [
      { id: 10, name: `Deploy ${token}`, head_sha: SHA, status: "completed", conclusion: "success" },
      { id: 10, name: "Duplicate", head_sha: SHA, status: "completed", conclusion: "failure" },
      { id: 11, name: "Other commit", head_sha: OTHER_SHA, status: "completed", conclusion: "failure" },
      { id: 12, name: "Tests", head_sha: SHA, status: "in_progress", conclusion: null },
      { id: 13, name: "Lint", head_sha: SHA, status: "completed", conclusion: "timed_out" },
    ],
  });
  const parsed = parseCiStatus(forge, SHA, stdout);
  assert.ok(parsed);
  assert.equal(parsed.state, "failure");
  assert.equal(parsed.truncated, false);
  assert.deepEqual(
    parsed.runs.map((run) => [run.id, run.state, run.url]),
    [
      [10, "success", "https://github.com/owner/repo/actions/runs/10"],
      [12, "pending", "https://github.com/owner/repo/actions/runs/12"],
      [13, "failure", "https://github.com/owner/repo/actions/runs/13"],
    ],
  );
  assert.ok(!parsed.runs[0].name?.includes(token));
  assert.equal(parseCiStatus(forge, SHA, JSON.stringify({ workflow_runs: [] })), null);
  assert.throws(() => parseCiStatus(forge, SHA, JSON.stringify({ workflow_runs: "bad" })));
});

test("parseCiStatus parses GitLab pipelines and only flags truncated on extra valid unique runs", () => {
  const forge = { host: "gitlab.com", project: "org/sub/repo" } as const;
  const exact = Array.from({ length: CI_RUNS_MAX }, (_, i) => ({ id: i + 1, sha: SHA, status: i === 0 ? "running" : "success" }));
  const noise = [
    { id: 1, sha: SHA, status: "failed" },
    { id: 999, sha: OTHER_SHA, status: "failed" },
  ];
  const notCut = parseCiStatus(forge, SHA, JSON.stringify([...exact, ...noise]));
  assert.ok(notCut);
  assert.equal(notCut.state, "pending");
  assert.equal(notCut.runs.length, CI_RUNS_MAX);
  assert.equal(notCut.runs[0].url, "https://gitlab.com/org/sub/repo/-/pipelines/1");
  assert.equal(notCut.runs[0].name, null);
  assert.equal(notCut.truncated, false);

  const cut = parseCiStatus(forge, SHA, JSON.stringify([...exact, { id: CI_RUNS_MAX + 1, sha: SHA, status: "failed" }]));
  assert.ok(cut);
  assert.equal(cut.runs.length, CI_RUNS_MAX);
  assert.equal(cut.truncated, true);
});

test("parseCiBatch groups runs by valid SHA, enforces per-SHA cap and detects hasMore", () => {
  const gh = { host: "github.com", project: "owner/repo" } as const;
  const many = Array.from({ length: CI_RUNS_MAX + 1 }, (_, i) => ({
    id: i + 1,
    name: `Run ${i + 1}`,
    head_sha: SHA,
    status: "completed",
    conclusion: "success",
  }));
  const ghBatch = parseCiBatch(
    gh,
    JSON.stringify({
      total_count: many.length + 2,
      workflow_runs: [
        ...many,
        { id: 500, name: "Other", head_sha: OTHER_SHA, status: "in_progress", conclusion: null },
        { id: 501, name: "Bad SHA", head_sha: "not-a-hash", status: "completed", conclusion: "success" },
      ],
    }),
  );
  assert.equal(ghBatch.hasMore, false);
  assert.equal(ghBatch.statuses.size, 2);
  assert.equal(ghBatch.statuses.get(SHA)?.runs.length, CI_RUNS_MAX);
  assert.equal(ghBatch.statuses.get(SHA)?.truncated, true);
  assert.equal(ghBatch.statuses.get(OTHER_SHA)?.state, "pending");

  const ghMore = parseCiBatch(gh, JSON.stringify({ total_count: 150, workflow_runs: [{ id: 1, head_sha: SHA, status: "completed", conclusion: "success" }] }));
  assert.equal(ghMore.hasMore, true);

  const gl = { host: "gitlab.com", project: "org/repo" } as const;
  assert.equal(parseCiBatch(gl, JSON.stringify([{ id: 1, sha: SHA, status: "success" }])).hasMore, false);
  const fullGl = Array.from({ length: CI_RECENT_RUNS_PER_PAGE }, (_, i) => ({ id: i + 1, sha: SHA, status: "success" }));
  assert.equal(parseCiBatch(gl, JSON.stringify(fullGl)).hasMore, true);
});
