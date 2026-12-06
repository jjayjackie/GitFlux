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

test.afterEach(async ({ page }) => {
  await page.unrouteAll({ behavior: "ignoreErrors" });
});

test("ai: generates from staged changes, switches scope to all, and guards manual drafts", async ({ page }) => {
  const problems = watchProblems(page);
  await openAi(page, "e2e-ai-scopes");

  await page.getByTestId("ag-ai-generate").click();
  await expect(page.getByTestId("ag-ai-suggestion")).toBeVisible();
  await expect(page.getByTestId("ag-ai-suggestion-model")).toContainText("claude-3.5-haiku");
  await expect(page.getByTestId("ag-ai-suggestion-subject")).toContainText("staged");
  await page.mouse.move(0, 0);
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

test("ai: Alt+G from narrow Graph tab switches to Changes and triggers generation", async ({ page }) => {
  const problems = watchProblems(page);
  await page.setViewportSize({ width: 480, height: 844 });
  await page.goto(
    `/?${new URLSearchParams({ cwd: fixture.workspace, lang: "en", theme: "dark", aiFixture: "1", host: "e2e-ai-narrow-cmd" }).toString()}`,
  );
  await expect(page.getByTestId("ag-shell")).toBeVisible();
  await expect(page.getByTestId("ag-narrow-tabs")).toBeVisible();

  await page.getByTestId("ag-narrow-tabs-graph").click();
  await expect(page.getByTestId("ag-narrow-graph")).toBeVisible();
  await expect(page.getByTestId("ag-ai-bar")).toHaveCount(0);

  await page.keyboard.press("Alt+g");
  await expect(page.getByTestId("ag-narrow-changes")).toBeVisible();
  await expect(page.getByTestId("ag-ai-bar")).toBeVisible();
  await expect(page.getByTestId("ag-ai-suggestion")).toBeVisible();
  expect(problems).toEqual([]);
});

test("ai: checks content fingerprint before applying and confirms when diff changed", async ({ page }) => {
  const problems = watchProblems(page);
  await openAi(page, "e2e-ai-stale");

  await page.getByTestId("ag-ai-generate").click();
  await expect(page.getByTestId("ag-ai-suggestion")).toBeVisible();
  await expect(page.getByTestId("ag-ai-suggestion-stale")).toHaveCount(0);

  // Simulate an external in-place edit to the same file changing the server content fingerprint.
  await page.route("**/rpc/e2e-ai-stale/git.ai.commit-context", async (route) => {
    const response = await route.fetch();
    const body = (await response.json()) as { ok: boolean; value?: Record<string, unknown> };
    if (body.ok && body.value) {
      body.value.fingerprint = "mutated-fingerprint-after-generation";
    }
    await route.fulfill({ response, body: JSON.stringify(body) });
  });

  await page.getByTestId("ag-ai-apply").click();
  await expect(page.getByTestId("ag-ai-suggestion-stale")).toBeVisible();
  await expect(page.getByTestId("ag-ai-stale-confirm")).toBeVisible();
  await page.getByTestId("ag-ai-stale-confirm-confirm").click();
  await expect(page.getByTestId("ag-commit-message")).toHaveValue(/feat\(app\): update staged changes/);
  expect(problems).toEqual([]);
});

test("ai: preserves text typed during apply validation by prompting before replacing", async ({ page }) => {
  const problems = watchProblems(page);
  await openAi(page, "e2e-ai-concurrent-type");

  const warm = page.waitForResponse((res) => res.url().includes("/rpc/e2e-ai-concurrent-type/git.ai.commit-context"));
  await page.getByTestId("ag-ai-generate").click();
  await expect(page.getByTestId("ag-ai-suggestion")).toBeVisible();
  await warm;

  let markInFlight!: () => void;
  const inFlight = new Promise<void>((resolve) => {
    markInFlight = resolve;
  });
  let releaseRefetch!: () => void;
  const gate = new Promise<void>((resolve) => {
    releaseRefetch = resolve;
  });
  let holdOnce = true;
  await page.route("**/rpc/e2e-ai-concurrent-type/git.ai.commit-context", async (route) => {
    if (holdOnce) {
      holdOnce = false;
      markInFlight();
      await gate;
    }
    await route.continue();
  });

  await page.getByTestId("ag-ai-apply").click();
  await inFlight;
  await page.getByTestId("ag-commit-message").fill("typed during validation");
  releaseRefetch();

  await expect(page.getByTestId("ag-ai-replace-confirm")).toBeVisible();
  await page.getByTestId("ag-ai-replace-confirm-cancel").click();
  await expect(page.getByTestId("ag-ai-replace-confirm")).toHaveCount(0);
  await expect(page.getByTestId("ag-commit-message")).toHaveValue("typed during validation");
  await expect(page.getByTestId("ag-ai-suggestion")).toBeVisible();

  await page.getByTestId("ag-ai-apply").click();
  await expect(page.getByTestId("ag-ai-replace-confirm")).toBeVisible();
  await page.getByTestId("ag-ai-replace-confirm-confirm").click();
  await expect(page.getByTestId("ag-commit-message")).toHaveValue(/feat\(app\): update staged changes/);
  expect(problems).toEqual([]);
});

test("ai: confirms before applying when context validation fails despite cached fingerprint", async ({ page }) => {
  const problems = watchProblems(page);
  await openAi(page, "e2e-ai-apply-error");

  const warm = page.waitForResponse((res) => res.url().includes("/rpc/e2e-ai-apply-error/git.ai.commit-context"));
  await page.getByTestId("ag-ai-generate").click();
  await expect(page.getByTestId("ag-ai-suggestion")).toBeVisible();
  await warm;

  await page.route("**/rpc/e2e-ai-apply-error/git.ai.commit-context", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ ok: false, message: "[[gitflux:UNKNOWN]]simulated context check failure[[/gitflux]]" }),
    });
  });

  await page.getByTestId("ag-ai-apply").click();
  await expect(page.getByTestId("ag-ai-stale-confirm")).toBeVisible();
  await expect(page.getByTestId("ag-commit-message")).toHaveValue("");
  await page.getByTestId("ag-ai-stale-confirm-cancel").click();
  await expect(page.getByTestId("ag-ai-stale-confirm")).toHaveCount(0);
  await expect(page.getByTestId("ag-ai-suggestion")).toBeVisible();

  // Also confirm when the daemon returns an empty/incomplete fingerprint (e.g. >32 MiB worktree file).
  await page.unroute("**/rpc/e2e-ai-apply-error/git.ai.commit-context");
  await page.route("**/rpc/e2e-ai-apply-error/git.ai.commit-context", async (route) => {
    const response = await route.fetch();
    const body = (await response.json()) as { ok: boolean; value?: Record<string, unknown> };
    if (body.ok && body.value) {
      body.value.fingerprint = "";
    }
    await route.fulfill({ response, body: JSON.stringify(body) });
  });

  await page.getByTestId("ag-ai-apply").click();
  await expect(page.getByTestId("ag-ai-stale-confirm")).toBeVisible();
  await page.getByTestId("ag-ai-stale-confirm-confirm").click();
  await expect(page.getByTestId("ag-commit-message")).toHaveValue(/feat\(app\): update staged changes/);
  expect(problems).toEqual([]);
});

test("ai: issues a fresh post-click fingerprint RPC even while initial context fetch is pending", async ({ page }) => {
  const problems = watchProblems(page);
  let markFirstPending!: () => void;
  const firstPending = new Promise<void>((resolve) => {
    markFirstPending = resolve;
  });
  let releaseFirst!: () => void;
  const firstGate = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });

  let contextCalls = 0;
  await page.route("**/rpc/e2e-ai-pending-apply/git.ai.commit-context", async (route) => {
    contextCalls += 1;
    const callNo = contextCalls;
    if (callNo === 1) {
      // Hold the initial post-generation liveContext request pending while the user clicks Apply.
      markFirstPending();
      await firstGate;
      await route.continue();
      return;
    }
    // The distinct post-click Apply RPC observes the updated fingerprint immediately.
    const response = await route.fetch();
    const body = (await response.json()) as { ok: boolean; value?: Record<string, unknown> };
    if (body.ok && body.value) {
      body.value.fingerprint = "post-click-mutated-fingerprint";
    }
    await route.fulfill({ response, body: JSON.stringify(body) });
  });

  await openAi(page, "e2e-ai-pending-apply");
  await page.getByTestId("ag-ai-generate").click();
  await expect(page.getByTestId("ag-ai-suggestion")).toBeVisible();
  await firstPending;

  // Click Apply while the first commit-context request is STILL pending.
  await page.getByTestId("ag-ai-apply").click();
  await expect(page.getByTestId("ag-ai-suggestion-stale")).toBeVisible();
  await expect(page.getByTestId("ag-ai-stale-confirm")).toBeVisible();
  expect(contextCalls).toBeGreaterThanOrEqual(2);

  releaseFirst();
  await page.getByTestId("ag-ai-stale-confirm-confirm").click();
  await expect(page.getByTestId("ag-commit-message")).toHaveValue(/feat\(app\): update staged changes/);
  expect(problems).toEqual([]);
});

test("ai: probes authoritative auto scope when status is truncated with no staged prefix entries", async ({ page }) => {
  const problems = watchProblems(page);
  const contextPayloads: Array<{ scope?: string; scopeOnly?: boolean }> = [];
  const generatePayloads: Array<{ scope?: string; expectedResolvedScope?: string }> = [];

  page.on("request", (req) => {
    if (req.url().includes("/rpc/e2e-ai-truncated-auto/git.ai.commit-context")) {
      const payload = req.postDataJSON() as { scope?: string; scopeOnly?: boolean } | null;
      if (payload) contextPayloads.push({ scope: payload.scope, scopeOnly: payload.scopeOnly });
    } else if (req.url().includes("/sub/e2e-ai-truncated-auto/git.ai.generate-commit")) {
      const payload = req.postDataJSON() as { scope?: string; expectedResolvedScope?: string } | null;
      if (payload) generatePayloads.push({ scope: payload.scope, expectedResolvedScope: payload.expectedResolvedScope });
    }
  });

  await page.route("**/rpc/e2e-ai-truncated-auto/git.repo.status", async (route) => {
    const response = await route.fetch();
    const body = (await response.json()) as { ok: boolean; value?: Record<string, unknown> };
    if (body.ok && body.value) {
      body.value.cutAt = 10_000;
      body.value.staged = [];
      if (!Array.isArray(body.value.changes) || body.value.changes.length === 0) {
        body.value.changes = [{ path: "README.md", status: "M" }];
      }
    }
    await route.fulfill({ response, body: JSON.stringify(body) });
  });

  await openAi(page, "e2e-ai-truncated-auto");
  await expect(page.getByTestId("ag-ai-scope")).toContainText(/Staged · [1-9]/);
  expect(contextPayloads.some((item) => item.scope === "auto" && item.scopeOnly === true)).toBe(true);

  await page.getByTestId("ag-ai-generate").click();
  await expect(page.getByTestId("ag-ai-suggestion")).toBeVisible();
  await expect(page.getByTestId("ag-ai-suggestion-subject")).toContainText("staged");
  expect(generatePayloads).toEqual([{ scope: "auto", expectedResolvedScope: "staged" }]);
  expect(problems).toEqual([]);
});

test("ai: rejects warm truncated All probe when index has staged changes and falls back to Auto on probe failure", async ({ page }) => {
  const problems = watchProblems(page);
  const generatePayloads: Array<{ scope?: string; expectedResolvedScope?: string }> = [];

  page.on("request", (req) => {
    if (req.url().includes("/sub/e2e-ai-truncated-drift/git.ai.generate-commit")) {
      const payload = req.postDataJSON() as { scope?: string; expectedResolvedScope?: string } | null;
      if (payload) generatePayloads.push({ scope: payload.scope, expectedResolvedScope: payload.expectedResolvedScope });
    }
  });

  await page.route("**/rpc/e2e-ai-truncated-drift/git.repo.status", async (route) => {
    const response = await route.fetch();
    const body = (await response.json()) as { ok: boolean; value?: Record<string, unknown> };
    if (body.ok && body.value) {
      body.value.cutAt = 10_000;
      body.value.staged = [];
      if (!Array.isArray(body.value.changes) || body.value.changes.length === 0) {
        body.value.changes = [{ path: "README.md", status: "M" }];
      }
    }
    await route.fulfill({ response, body: JSON.stringify(body) });
  });

  // First commit-context returns a warm "all" answer (simulating state before an external git add beyond cutAt);
  // subsequent commit-context refetches fail (simulating a failed refetch with warm cached "all" data).
  let contextCalls = 0;
  await page.route("**/rpc/e2e-ai-truncated-drift/git.ai.commit-context", async (route) => {
    contextCalls += 1;
    if (contextCalls === 1) {
      const response = await route.fetch();
      const body = (await response.json()) as { ok: boolean; value?: Record<string, unknown> };
      if (body.ok && body.value) {
        body.value.resolvedScope = "all";
        body.value.stagedCount = 0;
        body.value.totalFiles = 2;
      }
      await route.fulfill({ response, body: JSON.stringify(body) });
      return;
    }
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ ok: false, message: "[[gitflux:UNKNOWN]]probe refetch failed[[/gitflux]]" }),
    });
  });

  await openAi(page, "e2e-ai-truncated-drift");
  await expect(page.getByTestId("ag-ai-scope")).toContainText("All · 2");

  // 1. Clicking Generate sends { scope: "auto", expectedResolvedScope: "all" }; daemon sees real staged file -> STALE_STATE!
  //    On STALE_STATE, UI invalidates repo -> commit-context refetches and fails -> pill falls back to "Auto" (not stale "All").
  await page.getByTestId("ag-ai-generate").click();
  await expect(page.getByTestId("ag-ai-error")).toBeVisible();
  await expect(page.getByTestId("ag-ai-suggestion")).toHaveCount(0);
  await expect(page.getByTestId("ag-ai-scope")).toHaveText("Auto");
  expect(generatePayloads[0]).toEqual({ scope: "auto", expectedResolvedScope: "all" });

  // 2. Clicking Generate again after failed probe refetch omits expectedResolvedScope and sends "auto" -> daemon resolves "staged".
  await page.getByTestId("ag-ai-generate").click();
  await expect(page.getByTestId("ag-ai-suggestion")).toBeVisible();
  await expect(page.getByTestId("ag-ai-suggestion-subject")).toContainText("staged");
  expect(generatePayloads[1]).toEqual({ scope: "auto", expectedResolvedScope: undefined });
  expect(problems).toEqual([]);
});

test("ai: invalidates pending Apply when switching repositories and returning before typing", async ({ page }) => {
  const problems = watchProblems(page);
  await openAi(page, "e2e-ai-nav-apply");

  const warm = page.waitForResponse((res) => res.url().includes("/rpc/e2e-ai-nav-apply/git.ai.commit-context"));
  await page.getByTestId("ag-ai-generate").click();
  await expect(page.getByTestId("ag-ai-suggestion")).toBeVisible();
  await warm;

  let markInFlight!: () => void;
  const inFlight = new Promise<void>((resolve) => {
    markInFlight = resolve;
  });
  let releaseRefetch!: () => void;
  const gate = new Promise<void>((resolve) => {
    releaseRefetch = resolve;
  });
  let holdOnce = true;
  await page.route("**/rpc/e2e-ai-nav-apply/git.ai.commit-context", async (route) => {
    if (holdOnce) {
      holdOnce = false;
      markInFlight();
      await gate;
    }
    await route.continue();
  });

  await page.getByTestId("ag-ai-apply").click();
  await inFlight;

  // Navigate away to the nested `tools` repo (unmounts workspace's keyed ChangesView) and return to `workspace`.
  await page.getByTestId("ag-repository-tools").click();
  await expect(page.getByTestId("ag-toolbar-repository")).toHaveText("tools");
  await page.getByTestId("ag-repository-workspace").click();
  await expect(page.getByTestId("ag-toolbar-repository")).toHaveText("workspace");

  await page.getByTestId("ag-commit-message").fill("typed after returning");
  releaseRefetch();

  // Wait briefly for the released old refetch to settle; the unmounted Apply must not overwrite the new draft or prompt.
  await page.waitForTimeout(150);
  await expect(page.getByTestId("ag-commit-message")).toHaveValue("typed after returning");
  await expect(page.getByTestId("ag-ai-replace-confirm")).toHaveCount(0);
  await expect(page.getByTestId("ag-ai-stale-confirm")).toHaveCount(0);
  expect(problems).toEqual([]);
});

test("ai: enables all Paseo providers in settings dialog and generates commits with Codex, Antigravity, and incompatible-config fallback", async ({
  page,
}) => {
  const problems = watchProblems(page);
  await openAi(page, "e2e-ai-eligibility");

  await page.getByTestId("ag-ai-settings").click();
  await expect(page.getByTestId("ag-ai-settings-dialog")).toBeVisible();
  for (const id of ["claude", "openrouter", "codex", "codex-limited", "antigravity", "copilot", "muse", "omp", "opencode", "pi"]) {
    await expect(page.getByTestId(`ag-ai-dialog-provider-${id}`)).not.toHaveAttribute("aria-disabled", "true");
  }
  await expect(page.getByTestId("ag-ai-dialog-eligibility-note")).toHaveCount(0);

  // Select Codex Limited (derived from codex) and generate a commit message.
  await page.getByTestId("ag-ai-dialog-provider-codex-limited").click();
  await page.getByTestId("ag-ai-settings-dialog-submit").click();
  await expect(page.getByTestId("ag-ai-settings-dialog")).toHaveCount(0);

  await page.getByTestId("ag-ai-generate").click();
  await expect(page.getByTestId("ag-ai-suggestion")).toBeVisible();
  await expect(page.getByTestId("ag-ai-suggestion-body")).toContainText("codex-limited/gpt-6.2-astra");

  // Switch to Antigravity and generate a commit message.
  await page.getByTestId("ag-ai-settings").click();
  await expect(page.getByTestId("ag-ai-settings-dialog")).toBeVisible();
  await page.getByTestId("ag-ai-dialog-provider-antigravity").click();
  await page.getByTestId("ag-ai-settings-dialog-submit").click();
  await expect(page.getByTestId("ag-ai-settings-dialog")).toHaveCount(0);

  await page.getByTestId("ag-ai-generate").click();
  await expect(page.getByTestId("ag-ai-suggestion")).toBeVisible();
  await expect(page.getByTestId("ag-ai-suggestion-body")).toContainText("antigravity/gemini-2.5-pro");

  // If the daemon flags one provider with an incompatible host override, the dialog still warns and blocks saving it.
  await page.route("**/rpc/e2e-ai-eligibility/git.ai.catalog", async (route) => {
    const response = await route.fetch();
    const body = (await response.json()) as {
      ok: boolean;
      value?: { providers?: Array<Record<string, unknown>> };
    };
    if (body.ok && Array.isArray(body.value?.providers)) {
      for (const provider of body.value.providers) {
        if (provider.id === "claude") {
          provider.commitEligible = false;
          provider.ineligibleCode = "unsupported_host_override";
          provider.ineligibleReason = "Simulated incompatible host option";
        }
      }
    }
    await route.fulfill({ response, body: JSON.stringify(body) });
  });

  await page.reload();
  await expect(page.getByTestId("ag-ai-bar")).toBeVisible();
  await page.getByTestId("ag-ai-settings").click();
  await expect(page.getByTestId("ag-ai-settings-dialog")).toBeVisible();
  await expect(page.getByTestId("ag-ai-dialog-provider-claude")).toHaveAttribute("aria-disabled", "true");
  await expect(page.getByTestId("ag-ai-dialog-eligibility-note")).toBeVisible();
  await page.getByTestId("ag-ai-dialog-provider-input").fill("claude ");
  await expect(page.getByTestId("ag-ai-dialog-provider-ineligible")).toBeVisible();
  await page.getByTestId("ag-ai-settings-dialog-submit").click();
  await expect(page.getByTestId("ag-ai-settings-dialog")).toBeVisible();

  await page.getByTestId("ag-ai-dialog-provider-codex").click();
  await expect(page.getByTestId("ag-ai-dialog-provider-ineligible")).toHaveCount(0);
  await page.getByTestId("ag-ai-settings-dialog-submit").click();
  await expect(page.getByTestId("ag-ai-settings-dialog")).toHaveCount(0);
  expect(problems).toEqual([]);
});

test("ai: does not send background commit-context probes when AI is disabled", async ({ page }) => {
  const problems = watchProblems(page);
  let contextRequests = 0;

  page.on("request", (req) => {
    if (req.url().includes("/rpc/e2e-ai-disabled/git.ai.commit-context")) {
      contextRequests += 1;
    }
  });

  // Force AI disabled in host settings and simulate a truncated status with no staged prefix entries.
  await page.route("**/rpc/e2e-ai-disabled/settings.ai.read", async (route) => {
    const response = await route.fetch();
    const body = (await response.json()) as { ok: boolean; value?: { status?: string; values?: Record<string, unknown> } };
    if (body.ok && body.value?.values) {
      body.value.values.enabled = false;
    }
    await route.fulfill({ response, body: JSON.stringify(body) });
  });
  await page.route("**/rpc/e2e-ai-disabled/git.repo.status", async (route) => {
    const response = await route.fetch();
    const body = (await response.json()) as { ok: boolean; value?: Record<string, unknown> };
    if (body.ok && body.value) {
      body.value.cutAt = 10_000;
      body.value.staged = [];
    }
    await route.fulfill({ response, body: JSON.stringify(body) });
  });

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(
    `/?${new URLSearchParams({ cwd: fixture.workspace, lang: "en", theme: "dark", aiFixture: "1", host: "e2e-ai-disabled" }).toString()}`,
  );
  await expect(page.getByTestId("ag-shell")).toBeVisible();
  await expect(page.getByTestId("ag-commit-message")).toBeVisible();
  await expect(page.getByTestId("ag-ai-bar")).toHaveCount(0);
  await page.waitForTimeout(250);
  expect(contextRequests).toBe(0);
  expect(problems).toEqual([]);
});

test("contributions and icon geometry: workspace badge, unified branch codicons, and unclipped ref pills", async ({ page }) => {
  const problems = watchProblems(page);
  await openAi(page, "e2e-ai-contrib");

  const registered = await page.evaluate(() => {
    const win = window as unknown as {
      __preview?: { registered?: { panels?: string[]; workspaceRowBadges?: string[]; commands?: string[] } };
    };
    return win.__preview?.registered ?? null;
  });
  expect(registered?.panels).toContain("gitflux");
  expect(registered?.panels).toContain("gitflux-diff");
  expect(registered?.workspaceRowBadges).toContain("gitflux-status");
  expect(registered?.commands).toContain("generate-commit-message");

  const assertGeometry = async () => {
    const report = await page.evaluate(() => {
      const lucideBranchCount = document.querySelectorAll("svg.lucide-git-branch").length;
      const checkContained = (container: Element, minSize: number) => {
        const svg = container.querySelector("svg");
        if (!svg) return { ok: false, reason: "missing svg" };
        const vb = svg.getAttribute("viewBox");
        const c = container.getBoundingClientRect();
        const s = svg.getBoundingClientRect();
        const contained = s.left >= c.left - 1 && s.top >= c.top - 1 && s.right <= c.right + 1 && s.bottom <= c.bottom + 1;
        return {
          ok: vb === "0 0 16 16" && s.width >= minSize && s.height >= minSize && contained,
          vb,
          width: s.width,
          height: s.height,
          contained,
        };
      };
      const branchBtn = document.querySelector('[data-testid="ag-toolbar-branch-button"]');
      const branchCheck = branchBtn ? checkContained(branchBtn, 12) : { ok: false, reason: "missing branch button" };
      const pills = [...document.querySelectorAll('[data-testid="ag-graph-list"] [data-testid$="-refs"] [role="button"]')];
      const pillChecks = pills.map((pill) => checkContained(pill, 9));
      return { lucideBranchCount, branchCheck, pillCount: pills.length, pillChecks };
    });
    expect(report.lucideBranchCount).toBe(0);
    expect(report.branchCheck.ok).toBe(true);
    expect(report.pillCount).toBeGreaterThan(0);
    for (const pill of report.pillChecks) expect(pill.ok).toBe(true);
  };

  await expect(page.locator('[data-testid="ag-graph-list"] [data-testid$="-refs"] [role="button"]').first()).toBeVisible();
  await assertGeometry();

  // Verify the same icon and ref-pill geometry at narrow width.
  await page.setViewportSize({ width: 480, height: 844 });
  await expect(page.getByTestId("ag-narrow-tabs")).toBeVisible();
  await page.getByTestId("ag-narrow-tabs-graph").click();
  await expect(page.locator('[data-testid="ag-graph-list"] [data-testid$="-refs"] [role="button"]').first()).toBeVisible();
  await assertGeometry();
  expect(problems).toEqual([]);
});

test("context menu: right-clicking another commit seamlessly switches menus without opening native browser menu", async ({ page }) => {
  const problems = watchProblems(page);
  await openAi(page, "e2e-context-menu-switch");

  const rows = page.locator(
    '[data-testid="ag-graph-list"] [role="option"]:not([data-testid="ag-graph-row-incoming"]):not([data-testid="ag-graph-row-outgoing"])',
  );
  await expect(rows.nth(3)).toBeVisible();

  await page.evaluate(() => {
    const win = window as unknown as { __ctxDefaultPrevented?: boolean[] };
    win.__ctxDefaultPrevented = [];
    window.addEventListener(
      "contextmenu",
      (event) => {
        setTimeout(() => {
          win.__ctxDefaultPrevented?.push(event.defaultPrevented);
        }, 0);
      },
      true,
    );
  });

  const box0 = await rows.nth(0).boundingBox();
  const box1 = await rows.nth(1).boundingBox();
  const box3 = await rows.nth(3).boundingBox();
  expect(box0).not.toBeNull();
  expect(box1).not.toBeNull();
  expect(box3).not.toBeNull();

  // 1. Right-click commit row 1 -> opens GitFlux context menu.
  await page.mouse.click(box1!.x + box1!.width * 0.5, box1!.y + box1!.height / 2, { button: "right" });
  const menu = page.getByTestId("ag-menu");
  await expect(menu).toBeVisible();
  const menuBox1 = await menu.boundingBox();
  expect(menuBox1).not.toBeNull();

  // 2. While the first menu is open, right-click an uncovered commit row (row 3 below if menu opened upward, else row 0 above).
  const targetBox = menuBox1!.y + menuBox1!.height <= box3!.y + 2 ? box3! : box0!;
  await page.mouse.click(targetBox.x + targetBox.width * 0.5, targetBox.y + targetBox.height / 2, { button: "right" });
  await expect
    .poll(async () => Math.abs(((await menu.boundingBox())?.y ?? menuBox1!.y) - menuBox1!.y))
    .toBeGreaterThan(20);

  // 3. While the commit menu is still open, right-click a repository row in the left Navigator -> switches menus across panes.
  const repoRow = page.getByTestId("ag-repository-tools");
  const repoBox = await repoRow.boundingBox();
  expect(repoBox).not.toBeNull();
  await page.mouse.click(repoBox!.x + repoBox!.width / 2, repoBox!.y + repoBox!.height / 2, { button: "right" });
  await expect.poll(async () => (await menu.boundingBox())?.x ?? menuBox1!.x).toBeLessThan(menuBox1!.x - 50);
  const menuBoxRepo = await menu.boundingBox();
  expect(menuBoxRepo).not.toBeNull();

  // 4. Right-click directly on the open menu itself -> native menu suppressed, GitFlux menu remains open.
  await page.mouse.click(menuBoxRepo!.x + 20, menuBoxRepo!.y + 20, { button: "right" });
  await expect(menu).toBeVisible();

  // 5. Right-click toolbar (non-context-menu area) -> native menu suppressed and GitFlux menu closes cleanly.
  const toolbar = page.getByTestId("ag-toolbar-repository");
  const toolbarBox = await toolbar.boundingBox();
  expect(toolbarBox).not.toBeNull();
  await page.mouse.click(toolbarBox!.x + toolbarBox!.width / 2, toolbarBox!.y + toolbarBox!.height / 2, { button: "right" });
  await expect(menu).toHaveCount(0);

  // Verify every single contextmenu event had defaultPrevented === true (zero native menus!).
  await expect
    .poll(() => page.evaluate(() => (window as unknown as { __ctxDefaultPrevented?: boolean[] }).__ctxDefaultPrevented ?? []))
    .toEqual([true, true, true, true, true]);
  expect(problems).toEqual([]);
});

test("ai: supports quick-refine chips, candidate stepping, and amend HEAD scope", async ({ page }) => {
  const problems = watchProblems(page);
  await openAi(page, "e2e-ai-refine");

  await page.getByTestId("ag-ai-generate").click();
  await expect(page.getByTestId("ag-ai-suggestion-subject")).toContainText("feat(app): update staged changes");
  await expect(page.getByTestId("ag-ai-candidate-count")).toHaveCount(0);

  // Refine shorter -> concise subject, empty body, candidate history 2/2.
  await page.getByTestId("ag-ai-refine-shorter").click();
  await expect(page.getByTestId("ag-ai-suggestion-subject")).toContainText("short: update staged");
  await expect(page.getByTestId("ag-ai-suggestion-body")).toHaveCount(0);
  await expect(page.getByTestId("ag-ai-candidate-count")).toHaveText("2/2");

  // Step back to candidate 1/2.
  await page.getByTestId("ag-ai-candidate-prev").click();
  await expect(page.getByTestId("ag-ai-candidate-count")).toHaveText("1/2");
  await expect(page.getByTestId("ag-ai-suggestion-subject")).toContainText("feat(app): update staged changes");

  // Toggle output language to Simplified Chinese -> candidate 3/3.
  await page.getByTestId("ag-ai-refine-lang").click();
  await expect(page.getByTestId("ag-ai-candidate-count")).toHaveText("3/3");
  await expect(page.getByTestId("ag-ai-suggestion-subject")).toContainText("暂存");

  // Switch scope to Amend HEAD and generate with amend context.
  await page.getByTestId("ag-ai-scope").click();
  await page.getByTestId("ag-ai-scope-amend").click();
  await expect(page.getByTestId("ag-ai-scope")).toContainText("Amend HEAD");
  await page.getByTestId("ag-ai-generate").click();
  await expect(page.getByTestId("ag-ai-suggestion-subject")).toContainText("amend head commit");
  expect(problems).toEqual([]);
});

test("ai: runs local secret check and on-demand pre-commit AI diff review", async ({ page }) => {
  const problems = watchProblems(page);
  await openAi(page, "e2e-ai-review");

  await page.getByTestId("ag-ai-review-open").click();
  await expect(page.getByTestId("ag-review-dialog")).toBeVisible();
  await expect(page.getByTestId("ag-secret-status")).toHaveText("Clean");
  await expect(page.getByTestId("ag-secret-empty")).toBeVisible();

  await page.getByTestId("ag-review-run").click();
  await expect(page.getByTestId("ag-review-result")).toBeVisible();
  await expect(page.getByTestId("ag-review-risk")).toHaveText("Medium risk");
  await expect(page.getByTestId("ag-review-finding-0")).toContainText("src/app.js:4");
  await page.screenshot({ path: join(SCREENSHOTS, "flow-ai-review.png") });

  await page.getByTestId("ag-review-close").click();
  await expect(page.getByTestId("ag-review-dialog")).toHaveCount(0);

  // Also reachable from the commit split-button dropdown menu.
  await page.getByTestId("ag-commit-menu").click();
  await page.getByTestId("ag-commit-menu-review").click();
  await expect(page.getByTestId("ag-review-dialog")).toBeVisible();
  await page.getByTestId("ag-review-close").click();
  expect(problems).toEqual([]);
});

test("ai: explains a commit, explains a comparison range, and drafts PR & Changelog notes", async ({ page }) => {
  const problems = watchProblems(page);
  await openAi(page, "e2e-ai-explain-draft");

  // 1. Open the top commit in the graph and run AI Explain.
  const commits = page.locator(
    '[data-testid^="ag-graph-row-"]:not([data-testid$="-more"]):not([data-testid*="-refs"]):not([data-testid="ag-graph-row-incoming"]):not([data-testid="ag-graph-row-outgoing"])',
  );
  await expect(commits.first()).toBeVisible();
  await commits.first().click();
  await expect(page.getByTestId("ag-commit-detail")).toBeVisible();
  await page.getByTestId("ag-commit-ai-explain").click();
  await expect(page.getByTestId("ag-explain-dialog")).toBeVisible();
  await expect(page.getByTestId("ag-explain-title")).toContainText("Commit change explanation");
  await expect(page.getByTestId("ag-explain-highlights")).toBeVisible();
  await expect(page.getByTestId("ag-explain-risks")).toBeVisible();
  await page.screenshot({ path: join(SCREENSHOTS, "flow-ai-explain.png") });
  await page.getByTestId("ag-explain-close").click();
  await expect(page.getByTestId("ag-explain-dialog")).toHaveCount(0);

  // 2. Open Compare with Base from toolbar Branch submenu (wide panel opens side flyout).
  await expect(page.getByTestId("ag-toolbar-sync-counts")).toBeVisible();
  await page.getByTestId("ag-toolbar-more").click();
  await page.getByTestId("ag-toolbar-menu-branch").click();
  await expect(page.getByTestId("ag-toolbar-compare-base")).toBeVisible();
  await page.getByTestId("ag-toolbar-compare-base").click();
  await expect(page.getByTestId("ag-compare")).toBeVisible();

  // Range AI Explain.
  await page.getByTestId("ag-compare-ai-explain").click();
  await expect(page.getByTestId("ag-explain-title")).toContainText("Range change overview");
  await page.getByTestId("ag-explain-close").click();
  await expect(page.getByTestId("ag-explain-dialog")).toHaveCount(0);

  // PR Description & Changelog Draft switcher (editable markdown).
  await page.getByTestId("ag-compare-ai-draft").click();
  await expect(page.getByTestId("ag-draft-dialog")).toBeVisible();
  await expect(page.getByTestId("ag-draft-markdown")).toHaveValue(/## Summary/);
  await page.screenshot({ path: join(SCREENSHOTS, "flow-ai-draft.png") });
  await page.getByTestId("ag-draft-kind-changelog").click();
  await expect(page.getByTestId("ag-draft-markdown")).toHaveValue(/### Added/);
  await page.getByTestId("ag-draft-kind-pr").click();
  await expect(page.getByTestId("ag-draft-markdown")).toHaveValue(/## Summary/);
  await page.getByTestId("ag-draft-close").click();
  await expect(page.getByTestId("ag-draft-dialog")).toHaveCount(0);
  expect(problems).toEqual([]);
});
