import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import {
  clearAll,
  clearHost,
  deliver,
  DETAIL_HISTORY_MAX,
  dispatch,
  dropStashDetail,
  getSelection,
  NO_DETAIL,
  PENDING_MS,
  pendingCount,
  popDetail,
  pruneViewerDetailsFromHistory,
  registerHandler,
  sameDetail,
  setDetail,
  setRepository,
  subscribeSelection,
} from "../../../client/state/selectionStore.ts";
import type { GitCommand } from "../../../client/state/selectionStore.ts";

beforeEach(() => clearAll());

test("a selection set under one host is invisible under another", () => {
  setRepository("a", "ws", "/repo");
  setDetail("a", "ws", { kind: "commit", hash: "f".repeat(40) });
  assert.equal(getSelection("a", "ws").repository, "/repo");
  assert.equal(getSelection("b", "ws").repository, null);
  assert.deepEqual(getSelection("b", "ws").detail, NO_DETAIL);
  assert.equal(getSelection("a", "other").repository, null);
});

test("choosing another repository clears the detail; the same one keeps it", () => {
  setRepository("a", "ws", "/one");
  setDetail("a", "ws", { kind: "fileHistory", path: "src/a.ts" });
  setRepository("a", "ws", "/one");
  assert.equal(getSelection("a", "ws").detail.kind, "fileHistory");
  setRepository("a", "ws", "/two");
  assert.deepEqual(getSelection("a", "ws").detail, NO_DETAIL);
});

test("the selection object stays the same until it changes, and listeners hear each change", () => {
  let heard = 0;
  const stop = subscribeSelection(() => heard++);
  setRepository("a", "ws", "/one");
  const first = getSelection("a", "ws");
  setDetail("a", "ws", { kind: "blame", path: "a.ts" });
  setDetail("a", "ws", { kind: "blame", path: "a.ts" });
  assert.notEqual(getSelection("a", "ws"), first);
  assert.equal(getSelection("a", "ws"), getSelection("a", "ws"));
  assert.equal(heard, 2);
  stop();
});

test("sameDetail compares by value", () => {
  assert.ok(sameDetail({ kind: "compare", from: "main", to: "dev" }, { kind: "compare", from: "main", to: "dev" }));
  assert.ok(!sameDetail({ kind: "compare", from: "main", to: "dev" }, { kind: "compare", from: "dev", to: "main" }));
  assert.ok(sameDetail(NO_DETAIL, { kind: "none" }));
});

test("a command reaches the handler of its host and workspace only", () => {
  const got: string[] = [];
  registerHandler("a", "ws", ["fetch"], (command) => got.push(`a:${command.type}`));
  registerHandler("b", "ws", ["fetch"], (command) => got.push(`b:${command.type}`));
  registerHandler("a", "other", ["fetch"], (command) => got.push(`other:${command.type}`));
  assert.ok(dispatch("a", "ws", { type: "fetch" }));
  assert.deepEqual(got, ["a:fetch"]);
  assert.ok(dispatch("b", "ws", { type: "fetch" }));
  assert.deepEqual(got, ["a:fetch", "b:fetch"]);
});

test("a command without a handler waits for one, for a while", () => {
  const got: GitCommand[] = [];
  assert.equal(dispatch("a", "ws", { type: "push" }, 1_000), false);
  assert.equal(pendingCount(), 1);
  // Another host's handler does not take it.
  registerHandler("b", "ws", ["push"], (command) => got.push(command), null, 1_500);
  assert.equal(got.length, 0); // not deepEqual(got, []): its assertion signature would narrow `got` to never[]
  registerHandler("a", "ws", ["push"], (command) => got.push(command), null, 2_000);
  assert.deepEqual(got, [{ type: "push" }]);
  assert.equal(pendingCount(), 0);

  dispatch("a", "ws2", { type: "sync" }, 0);
  registerHandler("a", "ws2", ["sync"], (command) => got.push(command), null, PENDING_MS + 1);
  assert.equal(got.length, 1, "a command older than PENDING_MS is dropped");
});

test("a command for no host in particular goes to the workspace's panel on any host", () => {
  const got: string[] = [];
  registerHandler("a", "ws", ["commit"], () => got.push("a"));
  assert.ok(dispatch(null, "ws", { type: "commit" }));
  assert.deepEqual(got, ["a"]);
});

test("delivery prefers the instance that has focus, and never queues", () => {
  const got: string[] = [];
  registerHandler("a", "ws", ["refresh"], () => got.push("explorer"), "explorer");
  registerHandler("a", "ws", ["refresh"], () => got.push("tab"), "tab");
  assert.ok(deliver("a", "ws", { type: "refresh" }, "explorer"));
  assert.ok(deliver("a", "ws", { type: "refresh" }));
  assert.deepEqual(got, ["explorer", "tab"]);
  assert.equal(deliver("a", "ws", { type: "stash" }, "explorer"), false);
  assert.equal(pendingCount(), 0);
});

test("a handler that returns false passes the command on, also to one queued for later", () => {
  const got: string[] = [];
  registerHandler("a", "ws", ["focus-search"], (command) => (command.type === "focus-search" && command.area === "nav" ? got.push("nav") : false));
  registerHandler("a", "ws", ["focus-search"], (command) => (command.type === "focus-search" && command.area === "graph" ? got.push("graph") : false));
  assert.ok(deliver("a", "ws", { type: "focus-search", area: "nav" }));
  assert.ok(deliver("a", "ws", { type: "focus-search", area: "graph" }));
  assert.equal(deliver("a", "ws", { type: "focus-search", area: "changes" }), false);
  assert.deepEqual(got, ["nav", "graph"]);
  assert.equal(dispatch("a", "ws2", { type: "focus-search", area: "changes" }, 1_000), false);
  registerHandler("a", "ws2", ["focus-search"], () => false, null, 1_100);
  assert.equal(pendingCount(), 1);
  registerHandler("a", "ws2", ["focus-search"], () => got.push("changes"), null, 1_200);
  assert.equal(pendingCount(), 0);
  assert.deepEqual(got, ["nav", "graph", "changes"]);
});

test("removing a handler stops it", () => {
  const got: string[] = [];
  const remove = registerHandler("a", "ws", ["fetch"], () => got.push("x"));
  remove();
  remove();
  assert.equal(deliver("a", "ws", { type: "fetch" }), false);
  assert.deepEqual(got, []);
});

test("clearHost forgets one host only", () => {
  setRepository("a", "ws", "/a");
  setRepository("b", "ws", "/b");
  registerHandler("a", "ws", ["fetch"], () => {});
  dispatch("a", "ws", { type: "pull" });
  clearHost("a");
  assert.equal(getSelection("a", "ws").repository, null);
  assert.equal(getSelection("b", "ws").repository, "/b");
  assert.equal(deliver("a", "ws", { type: "fetch" }), false);
  assert.equal(pendingCount(), 0);
});

test("detail back-stack pushes drill-down views and pops back to the previous commit", () => {
  const commitA = { kind: "commit" as const, hash: "a".repeat(40) };
  const history = { kind: "fileHistory" as const, path: "client/layout/Panel.tsx" };
  const commitB = { kind: "commit" as const, hash: "b".repeat(40) };

  setRepository("a", "ws", "/repo");
  setDetail("a", "ws", commitA);
  assert.deepEqual(getSelection("a", "ws").detailHistory, []);

  setDetail("a", "ws", history, { push: true });
  assert.deepEqual(getSelection("a", "ws").detail, history);
  assert.deepEqual(getSelection("a", "ws").detailHistory, [commitA]);

  // Pushing the exact same target again is a no-op.
  setDetail("a", "ws", history, { push: true });
  assert.deepEqual(getSelection("a", "ws").detailHistory, [commitA]);

  setDetail("a", "ws", commitB, { push: true });
  assert.deepEqual(getSelection("a", "ws").detail, commitB);
  assert.deepEqual(getSelection("a", "ws").detailHistory, [commitA, history]);

  assert.equal(popDetail("a", "ws"), true);
  assert.deepEqual(getSelection("a", "ws").detail, history);
  assert.deepEqual(getSelection("a", "ws").detailHistory, [commitA]);

  assert.equal(popDetail("a", "ws"), true);
  assert.deepEqual(getSelection("a", "ws").detail, commitA);
  assert.deepEqual(getSelection("a", "ws").detailHistory, []);

  assert.equal(popDetail("a", "ws"), true);
  assert.deepEqual(getSelection("a", "ws").detail, NO_DETAIL);
  assert.equal(popDetail("a", "ws"), false);
});

test("replace keeps detailHistory, top-level setDetail resets it, and history is bounded", () => {
  const commit = { kind: "commit" as const, hash: "c".repeat(40) };
  setRepository("a", "ws", "/repo");
  setDetail("a", "ws", commit);
  setDetail("a", "ws", { kind: "compare", from: "main", to: "dev" }, { push: true });
  setDetail("a", "ws", { kind: "compare", from: "dev", to: "main" }, { replace: true });
  assert.deepEqual(getSelection("a", "ws").detailHistory, [commit]);

  // Bounded to DETAIL_HISTORY_MAX entries.
  for (let i = 0; i < DETAIL_HISTORY_MAX + 10; i++) {
    setDetail("a", "ws", { kind: "commit", hash: String(i).padStart(40, "0") }, { push: true });
  }
  assert.equal(getSelection("a", "ws").detailHistory.length, DETAIL_HISTORY_MAX);

  // Switching repository clears detailHistory too.
  setRepository("a", "ws", "/other");
  assert.deepEqual(getSelection("a", "ws").detail, NO_DETAIL);
  assert.deepEqual(getSelection("a", "ws").detailHistory, []);

  // Top-level setDetail (without push/replace) clears detailHistory.
  setDetail("a", "ws", commit);
  setDetail("a", "ws", { kind: "fileHistory", path: "a.ts" }, { push: true });
  setDetail("a", "ws", { kind: "commit", hash: "d".repeat(40) });
  assert.deepEqual(getSelection("a", "ws").detailHistory, []);
});

test("pruneViewerDetailsFromHistory removes inline viewer entries and dropStashDetail removes dropped stashes", () => {
  const commit = { kind: "commit" as const, hash: "e".repeat(40) };
  const stash = { kind: "stash" as const, hash: "1".repeat(40) };
  const file = { kind: "file" as const, source: { kind: "changes" as const }, file: { path: "a.ts", status: "M" as const } };
  const blame = { kind: "blame" as const, path: "a.ts" };
  const history = { kind: "fileHistory" as const, path: "a.ts" };

  setRepository("a", "ws", "/repo");
  setDetail("a", "ws", file);
  setDetail("a", "ws", commit, { push: true });
  setDetail("a", "ws", blame, { push: true });
  setDetail("a", "ws", history, { push: true });
  pruneViewerDetailsFromHistory("a", "ws");
  assert.deepEqual(getSelection("a", "ws").detailHistory, [commit]);

  setDetail("a", "ws", commit);
  setDetail("a", "ws", stash, { push: true });
  dropStashDetail("a", "ws", stash.hash);
  assert.deepEqual(getSelection("a", "ws").detail, commit);
  assert.deepEqual(getSelection("a", "ws").detailHistory, []);
});
