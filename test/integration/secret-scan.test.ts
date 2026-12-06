// Integration test for local daemon secret scanning (`git.ai.scan-secrets`) against a real Git repository
// without any Paseo AI provider configured, plus `registerLifecycleHooks` coverage for ephemeral AI tasks.

import assert from "node:assert/strict";
import { after, test } from "node:test";
import { aiScanSecretsRpc } from "../../shared/rpc/ai.ts";
import { registerLifecycleHooks } from "../../server/ai.ts";
import type { Registrar } from "../../server/core/handler.ts";
import { startPlugin } from "../helpers/plugin.ts";
import { repository } from "../helpers/repo.ts";

const plugin = startPlugin();
after(() => plugin.stop());

const ghToken = "gh" + "p_" + "9z8y7x6w5v4u3t2s1r0qPoNmLkJiHgFeDcBa";
const oldToken = "gh" + "p_" + "0a1b2c3d4e5f6g7h8i9jKlMnOpQrStUvWxYz";
const envSecret = "sk_" + "live_" + "abcdef1234567890ABCDEF12";

test("git.ai.scan-secrets runs locally without AI, ignores deleted tokens, and never returns raw secrets", async (t) => {
  const repo = repository(t);
  repo.write("src/legacy.ts", `export const old = "${oldToken}";\n`);
  repo.write("src/clean.ts", "export const ok = true;\n");
  repo.git("add", "--all");
  repo.git("commit", "--quiet", "--message=init");

  // Stage a deletion of oldToken (should NOT trigger) and an addition of ghToken (MUST trigger, redacted).
  repo.write("src/legacy.ts", "export const old = process.env.OLD_TOKEN;\n");
  repo.write("src/leak.ts", `const ok = 1;\nconst token = "${ghToken}";\n`);
  repo.git("add", "src/legacy.ts", "src/leak.ts");

  // Unstaged clean change + untracked sensitive .env file.
  repo.write("src/clean.ts", "export const ok = false;\n");
  repo.write(".env", `STRIPE_KEY=${envSecret}\n`);

  const staged = await plugin.call(aiScanSecretsRpc, { cwd: repo.cwd, scope: "auto", includeUntracked: true });
  assert.equal(staged.resolvedScope, "staged");
  assert.equal(staged.findings.length, 1);
  assert.equal(staged.findings[0]!.path, "src/leak.ts");
  assert.equal(staged.findings[0]!.source, "staged");
  assert.equal(staged.findings[0]!.line, 2);
  assert.equal(staged.findings[0]!.kind, "github-token");
  assert.equal(staged.findings[0]!.severity, "high");
  assert.ok(!JSON.stringify(staged).includes(ghToken));
  assert.ok(!JSON.stringify(staged).includes(oldToken));

  const all = await plugin.call(aiScanSecretsRpc, { cwd: repo.cwd, scope: "all", includeUntracked: true });
  assert.equal(all.resolvedScope, "all");
  assert.deepEqual(
    all.findings.map((f) => [f.source, f.path, f.kind]),
    [
      ["staged", "src/leak.ts", "github-token"],
      ["changes", ".env", "sensitive-file"],
    ],
  );
  assert.ok(!JSON.stringify(all).includes(ghToken));
  assert.ok(!JSON.stringify(all).includes(envSecret));

  const withoutUntracked = await plugin.call(aiScanSecretsRpc, { cwd: repo.cwd, scope: "unstaged", includeUntracked: false });
  assert.equal(withoutUntracked.resolvedScope, "unstaged");
  assert.deepEqual(withoutUntracked.findings, []);
});

test("registerLifecycleHooks clears appendSystemPrompt for every ephemeral GitFlux AI task", async () => {
  type HookFn = (ctx: { request: { labels?: Record<string, string>; appendSystemPrompt?: string[] } }) => Promise<unknown>;
  const hookBox: { fn: HookFn | null } = { fn: null };
  const fakeRegistrar = {
    addHook(name: string, fn: HookFn) {
      assert.equal(name, "agent.open.before");
      hookBox.fn = fn;
      return () => {};
    },
  } as unknown as Registrar;

  registerLifecycleHooks(fakeRegistrar);
  assert.ok(hookBox.fn !== null);
  const runHook = hookBox.fn;

  for (const task of ["commit-message", "diff-review", "explain", "draft-notes"]) {
    const out = (await runHook({
      request: { labels: { plugin: "gitflux", task }, appendSystemPrompt: ["injected"] },
    })) as { appendSystemPrompt?: string[] } | undefined;
    assert.deepEqual(out?.appendSystemPrompt, [], `expected prompt isolation for task=${task}`);
  }

  const unrelated = await runHook({
    request: { labels: { plugin: "other", task: "commit-message" }, appendSystemPrompt: ["keep"] },
  });
  assert.equal(unrelated, undefined);

  const unknownTask = await runHook({
    request: { labels: { plugin: "gitflux", task: "interactive-chat" }, appendSystemPrompt: ["keep"] },
  });
  assert.equal(unknownTask, undefined);
});
