// Rich file & folder icon resolution (client/ui/fileIcons.ts): verifies every inline SVG passes Paseo's
// `findSvgIconProblem` check and that common extensions / filenames resolve to distinct glyphs and colors.

import assert from "node:assert/strict";
import { test } from "node:test";
import { findSvgIconProblem } from "@getpaseo/plugin";
import { ALL_FILE_ICON_SVGS, resolveFileIcon, resolveFolderIcon } from "../../../client/ui/fileIcons.ts";

test("every file and folder inline SVG passes Paseo SDK validation", () => {
  const entries = Object.entries(ALL_FILE_ICON_SVGS);
  assert.ok(entries.length >= 20);
  for (const [name, icon] of entries) {
    assert.equal(findSvgIconProblem(icon.svg.trim()), null, `invalid SVG for ${name}`);
    assert.doesNotMatch(icon.svg, /<text\b|#[0-9a-f]{3,8}\b|rgb\(/i, `${name} should use currentColor vector paths`);
  }
});

test("common file extensions and filenames resolve to distinct categories and colors", () => {
  const samples = [
    ["src/app.ts", "typescript"],
    ["src/App.tsx", "tsx"],
    ["src/index.js", "javascript"],
    ["src/App.jsx", "jsx"],
    ["src/app.test.ts", "test"],
    ["e2e/flows.spec.ts", "test"],
    ["types/env.d.ts", "dts"],
    ["package.json", "package"],
    ["package-lock.json", "lock"],
    ["tsconfig.json", "tsconfig"],
    ["client/i18n/locales/zh-CN.json", "json"],
    ["README.md", "readme"],
    ["docs/guide.md", "markdown"],
    ["main.py", "python"],
    ["src/lib.rs", "rust"],
    ["cmd/main.go", "go"],
    ["index.html", "html"],
    ["styles.css", "css"],
    ["theme.scss", "scss"],
    ["App.vue", "vue"],
    ["App.svelte", "svelte"],
    [".github/workflows/ci.yml", "yaml"],
    ["eslint.config.js", "config"],
    ["scripts/run.sh", "shell"],
    ["Dockerfile", "docker"],
    [".gitignore", "git"],
    ["schema.sql", "database"],
    ["assets/icon.png", "image"],
    ["assets/logo.svg", "svg"],
    ["dist/release.tgz", "archive"],
    ["LICENSE", "license"],
    [".env.local", "env"],
    ["notes.txt", "text"],
  ] as const;

  const darkColors = new Set<string>();
  const lightColors = new Set<string>();
  for (const [path, expectedCategory] of samples) {
    const dark = resolveFileIcon(path, true);
    const light = resolveFileIcon(path, false);
    assert.equal(dark.category, expectedCategory, path);
    assert.equal(light.category, expectedCategory, path);
    assert.match(dark.color, /^#[0-9a-f]{6}$/i, `${path} dark color`);
    assert.match(light.color, /^#[0-9a-f]{6}$/i, `${path} light color`);
    assert.notEqual(dark.color, light.color, `${path} should calibrate dark vs light color`);
    darkColors.add(dark.color);
    lightColors.add(light.color);
  }
  assert.ok(darkColors.size >= 15, `expected rich dark color variety, got ${darkColors.size}`);
  assert.ok(lightColors.size >= 12, `expected rich light color variety, got ${lightColors.size}`);
});

test("semantic folders resolve distinct tints and open/closed glyphs", () => {
  const srcClosed = resolveFolderIcon("src", false, true);
  const srcOpen = resolveFolderIcon("src", true, true);
  const testDir = resolveFolderIcon("test/unit", false, true);
  const docsDir = resolveFolderIcon("docs", false, true);
  const unknownDir = resolveFolderIcon("scratch", false, true);

  assert.notEqual(srcClosed.icon, srcOpen.icon);
  assert.equal(srcClosed.color, srcOpen.color);
  assert.notEqual(srcClosed.color, testDir.color);
  assert.notEqual(testDir.color, docsDir.color);
  assert.notEqual(srcClosed.color, unknownDir.color);
});

test("Object.prototype property names fall back safely instead of matching inherited keys", () => {
  for (const name of ["constructor", "__proto__", "toString", "valueOf", "hasOwnProperty", "foo.constructor", "bar.toString"]) {
    const dark = resolveFileIcon(name, true);
    const light = resolveFileIcon(name, false);
    assert.equal(dark.category, "text", name);
    assert.equal(light.category, "text", name);
    assert.equal(findSvgIconProblem(dark.icon.svg.trim()), null, name);
    assert.match(dark.color, /^#[0-9a-f]{6}$/i, name);
  }
  for (const folder of ["constructor", "__proto__", "toString", "valueOf"]) {
    const icon = resolveFolderIcon(folder, false, true);
    assert.equal(findSvgIconProblem(icon.icon.svg.trim()), null, folder);
    assert.match(icon.color, /^#[0-9a-f]{6}$/i, folder);
  }
});
