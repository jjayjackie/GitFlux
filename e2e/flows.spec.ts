// Flow tests: the panel against the fixture workspace (e2e/fixtures.mjs), driven through the `ag-` test ids the client
// components carry (react-native-web renders them as data-testid), never through translated text. Each test checks
// that no console error or uncaught exception happened on the way.
//
// The tests in this file run one after another: the ones that change a repository put it back as they found it, so
// the other spec files, which run alongside, see the fixture they expect.

import { expect, test, type Locator, type Page } from "@playwright/test";
import { join } from "node:path";
import { fixture, SCREENSHOTS } from "./paths.ts";

test.describe.configure({ mode: "serial" });

function watchProblems(page: Page) {
  const problems: string[] = [];
  page.on("console", (message) => {
    if (message.type() === "error") problems.push(`console.error: ${message.text()}`);
  });
  page.on("pageerror", (error) => problems.push(`uncaught: ${error.stack ?? error.message}`));
  return problems;
}

async function open(page: Page, parameters: Record<string, string> = {}) {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`/?${new URLSearchParams({ cwd: fixture.workspace, lang: "en", theme: "dark", ...parameters }).toString()}`);
  await expect(page.getByTestId("preview-panel")).toBeVisible();
  await expect(page.getByTestId("ag-shell")).toBeVisible();
}

/** Presses one of a row's inline actions, which show while the pointer is on the row. */
async function rowAction(row: Locator, action: Locator) {
  await row.hover();
  await expect(action).toBeVisible();
  await action.click();
}

test("changes: staged, unstaged and untracked files are listed, and a file opens its diff", async ({ page }) => {
  const problems = watchProblems(page);
  await open(page);
  await expect(page.getByTestId("ag-split-workspace-divider")).toBeVisible();
  await expect(page.getByTestId("ag-detail")).toHaveCount(0);
  await expect(page.getByTestId("ag-changes-staged-file-src/app.js")).toBeVisible();
  await expect(page.getByTestId("ag-changes-staged-file-src/flags.js")).toBeVisible();
  await expect(page.getByTestId("ag-changes-unstaged-file-README.md")).toBeVisible();
  await expect(page.getByTestId("ag-changes-unstaged-file-notes.txt")).toBeVisible();

  await page.getByTestId("ag-changes-unstaged-file-README.md").click();
  await expect(page.getByTestId("ag-diff-panel")).toBeVisible();
  await expect(page.getByTestId("ag-diff-tab-title")).toContainText("README.md");
  await expect(page.getByTestId("ag-diff")).toBeVisible();
  await expect(page.getByTestId("ag-diff-body")).toBeVisible();
  await page.screenshot({ path: join(SCREENSHOTS, "flow-diff.png") });

  const pos = page.getByTestId("ag-diff-tab-file-position");
  await expect(pos).toBeVisible();
  const initialPos = await pos.innerText();
  await page.getByTestId("ag-diff-tab-next-file").click();
  await expect(pos).not.toHaveText(initialPos);
  await page.getByTestId("ag-diff-tab-back").click();
  await expect(page.getByTestId("ag-shell")).toBeVisible();
  expect(problems).toEqual([]);
});

test("changes: staging a file and unstaging it again", async ({ page }) => {
  const problems = watchProblems(page);
  await open(page);
  const unstaged = page.getByTestId("ag-changes-unstaged-file-README.md");
  await expect(unstaged).toBeVisible();
  await rowAction(unstaged, page.getByTestId("ag-stage-README.md"));
  const staged = page.getByTestId("ag-changes-staged-file-README.md");
  await expect(staged).toBeVisible();
  await expect(unstaged).toHaveCount(0);

  await rowAction(staged, page.getByTestId("ag-unstage-README.md"));
  await expect(page.getByTestId("ag-changes-unstaged-file-README.md")).toBeVisible();
  await expect(page.getByTestId("ag-changes-staged-file-README.md")).toHaveCount(0);
  expect(problems).toEqual([]);
});

test("diff: direct line staging via gutter, reviewed checkmark sync, and Compare with Base", async ({ page }) => {
  const problems = watchProblems(page);
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto(`/?${new URLSearchParams({ cwd: fixture.workspace, lang: "en", theme: "dark", location: "explorer", width: "380" }).toString()}`);
  const sidebar = page.getByTestId("preview-panel");
  const mainWindow = page.getByTestId("preview-workspace-panel");
  const unstaged = sidebar.getByTestId("ag-changes-unstaged-file-README.md");
  await expect(unstaged).toBeVisible();
  await unstaged.click();
  await expect(mainWindow.getByTestId("ag-diff-body")).toBeVisible();
  // Toggle Reviewed directly in the diff toolbar and verify checkmark syncs live in the sidebar tree.
  const reviewedBtn = mainWindow.getByTestId("ag-diff-reviewed");
  await reviewedBtn.click();
  await expect(sidebar.getByTestId("ag-changes-unstaged-file-README.md-reviewed")).toBeVisible();
  await reviewedBtn.click();
  await expect(sidebar.getByTestId("ag-changes-unstaged-file-README.md-reviewed")).toHaveCount(0);
  // Pick a changed line directly from the split/unified diff gutter (without switching to Hunks) and stage it.
  const pick = mainWindow.locator('[data-testid^="ag-diff-pick-"]').first();
  await expect(pick).toBeVisible();
  await pick.click();
  await expect(mainWindow.getByTestId("ag-diff-selection-bar")).toBeVisible();
  await mainWindow.getByTestId("ag-diff-stage-selected").click();
  await expect(sidebar.getByTestId("ag-changes-staged-file-README.md")).toBeVisible();
  // Restore fixture state cleanly by unstaging README.md.
  await rowAction(sidebar.getByTestId("ag-changes-staged-file-README.md"), sidebar.getByTestId("ag-unstage-README.md"));
  await expect(sidebar.getByTestId("ag-changes-staged-file-README.md")).toHaveCount(0);
  // Open Compare with Base from the toolbar Branch submenu and toggle merge-base vs direct mode.
  await expect(sidebar.getByTestId("ag-toolbar-sync-counts")).toBeVisible();
  await sidebar.getByTestId("ag-toolbar-more").click();
  const menu = sidebar.getByTestId("ag-menu");
  await menu.getByTestId("ag-toolbar-menu-branch").click();
  await expect(menu.getByTestId("ag-toolbar-compare-base")).toBeVisible();
  await menu.getByTestId("ag-toolbar-compare-base").click();
  await expect(sidebar.getByTestId("ag-compare")).toBeVisible();
  await expect(sidebar.getByTestId("ag-compare-mode")).toBeVisible();
  await expect(sidebar.getByTestId("ag-compare-base")).toBeVisible();
  await sidebar.getByTestId("ag-compare-mode-direct").click();
  await expect(sidebar.getByTestId("ag-compare-base")).toHaveCount(0);
  await sidebar.getByTestId("ag-compare-mode-merge-base").click();
  await expect(sidebar.getByTestId("ag-compare-base")).toBeVisible();
  expect(problems).toEqual([]);
});

test("changes: Ctrl/Shift multi-select survives view-mode toggle and narrow VS Code toolbar exposes categorized menu", async ({ page }) => {
  const problems = watchProblems(page);
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto(`/?${new URLSearchParams({ cwd: fixture.workspace, lang: "en", theme: "dark", location: "explorer", width: "280" }).toString()}`);
  const sidebar = page.getByTestId("preview-panel");
  const controls = ["ag-toolbar-repository", "ag-toolbar-branch-button", "ag-toolbar-sync", "ag-toolbar-more"] as const;
  for (const id of controls) {
    await expect(sidebar.getByTestId(id)).toBeVisible();
  }
  await expect(sidebar.getByTestId("ag-toolbar-sync")).toHaveCount(1);
  await expect(sidebar.getByTestId("ag-toolbar-sync-counts")).toHaveText("1↓ 2↑");
  await expect(sidebar.getByTestId("ag-toolbar-branch-marks")).toHaveText("*+");

  const panelBox = await sidebar.boundingBox();
  expect(panelBox).not.toBeNull();
  const centers: number[] = [];
  for (const id of controls) {
    const box = await sidebar.getByTestId(id).boundingBox();
    expect(box, id).not.toBeNull();
    expect(box!.x, `${id} left`).toBeGreaterThanOrEqual(panelBox!.x - 1);
    expect(box!.x + box!.width, `${id} right`).toBeLessThanOrEqual(panelBox!.x + panelBox!.width + 1);
    centers.push(box!.y + box!.height / 2);
  }
  for (const cy of centers) {
    expect(Math.abs(cy - centers[0])).toBeLessThanOrEqual(4);
  }

  // Narrow tab bar stays on one row with live count and trailing actions, and drops the duplicate Changes heading.
  await expect(sidebar.getByTestId("ag-pane-changes-narrow")).toHaveCount(0);
  await expect(sidebar.getByTestId("ag-changes-filter-toggle")).toBeVisible();
  await expect(sidebar.getByTestId("ag-changes-mode")).toBeVisible();
  const tabControls = ["ag-narrow-tabs-changes", "ag-narrow-tabs-graph", "ag-narrow-tabs-branches", "ag-changes-filter-toggle", "ag-changes-mode"] as const;
  const tabCenters: number[] = [];
  const tabLefts: number[] = [];
  for (const id of tabControls) {
    const box = await sidebar.getByTestId(id).boundingBox();
    expect(box, id).not.toBeNull();
    expect(box!.x, `${id} left`).toBeGreaterThanOrEqual(panelBox!.x - 1);
    expect(box!.x + box!.width, `${id} right`).toBeLessThanOrEqual(panelBox!.x + panelBox!.width + 1);
    tabCenters.push(box!.y + box!.height / 2);
    if (id.startsWith("ag-narrow-tabs-")) tabLefts.push(box!.x);
  }
  for (const cy of tabCenters) {
    expect(Math.abs(cy - tabCenters[0])).toBeLessThanOrEqual(4);
  }
  const visibleChangesTabText = () =>
    sidebar.getByTestId("ag-narrow-tabs-changes").evaluate((el) =>
      Array.from(el.querySelectorAll("*"))
        .filter((node) => node.childElementCount === 0 && !node.closest('[aria-hidden="true"]'))
        .map((node) => node.textContent?.trim() ?? "")
        .join(" "),
    );
  expect(await visibleChangesTabText()).toMatch(/\b[1-9]\d*\b/);
  await sidebar.getByTestId("ag-narrow-tabs-graph").click();
  await expect(sidebar.getByTestId("ag-changes-mode")).toHaveCount(0);
  expect(await visibleChangesTabText()).toMatch(/\b[1-9]\d*\b/);
  for (const [i, id] of (["ag-narrow-tabs-changes", "ag-narrow-tabs-graph", "ag-narrow-tabs-branches"] as const).entries()) {
    const box = await sidebar.getByTestId(id).boundingBox();
    expect(box, `${id} after switch`).not.toBeNull();
    expect(Math.abs(box!.x - tabLefts[i]), `${id} x stable`).toBeLessThanOrEqual(1.5);
  }
  await sidebar.getByTestId("ag-narrow-tabs-changes").click();
  await expect(sidebar.getByTestId("ag-changes-mode")).toBeVisible();

  await sidebar.getByTestId("ag-toolbar-more").click();
  const menu = sidebar.getByTestId("ag-menu");
  await expect(menu).toBeVisible();
  const topIds = await menu.locator('[role="menuitem"]').evaluateAll((nodes) => nodes.slice(0, 4).map((node) => node.getAttribute("data-testid")));
  expect(topIds).toEqual(["ag-toolbar-pull", "ag-toolbar-push", "ag-toolbar-checkout", "ag-toolbar-fetch"]);
  for (const id of ["ag-toolbar-menu-commit", "ag-toolbar-menu-changes", "ag-toolbar-menu-sync", "ag-toolbar-menu-branch", "ag-toolbar-menu-remote", "ag-toolbar-menu-stash", "ag-toolbar-menu-tags", "ag-toolbar-menu-worktrees"]) {
    await expect(menu.getByTestId(id)).toBeVisible();
  }
  // Narrow inline accordions require click/keyboard (never auto-expand/collapse on hover, avoiding layout-shift leapfrog).
  await menu.getByTestId("ag-toolbar-menu-remote").hover();
  await page.waitForTimeout(260);
  await expect(menu.getByTestId("ag-toolbar-add-remote")).toHaveCount(0);
  await expect(sidebar.getByTestId("ag-menu-submenu")).toHaveCount(0);
  await menu.getByTestId("ag-toolbar-menu-remote").click();
  await expect(menu.getByTestId("ag-toolbar-add-remote")).toBeVisible();
  const stashBefore = await menu.getByTestId("ag-toolbar-menu-stash").boundingBox();
  expect(stashBefore).not.toBeNull();
  // Hovering Stash below an open Remote must keep Remote open and never jump-expand Stash or Tags.
  await menu.getByTestId("ag-toolbar-menu-stash").hover();
  await page.waitForTimeout(260);
  await expect(menu.getByTestId("ag-toolbar-add-remote")).toBeVisible();
  await expect(menu.getByTestId("ag-toolbar-stash")).toHaveCount(0);
  await expect(menu.getByTestId("ag-toolbar-create-tag")).toHaveCount(0);
  const stashAfter = await menu.getByTestId("ag-toolbar-menu-stash").boundingBox();
  expect(stashAfter).not.toBeNull();
  expect(Math.abs(stashAfter!.y - stashBefore!.y)).toBeLessThanOrEqual(1);
  // Clicking Stash switches directly to Stash without cascading onto Tags; clicking again closes it.
  await menu.getByTestId("ag-toolbar-menu-stash").click();
  await expect(menu.getByTestId("ag-toolbar-stash")).toBeVisible();
  await expect(menu.getByTestId("ag-toolbar-add-remote")).toHaveCount(0);
  await page.waitForTimeout(260);
  await expect(menu.getByTestId("ag-toolbar-stash")).toBeVisible();
  await expect(menu.getByTestId("ag-toolbar-create-tag")).toHaveCount(0);
  await menu.getByTestId("ag-toolbar-menu-stash").click();
  await expect(menu.getByTestId("ag-toolbar-stash")).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(menu).toHaveCount(0);
  // Clicking non-focusable space outside the panel releases focus ownership so resize does not reclaim focus.
  const narrowMore = sidebar.getByTestId("ag-toolbar-more");
  await narrowMore.focus();
  await page.keyboard.press("Enter");
  await expect(menu).toBeVisible();
  await page.getByTestId("preview-empty-area").click();
  await page.setViewportSize({ width: 1280, height: 760 });
  await expect(menu).toHaveCount(0);
  await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => setTimeout(resolve, 20))));
  await expect(narrowMore).not.toBeFocused();
  await expect(sidebar.getByTestId("ag-panel")).not.toBeFocused();
  // An outside pointer press calling preventDefault() leaves the menuitem focused, yet resize still skips restoration.
  await narrowMore.focus();
  await page.keyboard.press("Enter");
  await expect(menu).toBeVisible();
  await page.keyboard.press("ArrowDown");
  await expect(menu.locator('[role="menuitem"]:focus')).toHaveCount(1);
  await page.getByTestId("preview-empty-area").evaluate((el) => {
    const cancel = (event: Event) => event.preventDefault();
    el.addEventListener("pointerdown", cancel, { once: true });
    el.addEventListener("mousedown", cancel, { once: true });
  });
  await page.getByTestId("preview-empty-area").click();
  await page.setViewportSize({ width: 1280, height: 900 });
  await expect(menu).toHaveCount(0);
  await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => setTimeout(resolve, 20))));
  await expect(narrowMore).not.toBeFocused();
  await expect(sidebar.getByTestId("ag-panel")).not.toBeFocused();

  const readme = sidebar.getByTestId("ag-changes-unstaged-file-README.md");
  const notes = sidebar.getByTestId("ag-changes-unstaged-file-notes.txt");
  await readme.click();
  await expect(sidebar.getByTestId("ag-changes-selection")).toHaveCount(0);
  await notes.click({ modifiers: ["Shift"] });
  await expect(sidebar.getByTestId("ag-changes-selection")).toBeVisible();
  await expect(sidebar.getByTestId("ag-stage-selection")).toBeVisible();
  // Switching tree -> list preserves selected files.
  await sidebar.getByTestId("ag-changes-mode").click();
  await expect(sidebar.getByTestId("ag-changes-selection")).toBeVisible();
  await sidebar.getByTestId("ag-changes-mode").click();
  await sidebar.getByTestId("ag-changes-selection-clear").click();
  await expect(sidebar.getByTestId("ag-changes-selection")).toHaveCount(0);
  expect(problems).toEqual([]);
});

test("toolbar menu: hover opens a cascading flyout beside the menu on wide panels", async ({ page }) => {
  const problems = watchProblems(page);
  await open(page);
  await page.getByTestId("ag-toolbar-more").click();
  const menu = page.getByTestId("ag-menu");
  const submenu = page.getByTestId("ag-menu-submenu");
  await expect(menu).toBeVisible();
  await menu.getByTestId("ag-toolbar-menu-sync").hover();
  await expect(submenu).toBeVisible();
  await expect(submenu.getByTestId("ag-toolbar-fetch-all")).toBeVisible();
  const menuBox = await menu.boundingBox();
  const subBox = await submenu.boundingBox();
  expect(menuBox && subBox).toBeTruthy();
  const toRight = subBox!.x >= menuBox!.x + menuBox!.width - 4;
  const toLeft = subBox!.x + subBox!.width <= menuBox!.x + 4;
  expect(toRight || toLeft).toBe(true);
  // Moving into the flyout keeps it open; moving back to a plain root row closes only the flyout.
  await submenu.getByTestId("ag-toolbar-fetch-all").hover();
  await page.waitForTimeout(280);
  await expect(submenu).toBeVisible();
  await menu.getByTestId("ag-toolbar-pull").hover();
  await expect(submenu).toHaveCount(0);
  await expect(menu).toBeVisible();
  // Same-layout resize dismisses the open menu and restores keyboard focus to the trigger.
  await menu.getByTestId("ag-toolbar-menu-sync").hover();
  await expect(submenu).toBeVisible();
  await page.keyboard.press("ArrowDown");
  await expect(menu.locator('[role="menuitem"]:focus')).toHaveCount(1);
  await page.setViewportSize({ width: 1200, height: 800 });
  await expect(menu).toHaveCount(0);
  await expect(submenu).toHaveCount(0);
  await expect(page.getByTestId("ag-toolbar-more")).toBeFocused();
  // Crossing WIDE_MIN (1100px) remounts the toolbar; post-layout fallback restores focus to the panel root.
  await page.getByTestId("ag-toolbar-more").click();
  await expect(menu).toBeVisible();
  await page.keyboard.press("ArrowDown");
  await expect(menu.locator('[role="menuitem"]:focus')).toHaveCount(1);
  await page.setViewportSize({ width: 960, height: 760 });
  await expect(page.locator("#ag-layout-medium")).toBeVisible();
  await expect(menu).toHaveCount(0);
  await expect(page.getByTestId("ag-panel")).toBeFocused();
  // Opening via keyboard (leaving focus on the trigger) and crossing back to wide also keeps focus on the panel root.
  const mediumMore = page.getByTestId("ag-toolbar-more");
  await mediumMore.focus();
  await page.keyboard.press("Enter");
  await expect(menu).toBeVisible();
  await expect(mediumMore).toBeFocused();
  await page.setViewportSize({ width: 1200, height: 800 });
  await expect(page.locator("#ag-layout-wide")).toBeVisible();
  await expect(menu).toHaveCount(0);
  await expect(page.getByTestId("ag-panel")).toBeFocused();
  // Flyout 220ms close timer must not re-acquire focus after an outside preventDefault() pointer press.
  await page.goto(`/?${new URLSearchParams({ cwd: fixture.workspace, lang: "en", theme: "dark", location: "explorer", width: "650" }).toString()}`);
  const midPanel = page.getByTestId("preview-panel");
  const midMore = midPanel.getByTestId("ag-toolbar-more");
  await expect(midMore).toBeVisible();
  await expect(midPanel.getByTestId("ag-toolbar-sync-counts")).toBeVisible();
  await midMore.click();
  const midMenu = midPanel.getByTestId("ag-menu");
  const midSub = midPanel.getByTestId("ag-menu-submenu");
  await expect(midMenu).toBeVisible();
  const midSync = midMenu.getByTestId("ag-toolbar-menu-sync");
  await midSync.focus();
  await expect(midSync).toBeFocused();
  await page.keyboard.press("ArrowRight");
  await expect(midSub).toBeVisible();
  await expect(midSub.locator('[role="menuitem"]:focus')).toHaveCount(1);
  await page.getByTestId("preview-empty-area").evaluate((el) => {
    const cancel = (event: Event) => event.preventDefault();
    el.addEventListener("pointerdown", cancel, { once: true });
    el.addEventListener("mousedown", cancel, { once: true });
  });
  await midSub.locator('[role="menuitem"]:focus').hover();
  await page.getByTestId("preview-empty-area").click();
  await expect(midSub).toHaveCount(0);
  await expect(midMenu.getByTestId("ag-toolbar-menu-sync")).not.toBeFocused();
  await page.setViewportSize({ width: 1200, height: 700 });
  await expect(midMenu).toHaveCount(0);
  await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => setTimeout(resolve, 20))));
  await expect(midMore).not.toBeFocused();
  await expect(midPanel.getByTestId("ag-panel")).not.toBeFocused();
  expect(problems).toEqual([]);
});

test("graph: commits are listed, and a commit opens its details", async ({ page }) => {
  const problems = watchProblems(page);
  await open(page);
  await expect(page.getByTestId("ag-graph-list")).toBeVisible();
  const commits = page.locator('[data-testid^="ag-graph-row-"]:not([data-testid$="-more"]):not([data-testid*="-refs"]):not([data-testid="ag-graph-row-incoming"]):not([data-testid="ag-graph-row-outgoing"])');
  await expect(commits.first()).toBeVisible();
  expect(await commits.count()).toBeGreaterThan(5);

  await commits.first().click();
  await expect(page.getByTestId("ag-commit-detail")).toBeVisible();
  await expect(page.getByTestId("ag-commit-subject")).not.toBeEmpty();
  await expect(page.getByTestId("ag-commit-files")).toBeVisible();
  await expect(page.getByTestId("ag-diff-body")).toHaveCount(0);
  await page.mouse.move(0, 0);
  await page.screenshot({ path: join(SCREENSHOTS, "flow-commit.png") });

  await page.locator('[data-testid^="ag-commit-files-file-"]').first().click();
  await expect(page.getByTestId("ag-diff-panel")).toBeVisible();
  await expect(page.getByTestId("ag-diff-body")).toBeVisible();
  expect(problems).toEqual([]);
});

test("graph: a search narrows the list to matching commits", async ({ page }) => {
  const problems = watchProblems(page);
  await open(page);
  await expect(page.getByTestId("ag-graph-list")).toBeVisible();
  await page.getByTestId("ag-graph-search").fill("configuration");
  await expect(page.getByTestId("ag-graph-filtered")).toBeVisible();
  expect(problems).toEqual([]);
});

test("graph: a ref badge's menu pulls, and shows only that ref in the graph until every branch is shown again", async ({ page }) => {
  const problems = watchProblems(page);
  await open(page);
  await expect(page.getByTestId("ag-graph-list")).toBeVisible();
  await page.locator('[data-testid$="-refs-remote-origin/main"]').first().click();
  const menu = page.getByTestId("ag-menu");
  await expect(menu).toBeVisible();
  await expect(menu.getByTestId("ag-ref-pull")).toBeVisible();
  await menu.getByTestId("ag-ref-graph-only").click();
  await expect(page.getByTestId("ag-graph-only")).toBeVisible();
  await expect(page.getByTestId("ag-graph-row-incoming")).toHaveCount(0);
  await page.screenshot({ path: join(SCREENSHOTS, "flow-graph-only.png") });
  await page.getByTestId("ag-graph-only-clear").click();
  await expect(page.getByTestId("ag-graph-only")).toHaveCount(0);
  expect(problems).toEqual([]);
});

test("navigator: branches, remotes, tags and the stash are listed", async ({ page }) => {
  const problems = watchProblems(page);
  await open(page);
  await expect(page.getByTestId("ag-nav")).toBeVisible();
  for (const section of ["repositories", "branches", "remotes", "tags", "stashes"]) {
    await expect(page.getByTestId(`ag-nav-section-${section}`)).toBeVisible();
  }
  await expect(page.getByTestId("ag-nav-branch-main")).toBeVisible();
  await expect(page.getByTestId("ag-nav-remote-origin")).toBeVisible();
  await expect(page.getByTestId("ag-nav-tag-v1.0.0")).toBeVisible();
  await expect(page.getByTestId("ag-nav-stash-0")).toBeVisible();

  await page.getByTestId("ag-nav-stash-0").click();
  await expect(page.getByTestId("ag-detail")).toBeVisible();
  await page.screenshot({ path: join(SCREENSHOTS, "flow-navigator.png") });
  expect(problems).toEqual([]);
});

test("navigator: creating a branch and deleting it again", async ({ page }) => {
  const problems = watchProblems(page);
  await open(page);
  await page.getByTestId("ag-nav-create-branch").click();
  await expect(page.getByTestId("ag-create-branch")).toBeVisible();
  await page.getByTestId("ag-create-branch-name").fill("e2e-temporary");
  await page.getByTestId("ag-create-branch-switch").click(); // stay on main: other spec files run alongside
  await page.getByTestId("ag-create-branch-submit").click();
  const row = page.getByTestId("ag-nav-branch-e2e-temporary");
  await expect(row).toBeVisible();

  await row.hover();
  await page.getByTestId("ag-nav-branch-e2e-temporary-more").click();
  await page.getByTestId("ag-menu").getByRole("menuitem", { name: /^delete/i }).click();
  await expect(page.getByTestId("ag-delete-branch")).toBeVisible();
  await page.getByTestId("ag-delete-branch-confirm").click();
  await expect(row).toHaveCount(0);
  expect(problems).toEqual([]);
});

test("a merge stopped on a conflict: the banner, the conflicted file and the conflict view", async ({ page }) => {
  const problems = watchProblems(page);
  await open(page, { cwd: fixture.conflict });
  await expect(page.getByTestId("ag-operation-banner")).toBeVisible();
  const file = page.getByTestId("ag-changes-conflicts-file-greeting.txt");
  await expect(file).toBeVisible();
  await file.click();
  await expect(page.getByTestId("ag-diff-panel")).toBeVisible();
  await expect(page.getByTestId("ag-conflict")).toBeVisible();
  await expect(page.getByTestId("ag-conflict-ours-label")).toBeVisible();
  await expect(page.getByTestId("ag-conflict-theirs-label")).toBeVisible();
  await expect(page.getByTestId("ag-conflict-remaining")).toBeVisible();
  await expect(page.getByTestId("ag-conflict-prev")).toBeVisible();
  await expect(page.getByTestId("ag-conflict-next")).toBeVisible();
  await expect(page.getByTestId("ag-conflict-position")).toHaveText("1 / 1");
  await page.getByTestId("ag-conflict-next").click();
  await expect(page.getByTestId("ag-conflict-position")).toHaveText("1 / 1");
  // On wide panels (>= 860px), inputs sit beside result and can toggle to tabs mode and back.
  await page.setViewportSize({ width: 1440, height: 900 });
  const layoutToggle = page.getByTestId("ag-conflict-layout-toggle");
  await expect(layoutToggle).toBeVisible();
  await expect(page.getByTestId("ag-conflict-inputs-pane")).toBeVisible();
  await expect(page.getByTestId("ag-conflict-result-pane")).toBeVisible();
  await expect(page.getByTestId("ag-conflict-split-divider")).toBeVisible();
  await layoutToggle.click();
  await expect(page.getByTestId("ag-conflict-tabs")).toBeVisible();
  await layoutToggle.click();
  await expect(page.getByTestId("ag-conflict-inputs-pane")).toBeVisible();
  await expect(page.getByTestId("ag-conflict-result-pane")).toBeVisible();
  await page.mouse.move(0, 0);
  await page.screenshot({ path: join(SCREENSHOTS, "flow-conflict.png") });
  // Resolving the sole block updates the remaining badge to "All resolved" without saving to disk yet.
  await page.getByTestId("ag-conflict-block-0-ours").click();
  await expect(page.getByTestId("ag-conflict-remaining")).toHaveText(/All resolved/i);
  await page.getByTestId("ag-conflict-discard-draft").click();
  await expect(page.getByTestId("ag-conflict-position")).toHaveText("1 / 1");
  expect(problems).toEqual([]);
});

test("explorer sidebar opens diffs and commit files in the main workspace window, and toggles back to inline panel mode", async ({ page }, testInfo) => {
  const problems = watchProblems(page);
  const host = `e2e-explorer-diff-mode-${testInfo.retry}`;
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto(
    `/?${new URLSearchParams({ cwd: fixture.workspace, lang: "en", theme: "dark", location: "explorer", width: "380", host }).toString()}`,
  );
  const sidebar = page.getByTestId("preview-panel");
  const mainWindow = page.getByTestId("preview-workspace-panel");
  await expect(sidebar).toBeVisible();
  await expect(page.getByTestId("preview-empty-area")).toBeVisible();
  await expect(sidebar.getByTestId("ag-changes-unstaged-file-README.md")).toBeVisible();

  // Clicking a changed file in the Explorer sidebar opens its diff in Paseo's main workspace window, leaving the sidebar on the file list.
  await sidebar.getByTestId("ag-changes-unstaged-file-README.md").click();
  await expect(sidebar.getByTestId("ag-detail-overlay")).toHaveCount(0);
  await expect(mainWindow).toBeVisible();
  await expect(mainWindow.getByTestId("ag-diff-panel")).toBeVisible();
  await expect(mainWindow.getByTestId("ag-diff-tab-title")).toContainText("README.md");
  await expect(mainWindow.getByTestId("ag-diff-body")).toBeVisible();

  // Clicking a commit in the Explorer sidebar shows only commit metadata and files (no embedded diff); selecting a file updates the main window.
  await sidebar.getByTestId("ag-narrow-tabs-graph").click();
  const commits = sidebar.locator(
    '[data-testid^="ag-graph-row-"]:not([data-testid$="-more"]):not([data-testid*="-refs"]):not([data-testid="ag-graph-row-incoming"]):not([data-testid="ag-graph-row-outgoing"])',
  );
  await expect(commits.first()).toBeVisible();
  await commits.first().click();
  await expect(sidebar.getByTestId("ag-commit-detail")).toBeVisible();
  await expect(sidebar.getByTestId("ag-commit-files")).toBeVisible();
  await expect(sidebar.getByTestId("ag-diff-body")).toHaveCount(0);

  const firstCommitFile = sidebar.locator('[data-testid^="ag-commit-files-file-"]:not([data-testid$="-more"])').first();
  await firstCommitFile.click();
  await expect(sidebar.getByTestId("ag-commit-files")).toBeVisible();
  await expect(mainWindow.getByTestId("ag-diff-body")).toBeVisible();
  await expect(mainWindow.getByTestId("ag-diff-tab-title")).not.toContainText("README.md");

  // Opening File History from a commit and pressing Back returns to the previously opened commit, not straight to the graph.
  await firstCommitFile.click({ button: "right" });
  await expect(sidebar.getByTestId("ag-menu")).toBeVisible();
  await sidebar.getByTestId("ag-menu").getByRole("menuitem", { name: /file history/i }).click();
  await expect(sidebar.getByTestId("ag-file-history")).toBeVisible();
  await expect(sidebar.getByTestId("ag-detail-close")).toBeVisible();
  await sidebar.getByTestId("ag-detail-back").click();
  await expect(sidebar.getByTestId("ag-commit-detail")).toBeVisible();
  await expect(sidebar.getByTestId("ag-detail-close")).toHaveCount(0);

  // Toggle back to classic inline panel mode from the toolbar menu; clicking a file now opens the inline detail overlay inside the sidebar.
  await sidebar.getByTestId("ag-detail-back").click();
  await expect(sidebar.getByTestId("ag-detail-overlay")).toHaveCount(0);
  await sidebar.getByTestId("ag-toolbar-more").click();
  await expect(sidebar.getByTestId("ag-menu")).toBeVisible();
  await page.screenshot({ path: join(SCREENSHOTS, "flow-toolbar-menu.png") });
  const saved = page.waitForResponse((res) => res.url().includes(`/rpc/${host}/settings.view.write`));
  await sidebar.getByTestId("ag-toolbar-diff-placement").click();
  await saved;
  await expect(sidebar.getByTestId("ag-menu")).toHaveCount(0);

  await sidebar.getByTestId("ag-narrow-tabs-changes").click();
  await sidebar.getByTestId("ag-changes-unstaged-file-README.md").click();
  await expect(sidebar.getByTestId("ag-detail-overlay")).toBeVisible();
  await expect(sidebar.getByTestId("ag-diff-body")).toBeVisible();
  expect(problems).toEqual([]);
});

test("promotional media screenshots", async ({ page }) => {
  const problems = watchProblems(page);
  const go = async (width: number, height: number, params: Record<string, string>) => {
    await page.setViewportSize({ width, height });
    await page.goto(`/?${new URLSearchParams({ cwd: fixture.workspace, chrome: "0", ...params }).toString()}`);
    await page.waitForLoadState("networkidle");
  };

  // 1. Hero commit inspector shot (1440x874 dark): Navigator | Changes / Graph | Commit inspector with colourful icons.
  await go(1440, 874, { lang: "en", theme: "dark", host: "promo-commit" });
  await expect(page.getByTestId("ag-graph-list")).toBeVisible();
  const commits = page.locator(
    '[data-testid^="ag-graph-row-"]:not([data-testid$="-more"]):not([data-testid*="-refs"]):not([data-testid="ag-graph-row-incoming"]):not([data-testid="ag-graph-row-outgoing"])',
  );
  await expect(commits.first()).toBeVisible();
  await commits.first().click();
  await expect(page.getByTestId("ag-commit-detail")).toBeVisible();
  await expect(page.getByTestId("ag-commit-files")).toBeVisible();
  await page.mouse.move(0, 0);
  await page.screenshot({ path: join(SCREENSHOTS, "promo-commit.png") });

  // 2. AI commit suggestion over the balanced three-column layout (1440x874 dark).
  await go(1440, 874, { lang: "en", theme: "dark", aiFixture: "1", host: "promo-ai" });
  await expect(page.getByTestId("ag-ai-bar")).toBeVisible();
  await page.getByTestId("ag-ai-generate").click();
  await expect(page.getByTestId("ag-ai-suggestion")).toBeVisible();
  await expect(page.getByTestId("ag-ai-suggestion-model")).toContainText("claude-3.5-haiku");
  await page.mouse.move(0, 0);
  await page.screenshot({ path: join(SCREENSHOTS, "promo-ai-commit.png") });

  // 3. AI commit settings dialog (1440x874 dark).
  await go(1440, 874, { lang: "en", theme: "dark", aiFixture: "1", host: "promo-ai-settings" });
  await expect(page.getByTestId("ag-ai-settings")).toBeVisible();
  await page.getByTestId("ag-ai-settings").click();
  await expect(page.getByTestId("ag-ai-settings-dialog")).toBeVisible();
  await page.getByTestId("ag-ai-dialog-provider-openrouter").click();
  await page.getByTestId("ag-ai-dialog-model-source-custom").click();
  await page.getByTestId("ag-ai-dialog-model-input").fill("anthropic/claude-3.5-haiku");
  await page.getByTestId("ag-ai-dialog-prompt").fill("Always reference TICKET-42 in the body.");
  await page.mouse.move(0, 0);
  await page.screenshot({ path: join(SCREENSHOTS, "promo-ai-settings.png") });

  // 4. Main-window Split diff beside the Explorer sidebar (1440x874 dark).
  await go(1440, 874, { lang: "en", theme: "dark", location: "explorer", width: "380", host: "promo-diff" });
  const sidebar = page.getByTestId("preview-panel");
  const mainWindow = page.getByTestId("preview-workspace-panel");
  await expect(sidebar.getByTestId("ag-changes-staged-file-src/app.js")).toBeVisible();
  await sidebar.getByTestId("ag-changes-staged-file-src/app.js").click();
  await expect(mainWindow.getByTestId("ag-diff-panel")).toBeVisible();
  await expect(mainWindow.getByTestId("ag-diff-body")).toBeVisible();
  await page.mouse.move(0, 0);
  await page.screenshot({ path: join(SCREENSHOTS, "promo-diff.png") });

  // 5. Main-window merge conflict editor beside the Explorer sidebar (1440x874 dark).
  await go(1440, 874, { cwd: fixture.conflict, lang: "en", theme: "dark", location: "explorer", width: "400", host: "promo-conflict" });
  await expect(sidebar.getByTestId("ag-operation-banner")).toBeVisible();
  await expect(sidebar.getByTestId("ag-changes-conflicts-file-greeting.txt")).toBeVisible();
  await sidebar.getByTestId("ag-changes-conflicts-file-greeting.txt").click();
  await expect(mainWindow.getByTestId("ag-diff-panel")).toBeVisible();
  await expect(mainWindow.getByTestId("ag-conflict-ours-label")).toBeVisible();
  await expect(mainWindow.getByTestId("ag-conflict-theirs-label")).toBeVisible();
  await page.mouse.move(0, 0);
  await page.screenshot({ path: join(SCREENSHOTS, "promo-conflict.png") });

  // 6. Simplified Chinese light theme balanced 3-column layout (1440x874 light).
  await go(1440, 874, { lang: "zh-CN", theme: "light", host: "promo-zh-light" });
  await expect(page.getByTestId("ag-graph-list")).toBeVisible();
  await expect(page.getByTestId("ag-nav-stash-0")).toBeVisible();
  await page.mouse.move(0, 0);
  await page.screenshot({ path: join(SCREENSHOTS, "promo-zh-CN-light.png") });

  // 7. Safety settings top section (1024x560 dark).
  await go(1024, 560, { lang: "en", theme: "dark", screen: "settings", host: "promo-safety" });
  await expect(page.getByTestId("preview-settings")).toBeVisible();
  await page.mouse.move(0, 0);
  await page.screenshot({ path: join(SCREENSHOTS, "promo-safety.png") });

  // 8. Phone-width light-theme Changes tab with rich file/folder icons (390x576 light).
  await go(390, 576, { lang: "en", theme: "light", host: "promo-narrow" });
  await expect(page.getByTestId("ag-changes-staged-file-src/app.js")).toBeVisible();
  await expect(page.getByTestId("ag-changes-unstaged-file-README.md")).toBeVisible();
  await page.mouse.move(0, 0);
  await page.screenshot({ path: join(SCREENSHOTS, "promo-narrow.png") });

  expect(problems).toEqual([]);
});

test("narrow: unified collapsible search, single-repo hiding, parity submenus, and live reactive busy menu", async ({ page }) => {
  const problems = watchProblems(page);
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto(`/?${new URLSearchParams({ cwd: fixture.workspace, lang: "en", theme: "dark", location: "explorer", width: "320", host: "e2e-ui-parity" }).toString()}`);
  const sidebar = page.getByTestId("preview-panel");
  await expect(sidebar.getByTestId("ag-commit-message")).toBeVisible();

  // 1. Changes tab: collapsible filter sits above the commit composer in narrow mode.
  await expect(sidebar.getByTestId("ag-changes-filter")).toHaveCount(0);
  await sidebar.getByTestId("ag-changes-filter-toggle").click();
  await expect(sidebar.getByTestId("ag-changes-filter")).toBeVisible();
  const changesFilterBox = await sidebar.getByTestId("ag-changes-filter").boundingBox();
  const composerBox = await sidebar.getByTestId("ag-commit-message").boundingBox();
  expect(changesFilterBox && composerBox && changesFilterBox.y < composerBox.y).toBe(true);
  await sidebar.getByTestId("ag-changes-filter-toggle").click();
  await expect(sidebar.getByTestId("ag-changes-filter")).toHaveCount(0);

  // 2. Graph tab: search hidden until toggled; toggle off clears and collapses.
  await sidebar.getByTestId("ag-narrow-tabs-graph").click();
  await expect(sidebar.getByTestId("ag-graph-list")).toBeVisible();
  await expect(sidebar.getByTestId("ag-graph-search")).toHaveCount(0);
  await expect(sidebar.getByTestId("ag-graph-filter-toggle")).toBeVisible();
  await expect(sidebar.getByTestId("ag-graph-more")).toBeVisible();
  await sidebar.getByTestId("ag-graph-filter-toggle").click();
  await expect(sidebar.getByTestId("ag-graph-search")).toBeVisible();
  await expect(sidebar.getByTestId("ag-graph-field")).toBeVisible();
  await page.screenshot({ path: join(SCREENSHOTS, "flow-narrow-graph.png") });
  await sidebar.getByTestId("ag-graph-search").fill("configuration");
  await expect(sidebar.getByTestId("ag-graph-filtered")).toBeVisible();
  await sidebar.getByTestId("ag-graph-filter-toggle").click();
  await expect(sidebar.getByTestId("ag-graph-search")).toHaveCount(0);
  await expect(sidebar.getByTestId("ag-graph-filtered")).toHaveCount(0);

  // 3. Branches tab: filter hidden until toggled; multi-repo workspace keeps repositories section visible.
  await sidebar.getByTestId("ag-narrow-tabs-branches").click();
  await expect(sidebar.getByTestId("ag-nav-filter")).toHaveCount(0);
  await expect(sidebar.getByTestId("ag-nav-section-repositories")).toBeVisible();
  await sidebar.getByTestId("ag-nav-filter-toggle").click();
  await expect(sidebar.getByTestId("ag-nav-filter")).toBeVisible();
  await sidebar.getByTestId("ag-nav-filter-toggle").click();
  await expect(sidebar.getByTestId("ag-nav-filter")).toHaveCount(0);

  // 4. Toolbar menu: no duplicate "Show in Navigation", no right-edge shortcut clipping, and VS Code-parity entries.
  await sidebar.getByTestId("ag-toolbar-more").click();
  const menu = sidebar.getByTestId("ag-menu");
  await expect(menu).toBeVisible();
  const shortcutFits = await menu.evaluate((menuEl) => {
    const pushEl = menuEl.querySelector('[data-testid="ag-toolbar-push"]');
    if (!pushEl) return false;
    const menuRight = menuEl.getBoundingClientRect().right;
    return Array.from(pushEl.querySelectorAll("*")).every((node) => {
      if (node.childElementCount > 0 || !(node.textContent ?? "").trim()) return true;
      return node.getBoundingClientRect().right <= menuRight + 1;
    });
  });
  expect(shortcutFits).toBe(true);

  const submenuChecks: readonly [string, readonly string[], string?][] = [
    ["ag-toolbar-menu-changes", ["ag-toolbar-changes-mode", "ag-toolbar-stage-all", "ag-toolbar-unstage-all", "ag-toolbar-discard-all"]],
    [
      "ag-toolbar-menu-branch",
      [
        "ag-toolbar-merge-branch",
        "ag-toolbar-rebase-branch",
        "ag-toolbar-create-branch",
        "ag-toolbar-create-branch-from",
        "ag-toolbar-switch-branch",
        "ag-toolbar-compare-base",
        "ag-toolbar-rename-branch",
        "ag-toolbar-delete-branch",
        "ag-toolbar-delete-remote-branch",
        "ag-toolbar-publish-branch",
        "ag-toolbar-set-upstream",
      ],
      "flow-toolbar-branch-menu.png",
    ],
    ["ag-toolbar-menu-remote", ["ag-toolbar-add-remote", "ag-toolbar-rename-remote", "ag-toolbar-edit-remote-url", "ag-toolbar-remove-remote", "ag-toolbar-remote-fetch-all"]],
    [
      "ag-toolbar-menu-stash",
      [
        "ag-toolbar-stash",
        "ag-toolbar-stash-untracked",
        "ag-toolbar-stash-staged",
        "ag-toolbar-stash-apply-latest",
        "ag-toolbar-stash-apply",
        "ag-toolbar-stash-pop-latest",
        "ag-toolbar-stash-pop",
        "ag-toolbar-stash-drop",
        "ag-toolbar-stash-drop-all",
        "ag-toolbar-stash-view",
      ],
      "flow-toolbar-stash-menu.png",
    ],
    ["ag-toolbar-menu-tags", ["ag-toolbar-create-tag", "ag-toolbar-push-tag", "ag-toolbar-delete-tag", "ag-toolbar-delete-remote-tag"]],
    ["ag-toolbar-menu-worktrees", ["ag-toolbar-add-worktree", "ag-toolbar-remove-worktree", "ag-toolbar-prune-worktrees"]],
  ];
  for (const [groupId, childIds, shot] of submenuChecks) {
    await menu.getByTestId(groupId).click();
    for (const childId of childIds) {
      await expect(menu.getByTestId(childId)).toBeAttached();
    }
    await expect(menu.getByRole("menuitem", { name: /show in navigation/i })).toHaveCount(0);
    if (shot) await page.screenshot({ path: join(SCREENSHOTS, shot) });
  }
  await menu.getByTestId("ag-toolbar-menu-stash").click();
  await menu.getByTestId("ag-toolbar-stash-view").click();
  await expect(page.getByTestId("ag-pick-view-stash")).toBeVisible();
  await expect(page.getByTestId("ag-pick-view-stash-0")).toBeVisible();
  await page.getByTestId("ag-pick-view-stash-cancel").click();
  await expect(page.getByTestId("ag-pick-view-stash")).toHaveCount(0);

  // 5. Open menu updates reactively when a running fetch finishes, and deduplicates the shared busy reason.
  let markFetchStarted!: () => void;
  let releaseFetch!: () => void;
  let markSecondFetch!: () => void;
  let fetchCount = 0;
  let unrouting = false;
  const fetchStarted = new Promise<void>((resolve) => {
    markFetchStarted = resolve;
  });
  const fetchGate = new Promise<void>((resolve) => {
    releaseFetch = resolve;
  });
  const secondFetch = new Promise<void>((resolve) => {
    markSecondFetch = resolve;
  });
  const fetchUrl = "**/rpc/e2e-ui-parity/git.remote.fetch";
  await page.route(fetchUrl, async (route) => {
    fetchCount += 1;
    if (fetchCount === 1) {
      markFetchStarted();
      await fetchGate;
    } else {
      markSecondFetch();
    }
    if (unrouting) return;
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ ok: true, value: {} }) });
  });
  try {
    await sidebar.getByTestId("ag-toolbar-more").click();
    await expect(menu).toBeVisible();
    await menu.getByTestId("ag-toolbar-fetch").click();
    await fetchStarted;

    await sidebar.getByTestId("ag-toolbar-more").click();
    await expect(menu).toBeVisible();
    await expect(menu.getByTestId("ag-menu-notice")).toHaveCount(1);
    await expect(menu.getByText(/wait for the running operation/i)).toHaveCount(1);
    for (const id of ["ag-toolbar-pull", "ag-toolbar-push", "ag-toolbar-fetch"]) {
      await expect(menu.getByTestId(id)).toHaveCSS("opacity", "0.5");
    }
    // Pressing a disabled item keeps the menu open and does not trigger a second fetch.
    await menu.getByTestId("ag-toolbar-fetch").click();
    await expect(menu).toBeVisible();
    expect(fetchCount).toBe(1);
    await page.screenshot({ path: join(SCREENSHOTS, "flow-toolbar-busy-menu.png") });

    releaseFetch();
    await expect(menu).toBeVisible();
    await expect(menu.getByTestId("ag-menu-notice")).toHaveCount(0);
    for (const id of ["ag-toolbar-pull", "ag-toolbar-push", "ag-toolbar-fetch"]) {
      await expect(menu.getByTestId(id)).toHaveCSS("opacity", "1");
    }
    // Clicking Fetch on the exact same still-open menu now succeeds and triggers a new fetch.
    await menu.getByTestId("ag-toolbar-fetch").click();
    await secondFetch;
    await expect(menu).toHaveCount(0);
    expect(fetchCount).toBe(2);
  } finally {
    unrouting = true;
    releaseFetch();
    await page.unroute(fetchUrl);
  }

  // 6. Single-repo narrow Branches tab omits the redundant Repositories section.
  await page.goto(`/?${new URLSearchParams({ cwd: fixture.conflict, lang: "en", theme: "dark", location: "explorer", width: "320", host: "e2e-single-repo" }).toString()}`);
  await sidebar.getByTestId("ag-narrow-tabs-branches").click();
  await expect(sidebar.getByTestId("ag-nav-section-branches")).toBeVisible();
  await expect(sidebar.getByTestId("ag-nav-section-repositories")).toHaveCount(0);
  await page.screenshot({ path: join(SCREENSHOTS, "flow-narrow-branches.png") });

  expect(problems).toEqual([]);
});

test("the host going offline shows a banner and coming back clears it", async ({ page }) => {
  const problems = watchProblems(page);
  await open(page);
  await page.getByTestId("preview-offline").click();
  await expect(page.getByTestId("ag-offline-banner")).toBeVisible();
  await page.getByTestId("preview-offline").click();
  await expect(page.getByTestId("ag-offline-banner")).toHaveCount(0);
  expect(problems).toEqual([]);
});
