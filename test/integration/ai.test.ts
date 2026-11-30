// Integration tests for Paseo-backed AI commit message generation against real Git repositories and a deterministic
// fake PaseoApi double. Verifies catalog discovery, staged/all/unstaged/amend diff collection, custom model IDs with
// slashes, prompt injection, sandbox isolation & provider mode restrictions, daemon privacy enforcement & fail-closed
// settings, sensitive directory/rename/content redaction, literal pathspecs & non-ASCII filenames, bounded oversized
// patches, read-only Git invariance, cancellation & pre-abort, permission refusal, Paseo 0.18.1 timeline fallback,
// and requestId replay / input-mismatch guards.

import assert from "node:assert/strict";
import { resolve } from "node:path";
import { test } from "node:test";
import { aiCatalogRpc, aiCommitContextRpc, aiGenerateCommitSub, aiModelsRpc } from "../../shared/rpc/ai.ts";
import { failure, startPlugin } from "../helpers/plugin.ts";
import { repository } from "../helpers/repo.ts";

interface RecordedCreateCall {
  viaWorkspaceId: string | null;
  options: Record<string, unknown>;
}

function createFakePaseo(options: {
  delayMs?: number;
  responseText?: string;
  timelineFallbackText?: string;
  waitStatus?: "idle" | "error" | "permission" | "timeout";
  waitError?: string;
  onCreate?: () => void;
} = {}) {
  const calls: RecordedCreateCall[] = [];
  let archivedCount = 0;

  const entries = [
    {
      provider: "codex",
      status: "ready",
      enabled: true,
      source: "builtin" as const,
      label: "Codex",
      models: [
        {
          provider: "codex",
          id: "gpt-5-mini",
          label: "GPT-5 Mini",
          isDefault: true,
          isSelectable: true,
          defaultThinkingOptionId: "medium",
          thinkingOptions: [
            { id: "low", label: "Low" },
            { id: "medium", label: "Medium", isDefault: true },
            { id: "high", label: "High" },
          ],
        },
      ],
    },
    {
      provider: "openrouter",
      status: "ready",
      enabled: true,
      source: "custom" as const,
      label: "OpenRouter",
      models: [
        {
          provider: "openrouter",
          id: "anthropic/claude-3.5-haiku",
          label: "Claude 3.5 Haiku",
          isDefault: true,
          isSelectable: true,
        },
      ],
    },
    {
      provider: "unrestricted",
      status: "ready",
      enabled: true,
      source: "custom" as const,
      label: "Unrestricted",
      models: [
        {
          provider: "unrestricted",
          id: "wild-model",
          label: "Wild Model",
          isDefault: true,
          isSelectable: true,
        },
      ],
    },
  ];

  const makeCreate = (viaWorkspaceId: string | null) => async (createOpts: Record<string, unknown>) => {
    calls.push({ viaWorkspaceId, options: createOpts });
    options.onCreate?.();
    let wake: (() => void) | null = null;
    let archived = false;
    return {
      id: `fake-agent-${calls.length}`,
      async waitForFinish() {
        if ((options.delayMs ?? 0) > 0) {
          await new Promise<void>((resolveWait) => {
            const timer = setTimeout(() => {
              wake = null;
              resolveWait();
            }, options.delayMs);
            wake = () => {
              clearTimeout(timer);
              resolveWait();
            };
          });
        }
        if (archived) return { status: "error" as const, final: null, error: "archived", lastMessage: null };
        if (options.waitStatus === "permission") {
          return { status: "permission" as const, final: null, error: null, lastMessage: null };
        }
        if (options.waitStatus === "error") {
          return { status: "error" as const, final: null, error: options.waitError ?? "provider failed", lastMessage: null };
        }
        if (options.waitStatus === "timeout") {
          return { status: "timeout" as const, final: null, error: null, lastMessage: null };
        }
        return {
          status: "idle" as const,
          final: null,
          error: null,
          lastMessage: options.timelineFallbackText ? "" : (options.responseText ?? JSON.stringify({ subject: "feat(app): update greeting", body: "" })),
        };
      },
      timeline: {
        async refetch() {
          return {
            entries: options.timelineFallbackText
              ? [{ provider: "codex", item: { type: "assistant_message", text: options.timelineFallbackText } }]
              : [],
          };
        },
      },
      async archive() {
        if (!archived) {
          archived = true;
          archivedCount += 1;
          wake?.();
        }
        return { archivedAt: new Date().toISOString() };
      },
    };
  };

  const paseo = {
    providers: {
      async waitForReady() {
        return { entries };
      },
      async snapshot() {
        return { entries };
      },
      async listAvailable() {
        return { providers: entries.map((e) => ({ provider: e.provider, available: true })), fetchedAt: new Date().toISOString(), requestId: "r1" };
      },
      async listModels(provider: string) {
        const found = entries.find((e) => e.provider === provider);
        if (!found) throw new Error(`Unknown provider ${provider}`);
        return { provider, models: found.models, error: null, fetchedAt: new Date().toISOString(), requestId: "r2" };
      },
      async listModes(provider: string) {
        if (provider === "codex") {
          return { provider, modes: [{ id: "auto", label: "Default Permissions" }], error: null, fetchedAt: new Date().toISOString(), requestId: "r4" };
        }
        if (provider === "unrestricted") {
          return {
            provider,
            modes: [{ id: "full-access", label: "Full Access", isUnattended: true }],
            error: null,
            fetchedAt: new Date().toISOString(),
            requestId: "r4",
          };
        }
        return { provider, modes: [{ id: "default", label: "Default" }], error: null, fetchedAt: new Date().toISOString(), requestId: "r4" };
      },
    },
    config: {
      async get() {
        return {
          requestId: "r3",
          config: {
            providerOverrides: {
              openrouter: { extends: "opencode" },
            },
          },
        };
      },
    },
    workspaces: {
      ref(workspaceId: string) {
        return { agents: { create: makeCreate(workspaceId) } };
      },
    },
    agents: {
      create: makeCreate(null),
    },
  };

  return {
    paseo,
    calls,
    get archivedCount() {
      return archivedCount;
    },
  };
}

test("ai.catalog degrades cleanly without Paseo and lists built-in + custom providers when available", async () => {
  const withoutPaseo = startPlugin();
  try {
    const empty = await withoutPaseo.call(aiCatalogRpc, {});
    assert.equal(empty.available, false);
    assert.deepEqual(empty.providers, []);
  } finally {
    withoutPaseo.stop();
  }

  const fake = createFakePaseo();
  const plugin = startPlugin({ paseo: fake.paseo });
  try {
    const catalog = await plugin.call(aiCatalogRpc, {});
    assert.equal(catalog.available, true);
    assert.deepEqual(catalog.providers.map((p) => p.id), ["codex", "openrouter", "unrestricted"]);
    const custom = catalog.providers.find((p) => p.id === "openrouter");
    assert.equal(custom?.source, "custom");
    assert.equal(custom?.models[0]?.id, "anthropic/claude-3.5-haiku");

    const live = await plugin.call(aiModelsRpc, { providerId: "openrouter" });
    assert.equal(live.models[0]?.id, "anthropic/claude-3.5-haiku");
  } finally {
    plugin.stop();
  }
});

test("ai.generate-commit enforces sandbox isolation, restricted provider options, scopes, custom slash models, redaction, and requestId guards", async (t) => {
  const repo = repository(t);
  repo.write("src/app.ts", "export const greeting = 'hello';\n");
  repo.write("package-lock.json", '{"lockfileVersion":3}\n');
  repo.commit("chore: initial commit");

  // Stage one change + modify another unstaged file + add secret + add lockfile change + add untracked file.
  repo.write("src/app.ts", "export const greeting = 'hello world';\n// token=ghp_123456789012345678901234567890\n");
  repo.git("add", "src/app.ts");
  repo.write(".env.local", "API_SECRET=super-secret-value\n");
  repo.write("package-lock.json", '{"lockfileVersion":3,"packages":{"a":{}}}\n');
  repo.write("notes.txt", "untracked feature note\n");

  const statusBefore = repo.git("status", "--porcelain=v1");
  const headBefore = repo.head();

  const fake = createFakePaseo({
    responseText: JSON.stringify({ subject: "feat(app): expand greeting", body: "Refs: TICKET-77" }),
  });
  const plugin = startPlugin({ paseo: fake.paseo });
  try {
    // Auto resolves to staged when staged files exist.
    const ctxAuto = await plugin.call(aiCommitContextRpc, { cwd: repo.cwd, scope: "auto", amend: false, includeUntrackedContent: true });
    assert.equal(ctxAuto.resolvedScope, "staged");
    assert.equal(ctxAuto.totalFiles, 1);

    const stagedInput = {
      cwd: repo.cwd,
      requestId: "req-staged-1",
      workspaceId: "wks_test_1",
      scope: "auto" as const,
      amend: false,
      providerId: "openrouter",
      modelId: "anthropic/claude-3.5-haiku",
      style: "conventional" as const,
      language: "en" as const,
      customPrompt: "Include Refs: TICKET-77 in body.",
    };
    const subStaged = plugin.subscribe(aiGenerateCommitSub, stagedInput);
    await subStaged.done;

    const result = subStaged.events.find((e) => e.type === "result");
    assert.ok(result && result.type === "result");
    assert.equal(result.provider, "openrouter");
    assert.equal(result.model, "anthropic/claude-3.5-haiku");
    assert.equal(result.resolvedScope, "staged");
    assert.equal(result.fingerprint, ctxAuto.fingerprint);
    assert.equal(result.subject, "feat(app): expand greeting");
    assert.equal(result.body, "Refs: TICKET-77");

    // Must ALWAYS create via isolated temp cwd, never workspace-scoped, with non-writing/tool-free config.
    assert.equal(fake.calls.length, 1);
    assert.equal(fake.calls[0]?.viaWorkspaceId, null);
    assert.notEqual(resolve(String(fake.calls[0]?.options.cwd ?? "")), resolve(repo.cwd));
    const cfg = fake.calls[0]?.options.config as {
      provider?: string;
      toolPolicy?: { preapproved?: unknown[] };
      mcpServers?: Record<string, unknown>;
      options?: Record<string, unknown>;
    };
    assert.equal(cfg.provider, "openrouter/anthropic/claude-3.5-haiku");
    assert.deepEqual(cfg.toolPolicy, { preapproved: [] });
    assert.deepEqual(cfg.mcpServers, {});
    assert.deepEqual(cfg.options, { auto_accept: false, permission: "deny" });
    assert.equal(fake.calls[0]?.options.background, true);
    assert.equal(fake.calls[0]?.options.autoArchive, true);
    const promptText = String(fake.calls[0]?.options.prompt ?? "");
    assert.match(promptText, /<user_instructions>[\s\S]*TICKET-77[\s\S]*<\/user_instructions>/);
    assert.ok(!promptText.includes("ghp_123456789012345678901234567890"), "token must be redacted from diff");
    assert.equal(fake.archivedCount, 1);

    // Scope="all" uses Codex read-only options, skips .env.local content, summarizes lockfile, includes notes.txt.
    const subAll = plugin.subscribe(aiGenerateCommitSub, {
      cwd: repo.cwd,
      requestId: "req-all-1",
      scope: "all",
      amend: false,
      providerId: "codex",
      modelId: "gpt-5-mini",
      thinkingOptionId: "high",
      includeUntrackedContent: true,
    });
    await subAll.done;
    const allResult = subAll.events.find((e) => e.type === "result");
    assert.ok(allResult && allResult.type === "result");
    assert.equal(allResult.resolvedScope, "all");
    assert.equal(allResult.sensitiveSkipped, 1);
    const codexCfg = fake.calls[1]?.options.config as { options?: Record<string, unknown> };
    assert.deepEqual(codexCfg.options, {
      sandbox_mode: "read-only",
      approval_policy: "untrusted",
      web_search: "disabled",
    });
    const allPrompt = String(fake.calls[1]?.options.prompt ?? "");
    assert.ok(!allPrompt.includes("super-secret-value"), ".env.local content must never reach LLM");
    assert.ok(!allPrompt.includes('"packages":{"a":{}}'), "lockfile diff body must be summarized, not pasted");
    assert.match(allPrompt, /untracked feature note/);

    // Verify Git repository was completely untouched (zero mutations).
    assert.equal(repo.git("status", "--porcelain=v1"), statusBefore);
    assert.equal(repo.head(), headBefore);

    // Reconnect deduplication: identical inputs replay cached result without creating a new agent.
    const replay = plugin.subscribe(aiGenerateCommitSub, stagedInput);
    await replay.done;
    assert.equal(fake.calls.length, 2);
    assert.equal(replay.events.find((e) => e.type === "result")?.type, "result");

    // Reusing the same requestId with different inputs must fail with INVALID_ARGUMENT.
    const mismatch = plugin.subscribe(aiGenerateCommitSub, { ...stagedInput, scope: "all" as const });
    const mismatchErr = await failure(mismatch.done);
    assert.equal(mismatchErr.code, "INVALID_ARGUMENT");
    assert.equal(fake.calls.length, 2);
  } finally {
    plugin.stop();
  }
});

test("ai.generate-commit enforces daemon privacy setting, fail-closed settings, unrestricted provider refusal, and pre-abort", async (t) => {
  const repo = repository(t);
  repo.write("a.txt", "v1\n");
  repo.commit("root");
  repo.write("a.txt", "v2\n");
  repo.write("untracked.txt", "PRIVATE_UNTRACKED_PAYLOAD\n");

  const fake = createFakePaseo();
  const plugin = startPlugin({ paseo: fake.paseo });
  try {
    // 1. Unrestricted provider with no enforceable read-only mode -> refused with AI_UNAVAILABLE.
    const subUnrestricted = plugin.subscribe(aiGenerateCommitSub, {
      cwd: repo.cwd,
      requestId: "req-unrestricted",
      scope: "all",
      amend: false,
      providerId: "unrestricted",
      modelId: "wild-model",
    });
    const unrestrictedErr = await failure(subUnrestricted.done);
    assert.equal(unrestrictedErr.code, "AI_UNAVAILABLE");
    assert.equal(fake.calls.length, 0);

    // 2. Host saved includeUntrackedContent=false overrides client requesting true.
    plugin.settings.get("ai")!.set({ includeUntrackedContent: false });
    const subPrivate = plugin.subscribe(aiGenerateCommitSub, {
      cwd: repo.cwd,
      requestId: "req-private",
      scope: "all",
      amend: false,
      providerId: "codex",
      modelId: "gpt-5-mini",
      includeUntrackedContent: true,
    });
    await subPrivate.done;
    assert.equal(fake.calls.length, 1);
    const privatePrompt = String(fake.calls[0]?.options.prompt ?? "");
    assert.ok(!privatePrompt.includes("PRIVATE_UNTRACKED_PAYLOAD"), "host includeUntrackedContent=false must override client input");

    // 3. Invalid host settings document fails closed for both context and generation.
    plugin.settings.get("ai")!.invalidate();
    const ctxInvalidErr = await failure(
      plugin.call(aiCommitContextRpc, { cwd: repo.cwd, scope: "all", amend: false, includeUntrackedContent: false }),
    );
    assert.equal(ctxInvalidErr.code, "AI_UNAVAILABLE");
    const subInvalid = plugin.subscribe(aiGenerateCommitSub, {
      cwd: repo.cwd,
      requestId: "req-invalid-settings",
      scope: "all",
      amend: false,
      providerId: "codex",
      modelId: "gpt-5-mini",
    });
    const genInvalidErr = await failure(subInvalid.done);
    assert.equal(genInvalidErr.code, "AI_UNAVAILABLE");
    assert.equal(fake.calls.length, 1);

    // Restore valid settings for pre-abort check.
    plugin.settings.get("ai")!.set({});
    const subPreAborted = plugin.subscribe(
      aiGenerateCommitSub,
      {
        cwd: repo.cwd,
        requestId: "req-pre-aborted",
        scope: "all",
        amend: false,
        providerId: "codex",
        modelId: "gpt-5-mini",
      },
      undefined,
      { preAborted: true },
    );
    await subPreAborted.done;
    assert.equal(fake.calls.length, 1);
  } finally {
    plugin.stop();
  }
});

test("ai.generate-commit redacts sensitive directories, renamed secrets, and structured credentials across the entire prompt", async (t) => {
  const repo = repository(t);
  repo.write("secrets/prod.yaml", "db_password: \"RENAMED_SECRET_VALUE_222\"\n");
  repo.commit("chore: seed");

  // Rename a sensitive file to an innocuous destination, add a .txt inside secrets/, plus inline JSON/YAML/PEM secrets.
  repo.git("mv", "secrets/prod.yaml", "copied-notes.txt");
  repo.write("secrets/production.txt", "PROD_DIR_SECRET_111\n");
  repo.write("config/app.json", '{\n  "apiKey": "sk-live-secret-9999999999999999",\n  "enabled": true\n}\n');
  repo.write("config/settings.yaml", 'database_password: "yaml-super-secret-value-42"\n');
  repo.write("src/cert.ts", "export const pem = `\n-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQ\n-----END PRIVATE KEY-----\n`;\n");

  const fake = createFakePaseo();
  const plugin = startPlugin({ paseo: fake.paseo });
  try {
    const sub = plugin.subscribe(aiGenerateCommitSub, {
      cwd: repo.cwd,
      requestId: "req-redact-all",
      scope: "all",
      amend: false,
      providerId: "codex",
      modelId: "gpt-5-mini",
      includeUntrackedContent: true,
    });
    await sub.done;
    const res = sub.events.find((e) => e.type === "result");
    assert.ok(res && res.type === "result");
    assert.ok(res.sensitiveSkipped >= 2, `expected >= 2 sensitive files skipped, got ${res.sensitiveSkipped}`);

    const cfg = fake.calls[0]?.options.config as { systemPrompt?: string };
    const fullPrompt = `${cfg.systemPrompt ?? ""}\n${String(fake.calls[0]?.options.prompt ?? "")}`;
    for (const leaked of [
      "PROD_DIR_SECRET_111",
      "RENAMED_SECRET_VALUE_222",
      "sk-live-secret-9999999999999999",
      "yaml-super-secret-value-42",
      "MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQ",
    ]) {
      assert.ok(!fullPrompt.includes(leaked), `secret must never appear in prompt: ${leaked}`);
    }
    assert.match(fullPrompt, /"enabled": true/);
  } finally {
    plugin.stop();
  }
});

test("ai.generate-commit handles non-ASCII paths, literal pathspecs, recreated staged-deletes, oversized diffs, and strict empty staged scope", async (t) => {
  const repo = repository(t);
  repo.write("reborn.txt", "original tracked line\n");
  repo.write("huge.txt", "seed\n");
  repo.write("src/[id].ts", "export const routeParam = 'old';\n");
  repo.write("说明/变更.txt", "初始内容\n");
  repo.commit("chore: seed");

  // Non-ASCII Chinese path, pathspec wildcard metacharacter (tracked diffs), staged-delete recreated on disk, and >200 KiB tracked diff.
  repo.write("说明/变更.txt", "中文变更内容\n");
  repo.write("src/[id].ts", "export const routeParam = 'id';\n");
  repo.git("rm", "reborn.txt");
  repo.write("reborn.txt", "reborn replacement content\n");
  repo.write("huge.txt", `${"x".repeat(120)}\n`.repeat(2_000));

  const fake = createFakePaseo();
  const plugin = startPlugin({ paseo: fake.paseo });
  try {
    const sub = plugin.subscribe(aiGenerateCommitSub, {
      cwd: repo.cwd,
      requestId: "req-edge-paths",
      scope: "all",
      amend: false,
      providerId: "codex",
      modelId: "gpt-5-mini",
      includeUntrackedContent: true,
    });
    await sub.done;
    const res = sub.events.find((e) => e.type === "result");
    assert.ok(res && res.type === "result");
    assert.equal(res.truncated, true);
    const promptText = String(fake.calls[0]?.options.prompt ?? "");
    assert.ok(promptText.includes("说明/变更.txt"), "Chinese path must remain unquoted and intact");
    assert.ok(promptText.includes("中文变更内容"), "Chinese tracked diff content must be streamed");
    assert.ok(promptText.includes("src/[id].ts"), "literal pathspec metacharacter path must be collected");
    assert.ok(promptText.includes("routeParam = 'id'"), "literal pathspec tracked diff content must be streamed");
    assert.ok(promptText.includes("reborn replacement content"), "recreated staged-delete replacement content must be included");

    // Clear staged changes; explicit scope='staged' must fail NOTHING_TO_COMMIT instead of expanding to working tree.
    repo.git("reset");
    const subEmptyStaged = plugin.subscribe(aiGenerateCommitSub, {
      cwd: repo.cwd,
      requestId: "req-empty-staged",
      scope: "staged",
      amend: false,
      providerId: "codex",
      modelId: "gpt-5-mini",
    });
    const emptyErr = await failure(subEmptyStaged.done);
    assert.equal(emptyErr.code, "NOTHING_TO_COMMIT");
  } finally {
    plugin.stop();
  }
});

test("ai.generate-commit refuses unknown explicit provider, permission prompts, handles cancellation and timeline fallback", async (t) => {
  const repo = repository(t);
  repo.write("a.txt", "v1\n");
  repo.commit("root");
  repo.write("a.txt", "v2\n");

  // 1. Unknown explicit provider -> AI_PROVIDER_NOT_FOUND (no silent fallback)
  const fakeUnknown = createFakePaseo();
  const pUnknown = startPlugin({ paseo: fakeUnknown.paseo });
  try {
    const sub = pUnknown.subscribe(aiGenerateCommitSub, {
      cwd: repo.cwd,
      requestId: "req-unknown",
      scope: "all",
      amend: false,
      providerId: "nonexistent-provider",
      modelId: "custom/model",
    });
    const err = await failure(sub.done);
    assert.equal(err.code, "AI_PROVIDER_NOT_FOUND");
    assert.equal(fakeUnknown.calls.length, 0);
  } finally {
    pUnknown.stop();
  }

  // 2. Permission status -> AI_GENERATION_FAILED + handle archived
  const fakePerm = createFakePaseo({ waitStatus: "permission" });
  const pPerm = startPlugin({ paseo: fakePerm.paseo });
  try {
    const sub = pPerm.subscribe(aiGenerateCommitSub, {
      cwd: repo.cwd,
      requestId: "req-perm",
      scope: "all",
      amend: false,
    });
    const err = await failure(sub.done);
    assert.equal(err.code, "AI_GENERATION_FAILED");
    assert.equal(fakePerm.archivedCount, 1);
  } finally {
    pPerm.stop();
  }

  // 3. Cancellation archives the running handle immediately
  let markCreated: () => void = () => {};
  const created = new Promise<void>((resolveCreate) => {
    markCreated = resolveCreate;
  });
  const fakeSlow = createFakePaseo({ delayMs: 2_000, onCreate: markCreated });
  const pSlow = startPlugin({ paseo: fakeSlow.paseo });
  try {
    const sub = pSlow.subscribe(aiGenerateCommitSub, {
      cwd: repo.cwd,
      requestId: "req-cancel",
      scope: "all",
      amend: false,
    });
    await created;
    sub.cancel();
    await sub.done;
    assert.equal(fakeSlow.archivedCount, 1);
  } finally {
    pSlow.stop();
  }

  // 4. Empty lastMessage falls back to Paseo 0.18.1 timeline.refetch().entries
  const fakeTimeline = createFakePaseo({
    timelineFallbackText: JSON.stringify({ subject: "fix: recover from timeline", body: "" }),
  });
  const pTimeline = startPlugin({ paseo: fakeTimeline.paseo });
  try {
    const sub = pTimeline.subscribe(aiGenerateCommitSub, {
      cwd: repo.cwd,
      requestId: "req-timeline",
      scope: "all",
      amend: false,
    });
    await sub.done;
    const res = sub.events.find((e) => e.type === "result");
    assert.ok(res && res.type === "result");
    assert.equal(res.subject, "fix: recover from timeline");
  } finally {
    pTimeline.stop();
  }
});
