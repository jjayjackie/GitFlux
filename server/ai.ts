// Paseo-backed AI commit message generation (SDK 0.18.1+).
//
// Exposes:
//   git.ai.catalog           read-only provider & model discovery via `ctx.paseo.providers`
//   git.ai.models            live model list for one provider (builtin or custom)
//   git.ai.commit-context    read-only summary + fingerprint of what scope/files will be sent
//   git.ai.generate-commit   streaming subscription running an ephemeral background Paseo agent (`background: true`,
//                            `autoArchive: true`), supporting custom model IDs with slashes, AGY-crafted prompt
//                            injection, cancellation, reconnect dedup via `requestId`, and strict cleanup.

import type { PluginSettings } from "@getpaseo/plugin/server";
import { createHash } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { AI_ACTIVE_JOBS_MAX, AI_COLLECT_TIMEOUT_MS } from "../shared/limits.ts";
import {
  aiCatalogRpc,
  aiCommitContextRpc,
  aiGenerateCommitSub,
  aiModelsRpc,
  type AiGenerateEvent,
  type AiModelEntry,
  type AiProviderEntry,
} from "../shared/rpc/ai.ts";
import { aiCommitSettingsSchema, type AiCommitSettings } from "../shared/settings.ts";
import { collectAiCommitContext } from "./aiCollector.ts";
import { AI_COMMIT_OUTPUT_SCHEMA, buildCommitPrompt, parseAiCommitOutput } from "./aiPrompt.ts";
import { GitError } from "./core/errors.ts";
import {
  handle,
  handleSubscription,
  type HandlerContext,
  type Registrar,
  type ServerDeps,
  type ServerPaseoApi,
  type SubscriptionHandlerContext,
} from "./core/handler.ts";
import { redact, redactContent } from "./core/sanitize.ts";

/**
 * Reads host AI settings fail-closed: a brand-new host with no saved document returns `{ status: "ready" }` with
 * schema defaults from Paseo's settings store; any invalid or failed settings read refuses generation instead of
 * silently falling back to permissive defaults.
 */
export function createAiSettingsReader(settings: PluginSettings<typeof aiCommitSettingsSchema>): () => Promise<AiCommitSettings> {
  return async () => {
    let state;
    try {
      state = await settings.read();
    } catch (error) {
      throw new GitError("AI_UNAVAILABLE", "Could not read GitFlux AI settings on this host", { cause: error });
    }
    if (state.status !== "ready") {
      throw new GitError("AI_UNAVAILABLE", `GitFlux AI settings on this host are invalid (${state.status})`);
    }
    const parsed = aiCommitSettingsSchema.safeParse(state.values);
    if (!parsed.success) {
      throw new GitError("AI_UNAVAILABLE", "GitFlux AI settings on this host failed validation");
    }
    return parsed.data;
  };
}

export function register(server: Registrar, deps: ServerDeps): void {
  handle(server, deps, aiCatalogRpc, { kind: "read", cwd: "none" }, (input, ctx) => readCatalog(ctx, input.cwd));
  handle(server, deps, aiModelsRpc, { kind: "read", cwd: "none" }, (input, ctx) => readProviderModels(ctx, input.providerId, input.cwd));
  handle(server, deps, aiCommitContextRpc, { kind: "read" }, async (input, ctx) => {
    const saved = await ctx.deps.aiSettings();
    const includeUntrackedContent = saved.includeUntrackedContent && input.includeUntrackedContent;
    const collected = await collectAiCommitContext(ctx, {
      scope: input.scope,
      amend: input.amend,
      includeUntrackedContent,
      includePatches: false,
    });
    return {
      resolvedScope: collected.resolvedScope,
      fingerprint: collected.fingerprint,
      hasChanges: collected.hasChanges,
      totalFiles: collected.totalFiles,
      stagedCount: collected.stagedCount,
      unstagedCount: collected.unstagedCount,
      untrackedCount: collected.untrackedCount,
      filesIncluded: collected.filesIncluded,
      filesSummarized: collected.filesSummarized,
      sensitiveSkipped: collected.sensitiveSkipped,
      truncated: collected.truncated,
    };
  });
  handleSubscription(server, deps, aiGenerateCommitSub, { kind: "read" }, (input, ctx) => runGenerateSubscription(input, ctx));
}

/**
 * Defense-in-depth lifecycle hook: strips host/plugin-contributed tools, MCP servers, and appended prompts from
 * GitFlux's ephemeral commit-message agents on Paseo 0.18.1+.
 */
export function registerLifecycleHooks(server: Registrar): () => void {
  if (typeof server.addHook !== "function") return () => {};
  return server.addHook("agent.open.before", async ({ request }) => {
    if (request.labels?.plugin !== "gitflux" || request.labels?.task !== "commit-message") return;
    return {
      ...request,
      tools: [],
      mcpServers: {},
      appendSystemPrompt: [],
    };
  });
}

// --- Paseo provider catalog helpers --------------------------------------------------------------

interface RawThinkingOption {
  id: string;
  label?: string;
  isDefault?: boolean;
}

interface RawModel {
  id: string;
  label?: string;
  description?: string;
  isDefault?: boolean;
  isSelectable?: boolean;
  defaultThinkingOptionId?: string | null;
  thinkingOptions?: readonly RawThinkingOption[];
}

interface RawProviderEntry {
  provider: string;
  label?: string;
  source?: "builtin" | "custom";
  status?: string;
  enabled?: boolean;
  error?: string | null;
  models?: readonly RawModel[];
}

function normalizeModel(model: RawModel): AiModelEntry {
  return {
    id: model.id,
    label: model.label?.trim() || model.id,
    ...(model.description ? { description: model.description } : {}),
    isDefault: Boolean(model.isDefault),
    defaultThinkingOptionId: model.defaultThinkingOptionId ?? null,
    thinkingOptions: (model.thinkingOptions ?? []).map((opt) => ({
      id: opt.id,
      label: opt.label?.trim() || opt.id,
      ...(opt.isDefault !== undefined ? { isDefault: opt.isDefault } : {}),
    })),
  };
}

function normalizeProvider(entry: RawProviderEntry): AiProviderEntry {
  const models = (entry.models ?? [])
    .filter((model) => model.isSelectable !== false && typeof model.id === "string" && model.id.trim() !== "")
    .map(normalizeModel);
  return {
    id: entry.provider,
    label: entry.label?.trim() || entry.provider,
    source: entry.source === "custom" ? "custom" : "builtin",
    status: entry.status ?? "unknown",
    enabled: entry.enabled !== false,
    error: entry.error ? redact(entry.error) : null,
    models,
  };
}

/** Safely accesses `ctx.paseo.providers` (returning null when the preview/test harness has no Paseo API). */
function providersOf(paseo: ServerPaseoApi | undefined): ServerPaseoApi["providers"] | null {
  if (!paseo) return null;
  try {
    const providers = paseo.providers;
    return providers && typeof providers.snapshot === "function" ? providers : null;
  } catch {
    return null;
  }
}

async function fetchSnapshotEntries(paseo: ServerPaseoApi, cwd?: string): Promise<AiProviderEntry[]> {
  const providers = providersOf(paseo);
  if (!providers) return [];
  let rawEntries: readonly RawProviderEntry[] = [];
  try {
    const ready = await providers.waitForReady({ ...(cwd ? { cwd } : {}), timeoutMs: 8_000 });
    rawEntries = (ready?.entries ?? []) as readonly RawProviderEntry[];
  } catch {
    try {
      const snap = await providers.snapshot(cwd ? { cwd } : undefined);
      rawEntries = (snap?.entries ?? []) as readonly RawProviderEntry[];
    } catch {
      rawEntries = [];
    }
  }

  const byId = new Map<string, AiProviderEntry>();
  for (const entry of rawEntries) {
    if (typeof entry?.provider !== "string" || !entry.provider.trim()) continue;
    byId.set(entry.provider, normalizeProvider(entry));
  }

  if (byId.size === 0 && typeof providers.listAvailable === "function") {
    try {
      const avail = await providers.listAvailable();
      for (const item of avail?.providers ?? []) {
        if (typeof item?.provider !== "string" || !item.provider.trim() || byId.has(item.provider)) continue;
        byId.set(item.provider, {
          id: item.provider,
          label: item.provider,
          source: "builtin",
          status: item.available ? "ready" : "unavailable",
          enabled: item.available,
          error: item.error ? redact(item.error) : null,
          models: [],
        });
      }
    } catch {
      // ignore fallback errors
    }
  }

  // Also surface custom providers declared in daemon config if snapshot hasn't hydrated them yet.
  try {
    const configApi = paseo.config;
    if (configApi && typeof configApi.get === "function") {
      const res = await configApi.get();
      const rawConfig = res?.config as unknown as { providers?: Record<string, { label?: string; enabled?: boolean }> } | undefined;
      if (rawConfig?.providers && typeof rawConfig.providers === "object") {
        for (const [id, spec] of Object.entries(rawConfig.providers)) {
          if (!id.trim() || byId.has(id)) continue;
          byId.set(id, {
            id,
            label: spec?.label?.trim() || id,
            source: "custom",
            status: spec?.enabled === false ? "disabled" : "configured",
            enabled: spec?.enabled !== false,
            error: null,
            models: [],
          });
        }
      }
    }
  } catch {
    // config inspection is purely additive
  }

  return [...byId.values()].sort((a, b) => {
    const readyA = a.enabled && a.status === "ready" ? 0 : 1;
    const readyB = b.enabled && b.status === "ready" ? 0 : 1;
    if (readyA !== readyB) return readyA - readyB;
    return a.label.localeCompare(b.label);
  });
}

async function readCatalog(ctx: HandlerContext, cwd?: string) {
  const providers = providersOf(ctx.paseo);
  if (!providers || !ctx.paseo) {
    return {
      available: false,
      reason: "Paseo AI providers are unavailable on this host",
      providers: [] as AiProviderEntry[],
    };
  }
  try {
    const entries = await fetchSnapshotEntries(ctx.paseo, cwd);
    return {
      available: true,
      reason: entries.length === 0 ? "No Paseo AI providers are configured on this host" : null,
      providers: entries,
    };
  } catch (error) {
    return {
      available: false,
      reason: redact(error instanceof Error ? error.message : String(error)),
      providers: [] as AiProviderEntry[],
    };
  }
}

async function readProviderModels(ctx: HandlerContext, providerId: string, cwd?: string) {
  const providers = providersOf(ctx.paseo);
  if (!providers) {
    throw new GitError("AI_UNAVAILABLE", "Paseo AI providers are unavailable on this host");
  }
  try {
    const result = await providers.listModels(providerId, cwd ? { cwd } : undefined);
    const models = ((result?.models ?? []) as readonly RawModel[])
      .filter((model) => model.isSelectable !== false && typeof model.id === "string" && model.id.trim() !== "")
      .map(normalizeModel);
    return {
      providerId,
      models,
      error: result?.error ? redact(result.error) : null,
    };
  } catch (error) {
    throw new GitError("AI_PROVIDER_NOT_FOUND", redact(error instanceof Error ? error.message : String(error)), { cause: error });
  }
}

// --- model resolution ----------------------------------------------------------------------------

interface ResolvedModel {
  providerId: string;
  modelId: string;
  thinkingOptionId?: string;
}

async function resolveModelSelection(
  paseo: ServerPaseoApi,
  cwd: string,
  requested: { providerId: string; modelId: string; thinkingOptionId: string },
): Promise<ResolvedModel> {
  const entries = await fetchSnapshotEntries(paseo, cwd);
  const explicitProvider = requested.providerId.trim();
  const explicitModel = requested.modelId.trim();
  const explicitThinking = requested.thinkingOptionId.trim();

  let providerEntry: AiProviderEntry | undefined;
  let providerId = explicitProvider;

  if (explicitProvider) {
    providerEntry = entries.find((entry) => entry.id === explicitProvider);
    if (!providerEntry) {
      // Double-check live listModels in case it is a custom provider not yet in snapshot.
      const providers = providersOf(paseo);
      let models: AiModelEntry[] = [];
      let found = false;
      if (providers && typeof providers.listModels === "function") {
        try {
          const live = await providers.listModels(explicitProvider, { cwd });
          if (!live?.error && Array.isArray(live?.models)) {
            models = (live.models as readonly RawModel[]).map(normalizeModel);
            found = models.length > 0 || explicitModel !== "";
          }
        } catch {
          found = false;
        }
      }
      if (!found) {
        throw new GitError("AI_PROVIDER_NOT_FOUND", `Paseo provider '${explicitProvider}' was not found on this host`);
      }
      providerEntry = {
        id: explicitProvider,
        label: explicitProvider,
        source: "custom",
        status: "ready",
        enabled: true,
        error: null,
        models,
      };
    } else if (!providerEntry.enabled) {
      throw new GitError("AI_PROVIDER_NOT_FOUND", `Paseo provider '${explicitProvider}' is disabled on this host`);
    }
  } else {
    // Auto-select ONLY among enabled providers whose underlying adapter supports verified tool-denial.
    const enabledEntries = entries.filter((entry) => entry.enabled);
    const adapters = await Promise.all(enabledEntries.map(async (entry) => ({ entry, adapter: await resolveAdapterFamily(paseo, entry.id) })));
    const verified = adapters.filter(({ adapter }) => VERIFIED_TOOL_FREE_ADAPTERS.has(adapter)).map(({ entry }) => entry);
    providerEntry =
      verified.find((entry) => entry.status === "ready" && entry.models.length > 0) ??
      verified.find((entry) => entry.models.length > 0) ??
      verified.find((entry) => entry.status === "ready");
    if (!providerEntry) {
      throw new GitError(
        "AI_UNAVAILABLE",
        "No enabled Paseo provider with verified tool-free isolation (Claude or OpenCode, or a custom provider extending them) is ready on this host",
      );
    }
    providerId = providerEntry.id;
  }

  let models = providerEntry.models;
  if (models.length === 0 && !explicitModel) {
    const providers = providersOf(paseo);
    if (providers && typeof providers.listModels === "function") {
      try {
        const live = await providers.listModels(providerId, { cwd });
        models = ((live?.models ?? []) as readonly RawModel[])
          .filter((model) => model.isSelectable !== false && typeof model.id === "string" && model.id.trim() !== "")
          .map(normalizeModel);
      } catch {
        // handled below
      }
    }
  }

  let modelId = explicitModel;
  let matchedModel: AiModelEntry | undefined;
  if (modelId) {
    matchedModel = models.find((model) => model.id === modelId);
  } else {
    matchedModel = models.find((model) => model.isDefault) ?? models[0];
    if (!matchedModel) {
      throw new GitError("AI_PROVIDER_NOT_FOUND", `Provider '${providerId}' reported no default model; enter a custom model ID in AI settings`);
    }
    modelId = matchedModel.id;
  }

  let thinkingOptionId: string | undefined;
  if (explicitThinking) {
    if (!matchedModel || matchedModel.thinkingOptions.length === 0 || matchedModel.thinkingOptions.some((opt) => opt.id === explicitThinking)) {
      thinkingOptionId = explicitThinking;
    }
  }

  return { providerId, modelId, ...(thinkingOptionId ? { thinkingOptionId } : {}) };
}

// --- SDK-derived agent & timeline types (Paseo 0.18.1+) ------------------------------------------

type PaseoApi = NonNullable<ServerPaseoApi>;
type PaseoAgentCreateInput = Parameters<PaseoApi["agents"]["create"]>[0];
type PaseoAgentConfig = PaseoAgentCreateInput["config"];
type PaseoAgentHandle = Awaited<ReturnType<PaseoApi["agents"]["create"]>>;
type PaseoTimelinePayload = Awaited<ReturnType<PaseoAgentHandle["timeline"]["refetch"]>>;

const CLAUDE_DISALLOWED_TOOLS = [
  "Bash",
  "Edit",
  "Write",
  "MultiEdit",
  "NotebookEdit",
  "NotebookRead",
  "Read",
  "Glob",
  "Grep",
  "LS",
  "WebFetch",
  "WebSearch",
  "Agent",
  "Task",
  "Skill",
  "TodoWrite",
  "ToolSearch",
];

/** Adapters with verified, schema-enforced tool-denial across built-in and MCP tools on Paseo 0.18.1. */
const VERIFIED_TOOL_FREE_ADAPTERS = new Set(["claude", "opencode"]);

interface ProviderModeInfo {
  id: string;
}

/** Resolves the underlying Paseo adapter family for built-in or derived custom providers (`extends`). */
async function resolveAdapterFamily(paseo: PaseoApi, providerId: string): Promise<string> {
  let current = providerId.trim();
  const isKnown = (id: string) => {
    const lower = id.toLowerCase();
    return lower === "codex" || lower === "claude" || lower === "opencode";
  };
  if (isKnown(current)) return current.toLowerCase();
  try {
    const configApi = paseo.config;
    if (configApi && typeof configApi.get === "function") {
      const res = await configApi.get();
      const cfg = res?.config as unknown as {
        providerOverrides?: Record<string, { extends?: string }>;
        providers?: Record<string, { extends?: string }>;
      } | undefined;
      for (let depth = 0; depth < 4; depth++) {
        const extended = cfg?.providerOverrides?.[current]?.extends ?? cfg?.providers?.[current]?.extends;
        if (typeof extended !== "string" || extended.trim() === "") break;
        current = extended.trim();
        if (isKnown(current)) return current.toLowerCase();
      }
    }
  } catch {
    // ignore config inspection errors
  }
  return current.toLowerCase();
}

async function listProviderModes(paseo: PaseoApi, providerId: string, cwd: string): Promise<ProviderModeInfo[]> {
  const providers = providersOf(paseo);
  if (!providers || typeof providers.listModes !== "function") return [];
  try {
    const res = await providers.listModes(providerId, { cwd });
    const modes = (res as { modes?: readonly ProviderModeInfo[] } | undefined)?.modes;
    return Array.isArray(modes) ? [...modes] : [];
  } catch {
    return [];
  }
}

/**
 * Constructs a verified tool-denied agent configuration for the selected Paseo provider.
 * Refuses adapters whose effective tool/filesystem restrictions cannot be established on Paseo 0.18.1
 * (including Codex read-only mode, which still permits filesystem reads, and unknown adapters).
 */
async function buildRestrictedAgentConfig(
  paseo: PaseoApi,
  cwd: string,
  resolved: ResolvedModel,
  systemPrompt: string,
): Promise<PaseoAgentConfig> {
  const [adapter, modes] = await Promise.all([
    resolveAdapterFamily(paseo, resolved.providerId),
    listProviderModes(paseo, resolved.providerId, cwd),
  ]);

  const base: PaseoAgentConfig = {
    provider: `${resolved.providerId}/${resolved.modelId}`,
    systemPrompt,
    ...(resolved.thinkingOptionId ? { thinkingOptionId: resolved.thinkingOptionId } : {}),
    toolPolicy: { preapproved: [] },
    mcpServers: {},
  };

  if (adapter === "claude") {
    const planMode = modes.find((mode) => mode.id === "plan");
    const defaultMode = modes.find((mode) => mode.id === "default");
    return {
      ...base,
      ...(planMode ? { modeId: planMode.id } : defaultMode ? { modeId: defaultMode.id } : {}),
      options: {
        allowedTools: [],
        disallowedTools: CLAUDE_DISALLOWED_TOOLS,
        extraArgs: { tools: "", "strict-mcp-config": null },
        settings: {
          permissions: {
            deny: ["*", "mcp__*", ...CLAUDE_DISALLOWED_TOOLS],
          },
        },
      },
    };
  }

  if (adapter === "opencode") {
    return {
      ...base,
      options: {
        auto_accept: false,
        permission: "deny",
      },
    };
  }

  throw new GitError(
    "AI_UNAVAILABLE",
    `Provider '${resolved.providerId}' (adapter '${adapter}') does not expose verified tool-denial controls on Paseo 0.18.1; select a Claude or OpenCode provider (or a custom provider extending one of them)`,
  );
}

// --- owned isolated sandbox workspace (prevents workspaceAutoName prompt leaks & workspace accumulation) ---

const SANDBOX_WORKSPACE_METADATA_KEY = "gitflux.aiSandbox";
const sandboxWorkspaces = new WeakMap<object, { id?: string; pending?: Promise<string> }>();

function sandboxDirectoryPath(): string {
  const seed = process.env.PASEO_HOME ?? homedir();
  const suffix = createHash("sha256").update(seed).digest("hex").slice(0, 12);
  return join(tmpdir(), `gitflux-ai-sandbox-${suffix}`);
}

function clearCachedSandboxWorkspace(paseo: PaseoApi): void {
  const state = sandboxWorkspaces.get(paseo);
  if (state) state.id = undefined;
}

/**
 * Ensures one persistent, explicitly owned background workspace over an empty temp directory.
 * Creating this workspace with NO agent and NO prompt prevents Paseo's `workspaceAutoName.scheduleForDirectory`
 * from ever sending commit evidence to a secondary metadata-generation provider, and reusing one workspace
 * avoids accumulating host registry records across repeated generations.
 */
async function ensureSandboxWorkspace(paseo: PaseoApi, signal: AbortSignal, makeAbortError: () => GitError): Promise<string> {
  if (!paseo.workspaces || typeof paseo.workspaces.ref !== "function" || typeof paseo.workspaces.create !== "function") {
    throw new GitError("AI_UNAVAILABLE", "Paseo workspace isolation API is unavailable on this host");
  }
  const sandboxDir = sandboxDirectoryPath();
  await mkdir(sandboxDir, { recursive: true, mode: 0o700 });

  let state = sandboxWorkspaces.get(paseo);
  if (!state) {
    state = {};
    sandboxWorkspaces.set(paseo, state);
  }
  if (state.id) return state.id;
  if (state.pending) return raceAbort(state.pending, signal, makeAbortError);

  const provision = (async () => {
    if (typeof paseo.workspaces.list === "function") {
      try {
        const listed = await paseo.workspaces.list({ includeBackground: true });
        const existing = listed?.entries?.find(
          (ws) =>
            ws.metadata?.[SANDBOX_WORKSPACE_METADATA_KEY] === true &&
            !ws.archivingAt &&
            ws.workspaceDirectory === sandboxDir,
        );
        if (existing?.id) {
          state.id = existing.id;
          return existing.id;
        }
      } catch {
        // fall through to creating the owned sandbox workspace
      }
    }
    const created = await paseo.workspaces.create({
      source: { kind: "directory", path: sandboxDir },
      background: true,
      title: "GitFlux AI Sandbox",
      metadata: { [SANDBOX_WORKSPACE_METADATA_KEY]: true },
    });
    if (!created?.id) {
      throw new GitError("AI_UNAVAILABLE", "Paseo did not return an ID for the isolated GitFlux AI sandbox workspace");
    }
    state.id = created.id;
    return created.id;
  })().finally(() => {
    if (state.pending === provision) state.pending = undefined;
  });

  state.pending = provision;
  provision.catch(() => {});
  return raceAbort(provision, signal, makeAbortError);
}

// --- timeline text extraction fallback -----------------------------------------------------------

function extractLastAssistantText(payload: PaseoTimelinePayload | null | undefined): string {
  const entries = payload?.entries;
  if (!Array.isArray(entries)) return "";
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i];
    if (!entry || entry.item?.type !== "assistant_message") continue;
    const text = entry.item.text;
    if (typeof text === "string" && text.trim() !== "") {
      return text;
    }
  }
  return "";
}

// --- abortable race helper -----------------------------------------------------------------------

function raceAbort<T>(promise: Promise<T>, signal: AbortSignal, makeAbortError: () => GitError): Promise<T> {
  if (signal.aborted) {
    promise.catch(() => {});
    return Promise.reject(makeAbortError());
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(makeAbortError());
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

// --- requestId deduplication ledgers (active vs settled separated) -------------------------------

interface ActiveJob {
  inputHash: string;
  controller: AbortController;
  subscribers: Set<(event: AiGenerateEvent) => Promise<void>>;
  lastProgress: AiGenerateEvent | null;
  cancelled: boolean;
  error: unknown | null;
  done: Promise<void>;
}

interface SettledJob {
  inputHash: string;
  result: AiGenerateEvent | null;
  error: unknown | null;
  updatedAt: number;
}

const SETTLED_LEDGER_MAX = 32;
const SETTLED_LEDGER_TTL_MS = 5 * 60_000;
const activeJobs = new Map<string, ActiveJob>();
const settledJobs = new Map<string, SettledJob>();

function pruneSettledLedger(): void {
  const now = Date.now();
  for (const [key, entry] of settledJobs) {
    if (now - entry.updatedAt > SETTLED_LEDGER_TTL_MS) settledJobs.delete(key);
  }
  while (settledJobs.size > SETTLED_LEDGER_MAX) {
    const oldest = settledJobs.keys().next();
    if (oldest.done) break;
    settledJobs.delete(oldest.value);
  }
}

function hashGenerateInput(cwd: string, input: GenerateInput): string {
  return createHash("sha1")
    .update(
      JSON.stringify({
        cwd,
        scope: input.scope,
        amend: input.amend,
        providerId: input.providerId ?? "",
        modelId: input.modelId ?? "",
        thinkingOptionId: input.thinkingOptionId ?? "",
        style: input.style ?? "",
        language: input.language ?? "",
        uiLocale: input.uiLocale ?? "",
        customPrompt: input.customPrompt ?? "",
        draftMessage: input.draftMessage ?? "",
        includeUntrackedContent: input.includeUntrackedContent ?? null,
      }),
    )
    .digest("hex");
}

interface GenerateInput {
  cwd: string;
  requestId: string;
  workspaceId?: string;
  scope: "auto" | "staged" | "all" | "unstaged";
  amend: boolean;
  providerId?: string;
  modelId?: string;
  thinkingOptionId?: string;
  style?: "conventional" | "concise" | "detailed";
  language?: "follow-ui" | "en" | "zh-CN";
  uiLocale?: string;
  customPrompt?: string;
  draftMessage?: string;
  includeUntrackedContent?: boolean;
}

async function executeGeneration(
  input: GenerateInput,
  ctx: SubscriptionHandlerContext<typeof aiGenerateCommitSub.event>,
  signal: AbortSignal,
  emit: (event: AiGenerateEvent) => Promise<void>,
): Promise<AiGenerateEvent> {
  const generateTimeoutMs = ctx.deps.aiGenerateTimeoutMs;
  const archiveTimeoutMs = ctx.deps.aiArchiveTimeoutMs;
  const deadlineAt = Date.now() + generateTimeoutMs;

  // Arm a single end-to-end deadline signal at admission so stalled SDK calls (including agents.create with
  // timeout: 0, timeline.refetch, or workspace provisioning) are interrupted cleanly when the deadline expires.
  const runController = new AbortController();
  let timedOut = false;
  const makeAbortError = (): GitError =>
    timedOut
      ? new GitError("TIMEOUT", "Commit message generation timed out")
      : new GitError("AI_CANCELLED", "Commit message generation was cancelled");
  const onOuterAbort = () => runController.abort();
  if (signal.aborted) {
    runController.abort();
  } else {
    signal.addEventListener("abort", onOuterAbort, { once: true });
  }
  const deadlineTimer = setTimeout(() => {
    timedOut = true;
    runController.abort();
  }, generateTimeoutMs);
  deadlineTimer.unref?.();

  const remainingMs = (): number => {
    if (runController.signal.aborted) throw makeAbortError();
    const left = deadlineAt - Date.now();
    if (left <= 0) {
      timedOut = true;
      runController.abort();
      throw new GitError("TIMEOUT", "Commit message generation timed out");
    }
    return left;
  };

  let handle: PaseoAgentHandle | null = null;
  let archived = false;
  let archiveInFlight: Promise<void> | null = null;
  const archiveHandle = async (target: PaseoAgentHandle | null) => {
    if (!target || archived) return;
    if (archiveInFlight) {
      await archiveInFlight;
      return;
    }
    const run = (async () => {
      try {
        await target.archive();
        archived = true;
      } catch (error) {
        console.warn(`[gitflux] failed to archive AI agent ${target.id}: ${redact(error instanceof Error ? error.message : String(error))}`);
      } finally {
        archiveInFlight = null;
      }
    })();
    archiveInFlight = run;
    await run;
  };
  const onRunAbort = () => {
    void archiveHandle(handle);
  };
  runController.signal.addEventListener("abort", onRunAbort, { once: true });

  try {
    const paseo = ctx.paseo;
    if (!providersOf(paseo) || !paseo) {
      throw new GitError("AI_UNAVAILABLE", "Paseo AI providers are unavailable on this host");
    }

    const saved = await raceAbort(ctx.deps.aiSettings(), runController.signal, makeAbortError);
    if (!saved.enabled) {
      throw new GitError("AI_UNAVAILABLE", "AI commit message generation is turned off in GitFlux settings");
    }

    // Enforce the daemon's saved privacy restriction: a stale/loading client can never opt into untracked content
    // when the host saved `includeUntrackedContent: false`.
    const includeUntrackedContent = saved.includeUntrackedContent && (input.includeUntrackedContent ?? true);
    await emit({ type: "progress", phase: "collecting" });

    let collected;
    try {
      collected = await collectAiCommitContext(ctx, {
        scope: input.scope ?? saved.defaultScope,
        amend: input.amend,
        includeUntrackedContent,
        timeoutMs: Math.min(AI_COLLECT_TIMEOUT_MS, remainingMs()),
        signal: runController.signal,
        includePatches: true,
      });
    } catch (error) {
      if (runController.signal.aborted && timedOut) throw makeAbortError();
      throw error;
    }

    remainingMs();

    if (!collected.hasChanges && !input.amend) {
      throw new GitError("NOTHING_TO_COMMIT", `No changes found in scope '${collected.resolvedScope}'`);
    }

    await emit({
      type: "progress",
      phase: "resolving-model",
      resolvedScope: collected.resolvedScope,
      fileCount: collected.totalFiles,
    });

    const resolvedModel = await raceAbort(
      resolveModelSelection(paseo, ctx.cwd, {
        providerId: input.providerId !== undefined ? input.providerId : saved.providerId,
        modelId: input.modelId !== undefined ? input.modelId : saved.modelId,
        thinkingOptionId: input.thinkingOptionId !== undefined ? input.thinkingOptionId : saved.thinkingOptionId,
      }),
      runController.signal,
      makeAbortError,
    );

    remainingMs();

    const prompt = buildCommitPrompt({
      branch: collected.branch,
      resolvedScope: collected.resolvedScope,
      amend: input.amend,
      style: input.style ?? saved.style,
      language: input.language ?? saved.language,
      uiLocale: input.uiLocale,
      customPrompt: input.customPrompt !== undefined ? input.customPrompt : saved.customPrompt,
      draftMessage: input.draftMessage ? redactContent(input.draftMessage) : undefined,
      previousCommitMessage: collected.previousCommitMessage,
      recentCommits: collected.recentCommits,
      files: collected.files,
      diffEvidence: collected.diffEvidence,
      truncated: collected.truncated,
      sensitiveSkipped: collected.sensitiveSkipped,
    });

    const agentConfig = await raceAbort(
      buildRestrictedAgentConfig(paseo, ctx.cwd, resolvedModel, prompt.systemPrompt),
      runController.signal,
      makeAbortError,
    );
    remainingMs();

    const sandboxWorkspaceId = await ensureSandboxWorkspace(paseo, runController.signal, makeAbortError);
    remainingMs();

    await emit({
      type: "progress",
      phase: "generating",
      resolvedScope: collected.resolvedScope,
      fileCount: collected.totalFiles,
      provider: resolvedModel.providerId,
      model: resolvedModel.modelId,
    });

    const createInWorkspace = (wsId: string) =>
      paseo.workspaces.ref(wsId).agents.create({
        background: true,
        autoArchive: true,
        idempotencyKey: `gitflux:commit-msg:${input.requestId}`,
        title: "GitFlux commit message",
        labels: { plugin: "gitflux", task: "commit-message" },
        config: agentConfig,
        prompt: prompt.userPrompt,
        outputSchema: AI_COMMIT_OUTPUT_SCHEMA,
      });

    const createPromise = createInWorkspace(sandboxWorkspaceId).catch(async (error) => {
      const msg = error instanceof Error ? error.message : String(error);
      if (/workspace .* not found/i.test(msg) && !runController.signal.aborted) {
        clearCachedSandboxWorkspace(paseo);
        const recreatedId = await ensureSandboxWorkspace(paseo, runController.signal, makeAbortError);
        return createInWorkspace(recreatedId);
      }
      throw error;
    });

    // Even if aborted or timed out while create() is still pending, archive the handle once it settles.
    createPromise
      .then((created) => {
        if (runController.signal.aborted) void archiveHandle(created);
      })
      .catch(() => {});

    handle = await raceAbort(createPromise, runController.signal, makeAbortError);
    const waitResult = await raceAbort(handle.waitForFinish(remainingMs()), runController.signal, makeAbortError);
    remainingMs();

    if (waitResult.status === "permission") {
      throw new GitError("AI_GENERATION_FAILED", "The model requested tool permissions, which are disabled for commit message generation");
    }
    if (waitResult.status === "timeout") {
      throw new GitError("TIMEOUT", "Commit message generation timed out");
    }
    if (waitResult.status === "error") {
      throw new GitError("AI_GENERATION_FAILED", redact(waitResult.error ?? "The selected model failed to generate a commit message"));
    }

    await emit({
      type: "progress",
      phase: "parsing",
      resolvedScope: collected.resolvedScope,
      fileCount: collected.totalFiles,
      provider: resolvedModel.providerId,
      model: resolvedModel.modelId,
    });

    let rawText = waitResult.lastMessage?.trim() ?? "";
    if (!rawText && handle.timeline && typeof handle.timeline.refetch === "function") {
      try {
        const timeline = await raceAbort(
          handle.timeline.refetch({ direction: "tail", limit: 6, wholeTurns: true }),
          runController.signal,
          makeAbortError,
        );
        rawText = extractLastAssistantText(timeline).trim();
      } catch (error) {
        if (runController.signal.aborted) throw error;
        // handled by parseAiCommitOutput below
      }
    }

    const parsed = parseAiCommitOutput(rawText);
    return {
      type: "result",
      subject: parsed.subject,
      body: parsed.body,
      message: parsed.message,
      provider: resolvedModel.providerId,
      model: resolvedModel.modelId,
      resolvedScope: collected.resolvedScope,
      fingerprint: collected.fingerprint,
      filesIncluded: collected.filesIncluded,
      totalFiles: collected.totalFiles,
      truncated: collected.truncated,
      sensitiveSkipped: collected.sensitiveSkipped,
    };
  } finally {
    clearTimeout(deadlineTimer);
    signal.removeEventListener("abort", onOuterAbort);
    runController.signal.removeEventListener("abort", onRunAbort);
    // Bound cleanup separately so a hung archive RPC cannot permanently wedge active job capacity.
    if (handle) {
      let archiveTimer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        archiveHandle(handle),
        new Promise<void>((resolveTimer) => {
          archiveTimer = setTimeout(resolveTimer, archiveTimeoutMs);
          archiveTimer.unref?.();
        }),
      ]);
      if (archiveTimer !== undefined) clearTimeout(archiveTimer);
    }
  }
}

async function runGenerateSubscription(
  input: GenerateInput,
  ctx: SubscriptionHandlerContext<typeof aiGenerateCommitSub.event>,
): Promise<void> {
  if (ctx.signal.aborted) return;

  pruneSettledLedger();
  const key = `${ctx.cwd}\0${input.requestId}`;
  const inputHash = hashGenerateInput(ctx.cwd, input);

  const settled = settledJobs.get(key);
  if (settled) {
    if (settled.inputHash !== inputHash) {
      throw new GitError("INVALID_ARGUMENT", "requestId was already used with different generation inputs");
    }
    if (settled.result) {
      await ctx.push(settled.result);
      return;
    }
    if (settled.error) throw settled.error;
    return;
  }

  const pushToSubscriber = (event: AiGenerateEvent) => ctx.push(event);
  let job = activeJobs.get(key);

  if (job) {
    if (job.inputHash !== inputHash) {
      throw new GitError("INVALID_ARGUMENT", "requestId is already running with different generation inputs");
    }
    if (job.cancelled) {
      throw new GitError("AI_CANCELLED", "Commit message generation was cancelled");
    }
    job.subscribers.add(pushToSubscriber);
  } else {
    if (activeJobs.size >= AI_ACTIVE_JOBS_MAX) {
      throw new GitError("REPOSITORY_BUSY", "Too many concurrent AI commit generations are running on this host");
    }
    const controller = new AbortController();
    const subscribers = new Set<(event: AiGenerateEvent) => Promise<void>>([pushToSubscriber]);
    const created: ActiveJob = {
      inputHash,
      controller,
      subscribers,
      lastProgress: null,
      cancelled: false,
      error: null,
      done: Promise.resolve(),
    };
    const emit = async (event: AiGenerateEvent) => {
      if (event.type === "progress") created.lastProgress = event;
      await Promise.all([...created.subscribers].map((push) => push(event).catch(() => {})));
    };
    activeJobs.set(key, created);
    created.done = executeGeneration(input, ctx, controller.signal, emit)
      .then(async (resultEvent) => {
        if (!controller.signal.aborted && !created.cancelled) {
          settledJobs.set(key, { inputHash, result: resultEvent, error: null, updatedAt: Date.now() });
          pruneSettledLedger();
          await Promise.all([...created.subscribers].map((push) => push(resultEvent).catch(() => {})));
        } else {
          const cancelError = new GitError("AI_CANCELLED", "Commit message generation was cancelled");
          created.cancelled = true;
          created.error = cancelError;
          settledJobs.set(key, { inputHash, result: null, error: cancelError, updatedAt: Date.now() });
          pruneSettledLedger();
        }
      })
      .catch((error) => {
        if (controller.signal.aborted || created.cancelled) {
          const cancelError = new GitError("AI_CANCELLED", "Commit message generation was cancelled");
          created.cancelled = true;
          created.error = cancelError;
          settledJobs.set(key, { inputHash, result: null, error: cancelError, updatedAt: Date.now() });
          pruneSettledLedger();
        } else {
          created.error = error;
          settledJobs.set(key, { inputHash, result: null, error, updatedAt: Date.now() });
          pruneSettledLedger();
        }
      })
      .finally(() => {
        // Release active capacity ONLY after executeGeneration's bounded cleanup finishes.
        if (activeJobs.get(key) === created) activeJobs.delete(key);
      });
    job = created;
  }

  const onSubAbort = () => {
    job.subscribers.delete(pushToSubscriber);
    if (job.subscribers.size === 0 && activeJobs.get(key) === job) {
      job.cancelled = true;
      job.controller.abort();
    }
  };
  ctx.signal.addEventListener("abort", onSubAbort, { once: true });
  if (ctx.signal.aborted) {
    onSubAbort();
    return;
  }

  try {
    if (job.lastProgress && activeJobs.get(key) === job && !job.cancelled) {
      await ctx.push(job.lastProgress);
    }
    await job.done;
    if (ctx.signal.aborted || job.cancelled) return;
    if (job.error) throw job.error;
  } finally {
    ctx.signal.removeEventListener("abort", onSubAbort);
    job.subscribers.delete(pushToSubscriber);
  }
}
