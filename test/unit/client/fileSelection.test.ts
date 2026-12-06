import assert from "node:assert/strict";
import { test } from "node:test";
import type { FileChange } from "../../../shared/schemas.ts";
import { fileSelectionTargets, reconcileFileSelection, selectFileRows } from "../../../client/views/files/selection.ts";
import type { TrackedFileSelection } from "../../../client/views/files/selection.ts";
import { fileKey, fileNodes, folderKey } from "../../../client/views/files/tree.ts";

const makeFiles = (...paths: string[]): FileChange[] => paths.map((path) => ({ path, status: "M" }));
const rowKeys = (keys: readonly string[]) => keys.map((key) => ({ key }));

test("selectFileRows handles single, Ctrl/Cmd toggle and Shift range in rendered order", () => {
  const rows = rowKeys([folderKey("docs"), fileKey("docs/a.md"), folderKey("src"), fileKey("src/b.ts"), fileKey("README.md")]);
  let sel = selectFileRows(null, fileKey("docs/a.md"), "single", rows);
  assert.deepEqual([...sel.keys], [fileKey("docs/a.md")]);
  assert.equal(sel.anchor, fileKey("docs/a.md"));

  sel = selectFileRows(sel, fileKey("README.md"), "toggle", rows);
  assert.deepEqual([...sel.keys], [fileKey("docs/a.md"), fileKey("README.md")]);
  assert.equal(sel.anchor, fileKey("README.md"));

  sel = selectFileRows(sel, fileKey("docs/a.md"), "toggle", rows);
  assert.deepEqual([...sel.keys], [fileKey("README.md")]);
  assert.equal(sel.anchor, fileKey("docs/a.md"));

  const forward = selectFileRows({ keys: new Set([fileKey("docs/a.md")]), anchor: fileKey("docs/a.md") }, fileKey("src/b.ts"), "range", rows);
  assert.deepEqual([...forward.keys], [fileKey("docs/a.md"), folderKey("src"), fileKey("src/b.ts")]);
  assert.equal(forward.anchor, fileKey("docs/a.md"));

  const backward = selectFileRows(forward, folderKey("docs"), "range", rows);
  assert.deepEqual([...backward.keys], [folderKey("docs"), fileKey("docs/a.md")]);
  assert.equal(backward.anchor, fileKey("docs/a.md"));

  // Missing/folded anchor or null selection starts a new single-row range.
  const noAnchor = selectFileRows(null, folderKey("src"), "range", rows);
  assert.deepEqual([...noAnchor.keys], [folderKey("src")]);
  const goneAnchor = selectFileRows({ keys: new Set(["f:gone.ts"]), anchor: "f:gone.ts" }, fileKey("README.md"), "range", rows);
  assert.deepEqual([...goneAnchor.keys], [fileKey("README.md")]);
});

test("fileSelectionTargets expands folders, deduplicates nested selections and drops stale keys", () => {
  const files = makeFiles("src/a.ts", "src/sub/b.ts", "docs/guide.md", "README.md");
  const nodes = fileNodes(files, "tree");
  const resolved = fileSelectionTargets(nodes, new Set([folderKey("src"), fileKey("src/a.ts"), fileKey("README.md"), fileKey("stale.ts")]));
  assert.deepEqual([...resolved.keys], [folderKey("src"), fileKey("src/a.ts"), fileKey("README.md")]);
  assert.deepEqual(
    resolved.files.map((file) => file.path),
    ["src/sub/b.ts", "src/a.ts", "README.md"],
  );

  const flat = fileSelectionTargets(fileNodes(files, "list"), new Set([fileKey("docs/guide.md"), folderKey("src")]));
  assert.deepEqual([...flat.keys], [fileKey("docs/guide.md")]);
  assert.deepEqual(
    flat.files.map((file) => file.path),
    ["docs/guide.md"],
  );
});

test("reconcileFileSelection preserves folder contents when refresh commits before tree->list toggle", () => {
  const before = makeFiles("src/a.ts", "src/sub/b.ts", "README.md");
  const initialTree = fileNodes(before, "tree");
  const initialKeys = new Set([folderKey("src"), fileKey("README.md")]);
  const initial: TrackedFileSelection = {
    keys: initialKeys,
    anchor: folderKey("src"),
    paths: fileSelectionTargets(initialTree, initialKeys).files.map((file) => file.path),
  };

  // Step 1: status refresh commits first and removes src/a.ts, compacting folder "src" into "src/sub".
  const afterRefresh = makeFiles("src/sub/b.ts", "README.md");
  const compactedTree = fileNodes(afterRefresh, "tree");
  const afterCommit = reconcileFileSelection(initial, compactedTree, afterRefresh);
  assert.ok(afterCommit !== null);
  assert.deepEqual([...afterCommit.keys].sort(), [fileKey("README.md"), fileKey("src/sub/b.ts")]);
  assert.deepEqual(afterCommit.paths, ["src/sub/b.ts", "README.md"]);
  assert.equal(afterCommit.anchor, fileKey("src/sub/b.ts"));
  // Stable on repeat reconciliation (no render loop).
  assert.equal(reconcileFileSelection(afterCommit, compactedTree, afterRefresh), afterCommit);

  // Step 2: user subsequently toggles tree -> list; both remaining files stay selected.
  const listNodes = fileNodes(afterRefresh, "list");
  const afterToggle = reconcileFileSelection(afterCommit, listNodes, afterRefresh);
  assert.ok(afterToggle !== null);
  assert.deepEqual([...afterToggle.keys].sort(), [fileKey("README.md"), fileKey("src/sub/b.ts")]);

  // Direct tree -> list toggle without intermediate refresh also expands folders.
  const directList = reconcileFileSelection(initial, fileNodes(before, "list"), before);
  assert.ok(directList !== null);
  assert.deepEqual([...directList.keys].sort(), [fileKey("README.md"), fileKey("src/a.ts"), fileKey("src/sub/b.ts")]);

  // Adding a file under an intact selected folder updates tracked paths.
  const grown = makeFiles("src/a.ts", "src/c.ts", "src/sub/b.ts", "README.md");
  const afterGrow = reconcileFileSelection(initial, fileNodes(grown, "tree"), grown);
  assert.ok(afterGrow !== null);
  assert.deepEqual([...afterGrow.keys], [folderKey("src"), fileKey("README.md")]);
  assert.ok(afterGrow.paths.includes("src/c.ts"));

  // Staging/removing all selected files clears selection cleanly.
  const remaining = makeFiles("other.ts");
  assert.equal(reconcileFileSelection(afterCommit, fileNodes(remaining, "tree"), remaining), null);
});

test("reconcileFileSelection keeps a deselected anchor when that row still exists for Shift ranges", () => {
  const files = makeFiles("a.ts", "b.ts", "c.ts");
  const nodes = fileNodes(files, "list");
  const rows = rowKeys([fileKey("a.ts"), fileKey("b.ts"), fileKey("c.ts")]);

  // Select A, Ctrl-select C, Ctrl-deselect A (anchor stays on A while only C is selected).
  let sel = selectFileRows(null, fileKey("a.ts"), "single", rows);
  sel = selectFileRows(sel, fileKey("c.ts"), "toggle", rows);
  sel = selectFileRows(sel, fileKey("a.ts"), "toggle", rows);
  const tracked: TrackedFileSelection = {
    ...sel,
    paths: fileSelectionTargets(nodes, sel.keys).files.map((file) => file.path),
  };

  const reconciled = reconcileFileSelection(tracked, nodes, files);
  assert.equal(reconciled, tracked);
  assert.equal(reconciled?.anchor, fileKey("a.ts"));

  // Shift-click B ranges from A..B rather than B..C.
  const ranged = selectFileRows(reconciled, fileKey("b.ts"), "range", rows);
  assert.deepEqual([...ranged.keys], [fileKey("a.ts"), fileKey("b.ts")]);
});
