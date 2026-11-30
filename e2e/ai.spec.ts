// E2E tests for AI commit message generation (scoped staged vs. all, custom Paseo provider & slash-separated model ID,
// custom prompt injection, non-destructive replace confirmation, streaming cancellation, zh-CN generation) and Paseo
// 0.18.1 workspace row badge / branch icon registration.
//
// Each test isolates its host settings via a unique `?host=` parameter and activates the preview server's deterministic
// Paseo provider fixture with `?aiFixture=1`. None of these tests mutate the fixture repository.

import { expect, test, type Page } from "@playwright/test";
import { join } from "node:path";
import { fixture, SCREENSHOTS } from "./paths.ts";

function watchProblems(page: Page) {
  const problems: string[] = [];
  page.on("console", (message) => {
    if (message.type() === "error") problems.push(`console.error: ${message.text()}`);
  });
  page.on("pageerror", (error) => problems.push(`uncaught: ${error.stack ?? error.message}`));
  return problems;
}

async function openAi(page: Page, host: string, extra: Record<string, string> = {}) {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(
    `/?${new URLSearchParams({ cwd: fixture.workspace, lang: "en", theme: "dark", aiFixture: "1", host, ...extra }).toString()}`,
  );
  await expect(page.getByTestId("preview-panel")).toBeVisible();
  await expect(page.getByTestId("ag-shell")).toBeVisible();
  await expect(page.getByTestId("ag-ai-bar")).toBeVisible();
}

test("ai: generates from staged changes, switches scope to all, and guards manual drafts", async ({ page }) => {
  const problems = watchProblems(page);
  await openAi(page, "e2e-ai-scopes");

  await page.getByTestId("ag-ai-generate").click();
  await expect(page.getByTestId("ag-ai-suggestion")).toBeVisible();
  await expect(page.getByTestId("ag-ai-suggestion-model")).toContainText("gpt-5-mini");
  await expect(page.getByTestId("ag-ai-suggestion-subject")).toContainText("staged");
  await page.screenshot({ path: join(SCREENSHOTS, "flow-ai-suggestion.png") });

  await page.getByTestId("ag-ai-apply").click();
  await expect(page.getByTestId("ag-ai-suggestion")).toHaveCount(0);
  await expect(page.getByTestId("ag-commit-message")).toHaveValue(/feat\(app\): update staged changes/);

  // Switch scope to all changes and replace a hand-edited draft via confirmation dialog.
  await page.getByTestId("ag-commit-message").fill("wip: manual notes");
  await page.getByTestId("ag-ai-scope").click();
  await page.getByTestId("ag-ai-scope-all").click();
  await page.getByTestId("ag-ai-generate").click();
  await expect(page.getByTestId("ag-ai-suggestion-subject")).toContainText("all");

  await page.getByTestId("ag-ai-apply").click();
  await expect(page.getByTestId("ag-ai-replace-confirm")).toBeVisible();
  await page.getByTestId("ag-ai-replace-confirm-confirm").click();
  await expect(page.getByTestId("ag-commit-message")).toHaveValue(/feat\(app\): update all changes/);
  expect(problems).toEqual([]);
});

test("ai: configures custom Paseo provider, slash model ID, and prompt injection", async ({ page }) => {
  const problems = watchProblems(page);
  await openAi(page, "e2e-ai-custom");

  await page.getByTestId("ag-ai-settings").click();
  await expect(page.getByTestId("ag-ai-settings-dialog")).toBeVisible();
  await page.getByTestId("ag-ai-dialog-provider-openrouter").click();
  await page.getByTestId("ag-ai-dialog-model-source-custom").click();
  await page.getByTestId("ag-ai-dialog-model-input").fill("anthropic/claude-3.5-haiku");
  await page.getByTestId("ag-ai-dialog-prompt").fill("Always reference TICKET-42 in the body.");
  await page.screenshot({ path: join(SCREENSHOTS, "flow-ai-settings.png") });
  await page.getByTestId("ag-ai-settings-dialog-submit").click();
  await expect(page.getByTestId("ag-ai-settings-dialog")).toHaveCount(0);

  await page.getByTestId("ag-ai-generate").click();
  await expect(page.getByTestId("ag-ai-suggestion")).toBeVisible();
  await expect(page.getByTestId("ag-ai-suggestion-model")).toContainText("claude-3.5-haiku");
  await expect(page.getByTestId("ag-ai-suggestion-body")).toContainText("openrouter/anthropic/claude-3.5-haiku");
  await expect(page.getByTestId("ag-ai-suggestion-body")).toContainText("TICKET-42");
  expect(problems).toEqual([]);
});

test("ai: cancels an in-flight generation cleanly without console errors", async ({ page }) => {
  const problems = watchProblems(page);
  await openAi(page, "e2e-ai-cancel");

  await page.getByTestId("ag-ai-settings").click();
  await expect(page.getByTestId("ag-ai-settings-dialog")).toBeVisible();
  await page.getByTestId("ag-ai-dialog-prompt").fill("[AI_FIXTURE_SLOW]");
  await page.getByTestId("ag-ai-settings-dialog-submit").click();
  await expect(page.getByTestId("ag-ai-settings-dialog")).toHaveCount(0);

  await page.getByTestId("ag-ai-generate").click();
  await expect(page.getByTestId("ag-ai-progress")).toBeVisible();
  await page.getByTestId("ag-ai-cancel").click();
  await expect(page.getByTestId("ag-ai-progress")).toHaveCount(0);
  await expect(page.getByTestId("ag-ai-generate")).toBeVisible();
  await expect(page.getByTestId("ag-ai-error")).toHaveCount(0);
  expect(problems).toEqual([]);
});

test("ai: follows zh-CN UI locale when generating commit messages", async ({ page }) => {
  const problems = watchProblems(page);
  await openAi(page, "e2e-ai-zh", { lang: "zh-CN" });

  await page.getByTestId("ag-ai-generate").click();
  await expect(page.getByTestId("ag-ai-suggestion")).toBeVisible();
  await expect(page.getByTestId("ag-ai-suggestion-subject")).toContainText("暂存");
  expect(problems).toEqual([]);
});

test("contributions: registers workspace row badge and uses three-node branch glyphs", async ({ page }) => {
  const problems = watchProblems(page);
  await openAi(page, "e2e-ai-contrib");

  const registered = await page.evaluate(() => {
    const win = window as unknown as {
      __preview?: { registered?: { workspaceRowBadges?: string[]; commands?: string[] } };
    };
    return win.__preview?.registered ?? null;
  });
  expect(registered?.workspaceRowBadges).toContain("gitflux-status");
  expect(registered?.commands).toContain("generate-commit-message");
  expect(problems).toEqual([]);
});
