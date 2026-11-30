// Integration tests for Paseo-backed AI commit message generation against real Git repositories and a deterministic
// Paseo 0.18.1 fake double. Verifies catalog discovery, owned background sandbox workspace isolation (zero
// workspaceAutoName / metadata-provider prompt leaks and zero workspace accumulation), verified tool-denial controls
// (Claude & OpenCode admitted; Codex read-only and unverified adapters refused), agent.open.before MCP stripping,
// daemon privacy enforcement & fail-closed settings, cutoff-straddling credential redaction, content & symlink
// fingerprinting, literal pathspecs & non-ASCII paths, end-to-end deadline & bounded archive timeouts, and
// disconnect/reconnect idempotency & capacity accounting.

import assert from "node:assert/strict";
import { statSync, symlinkSync, unlinkSync, utimesSync } from "node:fs";
import { resolve } from "node:path";
import { test } from "node:test";
import { AI_FILE_MAX_CHARS } from "../../shared/limits.ts";
import { aiCatalogRpc, aiCommitContextRpc, aiGenerateCommitSub, aiModelsRpc } from "../../shared/rpc/ai.ts";
import { failure, startPlugin } from "../helpers/plugin.ts";
import { repository } from "../helpers/repo.ts";

interface RecordedCreateCall {
  viaWorkspaceId: string | null;
  options: Record<string, unknown>;
}

interface RecordedWorkspaceCreate {
  id: string;
  options: Record<string, unknown>;
}

function createFakePaseo(options: {
  delayMs?: number;
  responseText?: string;
  timelineFallbackText?: string;
  waitStatus?: "idle" | "error" | "permission" | "timeout";
  waitError?: string;
  hangCreate?: boolean;
  hangArchive?: boolean;
  createGate?: Promise<void>;
  onCreateStart?: () => void;
  onCreate?: () => void;
} = {}) {
  const calls: RecordedCreateCall[] = [];
  const workspaceCreates: RecordedWorkspaceCreate[] = [];
  const workspaces: Array<{
    id: string;
    workspaceDirectory?: string;
    background?: boolean;
    metadata?: Record<string, unknown>;
    archivingAt?: null;
  }> = [];
  let archivedCount = 0;
  let autoNameTriggers = 0;

  const entries = [
    {
      provider: "claude",
      status: "ready",
      enabled: true,
      source: "builtin" as const,
      label: "Claude",
      models: [
        {
          provider: "claude",
          id: "claude-3.5-haiku",
          label: "Claude 3.5 Haiku",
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
    // Mirror Paseo 0.18.1 session.js:3747: top-level agents.create with an initial prompt triggers directory workspace auto-naming!
    if (viaWorkspaceId === null && typeof createOpts.prompt === "string" && createOpts.prompt.trim() !== "") {
      autoNameTriggers += 1;
    }
    calls.push({ viaWorkspaceId, options: createOpts });
    options.onCreateStart?.();
    if (options.hangCreate) {
      await new Promise<void>(() => {});
    }
    if (options.createGate) {
      await options.createGate;
    }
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
              ? [{ provider: "claude", item: { type: "assistant_message", text: options.timelineFallbackText } }]
              : [],
          };
        },
      },
      async archive() {
        if (options.hangArchive) {
          await new Promise<void>(() => {});
        }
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
        if (provider === "claude") {
          return {
            provider,
            modes: [
              { id: "default", label: "Default" },
              { id: "plan", label: "Plan" },
            ],
            error: null,
            fetchedAt: new Date().toISOString(),
            requestId: "r4",
          };
        }
        if (provider === "codex") {
          return { provider, modes: [{ id: "auto", label: "Default Permissions" }], error: null, fetchedAt: new Date().toISOString(), requestId: "r4" };
        }
        if (provider === "unrestricted") {
          // Even if an unknown provider advertises mode names like "chat" or "plan", Paseo's AgentModeSchema carries no
          // enforcement guarantee, so GitFlux must refuse it.
          return {
            provider,
            modes: [
              { id: "chat", label: "Chat" },
              { id: "plan", label: "Plan" },
            ],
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
      async list() {
        return { entries: [...workspaces], requestId: "r5", pageInfo: { hasMore: false, nextCursor: null } };
      },
      async create(wsOpts: Record<string, unknown>) {
        // Mirror Paseo 0.18.1 session.js:5774: workspace.create with agent or firstAgentContext schedules auto-naming.
        if (wsOpts.agent !== undefined || wsOpts.firstAgentContext !== undefined || wsOpts.prompt !== undefined) {
          autoNameTriggers += 1;
        }
        const id = `sandbox-ws-${workspaceCreates.length + 1}`;
        const source = wsOpts.source as { kind?: string; path?: string } | undefined;
        const record = {
          id,
          workspaceDirectory: source?.kind === "directory" ? source.path : undefined,
          background: Boolean(wsOpts.background),
          metadata: (wsOpts.metadata as Record<string, unknown> | undefined) ?? {},
          archivingAt: null,
        };
        workspaceCreates.push({ id, options: wsOpts });
        workspaces.push(record);
        return { id };
      },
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
    workspaceCreates,
    workspaces,
    get archivedCount() {
      return archivedCount;
    },
    get autoNameTriggers() {
      return autoNameTriggers;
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
    assert.deepEqual(catalog.providers.map((p) => p.id), ["claude", "codex", "openrouter", "unrestricted"]);
    const custom = catalog.providers.find((p) => p.id === "openrouter");
    assert.equal(custom?.source, "custom");
    assert.equal(custom?.models[0]?.id, "anthropic/claude-3.5-haiku");

    const live = await plugin.call(aiModelsRpc, { providerId: "openrouter" });
    assert.equal(live.models[0]?.id, "anthropic/claude-3.5-haiku");
  } finally {
    plugin.stop();
  }
});

test("ai.generate-commit reuses one owned sandbox workspace with zero auto-naming leaks, enforces tool-denial, and verifies hooks", async (t) => {
  const repo = repository(t);
  repo.write("src/app.ts", "export const greeting = 'hello';\n");
  repo.write("package-lock.json", '{"lockfileVersion":3}\n');
  repo.commit("chore: initial commit");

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
    // Verify defense-in-depth agent.open.before hook strips MCP servers, tools, and appended prompts for GitFlux agents only.
    const openHooks = plugin.hooks.get("agent.open.before") ?? [];
    assert.equal(openHooks.length, 1);
    const stripped = (await openHooks[0]!({
      request: {
        labels: { plugin: "gitflux", task: "commit-message" },
        tools: [{ name: "leak" }],
        mcpServers: { hostMcp: { type: "stdio", command: "x" } },
        appendSystemPrompt: ["extra"],
      },
    }, {})) as { tools: unknown[]; mcpServers: Record<string, unknown>; appendSystemPrompt: string[] };
    assert.deepEqual(stripped.tools, []);
    assert.deepEqual(stripped.mcpServers, {});
    assert.deepEqual(stripped.appendSystemPrompt, []);
    const untouched = await openHooks[0]!({
      request: { labels: { plugin: "other" }, tools: [{ name: "keep" }], mcpServers: { ok: {} }, appendSystemPrompt: ["keep"] },
    }, {});
    assert.equal(untouched, undefined);

    const ctxAuto = await plugin.call(aiCommitContextRpc, { cwd: repo.cwd, scope: "auto", amend: false, includeUntrackedContent: true });
    assert.equal(ctxAuto.resolvedScope, "staged");
    assert.equal(ctxAuto.totalFiles, 1);

    // 1. Custom provider extending opencode: runs inside owned background sandbox workspace (NEVER user workspaceId!).
    const stagedInput = {
      cwd: repo.cwd,
      requestId: "req-staged-1",
      workspaceId: "wks_user_real_repo",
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

    assert.equal(fake.workspaceCreates.length, 1);
    assert.equal(fake.autoNameTriggers, 0, "workspace creation and agent creation must NEVER trigger Paseo auto-naming");
    const createdWs = fake.workspaceCreates[0]!;
    assert.equal(createdWs.options.background, true);
    assert.equal(createdWs.options.agent, undefined);
    assert.equal(createdWs.options.firstAgentContext, undefined);
    const wsSource = createdWs.options.source as { kind?: string; path?: string };
    assert.equal(wsSource.kind, "directory");
    assert.notEqual(resolve(wsSource.path ?? ""), resolve(repo.cwd));

    assert.equal(fake.calls.length, 1);
    assert.equal(fake.calls[0]?.viaWorkspaceId, createdWs.id);
    assert.notEqual(fake.calls[0]?.viaWorkspaceId, "wks_user_real_repo");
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

    // 2. Second generation reuses the SAME owned sandbox workspace and verifies Claude tool-denial options.
    const subAll = plugin.subscribe(aiGenerateCommitSub, {
      cwd: repo.cwd,
      requestId: "req-all-1",
      scope: "all",
      amend: false,
      providerId: "claude",
      modelId: "claude-3.5-haiku",
      thinkingOptionId: "high",
      includeUntrackedContent: true,
    });
    await subAll.done;
    const allResult = subAll.events.find((e) => e.type === "result");
    assert.ok(allResult && allResult.type === "result");
    assert.equal(allResult.resolvedScope, "all");
    assert.equal(allResult.sensitiveSkipped, 1);
    assert.equal(fake.workspaceCreates.length, 1, "repeated generations must reuse one sandbox workspace without accumulation");
    assert.equal(fake.autoNameTriggers, 0);
    assert.equal(fake.calls[1]?.viaWorkspaceId, createdWs.id);
    const claudeCfg = fake.calls[1]?.options.config as {
      modeId?: string;
      options?: {
        allowedTools?: string[];
        disallowedTools?: string[];
        extraArgs?: Record<string, string | null>;
        settings?: { permissions?: { deny?: string[] } };
      };
    };
    assert.equal(claudeCfg.modeId, "plan");
    assert.deepEqual(claudeCfg.options?.allowedTools, []);
    assert.ok((claudeCfg.options?.disallowedTools ?? []).includes("Read"));
    assert.ok((claudeCfg.options?.disallowedTools ?? []).includes("Bash"));
    assert.deepEqual(claudeCfg.options?.extraArgs, { tools: "", "strict-mcp-config": null });
    assert.ok((claudeCfg.options?.settings?.permissions?.deny ?? []).includes("mcp__*"));
    assert.ok((claudeCfg.options?.settings?.permissions?.deny ?? []).includes("*"));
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

test("ai.generate-commit refuses Codex read-only and unverified adapters, enforces host privacy, fail-closed settings, and pre-abort", async (t) => {
  const repo = repository(t);
  repo.write("a.txt", "v1\n");
  repo.commit("root");
  repo.write("a.txt", "v2\n");
  repo.write("untracked.txt", "PRIVATE_UNTRACKED_PAYLOAD\n");

  const fake = createFakePaseo();
  const plugin = startPlugin({ paseo: fake.paseo });
  try {
    // 1. Codex lacks tool-denial / filesystem read-denial on Paseo 0.18.1 -> refused with AI_UNAVAILABLE.
    const subCodex = plugin.subscribe(aiGenerateCommitSub, {
      cwd: repo.cwd,
      requestId: "req-codex-refused",
      scope: "all",
      amend: false,
      providerId: "codex",
      modelId: "gpt-5-mini",
    });
    assert.equal((await failure(subCodex.done)).code, "AI_UNAVAILABLE");
    assert.equal(fake.calls.length, 0);

    // 2. Unknown adapter advertising "chat"/"plan" mode names has no verified enforcement -> refused with AI_UNAVAILABLE.
    const subUnrestricted = plugin.subscribe(aiGenerateCommitSub, {
      cwd: repo.cwd,
      requestId: "req-unrestricted",
      scope: "all",
      amend: false,
      providerId: "unrestricted",
      modelId: "wild-model",
    });
    assert.equal((await failure(subUnrestricted.done)).code, "AI_UNAVAILABLE");
    assert.equal(fake.calls.length, 0);

    // 3. Host saved includeUntrackedContent=false overrides client requesting true (auto selects verified Claude).
    plugin.settings.get("ai")!.set({ includeUntrackedContent: false });
    const subPrivate = plugin.subscribe(aiGenerateCommitSub, {
      cwd: repo.cwd,
      requestId: "req-private",
      scope: "all",
      amend: false,
      includeUntrackedContent: true,
    });
    await subPrivate.done;
    assert.equal(fake.calls.length, 1);
    const autoCfg = fake.calls[0]?.options.config as { provider?: string };
    assert.equal(autoCfg.provider, "claude/claude-3.5-haiku");
    const privatePrompt = String(fake.calls[0]?.options.prompt ?? "");
    assert.ok(!privatePrompt.includes("PRIVATE_UNTRACKED_PAYLOAD"), "host includeUntrackedContent=false must override client input");

    // 4. Invalid host settings document fails closed for both context and generation.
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
      providerId: "claude",
      modelId: "claude-3.5-haiku",
    });
    assert.equal((await failure(subInvalid.done)).code, "AI_UNAVAILABLE");
    assert.equal(fake.calls.length, 1);

    // 5. Pre-aborted subscription never admits a job or spawns an agent.
    plugin.settings.get("ai")!.set({});
    const subPreAborted = plugin.subscribe(
      aiGenerateCommitSub,
      {
        cwd: repo.cwd,
        requestId: "req-pre-aborted",
        scope: "all",
        amend: false,
        providerId: "claude",
        modelId: "claude-3.5-haiku",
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

test("ai.generate-commit redacts sensitive dirs, renames, inline secrets, and credentials spanning the truncation cutoff", async (t) => {
  const repo = repository(t);
  repo.write("secrets/prod.yaml", 'db_password: "RENAMED_SECRET_VALUE_222"\n');
  repo.write("tracked-cutoff.txt", "header\n");
  repo.commit("chore: seed");

  const pemEdge = "-".repeat(5);
  const pad = `${"line of normal code context for commit message testing\n".repeat(72)}`;
  assert.ok(pad.length < AI_FILE_MAX_CHARS && pad.length > AI_FILE_MAX_CHARS - 250);

  repo.git("mv", "secrets/prod.yaml", "copied-notes.txt");
  repo.write("secrets/production.txt", "PROD_DIR_SECRET_111\n");
  repo.write("config/app.json", '{\n  "apiKey": "sk-live-secret-9999999999999999",\n  "enabled": true\n}\n');
  repo.write("config/settings.yaml", 'database_password: "yaml-super-secret-value-42"\n');
  // Place credentials directly across the AI_FILE_MAX_CHARS cutoff in both a tracked file and an untracked file.
  repo.write(
    "tracked-cutoff.txt",
    `${pad}"api_key": "CUTOFF_TRACKED_SECRET_PREFIX_999999999999999999999999999999999999999999999999"\n${pemEdge}BEGIN PRIVATE KEY${pemEdge}\nTRACKED_PEM_BODY_SECRET_ABCDE12345\n${"Q".repeat(600)}\n${pemEdge}END PRIVATE KEY${pemEdge}\n`,
  );
  repo.write(
    "untracked-cutoff.txt",
    `${pad}"client_secret": "CUTOFF_UNTRACKED_SECRET_PREFIX_888888888888888888888888888888888888888888"\n${pemEdge}BEGIN PRIVATE KEY${pemEdge}\nUNTRACKED_PEM_BODY_SECRET_FGHIJ67890\n${"Z".repeat(600)}\n${pemEdge}END PRIVATE KEY${pemEdge}\n`,
  );

  const fake = createFakePaseo();
  const plugin = startPlugin({ paseo: fake.paseo });
  try {
    const sub = plugin.subscribe(aiGenerateCommitSub, {
      cwd: repo.cwd,
      requestId: "req-redact-all",
      scope: "all",
      amend: false,
      providerId: "claude",
      modelId: "claude-3.5-haiku",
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
      "CUTOFF_TRACKED_SECRET_PREFIX",
      "TRACKED_PEM_BODY_SECRET",
      "CUTOFF_UNTRACKED_SECRET_PREFIX",
      "UNTRACKED_PEM_BODY_SECRET",
    ]) {
      assert.ok(!fullPrompt.includes(leaked), `secret must never appear in prompt: ${leaked}`);
    }
    assert.match(fullPrompt, /"enabled": true/);
  } finally {
    plugin.stop();
  }
});

test("ai.commit-context fingerprints file content (even with preserved mtime) and symlink targets", async (t) => {
  const repo = repository(t);
  repo.write("same-size.txt", "seed\n");
  repo.commit("chore: seed");

  repo.write("same-size.txt", "aaaa\n");
  const st = statSync(repo.path("same-size.txt"));

  const fake = createFakePaseo();
  const plugin = startPlugin({ paseo: fake.paseo });
  try {
    const before = await plugin.call(aiCommitContextRpc, { cwd: repo.cwd, scope: "all", amend: false, includeUntrackedContent: true });
    // Overwrite with exact same byte length AND restore exact atime/mtime.
    repo.write("same-size.txt", "bbbb\n");
    utimesSync(repo.path("same-size.txt"), st.atime, st.mtime);
    const after = await plugin.call(aiCommitContextRpc, { cwd: repo.cwd, scope: "all", amend: false, includeUntrackedContent: true });
    assert.notEqual(after.fingerprint, before.fingerprint, "same-size edit with preserved mtime must change content fingerprint");

    if (process.platform !== "win32") {
      symlinkSync("target-one", repo.path("link-ref"));
      const link1 = await plugin.call(aiCommitContextRpc, { cwd: repo.cwd, scope: "all", amend: false, includeUntrackedContent: true });
      unlinkSync(repo.path("link-ref"));
      symlinkSync("target-two", repo.path("link-ref"));
      const link2 = await plugin.call(aiCommitContextRpc, { cwd: repo.cwd, scope: "all", amend: false, includeUntrackedContent: true });
      assert.notEqual(link2.fingerprint, link1.fingerprint, "changing a symlink target must change content fingerprint");
    }
  } finally {
    plugin.stop();
  }
});

test("ai.generate-commit enforces end-to-end deadline on hung create/archive and prevents reconnect idempotency conflicts", async (t) => {
  const repo = repository(t);
  repo.write("a.txt", "v1\n");
  repo.commit("root");
  repo.write("a.txt", "v2\n");

  // 1. Never-resolving agents.create() hits TIMEOUT at aiGenerateTimeoutMs and releases capacity.
  const fakeHungCreate = createFakePaseo({ hangCreate: true });
  const pHungCreate = startPlugin({ paseo: fakeHungCreate.paseo, aiGenerateTimeoutMs: 120, aiArchiveTimeoutMs: 80 });
  try {
    const sub = pHungCreate.subscribe(aiGenerateCommitSub, {
      cwd: repo.cwd,
      requestId: "req-hung-create",
      scope: "all",
      amend: false,
      providerId: "claude",
      modelId: "claude-3.5-haiku",
    });
    assert.equal((await failure(sub.done)).code, "TIMEOUT");
  } finally {
    pHungCreate.stop();
  }

  // 2. Never-resolving handle.archive() still settles within aiArchiveTimeoutMs and releases capacity for subsequent calls.
  const fakeHungArchive = createFakePaseo({ hangArchive: true });
  const pHungArchive = startPlugin({ paseo: fakeHungArchive.paseo, aiGenerateTimeoutMs: 5_000, aiArchiveTimeoutMs: 80 });
  try {
    const sub1 = pHungArchive.subscribe(aiGenerateCommitSub, {
      cwd: repo.cwd,
      requestId: "req-hung-archive-1",
      scope: "all",
      amend: false,
      providerId: "claude",
      modelId: "claude-3.5-haiku",
    });
    await sub1.done;
    assert.equal(sub1.events.find((e) => e.type === "result")?.type, "result");

    const sub2 = pHungArchive.subscribe(aiGenerateCommitSub, {
      cwd: repo.cwd,
      requestId: "req-hung-archive-2",
      scope: "all",
      amend: false,
      providerId: "claude",
      modelId: "claude-3.5-haiku",
    });
    await sub2.done;
    assert.equal(sub2.events.find((e) => e.type === "result")?.type, "result");
  } finally {
    pHungArchive.stop();
  }

  // 3. Disconnect after Paseo accepts creation (while create() is still pending): reconnecting with the same requestId
  //    must return AI_CANCELLED (never issue a duplicate conflicting agents.create), and the late handle must be archived.
  let releaseCreate: () => void = () => {};
  const createGate = new Promise<void>((resolveGate) => {
    releaseCreate = resolveGate;
  });
  let markStarted: () => void = () => {};
  const started = new Promise<void>((resolveStart) => {
    markStarted = resolveStart;
  });
  const fakePending = createFakePaseo({ createGate, onCreateStart: markStarted });
  const pPending = startPlugin({ paseo: fakePending.paseo });
  try {
    const reqInput = {
      cwd: repo.cwd,
      requestId: "req-reconnect-pending",
      scope: "all" as const,
      amend: false,
      providerId: "claude",
      modelId: "claude-3.5-haiku",
    };
    const sub1 = pPending.subscribe(aiGenerateCommitSub, reqInput);
    await started;
    sub1.cancel();
    await sub1.done;

    const sub2 = pPending.subscribe(aiGenerateCommitSub, reqInput);
    assert.equal((await failure(sub2.done)).code, "AI_CANCELLED");
    assert.equal(fakePending.calls.length, 1, "reconnect of cancelled requestId must never call agents.create a second time");

    releaseCreate();
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(fakePending.archivedCount, 1, "late-resolving handle must be archived after cancellation");
  } finally {
    pPending.stop();
  }
});

test("ai.generate-commit handles non-ASCII paths, literal pathspecs, recreated staged-deletes, oversized diffs, and strict empty staged scope", async (t) => {
  const repo = repository(t);
  repo.write("reborn.txt", "original tracked line\n");
  repo.write("huge.txt", "seed\n");
  repo.write("src/[id].ts", "export const routeParam = 'old';\n");
  repo.write("说明/变更.txt", "初始内容\n");
  repo.commit("chore: seed");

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
      providerId: "claude",
      modelId: "claude-3.5-haiku",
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

    repo.git("reset");
    const subEmptyStaged = plugin.subscribe(aiGenerateCommitSub, {
      cwd: repo.cwd,
      requestId: "req-empty-staged",
      scope: "staged",
      amend: false,
      providerId: "claude",
      modelId: "claude-3.5-haiku",
    });
    assert.equal((await failure(subEmptyStaged.done)).code, "NOTHING_TO_COMMIT");
  } finally {
    plugin.stop();
  }
});

test("ai.generate-commit refuses unknown explicit provider, permission prompts, handles cancellation and timeline fallback", async (t) => {
  const repo = repository(t);
  repo.write("a.txt", "v1\n");
  repo.commit("root");
  repo.write("a.txt", "v2\n");

  // 1. Unknown explicit provider -> AI_PROVIDER_NOT_FOUND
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
    assert.equal((await failure(sub.done)).code, "AI_PROVIDER_NOT_FOUND");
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
    assert.equal((await failure(sub.done)).code, "AI_GENERATION_FAILED");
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
