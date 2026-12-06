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

  await sidebar.getByTestId("ag-toolbar-more").click();
  const menu = sidebar.getByTestId("ag-menu");
  await expect(menu).toBeVisible();
  const topIds = await menu.locator('[role="menuitem"]').evaluateAll((nodes) => nodes.slice(0, 4).map((node) => node.getAttribute("data-testid")));
  expect(topIds).toEqual(["ag-toolbar-pull", "ag-toolbar-push", "ag-toolbar-checkout", "ag-toolbar-fetch"]);
  for (const id of ["ag-toolbar-menu-commit", "ag-toolbar-menu-changes", "ag-toolbar-menu-sync", "ag-toolbar-menu-branch", "ag-toolbar-menu-remote", "ag-toolbar-menu-stash", "ag-toolbar-menu-tags", "ag-toolbar-menu-worktrees"]) {
    await expect(menu.getByTestId(id)).toBeVisible();
  }
  await menu.getByTestId("ag-toolbar-menu-sync").click();
  await expect(menu.getByTestId("ag-menu-back")).toBeVisible();
  await expect(menu.getByTestId("ag-toolbar-fetch-all")).toBeVisible();
  await expect(menu.getByTestId("ag-toolbar-force-push")).toBeVisible();
  await menu.getByTestId("ag-menu-back").click();
  await expect(menu.getByTestId("ag-toolbar-pull")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(menu).toHaveCount(0);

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
  await page.mouse.move(0, 0);
  await page.screenshot({ path: join(SCREENSHOTS, "flow-conflict.png") });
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

test("the host going offline shows a banner and coming back clears it", async ({ page }) => {
  const problems = watchProblems(page);
  await open(page);
  await page.getByTestId("preview-offline").click();
  await expect(page.getByTestId("ag-offline-banner")).toBeVisible();
  await page.getByTestId("preview-offline").click();
  await expect(page.getByTestId("ag-offline-banner")).toHaveCount(0);
  expect(problems).toEqual([]);
});
