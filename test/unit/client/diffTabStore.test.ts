// Host-isolated main-window diff tab store (client/state/diffTabStore.ts).

import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import {
  bindWorkspacePanels,
  buildConflictSiblings,
  buildFileSiblings,
  clearAllWorkspaceViewers,
  clearWorkspaceViewer,
  evictWorkspaceViewer,
  getWorkspaceViewer,
  hydrateWorkspaceViewer,
  invalidateHydratedViewer,
  MAX_SIBLING_WORKSPACES,
  MAX_SIBLINGS,
  MAX_VIEWER_WORKSPACES,
  openMainWorkspacePanel,
  openWorkspaceViewer,
  sameViewerTarget,
  stepWorkspaceViewer,
  subscribeWorkspaceViewer,
} from "../../../client/state/diffTabStore.ts";
import type { ViewerTarget } from "../../../client/state/diffTabStore.ts";

beforeEach(() => clearAllWorkspaceViewers());

const fileTarget = (path: string, cwd = "/repo"): ViewerTarget => ({
  kind: "file",
  cwd,
  source: { kind: "changes" },
  file: { path, status: "M" },
});

test("workspace viewer state is isolated per host and workspace", () => {
  const opened: string[] = [];
  const unbind = bindWorkspacePanels({
    openDiffTab: (ws) => opened.push(`diff:${ws}`),
    openMainPanel: (ws) => opened.push(`main:${ws}`),
  });

  openWorkspaceViewer("host-a", "ws-1", fileTarget("a.ts"));
  assert.equal(getWorkspaceViewer("host-a", "ws-1").target?.kind, "file");
  assert.equal(getWorkspaceViewer("host-b", "ws-1").target, null);
  assert.equal(getWorkspaceViewer("host-a", "ws-2").target, null);
  assert.deepEqual(opened, ["diff:ws-1"]);

  openMainWorkspacePanel("ws-1");
  assert.deepEqual(opened, ["diff:ws-1", "main:ws-1"]);
  unbind();
});

test("sibling stepping navigates cleanly and clamps at ends", () => {
  const siblings = [fileTarget("a.ts"), fileTarget("b.ts"), fileTarget("c.ts")];
  let notifications = 0;
  const unsub = subscribeWorkspaceViewer(() => notifications++);

  openWorkspaceViewer("host-a", "ws-1", siblings[1], siblings);
  assert.equal(getWorkspaceViewer("host-a", "ws-1").index, 1);
  assert.equal(getWorkspaceViewer("host-a", "ws-1").siblings.length, 3);

  assert.equal(stepWorkspaceViewer("host-a", "ws-1", 1), true);
  assert.equal(getWorkspaceViewer("host-a", "ws-1").index, 2);
  assert.equal(stepWorkspaceViewer("host-a", "ws-1", 1), false);
  assert.equal(getWorkspaceViewer("host-a", "ws-1").index, 2);

  assert.equal(stepWorkspaceViewer("host-a", "ws-1", -1), true);
  assert.equal(stepWorkspaceViewer("host-a", "ws-1", -1), true);
  assert.equal(getWorkspaceViewer("host-a", "ws-1").index, 0);
  assert.equal(stepWorkspaceViewer("host-a", "ws-1", -1), false);

  const seqBeforeClear = getWorkspaceViewer("host-a", "ws-1").seq;
  clearWorkspaceViewer("host-a", "ws-1");
  const cleared = getWorkspaceViewer("host-a", "ws-1");
  assert.equal(cleared.target, null);
  assert.ok(cleared.seq > seqBeforeClear, "explicit clear must advance seq so persisted tab state does not resurrect old target");
  assert.ok(notifications >= 4);

  evictWorkspaceViewer("host-a", "ws-1");
  assert.equal(getWorkspaceViewer("host-a", "ws-1").seq, 0);
  unsub();
});

test("sameViewerTarget compares kind, cwd, path, status, source and revision", () => {
  assert.equal(sameViewerTarget(fileTarget("a.ts"), fileTarget("a.ts")), true);
  assert.equal(sameViewerTarget(fileTarget("a.ts"), fileTarget("b.ts")), false);
  assert.equal(
    sameViewerTarget(
      { kind: "file", cwd: "/repo", source: { kind: "changes" }, file: { path: "a.ts", status: "M" } },
      { kind: "file", cwd: "/repo", source: { kind: "changes" }, file: { path: "a.ts", status: "D" } },
    ),
    false,
  );
  assert.equal(
    sameViewerTarget({ kind: "blame", cwd: "/repo", path: "a.ts", rev: "abc" }, { kind: "blame", cwd: "/repo", path: "a.ts", rev: "def" }),
    false,
  );
  assert.equal(
    sameViewerTarget({ kind: "conflict", cwd: "/repo", path: "x.txt" }, { kind: "conflict", cwd: "/repo", path: "x.txt" }),
    true,
  );
});

test("workspace viewer trims siblings on inactive workspaces, evicts LRU entries, and windows huge file lists", () => {
  const siblings = [fileTarget("a.ts"), fileTarget("b.ts")];
  for (let i = 0; i < MAX_VIEWER_WORKSPACES + 4; i++) {
    openWorkspaceViewer("host-a", `ws-${i}`, siblings[0], siblings);
  }
  // Oldest workspaces beyond MAX_VIEWER_WORKSPACES were evicted.
  assert.equal(getWorkspaceViewer("host-a", "ws-0").target, null);
  assert.equal(getWorkspaceViewer("host-a", "ws-0").seq, 0);
  // Active recent workspaces retain siblings.
  const latestId = `ws-${MAX_VIEWER_WORKSPACES + 3}`;
  assert.equal(getWorkspaceViewer("host-a", latestId).siblings.length, 2);
  // Older retained workspaces keep target + seq, but drop sibling lists.
  const olderRetainedId = `ws-${MAX_VIEWER_WORKSPACES + 3 - MAX_SIBLING_WORKSPACES}`;
  assert.notEqual(getWorkspaceViewer("host-a", olderRetainedId).target, null);
  assert.equal(getWorkspaceViewer("host-a", olderRetainedId).siblings.length, 0);

  // Huge file lists are windowed around the active file to at most MAX_SIBLINGS entries.
  const huge = Array.from({ length: MAX_SIBLINGS + 200 }, (_, i) => ({ path: `file-${i}.ts`, status: "M" as const }));
  const windowed = buildFileSiblings("/repo", { kind: "changes" }, huge, `file-${MAX_SIBLINGS}.ts`);
  assert.equal(windowed.length, MAX_SIBLINGS);
  assert.ok(windowed.some((entry) => entry.kind === "file" && entry.file.path === `file-${MAX_SIBLINGS}.ts`));

  // Huge conflict lists are likewise centered on the clicked conflict path (#1001+ stays navigable).
  const hugeConflicts = Array.from({ length: MAX_SIBLINGS + 50 }, (_, i) => ({ path: `conflict-${i}.txt`, status: "U" as const }));
  const conflictWindow = buildConflictSiblings("/repo", hugeConflicts, `conflict-${MAX_SIBLINGS + 10}.txt`);
  assert.equal(conflictWindow.length, MAX_SIBLINGS);
  assert.ok(conflictWindow.some((entry) => entry.kind === "conflict" && entry.path === `conflict-${MAX_SIBLINGS + 10}.txt`));
});

test("hydrateWorkspaceViewer restores reload target without focusing or overriding live state", () => {
  const opened: string[] = [];
  const unbind = bindWorkspacePanels({
    openDiffTab: (ws) => opened.push(`diff:${ws}`),
    openMainPanel: (ws) => opened.push(`main:${ws}`),
  });
  const saved = fileTarget("restored.ts");
  assert.equal(hydrateWorkspaceViewer("host-a", "ws-reload", saved), true);
  assert.equal(opened.length, 0);
  assert.deepEqual(getWorkspaceViewer("host-a", "ws-reload").target, saved);
  assert.equal(getWorkspaceViewer("host-a", "ws-reload").hydrated, true);

  // Matching repo leaves hydrated target intact; resolving a different repo invalidates it.
  assert.equal(invalidateHydratedViewer("host-a", "ws-reload", "/repo"), false);
  assert.deepEqual(getWorkspaceViewer("host-a", "ws-reload").target, saved);
  assert.equal(invalidateHydratedViewer("host-a", "ws-reload", "/other-repo"), true);
  assert.equal(getWorkspaceViewer("host-a", "ws-reload").target, null);
  assert.equal(getWorkspaceViewer("host-a", "ws-reload").hydrated, false);

  // Explicit live opens are NOT invalidated by invalidateHydratedViewer.
  openWorkspaceViewer("host-a", "ws-live", saved);
  assert.equal(getWorkspaceViewer("host-a", "ws-live").hydrated, false);
  assert.equal(invalidateHydratedViewer("host-a", "ws-live", "/other-repo"), false);
  assert.deepEqual(getWorkspaceViewer("host-a", "ws-live").target, saved);

  // Subsequent hydrate must not override an existing live entry or an explicit clear.
  assert.equal(hydrateWorkspaceViewer("host-a", "ws-reload", fileTarget("other.ts")), false);
  clearWorkspaceViewer("host-a", "ws-reload");
  assert.equal(hydrateWorkspaceViewer("host-a", "ws-reload", saved), false);
  assert.equal(getWorkspaceViewer("host-a", "ws-reload").target, null);
  unbind();
});
