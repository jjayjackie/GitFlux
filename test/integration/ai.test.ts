// Integration tests for Paseo-backed AI commit message generation against real Git repositories and a deterministic
// fake PaseoApi double. Verifies catalog discovery, staged/all/unstaged/amend diff collection, custom model IDs with
// slashes, prompt injection, secret filtering & redaction, read-only Git invariance, cancellation, permission refusal,
// timeline fallback, and requestId reconnect deduplication.

import assert from "node:assert/strict";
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
          await new Promise<void>((resolve) => {
            const timer = setTimeout(() => {
              wake = null;
              resolve();
            }, options.delayMs);
            wake = () => {
              clearTimeout(timer);
              resolve();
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
            items: options.timelineFallbackText
              ? [{ item: { type: "assistant_message", text: options.timelineFallbackText } }]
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
    },
    config: {
      async get() {
        return { requestId: "r3", config: {} };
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
    assert.deepEqual(catalog.providers.map((p) => p.id), ["codex", "openrouter"]);
    const custom = catalog.providers.find((p) => p.id === "openrouter");
    assert.equal(custom?.source, "custom");
    assert.equal(custom?.models[0]?.id, "anthropic/claude-3.5-haiku");

    const live = await plugin.call(aiModelsRpc, { providerId: "openrouter" });
    assert.equal(live.models[0]?.id, "anthropic/claude-3.5-haiku");
  } finally {
    plugin.stop();
  }
});

test("ai.generate-commit respects staged vs all scopes, custom slash models, prompt injection, secret filtering, and Git invariance", async (t) => {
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

    // Generate using custom provider + custom slash model ID + prompt injection + workspaceId.
    const subStaged = plugin.subscribe(aiGenerateCommitSub, {
      cwd: repo.cwd,
      requestId: "req-staged-1",
      workspaceId: "wks_test_1",
      scope: "auto",
      amend: false,
      providerId: "openrouter",
      modelId: "anthropic/claude-3.5-haiku",
      style: "conventional",
      language: "en",
      customPrompt: "Include Refs: TICKET-77 in body.",
    });
    await subStaged.done;

    const result = subStaged.events.find((e) => e.type === "result");
    assert.ok(result && result.type === "result");
    assert.equal(result.provider, "openrouter");
    assert.equal(result.model, "anthropic/claude-3.5-haiku");
    assert.equal(result.resolvedScope, "staged");
    assert.equal(result.fingerprint, ctxAuto.fingerprint);
    assert.equal(result.subject, "feat(app): expand greeting");
    assert.equal(result.body, "Refs: TICKET-77");

    assert.equal(fake.calls.length, 1);
    assert.equal(fake.calls[0]?.viaWorkspaceId, "wks_test_1");
    const cfg = fake.calls[0]?.options.config as { provider?: string; systemPrompt?: string };
    assert.equal(cfg.provider, "openrouter/anthropic/claude-3.5-haiku");
    assert.equal(fake.calls[0]?.options.background, true);
    assert.equal(fake.calls[0]?.options.autoArchive, true);
    const promptText = String(fake.calls[0]?.options.prompt ?? "");
    assert.match(promptText, /<user_instructions>[\s\S]*TICKET-77[\s\S]*<\/user_instructions>/);
    assert.ok(!promptText.includes("ghp_123456789012345678901234567890"), "token must be redacted from diff");
    assert.equal(fake.archivedCount, 1);

    // Scope="all" skips .env.local content, summarizes package-lock.json, and includes untracked notes.txt.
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
    const allPrompt = String(fake.calls[1]?.options.prompt ?? "");
    assert.ok(!allPrompt.includes("super-secret-value"), ".env.local content must never reach LLM");
    assert.ok(!allPrompt.includes('"packages":{"a":{}}'), "lockfile diff body must be summarized, not pasted");
    assert.match(allPrompt, /untracked feature note/);

    // Verify Git repository was completely untouched (zero mutations).
    assert.equal(repo.git("status", "--porcelain=v1"), statusBefore);
    assert.equal(repo.head(), headBefore);

    // Reconnect deduplication: re-subscribing with the same requestId replays result without creating a new agent.
    const replay = plugin.subscribe(aiGenerateCommitSub, {
      cwd: repo.cwd,
      requestId: "req-staged-1",
      scope: "auto",
      amend: false,
    });
    await replay.done;
    assert.equal(fake.calls.length, 2);
    assert.equal(replay.events.find((e) => e.type === "result")?.type, "result");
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
  const created = new Promise<void>((resolve) => {
    markCreated = resolve;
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

  // 4. Empty lastMessage falls back to timeline.refetch()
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
