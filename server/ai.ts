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
import { AI_GENERATE_TIMEOUT_MS } from "../shared/limits.ts";
import {
  aiCatalogRpc,
  aiCommitContextRpc,
  aiGenerateCommitSub,
  aiModelsRpc,
  type AiGenerateEvent,
  type AiModelEntry,
  type AiProviderEntry,
} from "../shared/rpc/ai.ts";
import { aiCommitSettingsSchema, DEFAULT_AI_COMMIT_SETTINGS, type AiCommitSettings } from "../shared/settings.ts";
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
import { redact } from "./core/sanitize.ts";

export function createAiSettingsReader(settings: PluginSettings<typeof aiCommitSettingsSchema>): () => Promise<AiCommitSettings> {
  return async () => {
    try {
      const state = await settings.read();
      if (state.status !== "ready") return DEFAULT_AI_COMMIT_SETTINGS;
      const parsed = aiCommitSettingsSchema.safeParse(state.values);
      return parsed.success ? parsed.data : DEFAULT_AI_COMMIT_SETTINGS;
    } catch {
      return DEFAULT_AI_COMMIT_SETTINGS;
    }
  };
}

export function register(server: Registrar, deps: ServerDeps): void {
  handle(server, deps, aiCatalogRpc, { kind: "read", cwd: "none" }, (input, ctx) => readCatalog(ctx, input.cwd));
  handle(server, deps, aiModelsRpc, { kind: "read", cwd: "none" }, (input, ctx) => readProviderModels(ctx, input.providerId, input.cwd));
  handle(server, deps, aiCommitContextRpc, { kind: "read" }, async (input, ctx) => {
    const collected = await collectAiCommitContext(ctx, {
      scope: input.scope,
      amend: input.amend,
      includeUntrackedContent: input.includeUntrackedContent,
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
      const rawConfig = res?.config as { providers?: Record<string, { label?: string; enabled?: boolean }> } | undefined;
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
    providerEntry =
      entries.find((entry) => entry.enabled && entry.status === "ready" && entry.models.length > 0) ??
      entries.find((entry) => entry.enabled && entry.models.length > 0) ??
      entries.find((entry) => entry.enabled && entry.status === "ready");
    if (!providerEntry) {
      throw new GitError("AI_UNAVAILABLE", "No enabled Paseo AI provider is ready on this host");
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

// --- timeline text extraction fallback -----------------------------------------------------------

function extractLastAssistantText(payload: unknown): string {
  if (!payload || typeof payload !== "object") return "";
  const items = (payload as { items?: unknown }).items;
  if (!Array.isArray(items)) return "";
  for (let i = items.length - 1; i >= 0; i--) {
    const raw = items[i];
    if (!raw || typeof raw !== "object") continue;
    const entry = "item" in raw && raw.item && typeof raw.item === "object" ? (raw.item as Record<string, unknown>) : (raw as Record<string, unknown>);
    if (entry.type === "assistant_message" && typeof entry.text === "string" && entry.text.trim() !== "") {
      return entry.text;
    }
  }
  return "";
}

// --- abortable race helper -----------------------------------------------------------------------

function raceAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    promise.catch(() => {});
    return Promise.reject(new GitError("AI_CANCELLED", "Commit message generation was cancelled"));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new GitError("AI_CANCELLED", "Commit message generation was cancelled"));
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

// --- requestId deduplication ledger (reconnect safe) ---------------------------------------------

interface GenerationJob {
  controller: AbortController;
  subscribers: Set<(event: AiGenerateEvent) => Promise<void>>;
  lastProgress: AiGenerateEvent | null;
  result: AiGenerateEvent | null;
  error: unknown | null;
  settled: boolean;
  cancelled: boolean;
  done: Promise<void>;
  updatedAt: number;
}

const LEDGER_MAX = 32;
const LEDGER_TTL_MS = 5 * 60_000;
const jobs = new Map<string, GenerationJob>();

function pruneLedger(): void {
  const now = Date.now();
  for (const [key, job] of jobs) {
    if (job.settled && now - job.updatedAt > LEDGER_TTL_MS) jobs.delete(key);
  }
  while (jobs.size > LEDGER_MAX) {
    const oldest = jobs.keys().next();
    if (oldest.done) break;
    jobs.delete(oldest.value);
  }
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

type AgentHandleLike = {
  id: string;
  waitForFinish(timeoutMs?: number): Promise<{
    status: "idle" | "error" | "permission" | "timeout";
    final: unknown;
    error: string | null;
    lastMessage: string | null;
  }>;
  timeline?: {
    refetch(options?: { direction?: "tail"; limit?: number; wholeTurns?: boolean }): Promise<unknown>;
  };
  archive(): Promise<unknown>;
};

async function executeGeneration(
  input: GenerateInput,
  ctx: SubscriptionHandlerContext<typeof aiGenerateCommitSub.event>,
  signal: AbortSignal,
  emit: (event: AiGenerateEvent) => Promise<void>,
): Promise<AiGenerateEvent> {
  const paseo = ctx.paseo;
  if (!providersOf(paseo) || !paseo) {
    throw new GitError("AI_UNAVAILABLE", "Paseo AI providers are unavailable on this host");
  }

  const saved = await ctx.deps.aiSettings();
  if (!saved.enabled) {
    throw new GitError("AI_UNAVAILABLE", "AI commit message generation is turned off in GitFlux settings");
  }

  const includeUntrackedContent = input.includeUntrackedContent ?? saved.includeUntrackedContent;
  await emit({ type: "progress", phase: "collecting" });

  const collected = await collectAiCommitContext(ctx, {
    scope: input.scope ?? saved.defaultScope,
    amend: input.amend,
    includeUntrackedContent,
    signal,
    includePatches: true,
  });

  if (signal.aborted) {
    throw new GitError("AI_CANCELLED", "Commit message generation was cancelled");
  }

  if (!collected.hasChanges && !input.amend) {
    throw new GitError("NOTHING_TO_COMMIT", `No changes found in scope '${collected.resolvedScope}'`);
  }

  await emit({
    type: "progress",
    phase: "resolving-model",
    resolvedScope: collected.resolvedScope,
    fileCount: collected.totalFiles,
  });

  const resolvedModel = await resolveModelSelection(paseo, ctx.cwd, {
    providerId: input.providerId !== undefined ? input.providerId : saved.providerId,
    modelId: input.modelId !== undefined ? input.modelId : saved.modelId,
    thinkingOptionId: input.thinkingOptionId !== undefined ? input.thinkingOptionId : saved.thinkingOptionId,
  });

  if (signal.aborted) {
    throw new GitError("AI_CANCELLED", "Commit message generation was cancelled");
  }

  const prompt = buildCommitPrompt({
    branch: collected.branch,
    resolvedScope: collected.resolvedScope,
    amend: input.amend,
    style: input.style ?? saved.style,
    language: input.language ?? saved.language,
    uiLocale: input.uiLocale,
    customPrompt: input.customPrompt !== undefined ? input.customPrompt : saved.customPrompt,
    draftMessage: input.draftMessage,
    previousCommitMessage: collected.previousCommitMessage,
    recentCommits: collected.recentCommits,
    files: collected.files,
    diffEvidence: collected.diffEvidence,
    truncated: collected.truncated,
    sensitiveSkipped: collected.sensitiveSkipped,
  });

  await emit({
    type: "progress",
    phase: "generating",
    resolvedScope: collected.resolvedScope,
    fileCount: collected.totalFiles,
    provider: resolvedModel.providerId,
    model: resolvedModel.modelId,
  });

  const agentConfig = {
    provider: `${resolvedModel.providerId}/${resolvedModel.modelId}`,
    systemPrompt: prompt.systemPrompt,
    ...(resolvedModel.thinkingOptionId ? { thinkingOptionId: resolvedModel.thinkingOptionId } : {}),
  };
  const sharedCreateOptions = {
    background: true,
    autoArchive: true,
    idempotencyKey: `gitflux:commit-msg:${input.requestId}`,
    title: "GitFlux commit message",
    labels: { plugin: "gitflux", task: "commit-message" },
    config: agentConfig,
    prompt: prompt.userPrompt,
    outputSchema: AI_COMMIT_OUTPUT_SCHEMA,
  };

  let handle: AgentHandleLike | null = null;
  let archived = false;
  const archiveHandle = async (target: AgentHandleLike | null) => {
    if (!target || archived) return;
    archived = true;
    await target.archive().catch(() => {});
  };
  const onAbort = () => {
    void archiveHandle(handle);
  };
  signal.addEventListener("abort", onAbort, { once: true });

  try {
    const createPromise: Promise<AgentHandleLike> = (
      input.workspaceId && paseo.workspaces && typeof paseo.workspaces.ref === "function"
        ? paseo.workspaces.ref(input.workspaceId).agents.create(sharedCreateOptions)
        : paseo.agents.create({ cwd: ctx.cwd, ...sharedCreateOptions })
    ) as Promise<AgentHandleLike>;

    // Even if aborted while create() is still pending, archive the handle once it settles.
    createPromise
      .then((created) => {
        if (signal.aborted) void archiveHandle(created);
      })
      .catch(() => {});

    handle = await raceAbort(createPromise, signal);
    if (signal.aborted) {
      throw new GitError("AI_CANCELLED", "Commit message generation was cancelled");
    }

    const waitResult = await raceAbort(handle.waitForFinish(AI_GENERATE_TIMEOUT_MS), signal);
    if (signal.aborted) {
      throw new GitError("AI_CANCELLED", "Commit message generation was cancelled");
    }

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
        const timeline = await raceAbort(handle.timeline.refetch({ direction: "tail", limit: 6, wholeTurns: true }), signal);
        rawText = extractLastAssistantText(timeline).trim();
      } catch {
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
    signal.removeEventListener("abort", onAbort);
    await archiveHandle(handle);
  }
}

async function runGenerateSubscription(
  input: GenerateInput,
  ctx: SubscriptionHandlerContext<typeof aiGenerateCommitSub.event>,
): Promise<void> {
  pruneLedger();
  const key = `${ctx.cwd}\0${input.requestId}`;
  let job = jobs.get(key);

  if (job?.settled) {
    if (job.cancelled) return;
    if (job.result) {
      await ctx.push(job.result);
      return;
    }
    if (job.error) throw job.error;
    return;
  }

  const pushToSubscriber = (event: AiGenerateEvent) => ctx.push(event);

  if (!job) {
    const controller = new AbortController();
    const subscribers = new Set<(event: AiGenerateEvent) => Promise<void>>([pushToSubscriber]);
    const created: GenerationJob = {
      controller,
      subscribers,
      lastProgress: null,
      result: null,
      error: null,
      settled: false,
      cancelled: false,
      done: Promise.resolve(),
      updatedAt: Date.now(),
    };
    const emit = async (event: AiGenerateEvent) => {
      if (event.type === "progress") created.lastProgress = event;
      else created.result = event;
      created.updatedAt = Date.now();
      await Promise.all([...created.subscribers].map((push) => push(event).catch(() => {})));
    };
    created.done = executeGeneration(input, ctx, controller.signal, emit)
      .then(async (resultEvent) => {
        created.result = resultEvent;
        created.settled = true;
        created.updatedAt = Date.now();
        await Promise.all([...created.subscribers].map((push) => push(resultEvent).catch(() => {})));
      })
      .catch((error) => {
        created.settled = true;
        created.updatedAt = Date.now();
        if (controller.signal.aborted) {
          created.cancelled = true;
          jobs.delete(key);
        } else {
          created.error = error;
        }
      });
    jobs.set(key, created);
    job = created;
  } else {
    job.subscribers.add(pushToSubscriber);
  }

  const onSubAbort = () => {
    job?.subscribers.delete(pushToSubscriber);
    if (job && !job.settled && job.subscribers.size === 0) {
      job.cancelled = true;
      job.controller.abort();
      jobs.delete(key);
    }
  };
  ctx.signal.addEventListener("abort", onSubAbort, { once: true });

  try {
    if (job.lastProgress && !job.settled) {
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
