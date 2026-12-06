import assert from "node:assert/strict";
import { test } from "node:test";
import {
  clearReviewedScope,
  configureReviewedPersistence,
  fileReviewSignature,
  getReviewedBucket,
  isFileReviewed,
  resetReviewedStore,
  REVIEWED_SCOPES_MAX,
  reviewedPathsFor,
  reviewScopeKey,
  setFileReviewed,
  toggleFileReviewed,
} from "../../../client/state/reviewedStore.ts";

test("reviewScopeKey groups working sources and isolates commits/comparisons", () => {
  assert.equal(reviewScopeKey({ kind: "changes" }), "working");
  assert.equal(reviewScopeKey({ kind: "staged" }), "working");
  assert.equal(reviewScopeKey({ kind: "commit", hash: "abc1234" }), "commit:abc1234");
  assert.equal(reviewScopeKey({ kind: "compare", from: "aaa", to: "bbb" }), "compare:aaa..bbb");
  assert.equal(reviewScopeKey({ kind: "stash", hash: "def5678" }), "stash:def5678");
});

test("toggleFileReviewed invalidates automatically when file signature changes", () => {
  configureReviewedPersistence(null);
  resetReviewedStore();
  const scope = "working";
  const v1 = { path: "src/app.ts", status: "M", additions: 4, deletions: 1 };
  const v2 = { path: "src/app.ts", status: "M", additions: 6, deletions: 1 };
  const sig1 = fileReviewSignature(v1);
  const sig2 = fileReviewSignature(v2);

  assert.equal(toggleFileReviewed("h1", "/repo", scope, v1.path, sig1), true);
  assert.equal(isFileReviewed("h1", "/repo", scope, v1.path, sig1), true);
  assert.equal(isFileReviewed("h1", "/repo", scope, v1.path, sig2), false);
  // Isolated by hostId.
  assert.equal(isFileReviewed("h2", "/repo", scope, v1.path, sig1), false);

  const pathsV1 = reviewedPathsFor(getReviewedBucket("h1", "/repo", scope), [v1]);
  assert.deepEqual([...pathsV1], ["src/app.ts"]);
  const pathsV2 = reviewedPathsFor(getReviewedBucket("h1", "/repo", scope), [v2]);
  assert.deepEqual([...pathsV2], []);

  assert.equal(toggleFileReviewed("h1", "/repo", scope, v1.path, sig1), false);
  assert.equal(isFileReviewed("h1", "/repo", scope, v1.path, sig1), false);
});

test("reviewedStore persists via adapter, clears scope, and evicts oldest scopes beyond REVIEWED_SCOPES_MAX", () => {
  let saved: Record<string, Record<string, string>> | null = null;
  configureReviewedPersistence({
    read: () => saved,
    write: (snapshot) => {
      saved = snapshot;
    },
  });
  resetReviewedStore();

  for (let i = 0; i < REVIEWED_SCOPES_MAX + 5; i++) {
    setFileReviewed("h1", "/repo", `commit:${i}`, "a.ts", "M||1|0||", true);
  }
  assert.equal(isFileReviewed("h1", "/repo", "commit:0", "a.ts", "M||1|0||"), false);
  assert.equal(isFileReviewed("h1", "/repo", `commit:${REVIEWED_SCOPES_MAX + 4}`, "a.ts", "M||1|0||"), true);

  // Re-hydrate from persisted snapshot.
  resetReviewedStore();
  assert.equal(isFileReviewed("h1", "/repo", `commit:${REVIEWED_SCOPES_MAX + 4}`, "a.ts", "M||1|0||"), true);

  clearReviewedScope("h1", "/repo", `commit:${REVIEWED_SCOPES_MAX + 4}`);
  assert.equal(isFileReviewed("h1", "/repo", `commit:${REVIEWED_SCOPES_MAX + 4}`, "a.ts", "M||1|0||"), false);
  configureReviewedPersistence(null);
});
