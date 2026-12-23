import assert from "node:assert/strict";
import { test } from "node:test";
import { fileLink } from "../../../client/ui/fileLink.ts";

/** What Paseo makes of the link's address: a URL path, decoded. */
function read(link: string) {
  const address = /^\[open\]\((.*)\)$/.exec(link)?.[1];
  assert.ok(address, `not a link: ${link}`);
  assert.doesNotMatch(address, /[\s()]/); // a space or a bracket would end the link early, or keep Paseo from reading it
  return decodeURIComponent(new URL(address, "http://paseo.invalid").pathname);
}

test("a path comes back from the link as it went in", () => {
  for (const path of ["/Users/ada/repo/src/app.ts", "/Users/ada/my repo/notes (draft).md", "/Users/ada/项目/说明.md", "/Users/ada/a#b?c%d.txt", "/Users/ada/[x]/y.md", "/Users/ada/dir/a\\b.txt"])
    assert.equal(read(fileLink(path)), path);
});

test("Windows drive paths keep their drive letter unencoded and normalize backslashes", () => {
  assert.equal(fileLink("C:\\repo/src/my app.ts"), "[open](C:/repo/src/my%20app.ts)");
  assert.equal(fileLink("C:/repo/src/my app.ts"), "[open](C:/repo/src/my%20app.ts)");
  assert.equal(fileLink("d:\\work\\notes (draft)\\a#b?c%d.ts"), "[open](d:/work/notes%20%28draft%29/a%23b%3Fc%25d.ts)");
  assert.equal(fileLink("C:\\repo\\项目\\说明.md"), "[open](C:/repo/%E9%A1%B9%E7%9B%AE/%E8%AF%B4%E6%98%8E.md)");
});
