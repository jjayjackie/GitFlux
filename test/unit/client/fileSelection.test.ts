import assert from "node:assert/strict";
import { test } from "node:test";
import type { FileChange } from "../../../shared/schemas.ts";
import { fileSelectionTargets, selectFileRows } from "../../../client/views/files/selection.ts";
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
