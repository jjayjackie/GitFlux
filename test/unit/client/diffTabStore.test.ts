// Host-isolated main-window diff tab store (client/state/diffTabStore.ts).

import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import {
  bindWorkspacePanels,
  clearAllWorkspaceViewers,
  clearWorkspaceViewer,
  getWorkspaceViewer,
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

  clearWorkspaceViewer("host-a", "ws-1");
  assert.equal(getWorkspaceViewer("host-a", "ws-1").target, null);
  assert.ok(notifications >= 4);
  unsub();
});

test("sameViewerTarget compares kind, cwd, path, source and revision", () => {
  assert.equal(sameViewerTarget(fileTarget("a.ts"), fileTarget("a.ts")), true);
  assert.equal(sameViewerTarget(fileTarget("a.ts"), fileTarget("b.ts")), false);
  assert.equal(
    sameViewerTarget({ kind: "blame", cwd: "/repo", path: "a.ts", rev: "abc" }, { kind: "blame", cwd: "/repo", path: "a.ts", rev: "def" }),
    false,
  );
  assert.equal(
    sameViewerTarget({ kind: "conflict", cwd: "/repo", path: "x.txt" }, { kind: "conflict", cwd: "/repo", path: "x.txt" }),
    true,
  );
});
