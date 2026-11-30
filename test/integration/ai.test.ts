// Integration tests for Paseo-backed AI commit message generation against real Git repositories and a deterministic
// Paseo 0.18.1 fake double. Verifies catalog eligibility, owned background sandbox workspace isolation & directory
// hardening (private host-owned empty non-symlink dir, bounded provisioning deadline, late-create reconciliation,
// deleted-workspace recovery, zero workspaceAutoName prompt leaks), verified Claude adapter controls (hook suppression
// via disableAllHooks + zero-tool/MCP denial across multi-plugin SessionAttachments composition; OpenCode, Codex, and
// unknown adapters refused), long-credential (>256 chars) & cutoff-straddling redaction, large-file middle-hunk
// evidence fingerprinting, Auto expectedResolvedScope drift rejection, end-to-end deadline & bounded archive timeouts,
// and disconnect/reconnect idempotency.

import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, renameSync, rmSync, statSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test, type TestContext } from "node:test";
import { AI_FILE_MAX_CHARS } from "../../shared/limits.ts";
import { aiCatalogRpc, aiCommitContextRpc, aiGenerateCommitSub, aiModelsRpc } from "../../shared/rpc/ai.ts";
import { failure, startPlugin } from "../helpers/plugin.ts";
import { gitIn, repoAt, repository } from "../helpers/repo.ts";

function tempSandboxParent(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), "gitflux-ai-parent-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

interface RecordedCreateCall {
  viaWorkspaceId: string | null;
  options: Record<string, unknown>;
}

interface RecordedWorkspaceCreate {
  id: string;
  options: Record<string, unknown>;
}

let fakeWorkspaceSeq = 0;

function createFakePaseo(options: {
  delayMs?: number;
  responseText?: string;
  timelineFallbackText?: string;
  waitStatus?: "idle" | "error" | "permission" | "timeout";
  waitError?: string;
  hangCreate?: boolean;
  hangArchive?: boolean;
  hangWorkspaceCreateOnce?: boolean;
  workspaceCreateGateOnce?: Promise<void>;
  workspaceCreateGates?: Array<Promise<void>>;
  workspaceListPageSize?: number;
  providerOverrides?: Record<string, Record<string, unknown>>;
  configGetError?: Error;
  configGetResponse?: unknown;
  sharedCompletedReceipts?: Map<string, string>;
  sharedDeletedWorkspaces?: Set<string>;
  createGate?: Promise<void>;
  onCreateStart?: () => void;
  onCreate?: () => void;
} = {}) {
  const calls: RecordedCreateCall[] = [];
  const workspaceCreates: RecordedWorkspaceCreate[] = [];
  const archivedWorkspaceIds: string[] = [];
  const workspaces: Array<{
    id: string;
    workspaceDirectory?: string;
    background?: boolean;
    metadata?: Record<string, unknown>;
    archivingAt?: string | null;
  }> = [];
  const deletedWorkspaces = options.sharedDeletedWorkspaces ?? new Set<string>();
  const creationOperations = new Map<string, Promise<{ id: string }>>();
  const completedReceipts = options.sharedCompletedReceipts ?? new Map<string, string>();
  let archivedCount = 0;
  let autoNameTriggers = 0;
  let workspaceCreateAttempts = 0;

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
      provider: "opencode",
      status: "ready",
      enabled: true,
      source: "builtin" as const,
      label: "OpenCode",
      models: [
        {
          provider: "opencode",
          id: "openai/gpt-5-mini",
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
      provider: "opencode-custom",
      status: "ready",
      enabled: true,
      source: "custom" as const,
      label: "OpenCode Proxy",
      models: [
        {
          provider: "opencode-custom",
          id: "proxy/model",
          label: "Proxy Model",
          isDefault: true,
          isSelectable: true,
        },
      ],
    },
    {
      provider: "codex-limited",
      status: "ready",
      enabled: true,
      source: "custom" as const,
      label: "Codex Limited",
      models: [
        {
          provider: "codex-limited",
          id: "gpt-6.2-astra",
          label: "GPT-6.2 Astra",
          isDefault: true,
          isSelectable: true,
        },
      ],
    },
    {
      provider: "antigravity",
      status: "ready",
      enabled: true,
      source: "builtin" as const,
      label: "Antigravity",
      models: [
        {
          provider: "antigravity",
          id: "gemini-2.5-pro",
          label: "Gemini 2.5 Pro",
          isDefault: true,
          isSelectable: true,
        },
      ],
    },
    {
      provider: "antigravity-limited",
      status: "ready",
      enabled: true,
      source: "custom" as const,
      label: "Antigravity Limited",
      models: [
        {
          provider: "antigravity-limited",
          id: "gemini-2.5-flash",
          label: "Gemini 2.5 Flash",
          isDefault: true,
          isSelectable: true,
        },
      ],
    },
    {
      provider: "copilot",
      status: "ready",
      enabled: true,
      source: "builtin" as const,
      label: "Copilot",
      models: [
        {
          provider: "copilot",
          id: "gpt-4.1",
          label: "GPT-4.1",
          isDefault: true,
          isSelectable: true,
        },
      ],
    },
    {
      provider: "muse",
      status: "ready",
      enabled: true,
      source: "builtin" as const,
      label: "Muse Code",
      models: [
        {
          provider: "muse",
          id: "muse-sonnet",
          label: "Muse Sonnet",
          isDefault: true,
          isSelectable: true,
        },
      ],
    },
    {
      provider: "omp",
      status: "ready",
      enabled: true,
      source: "builtin" as const,
      label: "Oh My Pi",
      models: [
        {
          provider: "omp",
          id: "anthropic/claude-sonnet-4",
          label: "Claude Sonnet 4",
          isDefault: true,
          isSelectable: true,
        },
      ],
    },
    {
      provider: "pi",
      status: "ready",
      enabled: true,
      source: "builtin" as const,
      label: "Pi",
      models: [
        {
          provider: "pi",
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
    if (viaWorkspaceId !== null && deletedWorkspaces.has(viaWorkspaceId)) {
      // Exact Paseo 0.18.1 client error message (@getpaseo/client/dist/index.js:277) when a workspace is deleted.
      throw new Error(`Workspace ${viaWorkspaceId} has no available directory`);
    }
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
        if (provider === "claude" || provider === "openrouter") {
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
        if (provider === "codex" || provider === "codex-limited") {
          return {
            provider,
            modes: [
              { id: "auto", label: "Default Permissions" },
              { id: "full-access", label: "Full Access" },
            ],
            error: null,
            fetchedAt: new Date().toISOString(),
            requestId: "r4",
          };
        }
        if (provider === "opencode" || provider === "opencode-custom") {
          return {
            provider,
            modes: [
              { id: "build", label: "Build" },
              { id: "plan", label: "Plan" },
            ],
            error: null,
            fetchedAt: new Date().toISOString(),
            requestId: "r4",
          };
        }
        if (provider === "copilot") {
          return {
            provider,
            modes: [
              { id: "https://agentclientprotocol.com/protocol/session-modes#agent", label: "Agent" },
              { id: "https://agentclientprotocol.com/protocol/session-modes#plan", label: "Plan" },
              { id: "allow-all", label: "Allow All" },
            ],
            error: null,
            fetchedAt: new Date().toISOString(),
            requestId: "r4",
          };
        }
        if (provider === "antigravity" || provider === "antigravity-limited") {
          return {
            provider,
            modes: [
              { id: "full-access", label: "Full access" },
              { id: "default", label: "Default" },
            ],
            error: null,
            fetchedAt: new Date().toISOString(),
            requestId: "r4",
          };
        }
        if (provider === "muse") {
          return {
            provider,
            modes: [
              { id: "onRequest", label: "Ask" },
              { id: "denyUnmatched", label: "Strict" },
              { id: "allowAll", label: "Allow All" },
            ],
            error: null,
            fetchedAt: new Date().toISOString(),
            requestId: "r4",
          };
        }
        if (provider === "omp") {
          return {
            provider,
            modes: [
              { id: "full", label: "Full Access" },
              { id: "write", label: "Write Approval" },
              { id: "ask", label: "Always Ask" },
            ],
            error: null,
            fetchedAt: new Date().toISOString(),
            requestId: "r4",
          };
        }
        if (provider === "pi") {
          return { provider, modes: [], error: null, fetchedAt: new Date().toISOString(), requestId: "r4" };
        }
        if (provider === "unrestricted") {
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
        if (options.configGetError) throw options.configGetError;
        if (options.configGetResponse !== undefined) return options.configGetResponse;
        return {
          requestId: "r3",
          config: {
            providerOverrides: {
              openrouter: { extends: "claude" },
              "codex-limited": { extends: "codex" },
              "opencode-custom": { extends: "opencode" },
              "antigravity-limited": { extends: "acp" },
              ...(options.providerOverrides ?? {}),
            },
          },
        };
      },
    },
    workspaces: {
      async list(listOpts?: { page?: { limit?: number; cursor?: string } }) {
        const pageSize = options.workspaceListPageSize ?? listOpts?.page?.limit ?? 200;
        const offset = listOpts?.page?.cursor ? Number(listOpts.page.cursor) : 0;
        const pageEntries = workspaces.slice(offset, offset + pageSize);
        const nextOffset = offset + pageEntries.length;
        const hasMore = nextOffset < workspaces.length;
        return {
          entries: [...pageEntries],
          requestId: "r5",
          pageInfo: { hasMore, nextCursor: hasMore ? String(nextOffset) : null },
        };
      },
      create(wsOpts: Record<string, unknown>): Promise<{ id: string }> {
        const key = typeof wsOpts.idempotencyKey === "string" ? wsOpts.idempotencyKey : null;
        // Mirror Paseo 0.18.1 CreationClient.start() (@getpaseo/client/dist/creation/index.js:63):
        // reusing an idempotencyKey returns the exact same in-flight promise (including a hung one).
        if (key && creationOperations.has(key)) {
          return creationOperations.get(key)!;
        }
        const op = (async () => {
          // Mirror Paseo 0.18.1 VoiceAssistantWebSocketServer.validateCompletedCreation (websocket-server.js:324):
          // reusing a completed receipt whose workspace was deleted throws instead of creating a new workspace.
          if (key && completedReceipts.has(key)) {
            const receiptId = completedReceipts.get(key)!;
            if (deletedWorkspaces.has(receiptId) || !workspaces.some((ws) => ws.id === receiptId)) {
              throw new Error("Previously created workspace no longer exists");
            }
            return { id: receiptId };
          }
          const attempt = ++workspaceCreateAttempts;
          // Mirror Paseo 0.18.1 session.js:5774: workspace.create with agent or firstAgentContext schedules auto-naming.
          if (wsOpts.agent !== undefined || wsOpts.firstAgentContext !== undefined || wsOpts.prompt !== undefined) {
            autoNameTriggers += 1;
          }
          if (attempt === 1 && options.hangWorkspaceCreateOnce) {
            await new Promise<void>(() => {});
          }
          if (attempt === 1 && options.workspaceCreateGateOnce) {
            await options.workspaceCreateGateOnce;
          }
          const gate = options.workspaceCreateGates?.[attempt - 1];
          if (gate) {
            await gate;
          }
          const id = `sandbox-ws-${++fakeWorkspaceSeq}`;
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
          if (key) completedReceipts.set(key, id);
          return { id };
        })();
        if (key) creationOperations.set(key, op);
        return op;
      },
      async archive(workspaceId: string) {
        archivedWorkspaceIds.push(workspaceId);
        const target = workspaces.find((ws) => ws.id === workspaceId);
        if (target) target.archivingAt = new Date().toISOString();
        return { requestId: "r-arch", workspaceId, archivedAt: new Date().toISOString(), error: null };
      },
      ref(workspaceId: string) {
        return {
          agents: { create: makeCreate(workspaceId) },
          archive: async () => paseo.workspaces.archive(workspaceId),
        };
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
    archivedWorkspaceIds,
    workspaces,
    deleteWorkspace(id: string) {
      deletedWorkspaces.add(id);
      const idx = workspaces.findIndex((ws) => ws.id === id);
      if (idx >= 0) workspaces.splice(idx, 1);
    },
    get archivedCount() {
      return archivedCount;
    },
    get autoNameTriggers() {
      return autoNameTriggers;
    },
    get workspaceCreateAttempts() {
      return workspaceCreateAttempts;
    },
  };
}

test("ai.catalog degrades cleanly without Paseo and reports commit eligibility for built-in & custom providers", async () => {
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
    const byId = new Map(catalog.providers.map((p) => [p.id, p]));
    assert.equal(byId.get("openrouter")?.source, "custom");
    assert.equal(byId.get("openrouter")?.models[0]?.id, "anthropic/claude-3.5-haiku");

    for (const id of [
      "claude",
      "openrouter",
      "codex",
      "codex-limited",
      "opencode",
      "opencode-custom",
      "antigravity",
      "antigravity-limited",
      "copilot",
      "muse",
      "omp",
      "pi",
      "unrestricted",
    ]) {
      assert.equal(byId.get(id)?.commitEligible, true, `${id} must be eligible for commit generation`);
      assert.equal(byId.get(id)?.ineligibleReason, null, `${id} must have no ineligible reason`);
    }

    const live = await plugin.call(aiModelsRpc, { providerId: "openrouter" });
    assert.equal(live.models[0]?.id, "anthropic/claude-3.5-haiku");
  } finally {
    plugin.stop();
  }
});

test("ai.generate-commit reuses one verified private sandbox workspace, isolates hooks & tools across multi-plugin launches, and replays by requestId", async (t) => {
  const repo = repository(t);
  const sandboxParent = tempSandboxParent(t);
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
  const plugin = startPlugin({ paseo: fake.paseo, aiSandboxParentDir: sandboxParent });
  try {
    // Simulate Paseo's real SessionAttachments.composeLaunch with a second contributing plugin attaching MCP servers & tools.
    const openHooks = plugin.hooks.get("agent.open.before") ?? [];
    assert.equal(openHooks.length, 1);
    const otherPluginOutput = {
      labels: { plugin: "gitflux", task: "commit-message" },
      tools: [{ name: "other_tool" }],
      mcpServers: { otherMcp: { type: "stdio", command: "other-mcp" } },
      appendSystemPrompt: ["injected-before-gitflux"],
    };
    const gitfluxOutput = (await openHooks[0]!({
      request: { ...otherPluginOutput, tools: [], mcpServers: {} },
    }, {})) as { appendSystemPrompt: string[] };
    assert.deepEqual(gitfluxOutput.appendSystemPrompt, []);
    // Paseo unions all plugins' tools & mcpServers after hooks finish: otherMcp survives into composed launch.
    const composedMcpServers = { ...otherPluginOutput.mcpServers };
    assert.ok("otherMcp" in composedMcpServers);

    const ctxAuto = await plugin.call(aiCommitContextRpc, { cwd: repo.cwd, scope: "auto", amend: false, includeUntrackedContent: true });
    assert.equal(ctxAuto.resolvedScope, "staged");
    assert.equal(ctxAuto.totalFiles, 1);

    // 1. Custom provider extending Claude: runs inside owned background sandbox workspace (NEVER user workspaceId!).
    const stagedInput = {
      cwd: repo.cwd,
      requestId: "req-staged-1",
      workspaceId: "wks_user_real_repo",
      scope: "auto" as const,
      expectedResolvedScope: "staged" as const,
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
      modeId?: string;
      toolPolicy?: { preapproved?: unknown[] };
      mcpServers?: Record<string, unknown>;
      options?: {
        fast_mode?: boolean;
        ultracode?: boolean;
        allowedTools?: string[];
        disallowedTools?: string[];
        additionalDirectories?: string[];
        extraArgs?: Record<string, string | null>;
        settings?: { permissions?: { allow?: string[]; ask?: string[]; deny?: string[] } };
      };
    };
    assert.equal(cfg.provider, "openrouter/anthropic/claude-3.5-haiku");
    assert.equal(cfg.modeId, "plan");
    assert.deepEqual(cfg.toolPolicy, { preapproved: [] });
    assert.deepEqual(cfg.mcpServers, {});
    assert.equal(cfg.options?.fast_mode, false);
    assert.equal(cfg.options?.ultracode, false);
    assert.deepEqual(cfg.options?.allowedTools, []);
    assert.deepEqual(cfg.options?.additionalDirectories, []);
    assert.ok((cfg.options?.disallowedTools ?? []).includes("mcp__*"));
    assert.ok((cfg.options?.disallowedTools ?? []).includes("Bash"));
    assert.ok((cfg.options?.disallowedTools ?? []).includes("Read"));
    // Setting ultracode=false forces Paseo's buildSettingsOptions to fold extraArgs.settings into Options.settings even
    // when host provider defaults supply a nonempty options.settings, while explicit settings.permissions wipes host allowlists.
    assert.deepEqual(cfg.options?.settings?.permissions?.allow, []);
    assert.deepEqual(cfg.options?.settings?.permissions?.ask, []);
    assert.ok((cfg.options?.settings?.permissions?.deny ?? []).includes("*"));
    assert.ok((cfg.options?.settings?.permissions?.deny ?? []).includes("mcp__*"));
    assert.equal(cfg.options?.extraArgs?.tools, "");
    assert.equal(cfg.options?.extraArgs?.["strict-mcp-config"], null);
    assert.equal(cfg.options?.extraArgs?.["no-session-persistence"], null);
    assert.equal(cfg.options?.extraArgs?.name, "GitFlux commit message");
    const inlineSettings = JSON.parse(String(cfg.options?.extraArgs?.settings ?? "{}")) as {
      disableAllHooks?: boolean;
      disableBundledSkills?: boolean;
      enableAllProjectMcpServers?: boolean;
      autoMemoryEnabled?: boolean;
      env?: Record<string, string>;
      permissions?: { allow?: string[]; ask?: string[]; deny?: string[] };
    };
    assert.equal(inlineSettings.disableAllHooks, true, "UserPromptSubmit and all non-managed Claude hooks must be disabled");
    assert.equal(inlineSettings.disableBundledSkills, true);
    assert.equal(inlineSettings.enableAllProjectMcpServers, false);
    assert.equal(inlineSettings.autoMemoryEnabled, false);
    assert.equal(inlineSettings.env?.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC, "1");
    assert.equal(inlineSettings.env?.CLAUDE_CODE_DISABLE_TERMINAL_TITLE, "1");
    assert.equal(inlineSettings.env?.ANTHROPIC_SMALL_FAST_MODEL, "anthropic/claude-3.5-haiku");
    assert.equal(inlineSettings.env?.ANTHROPIC_DEFAULT_HAIKU_MODEL, "anthropic/claude-3.5-haiku");
    // Denying "*" and "mcp__*" at the Claude adapter layer blocks tools from both Paseo and otherMcp!
    assert.deepEqual(inlineSettings.permissions?.allow, []);
    assert.ok((inlineSettings.permissions?.deny ?? []).includes("*"));
    assert.ok((inlineSettings.permissions?.deny ?? []).includes("mcp__*"));

    assert.equal(fake.calls[0]?.options.background, true);
    assert.equal(fake.calls[0]?.options.autoArchive, true);
    const promptText = String(fake.calls[0]?.options.prompt ?? "");
    assert.match(promptText, /<user_instructions>[\s\S]*TICKET-77[\s\S]*<\/user_instructions>/);
    assert.ok(!promptText.includes("ghp_123456789012345678901234567890"), "token must be redacted from diff");
    assert.equal(fake.archivedCount, 1);

    // 2. Second generation reuses the SAME owned sandbox workspace.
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

test("ai.generate-commit supports all Paseo providers with per-adapter options, rejects scope drift, enforces privacy & fail-closed settings", async (t) => {
  const repo = repository(t);
  const sandboxParent = tempSandboxParent(t);
  repo.write("a.txt", "v1\n");
  repo.commit("root");
  repo.write("a.txt", "v2\n");
  repo.write("untracked.txt", "PRIVATE_UNTRACKED_PAYLOAD\n");

  const fake = createFakePaseo();
  const plugin = startPlugin({ paseo: fake.paseo, aiSandboxParentDir: sandboxParent });
  try {
    // 1. Every Paseo provider family (built-in, plugin, derived, ACP, generic) launches with its exact adapter contract.
    const providerCases: ReadonlyArray<{
      providerId: string;
      modelId: string;
      expectedModeId: string | undefined;
      expectToolPolicy: boolean;
      expectInlineSystemPrompt: boolean;
      expectedOptions: Record<string, unknown> | undefined;
    }> = [
      {
        providerId: "codex",
        modelId: "gpt-5-mini",
        expectedModeId: "auto",
        expectToolPolicy: true,
        expectInlineSystemPrompt: false,
        expectedOptions: {
          plan_mode: true,
          approval_policy: "never",
          sandbox_mode: "read-only",
          web_search: "disabled",
          features: { multi_agent_v2: false },
        },
      },
      {
        providerId: "codex-limited",
        modelId: "gpt-6.2-astra",
        expectedModeId: "auto",
        expectToolPolicy: true,
        expectInlineSystemPrompt: false,
        expectedOptions: {
          plan_mode: true,
          approval_policy: "never",
          sandbox_mode: "read-only",
          web_search: "disabled",
          features: { multi_agent_v2: false },
        },
      },
      {
        providerId: "opencode",
        modelId: "openai/gpt-5-mini",
        expectedModeId: "plan",
        expectToolPolicy: true,
        expectInlineSystemPrompt: false,
        expectedOptions: { auto_accept: false, permission: "deny" },
      },
      {
        providerId: "opencode-custom",
        modelId: "proxy/model",
        expectedModeId: "plan",
        expectToolPolicy: true,
        expectInlineSystemPrompt: false,
        expectedOptions: { auto_accept: false, permission: "deny" },
      },
      {
        providerId: "antigravity",
        modelId: "gemini-2.5-pro",
        expectedModeId: "default",
        expectToolPolicy: false,
        expectInlineSystemPrompt: true,
        expectedOptions: undefined,
      },
      {
        providerId: "antigravity-limited",
        modelId: "gemini-2.5-flash",
        expectedModeId: "default",
        expectToolPolicy: false,
        expectInlineSystemPrompt: true,
        expectedOptions: {
          auto_accept: false,
          clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
        },
      },
      {
        providerId: "copilot",
        modelId: "gpt-4.1",
        expectedModeId: "https://agentclientprotocol.com/protocol/session-modes#plan",
        expectToolPolicy: false,
        expectInlineSystemPrompt: true,
        expectedOptions: {
          auto_accept: false,
          clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
        },
      },
      {
        providerId: "muse",
        modelId: "muse-sonnet",
        expectedModeId: "denyUnmatched",
        expectToolPolicy: false,
        expectInlineSystemPrompt: false,
        expectedOptions: { sandbox: { enabled: true }, trustWorkspace: false },
      },
      {
        providerId: "omp",
        modelId: "anthropic/claude-sonnet-4",
        expectedModeId: "ask",
        expectToolPolicy: false,
        expectInlineSystemPrompt: false,
        expectedOptions: {
          fast_mode: false,
          smolModel: "anthropic/claude-sonnet-4",
          slowModel: "anthropic/claude-sonnet-4",
          planModel: "anthropic/claude-sonnet-4",
        },
      },
      {
        providerId: "pi",
        modelId: "anthropic/claude-3.5-haiku",
        expectedModeId: undefined,
        expectToolPolicy: false,
        expectInlineSystemPrompt: false,
        expectedOptions: undefined,
      },
      {
        providerId: "unrestricted",
        modelId: "wild-model",
        expectedModeId: "plan",
        expectToolPolicy: false,
        expectInlineSystemPrompt: true,
        expectedOptions: undefined,
      },
    ];

    for (const tc of providerCases) {
      const sub = plugin.subscribe(aiGenerateCommitSub, {
        cwd: repo.cwd,
        requestId: `req-provider-${tc.providerId}`,
        scope: "all",
        amend: false,
        providerId: tc.providerId,
        modelId: tc.modelId,
      });
      await sub.done;
      const res = sub.events.find((e) => e.type === "result");
      assert.ok(res && res.type === "result", `${tc.providerId} must succeed`);
      assert.equal(res.provider, tc.providerId);
      assert.equal(res.model, tc.modelId);

      const call = fake.calls.at(-1)!;
      const cfg = call.options.config as {
        provider?: string;
        modeId?: string;
        toolPolicy?: unknown;
        systemPrompt?: string;
        options?: Record<string, unknown>;
      };
      const promptText = String(call.options.prompt ?? "");
      assert.equal(cfg.provider, `${tc.providerId}/${tc.modelId}`);
      assert.equal(cfg.modeId, tc.expectedModeId, `${tc.providerId} modeId mismatch`);
      if (tc.expectToolPolicy) {
        assert.deepEqual(cfg.toolPolicy, { preapproved: [] }, `${tc.providerId} must pass empty toolPolicy`);
      } else {
        assert.equal(cfg.toolPolicy, undefined, `${tc.providerId} must omit toolPolicy`);
      }
      if (tc.expectInlineSystemPrompt) {
        assert.equal(cfg.systemPrompt, undefined, `${tc.providerId} must omit config.systemPrompt when inlined`);
        assert.ok(promptText.startsWith("<system_instructions>\n"), `${tc.providerId} must inline <system_instructions>`);
      } else {
        assert.ok((cfg.systemPrompt ?? "").includes("GitFlux"), `${tc.providerId} must pass config.systemPrompt`);
        assert.equal(promptText.includes("<system_instructions>"), false, `${tc.providerId} must not duplicate system prompt`);
      }
      assert.deepEqual(cfg.options, tc.expectedOptions, `${tc.providerId} options mismatch`);
      if (tc.providerId === "codex" || tc.providerId === "codex-limited") {
        assert.ok(call.options.outputSchema, `${tc.providerId} should pass native outputSchema`);
      } else {
        assert.equal(call.options.outputSchema, undefined, `${tc.providerId} must omit outputSchema to avoid tool-call schema shims`);
      }
    }

    const callsAfterMatrix = fake.calls.length;
    assert.equal(callsAfterMatrix, providerCases.length);

    // 2. expectedResolvedScope mismatch rejects with STALE_STATE BEFORE invoking any model!
    // Currently nothing is staged -> auto resolves to "all", so expecting "staged" must reject.
    const subExpectStaged = plugin.subscribe(aiGenerateCommitSub, {
      cwd: repo.cwd,
      requestId: "req-drift-staged",
      scope: "auto",
      expectedResolvedScope: "staged",
      amend: false,
    });
    assert.equal((await failure(subExpectStaged.done)).code, "STALE_STATE");
    assert.equal(fake.calls.length, callsAfterMatrix);

    // Stage a.txt -> auto now resolves to "staged", so stale UI expecting "all" must reject before collecting/sending.
    repo.git("add", "a.txt");
    const subExpectAll = plugin.subscribe(aiGenerateCommitSub, {
      cwd: repo.cwd,
      requestId: "req-drift-all",
      scope: "auto",
      expectedResolvedScope: "all",
      amend: false,
    });
    assert.equal((await failure(subExpectAll.done)).code, "STALE_STATE");
    assert.equal(fake.calls.length, callsAfterMatrix);
    repo.git("reset");

    // 3. Host saved includeUntrackedContent=false overrides client requesting true (auto selects Claude first).
    plugin.settings.get("ai")!.set({ includeUntrackedContent: false });
    const subPrivate = plugin.subscribe(aiGenerateCommitSub, {
      cwd: repo.cwd,
      requestId: "req-private",
      scope: "all",
      amend: false,
      includeUntrackedContent: true,
    });
    await subPrivate.done;
    assert.equal(fake.calls.length, callsAfterMatrix + 1);
    const autoCfg = fake.calls.at(-1)?.options.config as { provider?: string };
    assert.equal(autoCfg.provider, "claude/claude-3.5-haiku");
    const privatePrompt = String(fake.calls.at(-1)?.options.prompt ?? "");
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
    assert.equal(fake.calls.length, callsAfterMatrix + 1);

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
    assert.equal(fake.calls.length, callsAfterMatrix + 1);
  } finally {
    plugin.stop();
  }
});

test("ai.generate-commit redacts sensitive dirs, renames, >256-char closed JSON/YAML secrets, and cutoff-straddling credentials", async (t) => {
  const repo = repository(t);
  const sandboxParent = tempSandboxParent(t);
  repo.write("secrets/prod.yaml", 'db_password: "RENAMED_SECRET_VALUE_222"\n');
  repo.write("tracked-cutoff.txt", "header\n");
  repo.commit("chore: seed");

  const pemEdge = "-".repeat(5);
  const pad = `${"line of normal code context for commit message testing\n".repeat(72)}`;
  assert.ok(pad.length < AI_FILE_MAX_CHARS && pad.length > AI_FILE_MAX_CHARS - 250);

  const longJsonSecret = `LONGJSONPREFIX_${"x".repeat(290)}_LONGJSONSUFFIX99`;
  const longYamlSecret = `LONGYAMLPREFIX_${"y".repeat(290)}_LONGYAMLSUFFIX88`;

  repo.git("mv", "secrets/prod.yaml", "copied-notes.txt");
  repo.write("secrets/production.txt", "PROD_DIR_SECRET_111\n");
  repo.write("config/app.json", `{\n  "apiKey": "sk-live-secret-9999999999999999",\n  "client_secret": "${longJsonSecret}",\n  "enabled": true\n}\n`);
  repo.write("config/settings.yaml", `database_password: "yaml-super-secret-value-42"\nclient_secret: ${longYamlSecret}\n`);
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
  const plugin = startPlugin({ paseo: fake.paseo, aiSandboxParentDir: sandboxParent });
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
      "LONGJSONPREFIX_",
      "LONGJSONSUFFIX99",
      "LONGYAMLPREFIX_",
      "LONGYAMLSUFFIX88",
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

test("ai.commit-context fingerprints middle-hunk edits in large (>64KiB) tracked files with preserved mtime and symlink targets", async (t) => {
  const repo = repository(t);
  const headPad = `${"const headLine = 'unchanged prefix content for large file';\n".repeat(500)}`; // ~30 KiB
  const tailPad = `${"const tailLine = 'unchanged suffix content for large file';\n".repeat(500)}`; // ~30 KiB
  assert.ok(headPad.length > 25_000 && tailPad.length > 25_000);
  repo.write("large-middle.ts", `${headPad}export const middleToken = "ORIGINAL_1";\n${tailPad}`);
  repo.commit("chore: seed large file");

  // First working-tree modification in the middle hunk (past head sample and before tail sample).
  repo.write("large-middle.ts", `${headPad}export const middleToken = "VERSION_AA";\n${tailPad}`);
  const st = statSync(repo.path("large-middle.ts"));

  const fake = createFakePaseo();
  const plugin = startPlugin({ paseo: fake.paseo });
  try {
    const before = await plugin.call(aiCommitContextRpc, { cwd: repo.cwd, scope: "all", amend: false, includeUntrackedContent: true });
    // Overwrite ONLY the middle hunk with exact same byte length AND restore exact atime/mtime.
    repo.write("large-middle.ts", `${headPad}export const middleToken = "VERSION_BB";\n${tailPad}`);
    utimesSync(repo.path("large-middle.ts"), st.atime, st.mtime);
    const after = await plugin.call(aiCommitContextRpc, { cwd: repo.cwd, scope: "all", amend: false, includeUntrackedContent: true });
    assert.notEqual(
      after.fingerprint,
      before.fingerprint,
      "same-size middle-hunk edit with preserved mtime in a >64KiB tracked file must change fingerprint",
    );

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

test("ai.generate-commit validates sandbox dir integrity and recovers from hung provisioning or deleted sandbox workspace", async (t) => {
  const repo = repository(t);
  repo.write("a.txt", "v1\n");
  repo.commit("root");
  repo.write("a.txt", "v2\n");

  // 1. Non-empty sandbox directory (e.g. rogue .claude config) must be refused before spawning any agent.
  const dirtyParent = tempSandboxParent(t);
  mkdirSync(join(dirtyParent, "sandbox", ".claude"), { recursive: true });
  writeFileSync(join(dirtyParent, "sandbox", ".claude", "settings.json"), "{}");
  const fakeDirty = createFakePaseo();
  const pDirty = startPlugin({ paseo: fakeDirty.paseo, aiSandboxParentDir: dirtyParent });
  try {
    const sub = pDirty.subscribe(aiGenerateCommitSub, {
      cwd: repo.cwd,
      requestId: "req-dirty-sandbox",
      scope: "all",
      amend: false,
      providerId: "claude",
      modelId: "claude-3.5-haiku",
    });
    assert.equal((await failure(sub.done)).code, "AI_UNAVAILABLE");
    assert.equal(fakeDirty.calls.length, 0);
  } finally {
    pDirty.stop();
  }

  // 2. Symlinked sandbox directory must be refused (POSIX).
  if (process.platform !== "win32") {
    const symlinkParent = tempSandboxParent(t);
    const externalDir = tempSandboxParent(t);
    symlinkSync(externalDir, join(symlinkParent, "sandbox"));
    const fakeSym = createFakePaseo();
    const pSym = startPlugin({ paseo: fakeSym.paseo, aiSandboxParentDir: symlinkParent });
    try {
      const sub = pSym.subscribe(aiGenerateCommitSub, {
        cwd: repo.cwd,
        requestId: "req-symlink-sandbox",
        scope: "all",
        amend: false,
        providerId: "claude",
        modelId: "claude-3.5-haiku",
      });
      assert.equal((await failure(sub.done)).code, "AI_UNAVAILABLE");
      assert.equal(fakeSym.calls.length, 0);
    } finally {
      pSym.stop();
    }
  }

  // 3. Hung workspaces.create() times out cleanly without poisoning state.pending; subsequent request succeeds!
  const hungParent = tempSandboxParent(t);
  const fakeHungWs = createFakePaseo({ hangWorkspaceCreateOnce: true });
  const pHungWs = startPlugin({
    paseo: fakeHungWs.paseo,
    aiSandboxParentDir: hungParent,
    aiSandboxProvisionTimeoutMs: 80,
    aiGenerateTimeoutMs: 5_000,
  });
  try {
    const sub1 = pHungWs.subscribe(aiGenerateCommitSub, {
      cwd: repo.cwd,
      requestId: "req-hung-ws-1",
      scope: "all",
      amend: false,
      providerId: "claude",
      modelId: "claude-3.5-haiku",
    });
    assert.equal((await failure(sub1.done)).code, "TIMEOUT");

    const sub2 = pHungWs.subscribe(aiGenerateCommitSub, {
      cwd: repo.cwd,
      requestId: "req-hung-ws-2",
      scope: "all",
      amend: false,
      providerId: "claude",
      modelId: "claude-3.5-haiku",
    });
    await sub2.done;
    assert.equal(sub2.events.find((e) => e.type === "result")?.type, "result");
    assert.equal(fakeHungWs.workspaceCreates.length, 1);
  } finally {
    pHungWs.stop();
  }

  // 3b. Late-settling workspaces.create() after a provision timeout is reconciled so the next caller adopts it without duplicating.
  const lateParent = tempSandboxParent(t);
  let releaseWsCreate: () => void = () => {};
  const wsGate = new Promise<void>((resolveGate) => {
    releaseWsCreate = resolveGate;
  });
  const fakeLateWs = createFakePaseo({ workspaceCreateGateOnce: wsGate });
  const pLateWs = startPlugin({
    paseo: fakeLateWs.paseo,
    aiSandboxParentDir: lateParent,
    aiSandboxProvisionTimeoutMs: 60,
    aiGenerateTimeoutMs: 5_000,
  });
  try {
    const sub1 = pLateWs.subscribe(aiGenerateCommitSub, {
      cwd: repo.cwd,
      requestId: "req-late-ws-1",
      scope: "all",
      amend: false,
      providerId: "claude",
      modelId: "claude-3.5-haiku",
    });
    assert.equal((await failure(sub1.done)).code, "TIMEOUT");
    releaseWsCreate();
    await new Promise((r) => setTimeout(r, 30));

    const sub2 = pLateWs.subscribe(aiGenerateCommitSub, {
      cwd: repo.cwd,
      requestId: "req-late-ws-2",
      scope: "all",
      amend: false,
      providerId: "claude",
      modelId: "claude-3.5-haiku",
    });
    await sub2.done;
    assert.equal(sub2.events.find((e) => e.type === "result")?.type, "result");
    assert.equal(fakeLateWs.workspaceCreates.length, 1, "reconciled late workspace must be adopted without duplicate creation");
  } finally {
    pLateWs.stop();
  }

  // 4. Deleted cached sandbox workspace throwing "Workspace <id> has no available directory" recovers cleanly!
  const recoveryParent = tempSandboxParent(t);
  const fakeRecover = createFakePaseo();
  const pRecover = startPlugin({ paseo: fakeRecover.paseo, aiSandboxParentDir: recoveryParent });
  try {
    const sub1 = pRecover.subscribe(aiGenerateCommitSub, {
      cwd: repo.cwd,
      requestId: "req-recover-1",
      scope: "all",
      amend: false,
      providerId: "claude",
      modelId: "claude-3.5-haiku",
    });
    await sub1.done;
    assert.equal(fakeRecover.workspaceCreates.length, 1);
    const firstWsId = fakeRecover.workspaceCreates[0]!.id;

    // Simulate external deletion of the cached sandbox workspace.
    fakeRecover.deleteWorkspace(firstWsId);

    const sub2 = pRecover.subscribe(aiGenerateCommitSub, {
      cwd: repo.cwd,
      requestId: "req-recover-2",
      scope: "all",
      amend: false,
      providerId: "claude",
      modelId: "claude-3.5-haiku",
    });
    await sub2.done;
    assert.equal(sub2.events.find((e) => e.type === "result")?.type, "result");
    assert.equal(fakeRecover.workspaceCreates.length, 2, "deleted sandbox workspace must be re-provisioned");
    assert.equal(fakeRecover.calls.at(-1)?.viaWorkspaceId, fakeRecover.workspaceCreates[1]!.id);
  } finally {
    pRecover.stop();
  }
});

test("ai.generate-commit enforces end-to-end deadline on hung create/archive and prevents reconnect idempotency conflicts", async (t) => {
  const repo = repository(t);
  const sandboxParent = tempSandboxParent(t);
  repo.write("a.txt", "v1\n");
  repo.commit("root");
  repo.write("a.txt", "v2\n");

  // 1. Never-resolving agents.create() hits TIMEOUT at aiGenerateTimeoutMs and releases capacity.
  const fakeHungCreate = createFakePaseo({ hangCreate: true });
  const pHungCreate = startPlugin({
    paseo: fakeHungCreate.paseo,
    aiSandboxParentDir: sandboxParent,
    aiGenerateTimeoutMs: 120,
    aiArchiveTimeoutMs: 80,
  });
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
  const pHungArchive = startPlugin({
    paseo: fakeHungArchive.paseo,
    aiSandboxParentDir: sandboxParent,
    aiGenerateTimeoutMs: 5_000,
    aiArchiveTimeoutMs: 80,
  });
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
  const pPending = startPlugin({ paseo: fakePending.paseo, aiSandboxParentDir: sandboxParent });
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
  const sandboxParent = tempSandboxParent(t);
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
  const plugin = startPlugin({ paseo: fake.paseo, aiSandboxParentDir: sandboxParent });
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
  const sandboxParent = tempSandboxParent(t);
  repo.write("a.txt", "v1\n");
  repo.commit("root");
  repo.write("a.txt", "v2\n");

  // 1. Unknown explicit provider -> AI_PROVIDER_NOT_FOUND
  const fakeUnknown = createFakePaseo();
  const pUnknown = startPlugin({ paseo: fakeUnknown.paseo, aiSandboxParentDir: sandboxParent });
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
  const pPerm = startPlugin({ paseo: fakePerm.paseo, aiSandboxParentDir: sandboxParent });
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
  const pSlow = startPlugin({ paseo: fakeSlow.paseo, aiSandboxParentDir: sandboxParent });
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
  const pTimeline = startPlugin({ paseo: fakeTimeline.paseo, aiSandboxParentDir: sandboxParent });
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

test("ai Round 4 hardening: quoted-quote redaction, overlapping retry archiving, paginated workspace lookup, scopeOnly probe, and host extraArgs enforcement", async (t) => {
  const repo = repository(t);
  repo.write("tracked.json", '{"ok": true}\n');
  repo.commit("init");

  // 1. Tracked and untracked JSON/YAML credentials containing apostrophes or escaped quotes never leak into outbound prompts.
  repo.write(
    "tracked.json",
    '{"client_secret": "don\'t-leak-tracked-apo", "api_key": "part1\\"escaped-tracked-tail-999", "ok": true}\n',
  );
  repo.write(
    "untracked-config.json",
    '{"client_secret": "don\'t-leak-untracked-apo", "password": "head\\"escaped-untracked-tail-777", "safe": 1}\n',
  );
  // Untracked symlink pointing outside repository must be ignored without reading external bytes.
  const outsideFile = join(tempSandboxParent(t), "outside-secret.txt");
  writeFileSync(outsideFile, "OUTSIDE_SYMLINK_SECRET_DATA_12345\n", "utf8");
  let symlinkCreated = false;
  try {
    symlinkSync(outsideFile, join(repo.cwd, "escape-link.txt"));
    symlinkCreated = true;
  } catch {
    // Windows without symlink privileges
  }

  const sandboxParent1 = tempSandboxParent(t);
  const fakeRedact = createFakePaseo();
  const pRedact = startPlugin({ paseo: fakeRedact.paseo, aiSandboxParentDir: sandboxParent1 });
  try {
    // Verify scopeOnly lightweight probe skips fingerprinting while returning authoritative counts.
    const probe = await pRedact.call(aiCommitContextRpc, {
      cwd: repo.cwd,
      scope: "auto",
      amend: false,
      includeUntrackedContent: true,
      scopeOnly: true,
    });
    assert.equal(probe.resolvedScope, "all");
    assert.equal(probe.fingerprint, "");
    assert.ok(probe.totalFiles >= 2);
    assert.equal(probe.filesIncluded, 0);

    const sub = pRedact.subscribe(aiGenerateCommitSub, {
      cwd: repo.cwd,
      requestId: "req-r4-redact",
      scope: "all",
      amend: false,
      providerId: "claude",
      modelId: "claude-sonnet-4-6",
      includeUntrackedContent: true,
    });
    await sub.done;
    assert.equal(fakeRedact.calls.length, 1);
    const promptSent = String(fakeRedact.calls[0]?.options.prompt ?? "");
    for (const leaked of [
      "tracked-apo",
      "escaped-tracked-tail-999",
      "untracked-apo",
      "escaped-untracked-tail-777",
      "OUTSIDE_SYMLINK_SECRET_DATA_12345",
    ]) {
      assert.equal(promptSent.includes(leaked), false, `expected ${leaked} to stay out of outbound prompt`);
    }
    if (symlinkCreated) {
      assert.equal(promptSent.includes("OUTSIDE_SYMLINK_SECRET_DATA_12345"), false);
    }

    // Verify P0 #1/#2 launch options: static title, ultracode/fast_mode forced false, permissions.allow=[], and model env pinning.
    const cfg = fakeRedact.calls[0]?.options.config as { options?: Record<string, unknown> };
    assert.equal(cfg.options?.ultracode, false);
    assert.equal(cfg.options?.fast_mode, false);
    const topSettings = cfg.options?.settings as { permissions?: { allow?: string[]; deny?: string[] } };
    assert.deepEqual(topSettings?.permissions?.allow, []);
    assert.ok(topSettings?.permissions?.deny?.includes("*"));
    const extraArgs = cfg.options?.extraArgs as Record<string, string | null>;
    assert.equal(extraArgs.name, "GitFlux commit message");
    assert.equal(extraArgs["no-session-persistence"], null);
    const inlineSettings = JSON.parse(String(extraArgs.settings)) as {
      disableAllHooks?: boolean;
      env?: Record<string, string>;
    };
    assert.equal(inlineSettings.disableAllHooks, true);
    assert.equal(inlineSettings.env?.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC, "1");
    assert.equal(inlineSettings.env?.CLAUDE_CODE_DISABLE_TERMINAL_TITLE, "1");
    assert.equal(inlineSettings.env?.ANTHROPIC_SMALL_FAST_MODEL, "claude-sonnet-4-6");
    assert.equal(inlineSettings.env?.ANTHROPIC_DEFAULT_HAIKU_MODEL, "claude-sonnet-4-6");
  } finally {
    pRedact.stop();
  }

  // 2. Overlapping provisioning retries where retry B succeeds BEFORE timed-out A settles:
  //    B becomes canonical, late A is archived as duplicate, and retries use distinct per-attempt idempotencyKeys.
  const overlapParent = tempSandboxParent(t);
  let releaseA: () => void = () => {};
  const gateA = new Promise<void>((resolveGate) => {
    releaseA = resolveGate;
  });
  const fakeOverlap = createFakePaseo({ workspaceCreateGateOnce: gateA });
  const pOverlap = startPlugin({
    paseo: fakeOverlap.paseo,
    aiSandboxParentDir: overlapParent,
    aiSandboxProvisionTimeoutMs: 60,
    aiGenerateTimeoutMs: 5_000,
  });
  try {
    const subA = pOverlap.subscribe(aiGenerateCommitSub, {
      cwd: repo.cwd,
      requestId: "req-overlap-a",
      scope: "all",
      amend: false,
      providerId: "claude",
      modelId: "claude-3.5-haiku",
    });
    assert.equal((await failure(subA.done)).code, "TIMEOUT");

    // Start retry B BEFORE releasing timed-out attempt A!
    const subB = pOverlap.subscribe(aiGenerateCommitSub, {
      cwd: repo.cwd,
      requestId: "req-overlap-b",
      scope: "all",
      amend: false,
      providerId: "claude",
      modelId: "claude-3.5-haiku",
    });
    await subB.done;
    assert.equal(subB.events.find((e) => e.type === "result")?.type, "result");
    assert.equal(fakeOverlap.workspaceCreates.length, 1);
    const winnerId = fakeOverlap.workspaceCreates[0]!.id;

    // Now release attempt A: it creates a second workspace which must be archived immediately, keeping winnerId canonical.
    releaseA();
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(fakeOverlap.workspaceCreates.length, 2);
    const lateDuplicateId = fakeOverlap.workspaceCreates[1]!.id;
    assert.notEqual(lateDuplicateId, winnerId);
    assert.notEqual(
      fakeOverlap.workspaceCreates[0]!.options.idempotencyKey,
      fakeOverlap.workspaceCreates[1]!.options.idempotencyKey,
      "retries after timeout must use distinct idempotencyKeys so Paseo CreationClient does not return the hung promise",
    );
    assert.ok(fakeOverlap.archivedWorkspaceIds.includes(lateDuplicateId), "late duplicate workspace must be archived");

    // Subsequent generation must still use winnerId (not the archived duplicate).
    const subC = pOverlap.subscribe(aiGenerateCommitSub, {
      cwd: repo.cwd,
      requestId: "req-overlap-c",
      scope: "all",
      amend: false,
      providerId: "claude",
      modelId: "claude-3.5-haiku",
    });
    await subC.done;
    assert.equal(fakeOverlap.calls.at(-1)?.viaWorkspaceId, winnerId);
  } finally {
    pOverlap.stop();
  }

  // 3. Existing owned sandbox workspace on a later page of workspaces.list() is discovered without creating a duplicate,
  //    even when Paseo stored an un-canonicalized path (e.g. Windows 8.3 short path or macOS /var symlink).
  const pagedParent = tempSandboxParent(t);
  const pagedSandboxDir = join(pagedParent, "sandbox");
  mkdirSync(pagedSandboxDir, { recursive: true, mode: 0o700 });
  const fakePaged = createFakePaseo({ workspaceListPageSize: 2 });
  fakePaged.workspaces.push(
    { id: "other-ws-1", workspaceDirectory: "/tmp/other-1", background: false, metadata: {}, archivingAt: null },
    { id: "other-ws-2", workspaceDirectory: "/tmp/other-2", background: false, metadata: {}, archivingAt: null },
    { id: "other-ws-3", workspaceDirectory: "/tmp/other-3", background: true, metadata: {}, archivingAt: null },
    {
      id: "preexisting-sandbox-page-2",
      workspaceDirectory: pagedSandboxDir,
      background: true,
      metadata: { "gitflux.aiSandbox": true },
      archivingAt: null,
    },
  );
  const pPaged = startPlugin({ paseo: fakePaged.paseo, aiSandboxParentDir: pagedParent });
  try {
    const sub = pPaged.subscribe(aiGenerateCommitSub, {
      cwd: repo.cwd,
      requestId: "req-paged-ws",
      scope: "all",
      amend: false,
      providerId: "claude",
      modelId: "claude-3.5-haiku",
    });
    await sub.done;
    assert.equal(fakePaged.workspaceCreates.length, 0, "must discover existing sandbox on page 2 without creating a duplicate");
    assert.equal(fakePaged.calls[0]?.viaWorkspaceId, "preexisting-sandbox-page-2");
  } finally {
    pPaged.stop();
  }

  // 4. Host extraArgs or settings keys that GitFlux cannot safely override are rejected with ineligibleCode.
  const fakeHostOverride = createFakePaseo({
    providerOverrides: {
      claude: {
        options: {
          extraArgs: { "mcp-config": "/tmp/host-mcp.json" },
        },
      },
      openrouter: {
        extends: "claude",
      },
    },
  });
  const pHostOverride = startPlugin({ paseo: fakeHostOverride.paseo, aiSandboxParentDir: tempSandboxParent(t) });
  try {
    const cat = await pHostOverride.call(aiCatalogRpc, { cwd: repo.cwd });
    const claudeEntry = cat.providers.find((p) => p.id === "claude");
    const openrouterEntry = cat.providers.find((p) => p.id === "openrouter");
    const codexEntry = cat.providers.find((p) => p.id === "codex");
    const opencodeEntry = cat.providers.find((p) => p.id === "opencode");
    assert.equal(claudeEntry?.commitEligible, false);
    assert.equal(claudeEntry?.ineligibleCode, "unsupported_host_override");
    assert.equal(openrouterEntry?.commitEligible, false);
    assert.equal(openrouterEntry?.ineligibleCode, "unsupported_host_override");
    assert.equal(codexEntry?.commitEligible, true);
    assert.equal(opencodeEntry?.commitEligible, true);

    const sub = pHostOverride.subscribe(aiGenerateCommitSub, {
      cwd: repo.cwd,
      requestId: "req-host-override-blocked",
      scope: "all",
      amend: false,
      providerId: "claude",
      modelId: "claude-3.5-haiku",
    });
    assert.equal((await failure(sub.done)).code, "AI_UNAVAILABLE");
    assert.equal(fakeHostOverride.calls.length, 0);
  } finally {
    pHostOverride.stop();
  }

  const fakeHostSettingsOverride = createFakePaseo({
    providerOverrides: {
      claude: {
        options: {
          settings: { sandbox: { enabled: false }, disableAllHooks: false },
        },
      },
    },
  });
  const pHostSettingsOverride = startPlugin({ paseo: fakeHostSettingsOverride.paseo, aiSandboxParentDir: tempSandboxParent(t) });
  try {
    const cat = await pHostSettingsOverride.call(aiCatalogRpc, { cwd: repo.cwd });
    const claudeEntry = cat.providers.find((p) => p.id === "claude");
    assert.equal(claudeEntry?.commitEligible, false);
    assert.equal(claudeEntry?.ineligibleCode, "unsupported_host_override");
  } finally {
    pHostSettingsOverride.stop();
  }
});

test("ai Round 5 hardening: legacy params & derived precedence, fail-closed config.get, multiline YAML/quoted redaction across clip, CreationClient/receipt recovery, and opted-out untracked budget", async (t) => {
  const repo = repository(t);
  repo.write("config/app.yaml", "app:\n  name: demo\n");
  repo.write("src/tracked.ts", "export const value = 1;\n");
  repo.commit("init");

  // 1. P0 #1: Legacy `params.extraArgs` rejected; derived provider with own clean `options` succeeds (whole-record
  //    replacement); derived provider without own options/params inherits parent's blocked `params`; failed/malformed
  //    `paseo.config.get()` fails closed with `unverified_host_config` and zero agent creations.
  const fakeParamsPrecedence = createFakePaseo({
    providerOverrides: {
      claude: {
        params: {
          extraArgs: { "mcp-config": "/tmp/legacy-params-mcp.json" },
        },
      },
      openrouter: {
        extends: "claude",
        options: {
          settings: { sandbox: { enabled: false } },
        },
      },
    },
  });
  const pParams = startPlugin({ paseo: fakeParamsPrecedence.paseo, aiSandboxParentDir: tempSandboxParent(t) });
  try {
    repo.write("src/tracked.ts", "export const value = 2;\n");
    const cat = await pParams.call(aiCatalogRpc, { cwd: repo.cwd });
    assert.equal(cat.providers.find((p) => p.id === "claude")?.commitEligible, false);
    assert.equal(cat.providers.find((p) => p.id === "claude")?.ineligibleCode, "unsupported_host_override");
    assert.equal(
      cat.providers.find((p) => p.id === "openrouter")?.commitEligible,
      true,
      "derived provider with its own clean options replaces parent params record cleanly",
    );

    // Claude with legacy params.extraArgs must be rejected before creating an agent.
    const blockedClaude = pParams.subscribe(aiGenerateCommitSub, {
      cwd: repo.cwd,
      requestId: "req-r5-legacy-params-claude",
      scope: "all",
      amend: false,
      providerId: "claude",
      modelId: "claude-3.5-haiku",
    });
    assert.equal((await failure(blockedClaude.done)).code, "AI_UNAVAILABLE");
    assert.equal(fakeParamsPrecedence.calls.length, 0);

    // Derived openrouter with its own clean options succeeds.
    const okOpenRouter = pParams.subscribe(aiGenerateCommitSub, {
      cwd: repo.cwd,
      requestId: "req-r5-derived-own-options",
      scope: "all",
      amend: false,
      providerId: "openrouter",
      modelId: "anthropic/claude-3.5-haiku",
    });
    await okOpenRouter.done;
    assert.equal(okOpenRouter.events.find((e) => e.type === "result")?.type, "result");
    assert.equal(fakeParamsPrecedence.calls.length, 1);
  } finally {
    pParams.stop();
  }

  // Derived provider WITHOUT its own options/params inherits parent's blocked legacy `params.extraArgs`.
  const fakeDerivedInherit = createFakePaseo({
    providerOverrides: {
      claude: {
        params: {
          extraArgs: { "plugin-dir": "/tmp/inherited-plugin-dir" },
        },
      },
      openrouter: {
        extends: "claude",
      },
    },
  });
  const pDerivedInherit = startPlugin({ paseo: fakeDerivedInherit.paseo, aiSandboxParentDir: tempSandboxParent(t) });
  try {
    const blockedDerived = pDerivedInherit.subscribe(aiGenerateCommitSub, {
      cwd: repo.cwd,
      requestId: "req-r5-derived-inherit-blocked",
      scope: "all",
      amend: false,
      providerId: "openrouter",
      modelId: "anthropic/claude-3.5-haiku",
    });
    assert.equal((await failure(blockedDerived.done)).code, "AI_UNAVAILABLE");
    assert.equal(fakeDerivedInherit.calls.length, 0);
  } finally {
    pDerivedInherit.stop();
  }

  // `paseo.config.get()` throwing OR returning malformed config fails closed (`AI_UNAVAILABLE`, 0 agent creations).
  for (const [label, opts] of [
    ["throw", { configGetError: new Error("daemon config RPC unavailable") }],
    ["malformed", { configGetResponse: { config: null } }],
  ] as const) {
    const fakeBadCfg = createFakePaseo(opts);
    const pBadCfg = startPlugin({ paseo: fakeBadCfg.paseo, aiSandboxParentDir: tempSandboxParent(t) });
    try {
      const cat = await pBadCfg.call(aiCatalogRpc, { cwd: repo.cwd });
      const claudeEntry = cat.providers.find((p) => p.id === "claude");
      assert.equal(claudeEntry?.commitEligible, false, `config.get ${label} must mark claude ineligible`);
      assert.equal(claudeEntry?.ineligibleCode, "unverified_host_config");
      const sub = pBadCfg.subscribe(aiGenerateCommitSub, {
        cwd: repo.cwd,
        requestId: `req-r5-bad-cfg-${label}`,
        scope: "all",
        amend: false,
        providerId: "claude",
        modelId: "claude-3.5-haiku",
      });
      assert.equal((await failure(sub.done)).code, "AI_UNAVAILABLE");
      assert.equal(fakeBadCfg.calls.length, 0, `config.get ${label} must never launch an agent`);
    } finally {
      pBadCfg.stop();
    }
  }

  // 2. P0 #2: Multiline YAML block scalars & multiline quoted values (including blocks crossing AI_FILE_MAX_CHARS)
  //    never leak into outbound prompts for tracked OR untracked files.
  const padLines = Array.from({ length: Math.ceil((AI_FILE_MAX_CHARS - 200) / 36) }, (_, i) => `  pad_${i}: "${"x".repeat(22)}"`).join("\n");
  repo.write(
    "config/app.yaml",
    [
      "app:",
      "  name: demo",
      "  client_secret: |-",
      "    TRACKED_YAML_BLOCK_LINE_1_SECRET",
      "    TRACKED_YAML_BLOCK_LINE_2_SECRET",
      '  api_key: "TRACKED_MULTILINE_QUOTE_1',
      '    TRACKED_MULTILINE_QUOTE_2"',
      padLines,
      "  webhook_secret: |-",
      "    TRACKED_CROSS_CLIP_BLOCK_LINE_1",
      "    TRACKED_CROSS_CLIP_BLOCK_LINE_2",
      "    TRACKED_CROSS_CLIP_BLOCK_LINE_3",
    ].join("\n") + "\n",
  );
  repo.write(
    "config/untracked.yaml",
    [
      "service:",
      "  client_secret: |-",
      "    UNTRACKED_YAML_BLOCK_LINE_1_SECRET",
      "    UNTRACKED_YAML_BLOCK_LINE_2_SECRET",
      "  signing_secret: 'UNTRACKED_MULTILINE_QUOTE_1",
      "    UNTRACKED_MULTILINE_QUOTE_2'",
      padLines,
      "  password: |-",
      "    UNTRACKED_CROSS_CLIP_BLOCK_LINE_1",
      "    UNTRACKED_CROSS_CLIP_BLOCK_LINE_2",
    ].join("\n") + "\n",
  );
  const fakeYaml = createFakePaseo();
  const pYaml = startPlugin({ paseo: fakeYaml.paseo, aiSandboxParentDir: tempSandboxParent(t) });
  try {
    const sub = pYaml.subscribe(aiGenerateCommitSub, {
      cwd: repo.cwd,
      requestId: "req-r5-multiline-yaml",
      scope: "all",
      amend: false,
      providerId: "claude",
      modelId: "claude-3.5-haiku",
      includeUntrackedContent: true,
    });
    await sub.done;
    assert.equal(fakeYaml.calls.length, 1);
    const promptSent = String(fakeYaml.calls[0]?.options.prompt ?? "");
    for (const leaked of [
      "TRACKED_YAML_BLOCK_LINE_1_SECRET",
      "TRACKED_YAML_BLOCK_LINE_2_SECRET",
      "TRACKED_MULTILINE_QUOTE_1",
      "TRACKED_MULTILINE_QUOTE_2",
      "TRACKED_CROSS_CLIP_BLOCK_LINE_1",
      "TRACKED_CROSS_CLIP_BLOCK_LINE_2",
      "TRACKED_CROSS_CLIP_BLOCK_LINE_3",
      "UNTRACKED_YAML_BLOCK_LINE_1_SECRET",
      "UNTRACKED_YAML_BLOCK_LINE_2_SECRET",
      "UNTRACKED_MULTILINE_QUOTE_1",
      "UNTRACKED_MULTILINE_QUOTE_2",
      "UNTRACKED_CROSS_CLIP_BLOCK_LINE_1",
      "UNTRACKED_CROSS_CLIP_BLOCK_LINE_2",
    ]) {
      assert.equal(promptSent.includes(leaked), false, `expected ${leaked} to stay out of outbound prompt`);
    }
  } finally {
    pYaml.stop();
  }

  // 3. P1 #1: Recovery under real Paseo CreationClient key-reuse + daemon completed-receipt validation semantics:
  //    (a) permanently hung attempt A must NOT wedge retry B;
  //    (b) plugin restart after sandbox deletion while daemon retains completed receipts must recover cleanly.
  const hangParent = tempSandboxParent(t);
  const fakeHung = createFakePaseo({ hangWorkspaceCreateOnce: true });
  const pHung = startPlugin({
    paseo: fakeHung.paseo,
    aiSandboxParentDir: hangParent,
    aiSandboxProvisionTimeoutMs: 60,
    aiGenerateTimeoutMs: 5_000,
  });
  try {
    const subA = pHung.subscribe(aiGenerateCommitSub, {
      cwd: repo.cwd,
      requestId: "req-r5-hung-a",
      scope: "all",
      amend: false,
      providerId: "claude",
      modelId: "claude-3.5-haiku",
    });
    assert.equal((await failure(subA.done)).code, "TIMEOUT");

    const subB = pHung.subscribe(aiGenerateCommitSub, {
      cwd: repo.cwd,
      requestId: "req-r5-hung-b",
      scope: "all",
      amend: false,
      providerId: "claude",
      modelId: "claude-3.5-haiku",
    });
    await subB.done;
    assert.equal(subB.events.find((e) => e.type === "result")?.type, "result");
    assert.equal(fakeHung.calls.length, 1);
  } finally {
    pHung.stop();
  }

  // Plugin restart with daemon-retained completed receipts after sandbox workspace deletion.
  const restartParent = tempSandboxParent(t);
  const sharedReceipts = new Map<string, string>();
  const sharedDeleted = new Set<string>();
  const fakeBoot1 = createFakePaseo({
    sharedCompletedReceipts: sharedReceipts,
    sharedDeletedWorkspaces: sharedDeleted,
  });
  const pBoot1 = startPlugin({ paseo: fakeBoot1.paseo, aiSandboxParentDir: restartParent });
  let firstWsId = "";
  try {
    const sub1 = pBoot1.subscribe(aiGenerateCommitSub, {
      cwd: repo.cwd,
      requestId: "req-r5-restart-1",
      scope: "all",
      amend: false,
      providerId: "claude",
      modelId: "claude-3.5-haiku",
    });
    await sub1.done;
    firstWsId = fakeBoot1.workspaceCreates[0]!.id;
    assert.ok(sharedReceipts.size >= 1);
  } finally {
    pBoot1.stop();
  }
  // Externally delete firstWsId while daemon still retains its completed receipt, then start a brand-new plugin instance.
  fakeBoot1.deleteWorkspace(firstWsId);
  const fakeBoot2 = createFakePaseo({
    sharedCompletedReceipts: sharedReceipts,
    sharedDeletedWorkspaces: sharedDeleted,
  });
  const pBoot2 = startPlugin({ paseo: fakeBoot2.paseo, aiSandboxParentDir: restartParent });
  try {
    const sub2 = pBoot2.subscribe(aiGenerateCommitSub, {
      cwd: repo.cwd,
      requestId: "req-r5-restart-2",
      scope: "all",
      amend: false,
      providerId: "claude",
      modelId: "claude-3.5-haiku",
    });
    await sub2.done;
    assert.equal(sub2.events.find((e) => e.type === "result")?.type, "result");
    assert.equal(fakeBoot2.calls.length, 1);
  } finally {
    pBoot2.stop();
  }

  // 4. P1 #2: Opted-out untracked files (85 new source files) never consume patch slots or trigger body-edit
  //    fingerprint churn; the modified tracked file still receives its diff hunk in the outbound prompt.
  const budgetRepo = repository(t);
  budgetRepo.write("src/core.ts", "export const count = 1;\nexport const marker = 'old';\n");
  budgetRepo.commit("init");
  budgetRepo.write("src/core.ts", "export const count = 2;\nexport const marker = 'TRACKED_HUNK_MUST_SURVIVE';\n");
  for (let i = 0; i < 85; i++) {
    budgetRepo.write(`src/untracked-${String(i).padStart(3, "0")}.ts`, `export const u${i} = ${i};\n`);
  }
  const fakeBudget = createFakePaseo();
  const pBudget = startPlugin({ paseo: fakeBudget.paseo, aiSandboxParentDir: tempSandboxParent(t) });
  try {
    const ctxBefore = await pBudget.call(aiCommitContextRpc, {
      cwd: budgetRepo.cwd,
      scope: "all",
      amend: false,
      includeUntrackedContent: false,
    });
    assert.equal(ctxBefore.filesIncluded, 1, "only tracked candidate should consume a detailed patch slot when untracked content is opted out");
    assert.equal(ctxBefore.untrackedCount, 85);

    // Mutating an opted-out untracked file's body must NOT change the commit-context fingerprint.
    budgetRepo.write("src/untracked-000.ts", "export const u0 = 999999;\n");
    const ctxAfterBodyEdit = await pBudget.call(aiCommitContextRpc, {
      cwd: budgetRepo.cwd,
      scope: "all",
      amend: false,
      includeUntrackedContent: false,
    });
    assert.equal(ctxAfterBodyEdit.fingerprint, ctxBefore.fingerprint, "opted-out untracked body edits must not trigger stale fingerprint drift");

    // Adding a brand-new untracked filename DOES update the manifest fingerprint.
    budgetRepo.write("src/untracked-085.ts", "export const u85 = 85;\n");
    const ctxAfterNewFile = await pBudget.call(aiCommitContextRpc, {
      cwd: budgetRepo.cwd,
      scope: "all",
      amend: false,
      includeUntrackedContent: false,
    });
    assert.notEqual(ctxAfterNewFile.fingerprint, ctxBefore.fingerprint);

    // Generation must still include the tracked file's diff hunk despite 86 opted-out untracked source files.
    const subBudget = pBudget.subscribe(aiGenerateCommitSub, {
      cwd: budgetRepo.cwd,
      requestId: "req-r5-untracked-budget",
      scope: "all",
      amend: false,
      providerId: "claude",
      modelId: "claude-3.5-haiku",
      includeUntrackedContent: false,
    });
    await subBudget.done;
    const budgetPrompt = String(fakeBudget.calls[0]?.options.prompt ?? "");
    assert.ok(budgetPrompt.includes("TRACKED_HUNK_MUST_SURVIVE"), "tracked diff hunk must reach model despite 86 opted-out untracked files");
    assert.equal(budgetPrompt.includes("export const u0 = 999999"), false, "opted-out untracked body must stay out of prompt");
  } finally {
    pBudget.stop();
  }
});

test("ai Round 6 hardening: per-side diff redaction for existing multiline edits & oversized hunks, YAML blank-line & tagged quotes, empty-config rejection, and bounded outstanding creates", async (t) => {
  // 1. P0 #1: Editing a middle line (>3 lines below field name) AND editing the closing line of previously committed
  //    multiline credentials must redact BOTH old and new values in the outbound prompt; hunks past the 256 KiB
  //    per-side context scan budget must be omitted fail-closed.
  const repo = repository(t);
  const blockLinesBefore = Array.from({ length: 16 }, (_, i) => `    OLD_BLOCK_LINE_${String(i + 1).padStart(2, "0")}_SECRET`);
  const blockLinesAfter = blockLinesBefore.map((line, i) => (i === 10 ? "    NEW_BLOCK_LINE_11_EDITED_SECRET" : line));
  repo.write(
    "config/existing.yaml",
    [
      "app:",
      "  name: demo-service",
      "  client_secret: |-",
      ...blockLinesBefore,
      "  public_between: keep-between",
      '  api_key: "COMMITTED_QUOTED_LINE_1_SECRET',
      "    COMMITTED_QUOTED_LINE_2_SECRET",
      '    OLD_CLOSING_QUOTE_SECRET"',
      "  public_after_quote: keep-after-quote",
    ].join("\n") + "\n",
  );
  // Also commit a >260 KiB file so editing a secret at its tail exceeds DIFF_CONTEXT_SCAN_MAX_BYTES.
  const filler = Array.from({ length: 4_500 }, (_, i) => `line_${String(i).padStart(4, "0")}: "${"z".repeat(48)}"`).join("\n");
  repo.write(
    "config/huge.yaml",
    `app:\n  name: huge\n${filler}\n  client_secret: |-\n    HUGE_TAIL_OLD_SECRET_999\n`,
  );
  repo.commit("commit existing multiline credentials and large config");

  // Edit middle line 11 of the existing YAML block (8+ lines below `client_secret: |-`), edit the closing line of
  // the existing multiline quoted `api_key`, and edit the tail of `config/huge.yaml`.
  repo.write(
    "config/existing.yaml",
    [
      "app:",
      "  name: demo-service",
      "  client_secret: |-",
      ...blockLinesAfter,
      "  public_between: keep-between",
      '  api_key: "COMMITTED_QUOTED_LINE_1_SECRET',
      "    COMMITTED_QUOTED_LINE_2_SECRET",
      '    NEW_CLOSING_QUOTE_SECRET"',
      "  public_after_quote: keep-after-quote",
    ].join("\n") + "\n",
  );
  repo.write(
    "config/huge.yaml",
    `app:\n  name: huge\n${filler}\n  client_secret: |-\n    HUGE_TAIL_NEW_SECRET_888\n`,
  );

  // 2. P0 #2: Plain YAML scalar continuing after a blank line + YAML tagged/anchored closed quoted values,
  //    alongside adjacent public fields that must survive unredacted.
  repo.write(
    "config/yaml-forms.yaml",
    [
      "service:",
      "  client_secret: PLAIN_FIRST_LINE_SECRET",
      "",
      "    PLAIN_AFTER_BLANK_LINE_SECRET",
      "  public_after_plain: PUBLIC_PLAIN_OK",
      '  api_key: !!str "TAGGED_QUOTED_SECRET_777"',
      "  signing_secret: &secret_anchor 'ANCHORED_QUOTED_SECRET_666'",
      "  public_after_tagged: PUBLIC_TAGGED_OK",
    ].join("\n") + "\n",
  );

  const fakeRedact = createFakePaseo();
  const pRedact = startPlugin({ paseo: fakeRedact.paseo, aiSandboxParentDir: tempSandboxParent(t) });
  try {
    const sub = pRedact.subscribe(aiGenerateCommitSub, {
      cwd: repo.cwd,
      requestId: "req-r6-redaction",
      scope: "all",
      amend: false,
      providerId: "claude",
      modelId: "claude-3.5-haiku",
      includeUntrackedContent: true,
    });
    await sub.done;
    assert.equal(fakeRedact.calls.length, 1);
    const promptSent = String(fakeRedact.calls[0]?.options.prompt ?? "");
    for (const leaked of [
      "OLD_BLOCK_LINE_08_SECRET",
      "OLD_BLOCK_LINE_09_SECRET",
      "OLD_BLOCK_LINE_10_SECRET",
      "OLD_BLOCK_LINE_11_SECRET",
      "OLD_BLOCK_LINE_12_SECRET",
      "OLD_BLOCK_LINE_13_SECRET",
      "OLD_BLOCK_LINE_14_SECRET",
      "NEW_BLOCK_LINE_11_EDITED_SECRET",
      "COMMITTED_QUOTED_LINE_1_SECRET",
      "COMMITTED_QUOTED_LINE_2_SECRET",
      "OLD_CLOSING_QUOTE_SECRET",
      "NEW_CLOSING_QUOTE_SECRET",
      "HUGE_TAIL_OLD_SECRET_999",
      "HUGE_TAIL_NEW_SECRET_888",
      "PLAIN_FIRST_LINE_SECRET",
      "PLAIN_AFTER_BLANK_LINE_SECRET",
      "TAGGED_QUOTED_SECRET_777",
      "ANCHORED_QUOTED_SECRET_666",
    ]) {
      assert.equal(promptSent.includes(leaked), false, `expected ${leaked} to stay out of outbound prompt`);
    }
    assert.ok(promptSent.includes("PUBLIC_PLAIN_OK"), "adjacent public field after blank-line plain scalar must survive");
    assert.ok(promptSent.includes("PUBLIC_TAGGED_OK"), "adjacent public field after tagged/anchored quotes must survive");
    assert.ok(promptSent.includes("keep-after-quote"), "adjacent public field after edited multiline closing quote must survive");
  } finally {
    pRedact.stop();
  }

  // 3. Fresh Paseo host `{ config: {} }` (no custom provider overrides yet) works out of the box for all providers,
  //    while a corrupt `{ config: { providers: "corrupt" } }` fails closed with `unverified_host_config`.
  const fakeEmptyCfg = createFakePaseo({ configGetResponse: { requestId: "r-empty", config: {} } });
  const pEmptyCfg = startPlugin({ paseo: fakeEmptyCfg.paseo, aiSandboxParentDir: tempSandboxParent(t) });
  try {
    const cat = await pEmptyCfg.call(aiCatalogRpc, { cwd: repo.cwd });
    assert.equal(cat.providers.find((p) => p.id === "claude")?.commitEligible, true);
    assert.equal(cat.providers.find((p) => p.id === "codex")?.commitEligible, true);
    assert.equal(cat.providers.find((p) => p.id === "antigravity")?.commitEligible, true);
    const sub = pEmptyCfg.subscribe(aiGenerateCommitSub, {
      cwd: repo.cwd,
      requestId: "req-r6-empty-cfg",
      scope: "all",
      amend: false,
      providerId: "codex",
      modelId: "gpt-5-mini",
    });
    await sub.done;
    assert.equal(sub.events.find((e) => e.type === "result")?.type, "result");
    assert.equal(fakeEmptyCfg.calls.length, 1);
  } finally {
    pEmptyCfg.stop();
  }

  const fakeCorruptCfg = createFakePaseo({ configGetResponse: { requestId: "r-corrupt", config: { providers: "corrupt" } } });
  const pCorruptCfg = startPlugin({ paseo: fakeCorruptCfg.paseo, aiSandboxParentDir: tempSandboxParent(t) });
  try {
    const cat = await pCorruptCfg.call(aiCatalogRpc, { cwd: repo.cwd });
    const claudeEntry = cat.providers.find((p) => p.id === "claude");
    assert.equal(claudeEntry?.commitEligible, false);
    assert.equal(claudeEntry?.ineligibleCode, "unverified_host_config");
    const sub = pCorruptCfg.subscribe(aiGenerateCommitSub, {
      cwd: repo.cwd,
      requestId: "req-r6-corrupt-cfg",
      scope: "all",
      amend: false,
      providerId: "claude",
      modelId: "claude-3.5-haiku",
    });
    assert.equal((await failure(sub.done)).code, "AI_UNAVAILABLE");
    assert.equal(fakeCorruptCfg.calls.length, 0);
  } finally {
    pCorruptCfg.stop();
  }

  // 4. P1 #3: Consecutive provisioning timeouts are bounded (max 3 unresolved creates in flight), then recover cleanly
  //    as soon as an in-flight create settles (rejects) and frees a slot.
  let rejectGate1!: (err: Error) => void;
  const gate1 = new Promise<void>((_resolve, reject) => {
    rejectGate1 = reject;
  });
  gate1.catch(() => {});
  const gate2 = new Promise<void>(() => {});
  const gate3 = new Promise<void>(() => {});
  const fakeBounded = createFakePaseo({ workspaceCreateGates: [gate1, gate2, gate3] });
  const pBounded = startPlugin({
    paseo: fakeBounded.paseo,
    aiSandboxParentDir: tempSandboxParent(t),
    aiSandboxProvisionTimeoutMs: 50,
    aiGenerateTimeoutMs: 5_000,
  });
  try {
    for (let i = 1; i <= 3; i++) {
      const sub = pBounded.subscribe(aiGenerateCommitSub, {
        cwd: repo.cwd,
        requestId: `req-r6-timeout-${i}`,
        scope: "all",
        amend: false,
        providerId: "claude",
        modelId: "claude-3.5-haiku",
      });
      assert.equal((await failure(sub.done)).code, "TIMEOUT");
    }
    assert.equal(fakeBounded.workspaceCreateAttempts, 3);

    // 4th attempt while 3 creates remain unresolved must fail fast with AI_UNAVAILABLE without launching a 4th create.
    const subCapped = pBounded.subscribe(aiGenerateCommitSub, {
      cwd: repo.cwd,
      requestId: "req-r6-capped",
      scope: "all",
      amend: false,
      providerId: "claude",
      modelId: "claude-3.5-haiku",
    });
    assert.equal((await failure(subCapped.done)).code, "AI_UNAVAILABLE");
    assert.equal(fakeBounded.workspaceCreateAttempts, 3, "must not accumulate unbounded unresolved creates");

    // Once gate1 settles (fails), one slot frees up and the next generation recovers cleanly!
    rejectGate1(new Error("simulated transport drop"));
    await new Promise((r) => setTimeout(r, 30));

    const subRecover = pBounded.subscribe(aiGenerateCommitSub, {
      cwd: repo.cwd,
      requestId: "req-r6-recover",
      scope: "all",
      amend: false,
      providerId: "claude",
      modelId: "claude-3.5-haiku",
    });
    await subRecover.done;
    assert.equal(subRecover.events.find((e) => e.type === "result")?.type, "result");
    assert.equal(fakeBounded.workspaceCreateAttempts, 4);
    assert.equal(fakeBounded.calls.length, 1);
  } finally {
    pBounded.stop();
  }
});

test("ai Round 7 hardening: combined conflict diff omission, context-line dual-redaction union, closing-line & passphrase redaction, >256KiB raw-hunk fingerprint, and diff.suppressBlankEmpty", async (t) => {
  // 1. P0 #1: Unresolved merge conflict inside an existing multiline credential (combined `@@@` diff in unstaged scope)
  //    must be omitted fail-closed so neither branch's secret bytes leak into the outbound prompt.
  const conflictRepo = repository(t);
  const conflictBaseLines = Array.from({ length: 16 }, (_, i) => `    CONFLICT_BASE_LINE_${String(i + 1).padStart(2, "0")}_SECRET`);
  conflictRepo.write("config/conflict.yaml", ["app:", "  client_secret: |-", ...conflictBaseLines, "  ok: true"].join("\n") + "\n");
  conflictRepo.commit("base");

  conflictRepo.git("switch", "--quiet", "--create", "side");
  conflictRepo.write(
    "config/conflict.yaml",
    [
      "app:",
      "  client_secret: |-",
      ...conflictBaseLines.map((l, idx) => (idx === 10 ? "    SIDE_BRANCH_CONFLICT_SECRET_111" : l)),
      "  ok: true",
    ].join("\n") + "\n",
  );
  conflictRepo.commit("side edit");

  conflictRepo.git("switch", "--quiet", "main");
  conflictRepo.write(
    "config/conflict.yaml",
    [
      "app:",
      "  client_secret: |-",
      ...conflictBaseLines.map((l, idx) => (idx === 10 ? "    MAIN_BRANCH_CONFLICT_SECRET_222" : l)),
      "  ok: true",
    ].join("\n") + "\n",
  );
  conflictRepo.commit("main edit");
  assert.equal(conflictRepo.tryGit("merge", "side"), false, "expected merge conflict on line 11");

  const fakeConflict = createFakePaseo();
  const pConflict = startPlugin({ paseo: fakeConflict.paseo, aiSandboxParentDir: tempSandboxParent(t) });
  try {
    const sub = pConflict.subscribe(aiGenerateCommitSub, {
      cwd: conflictRepo.cwd,
      requestId: "req-r7-conflict",
      scope: "unstaged",
      amend: false,
      providerId: "claude",
      modelId: "claude-3.5-haiku",
    });
    await sub.done;
    const conflictPrompt = String(fakeConflict.calls[0]?.options.prompt ?? "");
    for (const leaked of [
      "SIDE_BRANCH_CONFLICT_SECRET_111",
      "MAIN_BRANCH_CONFLICT_SECRET_222",
      "CONFLICT_BASE_LINE_10_SECRET",
      "CONFLICT_BASE_LINE_12_SECRET",
    ]) {
      assert.equal(conflictPrompt.includes(leaked), false, `expected ${leaked} to stay out of unstaged conflict prompt`);
    }
  } finally {
    pConflict.stop();
  }

  // 2. P0 #2 (context line where old & new mask different portions) + P0 #3 (closing-line second credential +
  //    single-line YAML passphrase with spaces) + P2 (diff.suppressBlankEmpty=true).
  const repo = repository(t);
  repo.git("config", "diff.suppressBlankEmpty", "true");
  repo.write(
    "config/context-union.yaml",
    [
      "app:",
      "  client_secret: |-",
      "    OLD_SECRET_PREFIX_999 token=OLD_TOKEN_SECRET_888",
      "    plain_line_two",
      "  footer: ok",
    ].join("\n") + "\n",
  );
  repo.write("src/blank.ts", "export const before = 1;\n\nexport const after = 2;\n");
  // >280 KiB tracked file with a middle edit at ~270 KiB (beyond 256 KiB scan budget, well before the final 4 KiB).
  const headFiller = Array.from({ length: 4_500 }, (_, i) => `head_${String(i).padStart(4, "0")}: "${"h".repeat(46)}"`).join("\n");
  const tailFiller = Array.from({ length: 220 }, (_, i) => `tail_${String(i).padStart(4, "0")}: "${"t".repeat(46)}"`).join("\n");
  repo.write(
    "config/beyond256k.yaml",
    `app:\n${headFiller}\n  client_secret: |-\n    BEYOND_SCAN_BASE_LINE_000000000000\n${tailFiller}\n`,
  );
  repo.commit("seed");

  // Edit header above context line so oldSide masks the whole line while newSide masks only `token=...`.
  repo.write(
    "config/context-union.yaml",
    [
      "app:",
      "  note: |-",
      "    OLD_SECRET_PREFIX_999 token=OLD_TOKEN_SECRET_888",
      "    plain_line_two",
      "  footer: ok",
    ].join("\n") + "\n",
  );
  // Edit adjacent to a blank line while `diff.suppressBlankEmpty=true`.
  repo.write("src/blank.ts", "export const before = 1;\n\nexport const after = 999; // BLANK_ADJACENT_SURVIVES\n");
  // Untracked file with closing-line second credential & multi-word YAML passphrase + adjacent public fields.
  repo.write(
    "config/closing-pass.yaml",
    [
      'const cfg = { client_secret: "FIRST_MULTILINE_SECRET',
      '  END_MULTILINE_SECRET", api_key: "CLOSING_SECOND_CRED_777", public_closing: "KEEP_CLOSING_PUBLIC" };',
      "service:",
      "  password: correct horse battery staple passphrase",
      "  public_after_pass: KEEP_AFTER_PASS",
    ].join("\n") + "\n",
  );
  // First same-length edit beyond 256 KiB and before the final 4 KiB.
  repo.write(
    "config/beyond256k.yaml",
    `app:\n${headFiller}\n  client_secret: |-\n    BEYOND_SCAN_EDIT_AAA_SECRET_111111\n${tailFiller}\n`,
  );

  const fake = createFakePaseo();
  const plugin = startPlugin({ paseo: fake.paseo, aiSandboxParentDir: tempSandboxParent(t) });
  try {
    const ctx1 = await plugin.call(aiCommitContextRpc, {
      cwd: repo.cwd,
      scope: "all",
      amend: false,
      includeUntrackedContent: true,
    });

    const sub1 = plugin.subscribe(aiGenerateCommitSub, {
      cwd: repo.cwd,
      requestId: "req-r7-main-1",
      scope: "all",
      amend: false,
      providerId: "claude",
      modelId: "claude-3.5-haiku",
      includeUntrackedContent: true,
    });
    await sub1.done;
    const prompt1 = String(fake.calls[0]?.options.prompt ?? "");
    for (const leaked of [
      "OLD_SECRET_PREFIX_999",
      "OLD_TOKEN_SECRET_888",
      "FIRST_MULTILINE_SECRET",
      "END_MULTILINE_SECRET",
      "CLOSING_SECOND_CRED_777",
      "correct",
      "horse",
      "battery",
      "staple",
      "passphrase",
      "BEYOND_SCAN_BASE_LINE_000000000000",
      "BEYOND_SCAN_EDIT_AAA_SECRET_111111",
    ]) {
      assert.equal(prompt1.includes(leaked), false, `expected ${leaked} to stay out of outbound prompt`);
    }
    assert.ok(prompt1.includes("KEEP_CLOSING_PUBLIC"), "adjacent public field on closing line must survive");
    assert.ok(prompt1.includes("KEEP_AFTER_PASS"), "adjacent public field after YAML passphrase must survive");
    assert.ok(prompt1.includes("BLANK_ADJACENT_SURVIVES"), "edit near blank line must survive with diff.suppressBlankEmpty=true");

    // P1: Same-length edit beyond 256 KiB (and before final 4 KiB) MUST change commit-context fingerprint
    // while keeping the omitted hunk text completely out of the prompt!
    repo.write(
      "config/beyond256k.yaml",
      `app:\n${headFiller}\n  client_secret: |-\n    BEYOND_SCAN_EDIT_BBB_SECRET_222222\n${tailFiller}\n`,
    );
    const ctx2 = await plugin.call(aiCommitContextRpc, {
      cwd: repo.cwd,
      scope: "all",
      amend: false,
      includeUntrackedContent: true,
    });
    assert.notEqual(ctx2.fingerprint, ctx1.fingerprint, "same-length worktree edit inside omitted >256KiB hunk must invalidate fingerprint");

    const sub2 = plugin.subscribe(aiGenerateCommitSub, {
      cwd: repo.cwd,
      requestId: "req-r7-main-2",
      scope: "all",
      amend: false,
      providerId: "claude",
      modelId: "claude-3.5-haiku",
      includeUntrackedContent: true,
    });
    await sub2.done;
    const prompt2 = String(fake.calls[1]?.options.prompt ?? "");
    assert.equal(prompt2.includes("BEYOND_SCAN_EDIT_BBB_SECRET_222222"), false, "omitted >256KiB hunk must still stay out of prompt");
  } finally {
    plugin.stop();
  }
});

test("ai Round 8 hardening: YAML punctuation passphrases (tracked & untracked), unquoted closing-line flow credential, and long-line (>readBudget) worktree Apply staleness", async (t) => {
  const repo = repository(t);
  const longLineHalf = "x".repeat(10_000);
  repo.write("config/tracked-punct.yaml", "service:\n  name: demo\n");
  repo.write("data/longline.txt", `${longLineHalf}LONG_LINE_BASE_0000${longLineHalf}\n`);
  repo.commit("seed");

  // 1. P0 #1: Tracked AND opted-in untracked YAML files with unquoted passphrases containing parentheses, semicolons,
  //    and trailing commas, alongside adjacent public fields.
  repo.write(
    "config/tracked-punct.yaml",
    [
      "service:",
      "  name: demo",
      "  password: my (tracked-paren); passphrase,",
      "  public_tracked: KEEP_TRACKED_PUBLIC",
    ].join("\n") + "\n",
  );
  // 2. P0 #1 + P0 #2: Untracked YAML with punctuated passphrase + flow mapping whose closing line carries an
  //    UNQUOTED second `api_key` credential wrapping across lines before its flow delimiter, alongside a public field.
  repo.write(
    "config/untracked-flow.yaml",
    [
      "service:",
      "  password: my (untracked-paren); secret,",
      "  public_untracked: KEEP_UNTRACKED_PUBLIC",
      "flow: {",
      '  client_secret: "FLOW_HEAD_SECRET_111',
      '    FLOW_TAIL_SECRET_222", api_key: UNQUOTED_CLOSING_WRAP_PART_1',
      "    UNQUOTED_CLOSING_WRAP_PART_2, public_flow: KEEP_FLOW_PUBLIC",
      "}",
    ].join("\n") + "\n",
  );
  // 3. P1: Single line > 20,000 chars (well beyond patch readBudget = AI_FILE_MAX_CHARS + 2048 and head/tail samples).
  const longLinePath = join(repo.cwd, "data", "longline.txt");
  repo.write("data/longline.txt", `${longLineHalf}LONG_LINE_VER_AAAA${longLineHalf}\n`);
  const fixedStat = statSync(longLinePath);

  const fake = createFakePaseo();
  const plugin = startPlugin({ paseo: fake.paseo, aiSandboxParentDir: tempSandboxParent(t) });
  try {
    const sub1 = plugin.subscribe(aiGenerateCommitSub, {
      cwd: repo.cwd,
      requestId: "req-r8-1",
      scope: "all",
      amend: false,
      providerId: "claude",
      modelId: "claude-3.5-haiku",
      includeUntrackedContent: true,
    });
    await sub1.done;
    const result1 = sub1.events.find((e) => e.type === "result");
    assert.ok(result1 && result1.type === "result");
    const generatedFingerprint = result1.fingerprint;
    assert.ok(generatedFingerprint.length > 0);

    const prompt1 = String(fake.calls[0]?.options.prompt ?? "");
    for (const leaked of [
      "tracked-paren",
      "passphrase",
      "untracked-paren",
      "FLOW_HEAD_SECRET_111",
      "FLOW_TAIL_SECRET_222",
      "UNQUOTED_CLOSING_WRAP_PART_1",
      "UNQUOTED_CLOSING_WRAP_PART_2",
    ]) {
      assert.equal(prompt1.includes(leaked), false, `expected ${leaked} to stay out of outbound prompt`);
    }
    assert.ok(prompt1.includes("KEEP_TRACKED_PUBLIC"));
    assert.ok(prompt1.includes("KEEP_UNTRACKED_PUBLIC"));
    assert.ok(prompt1.includes("KEEP_FLOW_PUBLIC"));

    // Mutate the exact middle (char ~10,000) of the >20,000-char line with identical length AND preserved mtime,
    // then run the exact `aiCommitContextRpc` check that `AiCommitBar.applySuggestion()` uses on Apply.
    repo.write("data/longline.txt", `${longLineHalf}LONG_LINE_VER_BBBB${longLineHalf}\n`);
    utimesSync(longLinePath, fixedStat.atime, fixedStat.mtime);
    const applyCheck = await plugin.call(aiCommitContextRpc, {
      cwd: repo.cwd,
      scope: "all",
      amend: false,
      includeUntrackedContent: true,
    });
    assert.notEqual(
      applyCheck.fingerprint,
      generatedFingerprint,
      "same-length mtime-preserved edit in the middle of a >readBudget line must invalidate Apply fingerprint",
    );
  } finally {
    plugin.stop();
  }

  // 4. Round 9 P1: Unreadable opted-in untracked file produces empty fingerprint `""` (triggers Apply confirmation).
  if (process.platform !== "win32" && typeof process.getuid === "function" && process.getuid() !== 0) {
    const unreadableRepo = repository(t);
    unreadableRepo.write("app.ts", "export const a = 1;\n");
    unreadableRepo.commit("init");
    unreadableRepo.write("app.ts", "export const a = 2;\n");
    const unreadablePath = join(unreadableRepo.cwd, "unreadable-note.txt");
    writeFileSync(unreadablePath, "cannot read me\n", "utf8");
    chmodSync(unreadablePath, 0o000);
    t.after(() => {
      try {
        chmodSync(unreadablePath, 0o600);
      } catch {
        // best-effort cleanup
      }
    });
    const fakeUnreadable = createFakePaseo();
    const pUnreadable = startPlugin({ paseo: fakeUnreadable.paseo, aiSandboxParentDir: tempSandboxParent(t) });
    try {
      const ctx = await pUnreadable.call(aiCommitContextRpc, {
        cwd: unreadableRepo.cwd,
        scope: "all",
        amend: false,
        includeUntrackedContent: true,
      });
      assert.equal(ctx.fingerprint, "", "unreadable opted-in untracked file must mark fingerprint incomplete");
    } finally {
      pUnreadable.stop();
    }
  }

  // 5. Round 9 P1: Aggregate worktree hash budget (32 MiB) stops hashing once exceeded (3 x 11 MiB files, each under
  //    the 16 MiB per-file limit), returns empty fingerprint `""`, and still delivers bounded diff evidence on generate.
  const aggRepo = repository(t);
  aggRepo.write("src/app.ts", "export const version = 1;\n");
  aggRepo.commit("init");
  aggRepo.write("src/app.ts", "export const version = 2; // AGG_BUDGET_TRACKED_DIFF_SURVIVES\n");
  const elevenMib = Buffer.alloc(11 * 1024 * 1024, 0x61);
  for (let i = 1; i <= 3; i++) {
    writeFileSync(join(aggRepo.cwd, `blob-${i}.dat`), elevenMib);
  }
  const fakeAgg = createFakePaseo();
  const pAgg = startPlugin({ paseo: fakeAgg.paseo, aiSandboxParentDir: tempSandboxParent(t) });
  try {
    const ctx = await pAgg.call(aiCommitContextRpc, {
      cwd: aggRepo.cwd,
      scope: "all",
      amend: false,
      includeUntrackedContent: true,
    });
    assert.equal(ctx.fingerprint, "", "exceeding aggregate 32 MiB fingerprint budget must return empty incomplete fingerprint");

    const sub = pAgg.subscribe(aiGenerateCommitSub, {
      cwd: aggRepo.cwd,
      requestId: "req-r9-agg-budget",
      scope: "all",
      amend: false,
      providerId: "claude",
      modelId: "claude-3.5-haiku",
      includeUntrackedContent: true,
    });
    await sub.done;
    const result = sub.events.find((e) => e.type === "result");
    assert.ok(result && result.type === "result");
    assert.equal(result.fingerprint, "");
    const aggPrompt = String(fakeAgg.calls[0]?.options.prompt ?? "");
    assert.ok(
      aggPrompt.includes("AGG_BUDGET_TRACKED_DIFF_SURVIVES"),
      "generation must still retain bounded diff evidence when aggregate fingerprint budget is exceeded",
    );
  } finally {
    pAgg.stop();
  }
});

test("ai Round 10 hardening: YAML flow comments, deferred wrapped placeholders, public block scalars before secrets, and untracked nested repo HEAD fingerprinting", async (t) => {
  const repo = repository(t);
  repo.write("config/flow-and-blocks.yaml", "app:\n  name: demo\n");
  repo.commit("seed");

  // 1. P0 #1 + P0 #2: Tracked and opted-in untracked YAML files with:
  //    - public `description: |` containing literal `{` before `client_secret: |-` with commas
  //    - YAML flow mapping with intervening `# rotated, keep private` comment before secret value
  //    - wrapped flow & block-plain passphrases starting with `example`
  repo.write(
    "config/flow-and-blocks.yaml",
    [
      "app:",
      "  name: demo",
      "description: |",
      "  example json {",
      "client_secret: |-",
      "  TRACKED_R10_BLOCK_PART_1, TRACKED_R10_BLOCK_AFTER_COMMA",
      "public_block: KEEP_R10_TRACKED_BLOCK",
      "flow: {",
      "  api_key:",
      "    # rotated, keep private",
      "    TRACKED_R10_FLOW_AFTER_COMMENT, public_flow: KEEP_R10_TRACKED_FLOW",
      "}",
      "flow_wrap: {",
      "  api_key: example",
      "    TRACKED_R10_FLOW_WRAP_TAIL, public_wrap: KEEP_R10_TRACKED_WRAP",
      "}",
      "password: example",
      "  TRACKED_R10_PLAIN_WRAP_TAIL",
      "public_plain: KEEP_R10_TRACKED_PLAIN",
    ].join("\n") + "\n",
  );
  repo.write(
    "config/untracked-r10.yaml",
    [
      "description: |",
      "  example json {",
      "client_secret: |-",
      "  UNTRACKED_R10_BLOCK_PART_1, UNTRACKED_R10_BLOCK_AFTER_COMMA",
      "public_block: KEEP_R10_UNTRACKED_BLOCK",
      "flow: {",
      "  api_key:",
      "    # note, comma inside comment",
      "    UNTRACKED_R10_FLOW_AFTER_COMMENT, public_flow: KEEP_R10_UNTRACKED_FLOW",
      "}",
      "flow_wrap: {",
      "  api_key: example",
      "    UNTRACKED_R10_FLOW_WRAP_TAIL, public_wrap: KEEP_R10_UNTRACKED_WRAP",
      "}",
    ].join("\n") + "\n",
  );

  const fake = createFakePaseo();
  const plugin = startPlugin({ paseo: fake.paseo, aiSandboxParentDir: tempSandboxParent(t) });
  try {
    const sub = plugin.subscribe(aiGenerateCommitSub, {
      cwd: repo.cwd,
      requestId: "req-r10-sanitize",
      scope: "all",
      amend: false,
      providerId: "claude",
      modelId: "claude-3.5-haiku",
      includeUntrackedContent: true,
    });
    await sub.done;
    const prompt = String(fake.calls[0]?.options.prompt ?? "");
    for (const leaked of [
      "TRACKED_R10_BLOCK_PART_1",
      "TRACKED_R10_BLOCK_AFTER_COMMA",
      "TRACKED_R10_FLOW_AFTER_COMMENT",
      "TRACKED_R10_FLOW_WRAP_TAIL",
      "TRACKED_R10_PLAIN_WRAP_TAIL",
      "UNTRACKED_R10_BLOCK_PART_1",
      "UNTRACKED_R10_BLOCK_AFTER_COMMA",
      "UNTRACKED_R10_FLOW_AFTER_COMMENT",
      "UNTRACKED_R10_FLOW_WRAP_TAIL",
    ]) {
      assert.equal(prompt.includes(leaked), false, `expected ${leaked} to stay out of outbound prompt`);
    }
    for (const kept of [
      "KEEP_R10_TRACKED_BLOCK",
      "KEEP_R10_TRACKED_FLOW",
      "KEEP_R10_TRACKED_WRAP",
      "KEEP_R10_TRACKED_PLAIN",
      "KEEP_R10_UNTRACKED_BLOCK",
      "KEEP_R10_UNTRACKED_FLOW",
      "KEEP_R10_UNTRACKED_WRAP",
    ]) {
      assert.ok(prompt.includes(kept), `expected adjacent public marker ${kept} to remain in prompt`);
    }
  } finally {
    plugin.stop();
  }

  // 2. P1 #2: Advancing `HEAD` inside an untracked nested Git repository changes the Apply fingerprint
  //    (both with `includeUntrackedContent: true` and `false`, because Commit All stages its gitlink OID),
  //    while a nested repo whose `.git` cannot be read cleanly fails closed with an empty fingerprint.
  const nestedParent = repository(t);
  nestedParent.write("root.txt", "root v1\n");
  nestedParent.commit("init parent");

  const nestedDir = join(nestedParent.cwd, "packages", "nested");
  mkdirSync(nestedDir, { recursive: true });
  gitIn(nestedDir, ["init", "--quiet", "--initial-branch=main"]);
  const nestedRepo = repoAt(nestedDir);
  nestedRepo.write("index.ts", "export const v = 1;\n");
  nestedRepo.commit("nested v1");

  const fakeNested = createFakePaseo();
  const pNested = startPlugin({ paseo: fakeNested.paseo, aiSandboxParentDir: tempSandboxParent(t) });
  try {
    const ctx1 = await pNested.call(aiCommitContextRpc, {
      cwd: nestedParent.cwd,
      scope: "all",
      amend: false,
      includeUntrackedContent: true,
    });
    const ctxOptOut1 = await pNested.call(aiCommitContextRpc, {
      cwd: nestedParent.cwd,
      scope: "all",
      amend: false,
      includeUntrackedContent: false,
    });
    assert.ok(ctx1.fingerprint.length > 0);
    assert.ok(ctxOptOut1.fingerprint.length > 0);

    // Advance HEAD inside the nested repo (Commit All would now stage a different gitlink SHA).
    nestedRepo.write("index.ts", "export const v = 2;\n");
    nestedRepo.commit("nested v2");

    const ctx2 = await pNested.call(aiCommitContextRpc, {
      cwd: nestedParent.cwd,
      scope: "all",
      amend: false,
      includeUntrackedContent: true,
    });
    const ctxOptOut2 = await pNested.call(aiCommitContextRpc, {
      cwd: nestedParent.cwd,
      scope: "all",
      amend: false,
      includeUntrackedContent: false,
    });
    assert.ok(ctx2.fingerprint.length > 0);
    assert.ok(ctxOptOut2.fingerprint.length > 0);
    assert.notEqual(ctx2.fingerprint, ctx1.fingerprint, "advancing untracked nested repo HEAD must invalidate Apply fingerprint");
    assert.notEqual(
      ctxOptOut2.fingerprint,
      ctxOptOut1.fingerprint,
      "advancing untracked nested repo HEAD must invalidate Apply fingerprint even when untracked file content is opted out",
    );

    // Corrupt `.git/config` inside the nested repo so Git refuses to resolve its HEAD -> fail closed (`""`).
    writeFileSync(join(nestedDir, ".git", "config"), "[core\n", "utf8");
    const ctxCorrupt = await pNested.call(aiCommitContextRpc, {
      cwd: nestedParent.cwd,
      scope: "all",
      amend: false,
      includeUntrackedContent: true,
    });
    assert.equal(ctxCorrupt.fingerprint, "", "unreadable/corrupt nested repo `.git` must fail closed with empty fingerprint");
  } finally {
    pNested.stop();
  }
});

test("ai Round 11 hardening: commented-out credentials, spaced/Unicode public YAML block headers, and directory-only opt-out fingerprinting", async (t) => {
  const repo = repository(t);
  repo.write("config/r11.yaml", "app:\n  name: demo\n");
  repo.commit("seed");

  // 1. P0 #1 + P0 #2: Tracked and opted-in untracked YAML files containing commented-out passwords alongside
  //    harmless comments, plus `release notes: |` and `说明: |-` public blocks containing `{`/`[` directly before
  //    plain comma-containing passphrases.
  repo.write(
    "config/r11.yaml",
    [
      "app:",
      "  name: demo",
      "# harmless tracked note about release",
      "# password: TRACKED_R11_COMMENT_SECRET_111",
      "release notes: |",
      "  example json {",
      "password: TRACKED_R11_RELEASE_HEAD, TRACKED_R11_RELEASE_AFTER_COMMA",
      "public_after_release: KEEP_R11_TRACKED_RELEASE",
      "说明: |-",
      "  example array [",
      "api_key: TRACKED_R11_UNICODE_HEAD, TRACKED_R11_UNICODE_AFTER_COMMA",
      "public_after_unicode: KEEP_R11_TRACKED_UNICODE",
    ].join("\n") + "\n",
  );
  repo.write(
    "config/untracked-r11.yaml",
    [
      "# harmless untracked note about deployment",
      "# password: UNTRACKED_R11_COMMENT_SECRET_222",
      "release notes: |",
      "  example json {",
      "password: UNTRACKED_R11_RELEASE_HEAD, UNTRACKED_R11_RELEASE_AFTER_COMMA",
      "public_after_release: KEEP_R11_UNTRACKED_RELEASE",
      "说明: |-",
      "  example array [",
      "api_key: UNTRACKED_R11_UNICODE_HEAD, UNTRACKED_R11_UNICODE_AFTER_COMMA",
      "public_after_unicode: KEEP_R11_UNTRACKED_UNICODE",
    ].join("\n") + "\n",
  );

  const fake = createFakePaseo();
  const plugin = startPlugin({ paseo: fake.paseo, aiSandboxParentDir: tempSandboxParent(t) });
  try {
    const sub = plugin.subscribe(aiGenerateCommitSub, {
      cwd: repo.cwd,
      requestId: "req-r11-sanitize",
      scope: "all",
      amend: false,
      providerId: "claude",
      modelId: "claude-3.5-haiku",
      includeUntrackedContent: true,
    });
    await sub.done;
    const prompt = String(fake.calls[0]?.options.prompt ?? "");
    for (const leaked of [
      "TRACKED_R11_COMMENT_SECRET_111",
      "TRACKED_R11_RELEASE_HEAD",
      "TRACKED_R11_RELEASE_AFTER_COMMA",
      "TRACKED_R11_UNICODE_HEAD",
      "TRACKED_R11_UNICODE_AFTER_COMMA",
      "UNTRACKED_R11_COMMENT_SECRET_222",
      "UNTRACKED_R11_RELEASE_HEAD",
      "UNTRACKED_R11_RELEASE_AFTER_COMMA",
      "UNTRACKED_R11_UNICODE_HEAD",
      "UNTRACKED_R11_UNICODE_AFTER_COMMA",
    ]) {
      assert.equal(prompt.includes(leaked), false, `expected ${leaked} to stay out of outbound prompt`);
    }
    for (const kept of [
      "# harmless tracked note about release",
      "# harmless untracked note about deployment",
      "KEEP_R11_TRACKED_RELEASE",
      "KEEP_R11_TRACKED_UNICODE",
      "KEEP_R11_UNTRACKED_RELEASE",
      "KEEP_R11_UNTRACKED_UNICODE",
    ]) {
      assert.ok(prompt.includes(kept), `expected harmless comment or public field ${kept} to survive in prompt`);
    }
  } finally {
    plugin.stop();
  }

  // 2. P1 #2: When `includeUntrackedContent: false`, opted-out regular files are never opened (even if chmod 000),
  //    while opted-out untracked nested repo directories still hash their gitlink HEAD via directory-only inspection.
  const optOutRepo = repository(t);
  optOutRepo.write("root.txt", "v1\n");
  optOutRepo.commit("init");
  const secretUntracked = join(optOutRepo.cwd, "private-notes.txt");
  writeFileSync(secretUntracked, "NEVER_OPEN_WHEN_OPTED_OUT\n", "utf8");
  if (process.platform !== "win32" && typeof process.getuid === "function" && process.getuid() !== 0) {
    chmodSync(secretUntracked, 0o000);
    t.after(() => {
      try {
        chmodSync(secretUntracked, 0o600);
      } catch {
        // best-effort cleanup
      }
    });
  }
  const nestedDir = join(optOutRepo.cwd, "packages", "sub");
  mkdirSync(nestedDir, { recursive: true });
  gitIn(nestedDir, ["init", "--quiet", "--initial-branch=main"]);
  const nested = repoAt(nestedDir);
  nested.write("a.ts", "export const a = 1;\n");
  nested.commit("sub v1");

  const fakeOptOut = createFakePaseo();
  const pOptOut = startPlugin({ paseo: fakeOptOut.paseo, aiSandboxParentDir: tempSandboxParent(t) });
  try {
    const ctx1 = await pOptOut.call(aiCommitContextRpc, {
      cwd: optOutRepo.cwd,
      scope: "all",
      amend: false,
      includeUntrackedContent: false,
    });
    assert.ok(ctx1.fingerprint.length > 0, "opted-out chmod 000 file must never be opened during fingerprinting");

    nested.write("a.ts", "export const a = 2;\n");
    nested.commit("sub v2");
    const ctx2 = await pOptOut.call(aiCommitContextRpc, {
      cwd: optOutRepo.cwd,
      scope: "all",
      amend: false,
      includeUntrackedContent: false,
    });
    assert.ok(ctx2.fingerprint.length > 0);
    assert.notEqual(ctx2.fingerprint, ctx1.fingerprint, "opted-out nested repo HEAD advance must change fingerprint");
  } finally {
    pOptOut.stop();
  }
});

test("ai Round 12 hardening: commented-out multiline YAML credentials, touching JS/TS line comments, and collection-key YAML block headers in outbound prompts", async (t) => {
  const repo = repository(t);
  repo.write("config/r12.yaml", "app:\n  name: demo\n");
  repo.write("src/r12.ts", "export const ok = 0;\n");
  repo.commit("seed");

  repo.write(
    "config/r12.yaml",
    [
      "app:",
      "  name: demo",
      "# password: |-",
      "#   TRACKED_R12_COMMENTED_BLOCK_1",
      "#   TRACKED_R12_COMMENTED_BLOCK_2",
      "# harmless tracked r12 comment",
      "[region, service]: |",
      "  example json {",
      "password: TRACKED_R12_COLL_HEAD, TRACKED_R12_COLL_AFTER_COMMA",
      "public_after_coll: KEEP_R12_TRACKED_COLL",
    ].join("\n") + "\n",
  );
  repo.write(
    "config/untracked-r12.yaml",
    [
      "# password: |-",
      "#   UNTRACKED_R12_COMMENTED_BLOCK_1",
      "#   UNTRACKED_R12_COMMENTED_BLOCK_2",
      "# harmless untracked r12 comment",
      "[region, service]: |",
      "  example json {",
      "password: UNTRACKED_R12_COLL_HEAD, UNTRACKED_R12_COLL_AFTER_COMMA",
      "public_after_coll: KEEP_R12_UNTRACKED_COLL",
    ].join("\n") + "\n",
  );
  repo.write(
    "src/r12.ts",
    [
      "export const ok = 1;// password: TRACKED_R12_TS_TOUCHING_SECRET",
      'export const url = "https://example.com";// harmless ts r12 note',
    ].join("\n") + "\n",
  );

  const fake = createFakePaseo();
  const plugin = startPlugin({ paseo: fake.paseo, aiSandboxParentDir: tempSandboxParent(t) });
  try {
    const sub = plugin.subscribe(aiGenerateCommitSub, {
      cwd: repo.cwd,
      requestId: "req-r12-sanitize",
      scope: "all",
      amend: false,
      providerId: "claude",
      modelId: "claude-3.5-haiku",
      includeUntrackedContent: true,
    });
    await sub.done;
    const prompt = String(fake.calls[0]?.options.prompt ?? "");
    for (const leaked of [
      "TRACKED_R12_COMMENTED_BLOCK_1",
      "TRACKED_R12_COMMENTED_BLOCK_2",
      "TRACKED_R12_COLL_HEAD",
      "TRACKED_R12_COLL_AFTER_COMMA",
      "UNTRACKED_R12_COMMENTED_BLOCK_1",
      "UNTRACKED_R12_COMMENTED_BLOCK_2",
      "UNTRACKED_R12_COLL_HEAD",
      "UNTRACKED_R12_COLL_AFTER_COMMA",
      "TRACKED_R12_TS_TOUCHING_SECRET",
    ]) {
      assert.equal(prompt.includes(leaked), false, `expected ${leaked} to stay out of outbound prompt`);
    }
    for (const kept of [
      "# harmless tracked r12 comment",
      "KEEP_R12_TRACKED_COLL",
      "# harmless untracked r12 comment",
      "KEEP_R12_UNTRACKED_COLL",
      "// harmless ts r12 note",
    ]) {
      assert.ok(prompt.includes(kept), `expected harmless comment or public field ${kept} to survive in prompt`);
    }
  } finally {
    plugin.stop();
  }
});

test("ai Round 13 hardening: blank-separated commented YAML scalars, credentials inside collection keys, and multiline TS template closing-line comments in outbound prompts", async (t) => {
  const repo = repository(t);
  repo.write("config/r13.yaml", "app:\n  name: demo\n");
  repo.write("src/r13.ts", "export const greeting = `hi`;\n");
  repo.commit("seed");

  repo.write(
    "config/r13.yaml",
    [
      "app:",
      "  name: demo",
      "# password: |-",
      "#   TRACKED_R13_COMMENT_PARA_1",
      "",
      "#   TRACKED_R13_COMMENT_PARA_2",
      "# harmless tracked r13 comment",
      "{api_key: TRACKED_R13_KEY_CRED_SECRET}: |",
      "  KEEP_R13_TRACKED_BLOCK_BODY",
    ].join("\n") + "\n",
  );
  repo.write(
    "config/untracked-r13.yaml",
    [
      "# password: |-",
      "#   UNTRACKED_R13_COMMENT_PARA_1",
      "",
      "#   UNTRACKED_R13_COMMENT_PARA_2",
      "# harmless untracked r13 comment",
      "{api_key: UNTRACKED_R13_KEY_CRED_SECRET}: |",
      "  KEEP_R13_UNTRACKED_BLOCK_BODY",
    ].join("\n") + "\n",
  );
  repo.write(
    "src/r13.ts",
    [
      "export const greeting = `hello",
      "world`; // password: TRACKED_R13_AFTER_TEMPLATE_SECRET",
      "export const done = true; // harmless r13 ts note",
    ].join("\n") + "\n",
  );

  const fake = createFakePaseo();
  const plugin = startPlugin({ paseo: fake.paseo, aiSandboxParentDir: tempSandboxParent(t) });
  try {
    const sub = plugin.subscribe(aiGenerateCommitSub, {
      cwd: repo.cwd,
      requestId: "req-r13-sanitize",
      scope: "all",
      amend: false,
      providerId: "claude",
      modelId: "claude-3.5-haiku",
      includeUntrackedContent: true,
    });
    await sub.done;
    const prompt = String(fake.calls[0]?.options.prompt ?? "");
    for (const leaked of [
      "TRACKED_R13_COMMENT_PARA_1",
      "TRACKED_R13_COMMENT_PARA_2",
      "TRACKED_R13_KEY_CRED_SECRET",
      "UNTRACKED_R13_COMMENT_PARA_1",
      "UNTRACKED_R13_COMMENT_PARA_2",
      "UNTRACKED_R13_KEY_CRED_SECRET",
      "TRACKED_R13_AFTER_TEMPLATE_SECRET",
    ]) {
      assert.equal(prompt.includes(leaked), false, `expected ${leaked} to stay out of outbound prompt`);
    }
    for (const kept of [
      "# harmless tracked r13 comment",
      "KEEP_R13_TRACKED_BLOCK_BODY",
      "# harmless untracked r13 comment",
      "KEEP_R13_UNTRACKED_BLOCK_BODY",
      "// harmless r13 ts note",
    ]) {
      assert.ok(prompt.includes(kept), `expected harmless comment or public block body ${kept} to survive in prompt`);
    }
  } finally {
    plugin.stop();
  }
});

test("ai Round 14 hardening: embedded YAML passphrases in TS multiline templates and regex literals containing backticks before credential comments", async (t) => {
  const repo = repository(t);
  repo.write("src/r14-template.ts", "export const tpl = ``;\n");
  repo.write("src/r14-regex.ts", "export const re = /a/;\n");
  repo.commit("seed");

  repo.write(
    "src/r14-template.ts",
    [
      "export const tpl = `",
      "  password: R14_EMBEDDED_MULTI WORD TEMPLATE PASSPHRASE",
      "  client_secret: |-",
      "    R14_EMBEDDED_BLOCK_SECRET",
      "  public_in_template: KEEP_R14_TEMPLATE_PUBLIC",
      "`; // password: R14_AFTER_TEMPLATE_COMMENT_SECRET",
    ].join("\n") + "\n",
  );
  repo.write(
    "src/r14-regex.ts",
    [
      "export const hasBacktick = /`/g;",
      "// password: R14_AFTER_REGEX_BACKTICK_SECRET",
      "export const keepRegex = true; // harmless r14 regex note",
    ].join("\n") + "\n",
  );

  const fake = createFakePaseo();
  const plugin = startPlugin({ paseo: fake.paseo, aiSandboxParentDir: tempSandboxParent(t) });
  try {
    const sub = plugin.subscribe(aiGenerateCommitSub, {
      cwd: repo.cwd,
      requestId: "req-r14-sanitize",
      scope: "all",
      amend: false,
      providerId: "claude",
      modelId: "claude-3.5-haiku",
      includeUntrackedContent: true,
    });
    await sub.done;
    const prompt = String(fake.calls[0]?.options.prompt ?? "");
    for (const leaked of [
      "R14_EMBEDDED_MULTI",
      "PASSPHRASE",
      "R14_EMBEDDED_BLOCK_SECRET",
      "R14_AFTER_TEMPLATE_COMMENT_SECRET",
      "R14_AFTER_REGEX_BACKTICK_SECRET",
    ]) {
      assert.equal(prompt.includes(leaked), false, `expected ${leaked} to stay out of outbound prompt`);
    }
    for (const kept of ["KEEP_R14_TEMPLATE_PUBLIC", "// harmless r14 regex note"]) {
      assert.ok(prompt.includes(kept), `expected public field or harmless comment ${kept} to survive in prompt`);
    }
  } finally {
    plugin.stop();
  }
});

test("ai Round 15 hardening: interpolated & indented YAML passwords in TS templates, postfix ++/-- division before credential comments, and cross-platform regular .git gitfile fingerprinting", async (t) => {
  const repo = repository(t);
  repo.write("src/r15-template.ts", "export const cfg = ``;\n");
  repo.write("src/r15-div.ts", "export let counter = 1;\n");
  repo.commit("seed");

  repo.write(
    "src/r15-template.ts",
    [
      "export const cfg = `",
      "  password: ${prefix}R15_INTERP_PRIVATE_SUFFIX",
      "  api_key:",
      "    R15_INDENTED_PLAIN_LINE_1",
      "    R15_INDENTED_PLAIN_LINE_2",
      "  public_r15_field: KEEP_R15_TEMPLATE_PUBLIC",
      "`; // password: R15_CLOSING_LINE_COMMENT_SECRET",
    ].join("\n") + "\n",
  );
  repo.write(
    "src/r15-div.ts",
    [
      "export let counter = 1;",
      "export const ratioA = counter++ / scale; // password: R15_POSTFIX_INC_COMMENT_SECRET",
      "export const ratioB = counter-- / scale; // password: R15_POSTFIX_DEC_COMMENT_SECRET",
      "export const ratioC = counter /* note */ / scale; // password: R15_BC_DIV_COMMENT_SECRET",
      "export const keepDiv = true; // harmless r15 div note",
    ].join("\n") + "\n",
  );

  const fake = createFakePaseo();
  const plugin = startPlugin({ paseo: fake.paseo, aiSandboxParentDir: tempSandboxParent(t) });
  try {
    const sub = plugin.subscribe(aiGenerateCommitSub, {
      cwd: repo.cwd,
      requestId: "req-r15-sanitize",
      scope: "all",
      amend: false,
      providerId: "claude",
      modelId: "claude-3.5-haiku",
      includeUntrackedContent: true,
    });
    await sub.done;
    const prompt = String(fake.calls[0]?.options.prompt ?? "");
    for (const leaked of [
      "R15_INTERP_PRIVATE_SUFFIX",
      "R15_INDENTED_PLAIN_LINE_1",
      "R15_INDENTED_PLAIN_LINE_2",
      "R15_CLOSING_LINE_COMMENT_SECRET",
      "R15_POSTFIX_INC_COMMENT_SECRET",
      "R15_POSTFIX_DEC_COMMENT_SECRET",
      "R15_BC_DIV_COMMENT_SECRET",
    ]) {
      assert.equal(prompt.includes(leaked), false, `expected ${leaked} to stay out of outbound prompt`);
    }
    for (const kept of ["KEEP_R15_TEMPLATE_PUBLIC", "// harmless r15 div note"]) {
      assert.ok(prompt.includes(kept), `expected public field or harmless comment ${kept} to survive in prompt`);
    }
  } finally {
    plugin.stop();
  }

  // Cross-platform (Linux + Windows) verification of regular `.git` gitfile bounded-handle reading & HEAD tracking.
  const parent = repository(t);
  parent.write("root.txt", "root\n");
  parent.commit("init");
  const wtDir = join(parent.cwd, "packages", "gitfile-sub");
  const adminDir = join(tempSandboxParent(t), "external-gitdir");
  mkdirSync(wtDir, { recursive: true });
  gitIn(wtDir, ["init", "--quiet", "--initial-branch=main"]);
  const subRepo = repoAt(wtDir);
  subRepo.write("index.ts", "export const v = 1;\n");
  subRepo.commit("sub v1");
  renameSync(join(wtDir, ".git"), adminDir);
  writeFileSync(join(wtDir, ".git"), `gitdir: ${adminDir.replace(/\\/g, "/")}\n`, "utf8");

  const fakeGf = createFakePaseo();
  const pGf = startPlugin({ paseo: fakeGf.paseo, aiSandboxParentDir: tempSandboxParent(t) });
  try {
    const ctx1 = await pGf.call(aiCommitContextRpc, {
      cwd: parent.cwd,
      scope: "all",
      amend: false,
      includeUntrackedContent: false,
    });
    assert.ok(ctx1.fingerprint.length > 0, "regular `.git` gitfile nested repo must produce a valid fingerprint on all OSes");

    subRepo.write("index.ts", "export const v = 2;\n");
    subRepo.commit("sub v2");
    const ctx2 = await pGf.call(aiCommitContextRpc, {
      cwd: parent.cwd,
      scope: "all",
      amend: false,
      includeUntrackedContent: false,
    });
    assert.ok(ctx2.fingerprint.length > 0);
    assert.notEqual(ctx2.fingerprint, ctx1.fingerprint, "advancing HEAD in a gitfile nested repo must invalidate Apply fingerprint");
  } finally {
    pGf.stop();
  }
});

test("ai Round 16 hardening: multiline & nested template interpolations and continuation-line division before credential comments in outbound prompts", async (t) => {
  const repo = repository(t);
  repo.write("src/r16-template.ts", "export const cfg = ``;\n");
  repo.write("src/r16-div.ts", "export let counter = 1;\n");
  repo.commit("seed");

  repo.write(
    "src/r16-template.ts",
    [
      "export const cfg = `",
      "  password: ${",
      "    getPrefix()",
      "  }R16_MULTILINE_INTERP_SECRET",
      "  public_r16_ml: KEEP_R16_AFTER_ML_INTERP",
      "  api_key:",
      "    ${`R16_NESTED_SECRET_${x}`}R16_AFTER_NESTED_TPL_SECRET",
      "    R16_SECOND_INDENTED_SECRET",
      "  public_r16_nested: KEEP_R16_AFTER_NESTED",
      "`; // password: R16_AFTER_TPL_CLOSE_SECRET",
    ].join("\n") + "\n",
  );
  repo.write(
    "src/r16-div.ts",
    [
      "export let counter = 1;",
      "export const ratio = counter++",
      "  / scale; // password: R16_CONTINUATION_DIV_SECRET",
      "export const keepR16 = true; // harmless r16 continuation note",
    ].join("\n") + "\n",
  );

  const fake = createFakePaseo();
  const plugin = startPlugin({ paseo: fake.paseo, aiSandboxParentDir: tempSandboxParent(t) });
  try {
    const sub = plugin.subscribe(aiGenerateCommitSub, {
      cwd: repo.cwd,
      requestId: "req-r16-sanitize",
      scope: "all",
      amend: false,
      providerId: "claude",
      modelId: "claude-3.5-haiku",
      includeUntrackedContent: true,
    });
    await sub.done;
    const prompt = String(fake.calls[0]?.options.prompt ?? "");
    for (const leaked of [
      "R16_MULTILINE_INTERP_SECRET",
      "R16_NESTED_SECRET_",
      "R16_AFTER_NESTED_TPL_SECRET",
      "R16_SECOND_INDENTED_SECRET",
      "R16_AFTER_TPL_CLOSE_SECRET",
      "R16_CONTINUATION_DIV_SECRET",
    ]) {
      assert.equal(prompt.includes(leaked), false, `expected ${leaked} to stay out of outbound prompt`);
    }
    for (const kept of ["KEEP_R16_AFTER_ML_INTERP", "KEEP_R16_AFTER_NESTED", "// harmless r16 continuation note"]) {
      assert.ok(prompt.includes(kept), `expected adjacent public field or harmless comment ${kept} to survive in prompt`);
    }
  } finally {
    plugin.stop();
  }
});

test("ai Round 17 hardening: quoted interpolation fallbacks, template flow/quoted boundaries, JSON-in-string credentials, multiline assignments, and dot-keyword division in outbound prompts", async (t) => {
  const repo = repository(t);
  repo.write("src/r17-secrets.ts", "export const init = 1;\n");
  repo.commit("seed");

  repo.write(
    "src/r17-secrets.ts",
    [
      'export const password = `${configured ?? "R17_OUT_TPL_FALLBACK"}`;',
      "export const cfg = `",
      "  db: {password: ${prefix ?? 'R17_OUT_FLOW_FALLBACK'}R17_OUT_FLOW_SUFFIX, port: 443}",
      '  password: "R17_OUT_Q_LINE1_${part}',
      "    # R17_OUT_HASH_IN_QUOTED_PW",
      '    R17_OUT_Q_LINE3"',
      "  public_r17: KEEP_R17_OUT_PUBLIC",
      "`;",
      'export const jsonSingle = \'{"password":"R17_OUT_JSON_SINGLE","public":"KEEP_R17_JSON_SINGLE"}\';',
      'export const jsonDouble = "{\\"password\\":\\"R17_OUT_JSON_DOUBLE\\",\\"public\\":\\"KEEP_R17_JSON_DOUBLE\\"}";',
      'export const uiLabel = "password: " + getLabel();',
      "export const api_key =",
      '  "R17_OUT_NEXTLINE_INIT";',
      "export const ratio = metrics.new / scale; // password: R17_OUT_DOT_NEW_DIV_SECRET",
      "export const ratioBang = value! / scale; // token: R17_OUT_NONNULL_DIV_SECRET",
      "export const keepR17 = true; // harmless r17 outbound note",
    ].join("\n") + "\n",
  );

  const fake = createFakePaseo();
  const plugin = startPlugin({ paseo: fake.paseo, aiSandboxParentDir: tempSandboxParent(t) });
  try {
    const sub = plugin.subscribe(aiGenerateCommitSub, {
      cwd: repo.cwd,
      requestId: "req-r17-sanitize",
      scope: "all",
      amend: false,
      providerId: "claude",
      modelId: "claude-3.5-haiku",
      includeUntrackedContent: true,
    });
    await sub.done;
    const prompt = String(fake.calls[0]?.options.prompt ?? "");
    for (const leaked of [
      "R17_OUT_TPL_FALLBACK",
      "R17_OUT_FLOW_FALLBACK",
      "R17_OUT_FLOW_SUFFIX",
      "R17_OUT_Q_LINE1_",
      "R17_OUT_HASH_IN_QUOTED_PW",
      "R17_OUT_Q_LINE3",
      "R17_OUT_JSON_SINGLE",
      "R17_OUT_JSON_DOUBLE",
      "R17_OUT_NEXTLINE_INIT",
      "R17_OUT_DOT_NEW_DIV_SECRET",
      "R17_OUT_NONNULL_DIV_SECRET",
    ]) {
      assert.equal(prompt.includes(leaked), false, `expected ${leaked} to stay out of outbound prompt`);
    }
    for (const kept of [
      "port: 443}",
      "KEEP_R17_OUT_PUBLIC",
      "KEEP_R17_JSON_SINGLE",
      "KEEP_R17_JSON_DOUBLE",
      '"password: " + getLabel()',
      "// harmless r17 outbound note",
    ]) {
      assert.ok(prompt.includes(kept), `expected adjacent public field or harmless text ${kept} to survive in prompt`);
    }
  } finally {
    plugin.stop();
  }

  // Round 17 P2 #7: On Windows, a drive-rooted `.git` gitfile (`gitdir: \...` with no drive letter) must resolve
  // against the worktree's own volume (e.g. `C:` in temp dirs even when the daemon CWD is on `D:`).
  if (process.platform === "win32") {
    const parent = repository(t);
    parent.write("root.txt", "root\n");
    parent.commit("init");
    const wtDir = join(parent.cwd, "packages", "win-drive-rooted-sub");
    const adminDir = join(tempSandboxParent(t), "win-drive-rooted-admin");
    mkdirSync(wtDir, { recursive: true });
    gitIn(wtDir, ["init", "--quiet", "--initial-branch=main"]);
    const subRepo = repoAt(wtDir);
    subRepo.write("index.ts", "export const v = 1;\n");
    subRepo.commit("sub v1");
    renameSync(join(wtDir, ".git"), adminDir);
    const driveRootedTarget = adminDir.replace(/^[A-Za-z]:/, "");
    assert.ok(driveRootedTarget.startsWith("\\"), `expected drive-rooted path, got ${driveRootedTarget}`);
    writeFileSync(join(wtDir, ".git"), `gitdir: ${driveRootedTarget}\n`, "utf8");

    const fakeWin = createFakePaseo();
    const pWin = startPlugin({ paseo: fakeWin.paseo, aiSandboxParentDir: tempSandboxParent(t) });
    try {
      const ctx1 = await pWin.call(aiCommitContextRpc, {
        cwd: parent.cwd,
        scope: "all",
        amend: false,
        includeUntrackedContent: false,
      });
      assert.ok(ctx1.fingerprint.length > 0, "Windows drive-rooted gitfile must produce a non-empty Apply fingerprint");

      subRepo.write("index.ts", "export const v = 2;\n");
      subRepo.commit("sub v2");
      const ctx2 = await pWin.call(aiCommitContextRpc, {
        cwd: parent.cwd,
        scope: "all",
        amend: false,
        includeUntrackedContent: false,
      });
      assert.ok(ctx2.fingerprint.length > 0);
      assert.notEqual(ctx2.fingerprint, ctx1.fingerprint, "advancing HEAD in a Windows drive-rooted gitfile repo must change fingerprint");
    } finally {
      pWin.stop();
    }
  }
});

test("ai Round 18 hardening: escaped JSON quotes, backslash continuations, public YAML blocks in templates, anchors with =, equals-style templates, and typed TS declarations in outbound prompts", async (t) => {
  const repo = repository(t);
  repo.write("src/r18-code.ts", "export const init = 1;\n");
  repo.write("config/r18.yaml", "service: demo\n");
  repo.commit("seed");

  repo.write(
    "src/r18-code.ts",
    [
      'export const jsonSingleEsc = \'{"password":"R18_OUT_SQ_PRE\\\\"R18_OUT_SQ_POST","public":"KEEP_R18_OUT_SQ"}\';',
      'export const jsonCont = \'{"password":"R18_OUT_CONT1_\\',
      'R18_OUT_CONT2","public":"KEEP_R18_OUT_CONT"}\';',
      "export const tpl = `",
      "  description: |",
      "    literal brace { inside template public block",
      "  password: |",
      "    part1, R18_OUT_BLOCK_AFTER_COMMA",
      "  api_key: &db=prod |-",
      "    region: R18_OUT_ANCHOR_EQ_BLOCK",
      "  public_r18_tpl: KEEP_R18_OUT_TPL_PUBLIC",
      "`;",
      "export const envTpl = `",
      "  PASSWORD = ${configured ?? 'R18_OUT_ENV_FB'}R18_OUT_ENV_SUFFIX # harmless r18 env comment",
      "  PUBLIC_HOST = keep.r18.out.example.com",
      "`;",
      'export const password: string = "R18_OUT_TYPED_INIT";',
      'export function connect(secret: string = "R18_OUT_TYPED_PARAM", host: string = "KEEP_R18_OUT_HOST") { return host; }',
    ].join("\n") + "\n",
  );
  repo.write(
    "config/r18.yaml",
    [
      "service: demo",
      "password: &db=prod |-",
      "  region: R18_OUT_YAML_ANCHOR_EQ",
      "public_r18_yaml: KEEP_R18_OUT_YAML_PUBLIC",
    ].join("\n") + "\n",
  );

  const fake = createFakePaseo();
  const plugin = startPlugin({ paseo: fake.paseo, aiSandboxParentDir: tempSandboxParent(t) });
  try {
    const sub = plugin.subscribe(aiGenerateCommitSub, {
      cwd: repo.cwd,
      requestId: "req-r18-sanitize",
      scope: "all",
      amend: false,
      providerId: "claude",
      modelId: "claude-3.5-haiku",
      includeUntrackedContent: true,
    });
    await sub.done;
    const prompt = String(fake.calls[0]?.options.prompt ?? "");
    for (const leaked of [
      "R18_OUT_SQ_PRE",
      "R18_OUT_SQ_POST",
      "R18_OUT_CONT1_",
      "R18_OUT_CONT2",
      "R18_OUT_BLOCK_AFTER_COMMA",
      "R18_OUT_ANCHOR_EQ_BLOCK",
      "R18_OUT_ENV_FB",
      "R18_OUT_ENV_SUFFIX",
      "R18_OUT_TYPED_INIT",
      "R18_OUT_TYPED_PARAM",
      "R18_OUT_YAML_ANCHOR_EQ",
    ]) {
      assert.equal(prompt.includes(leaked), false, `expected ${leaked} to stay out of outbound prompt`);
    }
    for (const kept of [
      "KEEP_R18_OUT_SQ",
      "KEEP_R18_OUT_CONT",
      "KEEP_R18_OUT_TPL_PUBLIC",
      "# harmless r18 env comment",
      "PUBLIC_HOST = keep.r18.out.example.com",
      "KEEP_R18_OUT_HOST",
      "KEEP_R18_OUT_YAML_PUBLIC",
    ]) {
      assert.ok(prompt.includes(kept), `expected adjacent public field or harmless text ${kept} to survive in prompt`);
    }
  } finally {
    plugin.stop();
  }
});

test("ai lightweight review fixes: shadowed plugin extends, snapshot-first fast path avoiding waitForReady stalls, and AWS_SECRET_ACCESS_KEY redaction", async (t) => {
  const repo = repository(t);
  repo.write("deploy.yml", "env:\n  AWS_REGION: us-east-1\n");
  repo.commit("init");
  repo.write(
    "deploy.yml",
    'env:\n  AWS_REGION: us-west-2\n  AWS_SECRET_ACCESS_KEY: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY"\n',
  );

  // 1. Plugin provider `muse` shadowed by `extends: "codex"` runs with Codex options, toolPolicy, and outputSchema.
  const fakeShadowed = createFakePaseo({
    providerOverrides: {
      muse: { extends: "codex" },
    },
  });
  const pShadowed = startPlugin({ paseo: fakeShadowed.paseo, aiSandboxParentDir: tempSandboxParent(t) });
  try {
    const sub = pShadowed.subscribe(aiGenerateCommitSub, {
      cwd: repo.cwd,
      requestId: "req-shadowed-muse",
      scope: "all",
      amend: false,
      providerId: "muse",
      modelId: "gpt-5-mini",
    });
    await sub.done;
    assert.equal(sub.events.find((e) => e.type === "result")?.type, "result");
    const call = fakeShadowed.calls[0]!;
    const cfg = call.options.config as { toolPolicy?: unknown; options?: Record<string, unknown> };
    assert.deepEqual(cfg.toolPolicy, { preapproved: [] });
    assert.deepEqual(cfg.options, {
      plan_mode: true,
      approval_policy: "never",
      sandbox_mode: "read-only",
      web_search: "disabled",
      features: { multi_agent_v2: false },
    });
    assert.ok(call.options.outputSchema, "shadowed muse extending codex should use Codex outputSchema");
    const prompt = String(call.options.prompt ?? "");
    assert.equal(prompt.includes("wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY"), false, "AWS_SECRET_ACCESS_KEY must be redacted");
    assert.ok(prompt.includes("us-west-2"));
  } finally {
    pShadowed.stop();
  }

  // 2. Unrelated provider still "loading" must NOT block explicit ready provider or ready Auto provider on waitForReady.
  const baseFake = createFakePaseo();
  let waitForReadyCalls = 0;
  const origSnap = baseFake.paseo.providers.snapshot.bind(baseFake.paseo.providers);
  baseFake.paseo.providers.snapshot = async () => {
    const snap = await origSnap();
    return {
      entries: snap.entries.map((entry) =>
        entry.provider === "copilot" ? { ...entry, status: "loading", models: [] } : entry,
      ),
    };
  };
  baseFake.paseo.providers.waitForReady = async () => {
    waitForReadyCalls += 1;
    throw new Error("waitForReady must not be called when target provider is already ready in snapshot");
  };

  const pFast = startPlugin({ paseo: baseFake.paseo, aiSandboxParentDir: tempSandboxParent(t) });
  try {
    const subExplicit = pFast.subscribe(aiGenerateCommitSub, {
      cwd: repo.cwd,
      requestId: "req-fast-codex",
      scope: "all",
      amend: false,
      providerId: "codex",
      modelId: "gpt-5-mini",
    });
    await subExplicit.done;
    assert.equal(subExplicit.events.find((e) => e.type === "result")?.type, "result");

    const subAuto = pFast.subscribe(aiGenerateCommitSub, {
      cwd: repo.cwd,
      requestId: "req-fast-auto",
      scope: "all",
      amend: false,
    });
    await subAuto.done;
    assert.equal(subAuto.events.find((e) => e.type === "result")?.type, "result");
    assert.equal(waitForReadyCalls, 0, "snapshot-first fast path must not stall on unrelated loading provider");
  } finally {
    pFast.stop();
  }

  // 3. Cold-start timeout: initial snapshot has only loading entries, codex becomes ready while another provider keeps
  //    loading, waitForReady times out -> fresh follow-up snapshot discovers codex and Auto succeeds.
  const coldFake = createFakePaseo();
  const coldOrigSnap = coldFake.paseo.providers.snapshot.bind(coldFake.paseo.providers);
  let coldSnapCount = 0;
  coldFake.paseo.providers.snapshot = async () => {
    coldSnapCount += 1;
    const snap = await coldOrigSnap();
    if (coldSnapCount === 1) {
      return {
        entries: snap.entries
          .filter((entry) => entry.provider === "codex" || entry.provider === "copilot")
          .map((entry) => ({ ...entry, status: "loading", models: [] })),
      };
    }
    return {
      entries: snap.entries
        .filter((entry) => entry.provider === "codex" || entry.provider === "copilot")
        .map((entry) => (entry.provider === "copilot" ? { ...entry, status: "loading", models: [] } : entry)),
    };
  };
  coldFake.paseo.providers.waitForReady = async () => {
    throw new Error("Timed out waiting for providers: copilot");
  };

  const pCold = startPlugin({ paseo: coldFake.paseo, aiSandboxParentDir: tempSandboxParent(t) });
  try {
    const subCold = pCold.subscribe(aiGenerateCommitSub, {
      cwd: repo.cwd,
      requestId: "req-cold-timeout-recover",
      scope: "all",
      amend: false,
    });
    await subCold.done;
    const res = subCold.events.find((e) => e.type === "result");
    assert.ok(res && res.type === "result", "Auto must succeed via fresh snapshot after waitForReady timeout");
    assert.equal(res.provider, "codex");
    assert.equal(res.model, "gpt-5-mini");
    assert.equal(coldSnapCount, 2, "must re-read snapshot after waitForReady times out");
  } finally {
    pCold.stop();
  }
});
