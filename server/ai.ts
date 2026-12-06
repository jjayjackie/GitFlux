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
import { createHash, randomUUID } from "node:crypto";
import { chmod, lstat, mkdir, readdir, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { AI_ACTIVE_JOBS_MAX, AI_COLLECT_TIMEOUT_MS } from "../shared/limits.ts";
import {
  aiCatalogRpc,
  aiCommitContextRpc,
  aiDraftNotesSub,
  aiExplainSub,
  aiGenerateCommitSub,
  aiModelsRpc,
  aiReviewDiffSub,
  aiScanSecretsRpc,
  type AiDraftKind,
  type AiDraftNotesEvent,
  type AiExplainEvent,
  type AiExplainTarget,
  type AiGenerateEvent,
  type AiModelEntry,
  type AiProviderEntry,
  type AiProviderIneligibleCode,
  type AiReviewEvent,
} from "../shared/rpc/ai.ts";
import type { CompareMode } from "../shared/rpc/history.ts";
import { aiCommitSettingsSchema, type AiCommitSettings } from "../shared/settings.ts";
import {
  buildProviderCommitLaunch,
  resolveAdapterFamily,
  type AiAdapterFamily,
  type ProviderConfigSpecLike,
  type ProviderCommitLaunch,
} from "./aiProviderOptions.ts";
import { collectAiCommitContext, collectAiHistoryContext, scanSecretsForScope } from "./aiCollector.ts";
import {
  AI_COMMIT_OUTPUT_SCHEMA,
  AI_DRAFT_NOTES_OUTPUT_SCHEMA,
  AI_EXPLAIN_OUTPUT_SCHEMA,
  AI_REVIEW_OUTPUT_SCHEMA,
  buildCommitPrompt,
  buildDiffReviewPrompt,
  buildDraftNotesPrompt,
  buildExplainPrompt,
  parseAiCommitOutput,
  parseAiDraftNotesOutput,
  parseAiExplainOutput,
  parseAiReviewOutput,
} from "./aiPrompt.ts";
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
      includePatches: !input.scopeOnly,
      scopeOnly: input.scopeOnly,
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
  handle(server, deps, aiScanSecretsRpc, { kind: "read" }, (input, ctx) =>
    scanSecretsForScope(ctx, {
      scope: input.scope,
      includeUntracked: input.includeUntracked,
      timeoutMs: AI_COLLECT_TIMEOUT_MS,
    }),
  );
  handleSubscription(server, deps, aiGenerateCommitSub, { kind: "read" }, (input, ctx) => runGenerateSubscription(input, ctx));
  handleSubscription(server, deps, aiReviewDiffSub, { kind: "read" }, (input, ctx) => runReviewSubscription(input, ctx));
  handleSubscription(server, deps, aiExplainSub, { kind: "read" }, (input, ctx) => runExplainSubscription(input, ctx));
  handleSubscription(server, deps, aiDraftNotesSub, { kind: "read" }, (input, ctx) => runDraftNotesSubscription(input, ctx));
}

const GITFLUX_EPHEMERAL_AI_TASKS = new Set(["commit-message", "diff-review", "explain", "draft-notes"]);

/**
 * Best-effort lifecycle hook: clears any `appendSystemPrompt` chained from earlier plugins for GitFlux's ephemeral
 * tool-free AI agents (commit message, diff review, explain, PR/changelog draft). Note that Paseo's
 * `SessionAttachments` passes empty `tools`/`mcpServers` to each plugin and unions all plugins' contributions
 * afterward, so tool and MCP denial across all plugins is enforced at the adapter layer (`buildProviderCommitLaunch`).
 */
export function registerLifecycleHooks(server: Registrar): () => void {
  if (typeof server.addHook !== "function") return () => {};
  return server.addHook("agent.open.before", async ({ request }) => {
    const task = request.labels?.task;
    if (request.labels?.plugin !== "gitflux" || typeof task !== "string" || !GITFLUX_EPHEMERAL_AI_TASKS.has(task)) return;
    return {
      ...request,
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

type ProviderConfigSpec = ProviderConfigSpecLike;

const OVERRIDDEN_CLAUDE_EXTRA_ARGS = new Set([
  "tools",
  "strict-mcp-config",
  "no-session-persistence",
  "name",
  "settings",
]);
const ALLOWED_CLAUDE_HOST_SETTINGS_KEYS = new Set(["sandbox", "permissions", "env"]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Resolves the effective host provider options record matching Paseo 0.18.1 `provider-registry.js`:
 * - Within an entry, `options ?? params` (`options` wins as a whole record over legacy `params`).
 * - Across `extends`, a derived provider's own `options ?? params` replaces its parent's record;
 *   only when absent does it inherit the parent's effective options.
 */
function resolveEffectiveProviderOptions(
  providerId: string,
  configMap: ProviderConfigMap,
): { found: boolean; value: unknown } {
  const visited = new Set<string>();
  let current: string | null = providerId.trim();
  for (let depth = 0; depth < 5 && current; depth++) {
    if (visited.has(current)) break;
    visited.add(current);
    const rawSpec: unknown = configMap.providerOverrides[current] ?? configMap.providers[current];
    if (rawSpec === undefined) break;
    if (!isPlainObject(rawSpec)) return { found: true, value: rawSpec };
    const spec = rawSpec as ProviderConfigSpec;
    const own = spec.options ?? spec.params;
    if (own !== undefined && own !== null) {
      return { found: true, value: own };
    }
    current = typeof spec.extends === "string" && spec.extends.trim() !== "" ? spec.extends.trim() : null;
  }
  return { found: false, value: undefined };
}

/** Collects host-configured Claude `options`/`params` entries that GitFlux cannot safely override. */
function findUnsupportedClaudeHostOverrides(providerId: string, configMap: ProviderConfigMap): string[] {
  const effective = resolveEffectiveProviderOptions(providerId, configMap);
  if (!effective.found) return [];
  if (!isPlainObject(effective.value)) return ["options"];
  const unsupported = new Set<string>();
  const extraArgs = effective.value.extraArgs;
  if (extraArgs !== undefined) {
    if (isPlainObject(extraArgs)) {
      for (const key of Object.keys(extraArgs)) {
        if (!OVERRIDDEN_CLAUDE_EXTRA_ARGS.has(key)) {
          unsupported.add(`extraArgs.${key}`);
        }
      }
    } else {
      unsupported.add("extraArgs");
    }
  }
  const settings = effective.value.settings;
  if (settings !== undefined) {
    if (isPlainObject(settings)) {
      for (const key of Object.keys(settings)) {
        if (!ALLOWED_CLAUDE_HOST_SETTINGS_KEYS.has(key)) {
          unsupported.add(`settings.${key}`);
        }
      }
    } else {
      unsupported.add("settings");
    }
  }
  return [...unsupported].sort();
}

interface ProviderConfigMap {
  verified: boolean;
  providerOverrides: Record<string, ProviderConfigSpec>;
  providers: Record<string, ProviderConfigSpec>;
}

async function readProviderConfigMap(paseo: ServerPaseoApi | undefined): Promise<ProviderConfigMap> {
  const unverified: ProviderConfigMap = { verified: false, providerOverrides: {}, providers: {} };
  try {
    const configApi = paseo?.config;
    if (!configApi || typeof configApi.get !== "function") return unverified;
    const res = await configApi.get();
    if (!isPlainObject(res) || !isPlainObject(res.config)) return unverified;
    const raw = res.config;
    if (raw.providerOverrides !== undefined && !isPlainObject(raw.providerOverrides)) return unverified;
    if (raw.providers !== undefined && !isPlainObject(raw.providers)) return unverified;
    return {
      verified: true,
      providerOverrides: isPlainObject(raw.providerOverrides)
        ? (raw.providerOverrides as Record<string, ProviderConfigSpec>)
        : {},
      providers: isPlainObject(raw.providers) ? (raw.providers as Record<string, ProviderConfigSpec>) : {},
    };
  } catch {
    return unverified;
  }
}

/**
 * Evaluates whether a Paseo provider's host configuration is valid for commit message generation.
 * All Paseo provider families (built-in, plugin, and custom/derived) are supported unless daemon config
 * verification fails or the host configures malformed/incompatible provider options.
 */
function evaluateAdapterEligibility(
  providerId: string,
  adapter: AiAdapterFamily,
  configMap?: ProviderConfigMap,
): { commitEligible: boolean; ineligibleCode: AiProviderIneligibleCode | null; ineligibleReason: string | null } {
  if (!configMap || !configMap.verified) {
    return {
      commitEligible: false,
      ineligibleCode: "unverified_host_config",
      ineligibleReason: `Unable to verify Paseo daemon provider configuration for '${providerId}'; refusing to launch commit generation with unverified host options.`,
    };
  }
  if (adapter === "claude") {
    const blockedOverrides = findUnsupportedClaudeHostOverrides(providerId, configMap);
    if (blockedOverrides.length > 0) {
      return {
        commitEligible: false,
        ineligibleCode: "unsupported_host_override",
        ineligibleReason: `Provider '${providerId}' configures host options (${blockedOverrides.join(", ")}) that GitFlux cannot safely override for isolated commit generation.`,
      };
    }
    return { commitEligible: true, ineligibleCode: null, ineligibleReason: null };
  }
  const effective = resolveEffectiveProviderOptions(providerId, configMap);
  if (effective.found && !isPlainObject(effective.value)) {
    return {
      commitEligible: false,
      ineligibleCode: "unsupported_host_override",
      ineligibleReason: `Provider '${providerId}' configures malformed host options that GitFlux cannot merge for commit generation.`,
    };
  }
  return { commitEligible: true, ineligibleCode: null, ineligibleReason: null };
}

function normalizeProvider(entry: RawProviderEntry, configMap: ProviderConfigMap): AiProviderEntry {
  const models = (entry.models ?? [])
    .filter((model) => model.isSelectable !== false && typeof model.id === "string" && model.id.trim() !== "")
    .map(normalizeModel);
  const eligibility = evaluateAdapterEligibility(entry.provider, resolveAdapterFamily(entry.provider, configMap), configMap);
  return {
    id: entry.provider,
    label: entry.label?.trim() || entry.provider,
    source: entry.source === "custom" ? "custom" : "builtin",
    status: entry.status ?? "unknown",
    enabled: entry.enabled !== false,
    error: entry.error ? redact(entry.error) : null,
    commitEligible: eligibility.commitEligible,
    ineligibleCode: eligibility.ineligibleCode,
    ineligibleReason: eligibility.ineligibleReason,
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

function autoProviderTier(id: string): number {
  const lower = id.toLowerCase();
  if (lower === "claude") return 0;
  if (lower === "codex") return 1;
  if (lower === "antigravity") return 2;
  return 3;
}

function shouldWaitForProviderSnapshot(
  rawEntries: readonly RawProviderEntry[],
  configMap: ProviderConfigMap,
  selectionTarget?: { providerId: string; hasExplicitModel: boolean },
): boolean {
  if (rawEntries.length === 0) return true;
  const anyLoading = rawEntries.some((entry) => entry?.status === "loading");
  if (!anyLoading) return false;
  if (!selectionTarget) return true;
  if (selectionTarget.providerId !== "") {
    const match = rawEntries.find((entry) => entry?.provider === selectionTarget.providerId);
    if (!match) return true;
    if (match.status === "loading") return true;
    if (!selectionTarget.hasExplicitModel && (match.models?.length ?? 0) === 0 && match.status === "unknown") return true;
    return false;
  }
  // Auto selection: skip waitForReady if an enabled, eligible, ready provider with models is already available
  // AND no higher-priority enabled provider is still loading.
  let bestReadyTier = Number.POSITIVE_INFINITY;
  for (const entry of rawEntries) {
    if (!entry?.provider || entry.enabled === false || entry.status !== "ready" || (entry.models?.length ?? 0) === 0) continue;
    const eligibility = evaluateAdapterEligibility(entry.provider, resolveAdapterFamily(entry.provider, configMap), configMap);
    if (!eligibility.commitEligible) continue;
    bestReadyTier = Math.min(bestReadyTier, autoProviderTier(entry.provider));
  }
  if (!Number.isFinite(bestReadyTier)) return true;
  const higherPriorityLoading = rawEntries.some(
    (entry) =>
      typeof entry?.provider === "string" &&
      entry.enabled !== false &&
      entry.status === "loading" &&
      autoProviderTier(entry.provider) < bestReadyTier,
  );
  return higherPriorityLoading;
}

async function fetchSnapshotEntries(
  paseo: ServerPaseoApi,
  cwd?: string,
  selectionTarget?: { providerId: string; hasExplicitModel: boolean },
): Promise<{ entries: AiProviderEntry[]; configMap: ProviderConfigMap }> {
  const providers = providersOf(paseo);
  if (!providers) return { entries: [], configMap: { verified: false, providerOverrides: {}, providers: {} } };
  const configMap = await readProviderConfigMap(paseo);
  let rawEntries: readonly RawProviderEntry[] = [];
  try {
    const snap = await providers.snapshot(cwd ? { cwd } : undefined);
    rawEntries = (snap?.entries ?? []) as readonly RawProviderEntry[];
  } catch {
    rawEntries = [];
  }

  if (
    typeof providers.waitForReady === "function" &&
    shouldWaitForProviderSnapshot(rawEntries, configMap, selectionTarget)
  ) {
    try {
      const ready = await providers.waitForReady({ ...(cwd ? { cwd } : {}), timeoutMs: 8_000 });
      const readyEntries = (ready?.entries ?? []) as readonly RawProviderEntry[];
      if (readyEntries.length > 0) rawEntries = readyEntries;
    } catch {
      // Re-read the live snapshot on timeout/failure so providers that became ready during waitForReady are visible.
      try {
        const freshSnap = await providers.snapshot(cwd ? { cwd } : undefined);
        const freshEntries = (freshSnap?.entries ?? []) as readonly RawProviderEntry[];
        if (freshEntries.length > 0) rawEntries = freshEntries;
      } catch {
        // Keep the initial snapshot entries if the follow-up snapshot also fails.
      }
    }
  }

  const byId = new Map<string, AiProviderEntry>();
  for (const entry of rawEntries) {
    if (typeof entry?.provider !== "string" || !entry.provider.trim()) continue;
    byId.set(entry.provider, normalizeProvider(entry, configMap));
  }

  if (byId.size === 0 && typeof providers.listAvailable === "function") {
    try {
      const avail = await providers.listAvailable();
      for (const item of avail?.providers ?? []) {
        if (typeof item?.provider !== "string" || !item.provider.trim() || byId.has(item.provider)) continue;
        const eligibility = evaluateAdapterEligibility(item.provider, resolveAdapterFamily(item.provider, configMap), configMap);
        byId.set(item.provider, {
          id: item.provider,
          label: item.provider,
          source: "builtin",
          status: item.available ? "ready" : "unavailable",
          enabled: item.available,
          error: item.error ? redact(item.error) : null,
          commitEligible: eligibility.commitEligible,
          ineligibleCode: eligibility.ineligibleCode,
          ineligibleReason: eligibility.ineligibleReason,
          models: [],
        });
      }
    } catch {
      // ignore fallback errors
    }
  }

  // Also surface custom providers declared in daemon config if snapshot hasn't hydrated them yet.
  for (const [id, rawSpec] of Object.entries(configMap.providers)) {
    if (!id.trim() || byId.has(id)) continue;
    const spec = isPlainObject(rawSpec) ? (rawSpec as ProviderConfigSpec) : null;
    const eligibility = evaluateAdapterEligibility(id, resolveAdapterFamily(id, configMap), configMap);
    byId.set(id, {
      id,
      label: typeof spec?.label === "string" && spec.label.trim() ? spec.label.trim() : id,
      source: "custom",
      status: spec?.enabled === false ? "disabled" : "configured",
      enabled: spec?.enabled !== false,
      error: null,
      commitEligible: eligibility.commitEligible,
      ineligibleCode: eligibility.ineligibleCode,
      ineligibleReason: eligibility.ineligibleReason,
      models: [],
    });
  }

  const entries = [...byId.values()].sort((a, b) => {
    const rank = (item: AiProviderEntry) =>
      item.commitEligible && item.enabled && item.status === "ready"
        ? 0
        : item.commitEligible && item.enabled
          ? 1
          : item.enabled && item.status === "ready"
            ? 2
            : 3;
    const diff = rank(a) - rank(b);
    if (diff !== 0) return diff;
    return a.label.localeCompare(b.label);
  });

  return { entries, configMap };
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
    const { entries } = await fetchSnapshotEntries(ctx.paseo, cwd);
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
  const explicitProvider = requested.providerId.trim();
  const explicitModel = requested.modelId.trim();
  const explicitThinking = requested.thinkingOptionId.trim();
  const { entries, configMap } = await fetchSnapshotEntries(paseo, cwd, {
    providerId: explicitProvider,
    hasExplicitModel: explicitModel !== "",
  });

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
      const eligibility = evaluateAdapterEligibility(
        explicitProvider,
        resolveAdapterFamily(explicitProvider, configMap),
        configMap,
      );
      providerEntry = {
        id: explicitProvider,
        label: explicitProvider,
        source: "custom",
        status: "ready",
        enabled: true,
        error: null,
        commitEligible: eligibility.commitEligible,
        ineligibleCode: eligibility.ineligibleCode,
        ineligibleReason: eligibility.ineligibleReason,
        models,
      };
    } else if (!providerEntry.enabled) {
      throw new GitError("AI_PROVIDER_NOT_FOUND", `Paseo provider '${explicitProvider}' is disabled on this host`);
    }
    if (!providerEntry.commitEligible) {
      throw new GitError(
        "AI_UNAVAILABLE",
        providerEntry.ineligibleReason ??
          `Provider '${explicitProvider}' does not satisfy GitFlux's tool-denial and hook-isolation requirements`,
      );
    }
  } else {
    // Auto-select among enabled eligible providers with deterministic preference (Claude -> Codex -> Antigravity -> others).
    const verified = entries
      .filter((entry) => entry.enabled && entry.commitEligible)
      .sort((a, b) => autoProviderTier(a.id) - autoProviderTier(b.id));
    providerEntry =
      verified.find((entry) => entry.status === "ready" && entry.models.length > 0) ??
      verified.find((entry) => entry.models.length > 0) ??
      verified.find((entry) => entry.status === "ready");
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

// --- SDK-derived agent & timeline types (Paseo 0.18.1+) ------------------------------------------

type PaseoApi = NonNullable<ServerPaseoApi>;
type PaseoAgentCreateInput = Parameters<PaseoApi["agents"]["create"]>[0];
type PaseoAgentConfig = PaseoAgentCreateInput["config"];
type PaseoAgentHandle = Awaited<ReturnType<PaseoApi["agents"]["create"]>>;
type PaseoTimelinePayload = Awaited<ReturnType<PaseoAgentHandle["timeline"]["refetch"]>>;

interface ProviderModeInfo {
  id: string;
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
 * Resolves the selected provider's Paseo adapter family, verifies host config eligibility, and builds the
 * per-adapter launch configuration (options, modeId, toolPolicy, and system-prompt delivery strategy).
 */
async function resolveProviderLaunch(
  paseo: PaseoApi,
  cwd: string,
  resolved: ResolvedModel,
): Promise<{ adapter: AiAdapterFamily; launch: ProviderCommitLaunch }> {
  const [configMap, modes] = await Promise.all([
    readProviderConfigMap(paseo),
    listProviderModes(paseo, resolved.providerId, cwd),
  ]);
  const adapter = resolveAdapterFamily(resolved.providerId, configMap);
  const eligibility = evaluateAdapterEligibility(resolved.providerId, adapter, configMap);
  if (!eligibility.commitEligible) {
    throw new GitError(
      "AI_UNAVAILABLE",
      eligibility.ineligibleReason ?? `Provider '${resolved.providerId}' is not eligible for commit generation`,
    );
  }
  return {
    adapter,
    launch: buildProviderCommitLaunch({
      adapter,
      modelId: resolved.modelId,
      modes,
    }),
  };
}

function buildAgentConfigForLaunch(
  resolved: ResolvedModel,
  launch: ProviderCommitLaunch,
  systemPrompt: string,
): PaseoAgentConfig {
  return {
    provider: `${resolved.providerId}/${resolved.modelId}`,
    ...(launch.inlineSystemPrompt ? {} : { systemPrompt }),
    ...(resolved.thinkingOptionId ? { thinkingOptionId: resolved.thinkingOptionId } : {}),
    ...(launch.modeId ? { modeId: launch.modeId } : {}),
    ...(launch.toolPolicy ? { toolPolicy: launch.toolPolicy } : {}),
    ...(launch.options ? { options: launch.options } : {}),
    mcpServers: {},
  };
}

// --- owned isolated sandbox workspace (prevents workspaceAutoName prompt leaks & workspace accumulation) ---

const SANDBOX_WORKSPACE_METADATA_KEY = "gitflux.aiSandbox";
const SANDBOX_LIST_PAGE_LIMIT = 200;
const SANDBOX_LIST_MAX_PAGES = 25;
const SANDBOX_MAX_OUTSTANDING_CREATES = 3;

interface SandboxWorkspaceState {
  id?: string;
  dir?: string;
  pending?: Promise<string>;
  pendingDir?: string;
  epoch: number;
  outstandingCreates: number;
}

const sandboxWorkspaces = new WeakMap<object, SandboxWorkspaceState>();

/**
 * Allocates a fresh per-attempt idempotency key for `workspaces.create`:
 * - Paseo's `CreationClient` maps an in-flight `idempotencyKey` back to the same pending promise (with no transport
 *   timeout), so reusing a timed-out key wedges every subsequent retry.
 * - Paseo's daemon retains completed creation receipts across plugin restarts and rejects a reused key if the
 *   previously created workspace was later deleted (`validateCompletedCreation`).
 * Duplicate avoidance instead relies on single-flight `state.pending`, paginated `findExistingSandboxWorkspace`,
 * and `reconcileSandboxWorkspace` archiving any late duplicate.
 */
function nextSandboxIdempotencyKey(): string {
  return `gitflux-ai-sandbox:${randomUUID()}`;
}

function archiveWorkspaceBestEffort(paseo: PaseoApi, workspaceId: string): void {
  try {
    if (typeof paseo.workspaces.archive === "function") {
      void Promise.resolve(paseo.workspaces.archive(workspaceId)).catch(() => {});
      return;
    }
    const handle = paseo.workspaces.ref?.(workspaceId);
    if (handle && typeof handle.archive === "function") {
      void Promise.resolve(handle.archive()).catch(() => {});
    }
  } catch {
    // best-effort cleanup of superseded duplicate sandbox workspace
  }
}

/**
 * Reconciles a resolved sandbox workspace ID against the current host state:
 * - Adopts the first winner for `(sandboxDir, provisionEpoch)`.
 * - If another overlapping provisioning attempt already won (or the epoch advanced), archives the duplicate best-effort
 *   and returns the canonical workspace ID so at most one persistent sandbox workspace remains.
 */
function reconcileSandboxWorkspace(
  paseo: PaseoApi,
  state: SandboxWorkspaceState,
  candidateId: string,
  sandboxDir: string,
  provisionEpoch: number,
): string {
  if (state.epoch !== provisionEpoch) {
    if (state.id !== candidateId) archiveWorkspaceBestEffort(paseo, candidateId);
    return state.id ?? candidateId;
  }
  if (state.id && state.dir === sandboxDir) {
    if (state.id !== candidateId) archiveWorkspaceBestEffort(paseo, candidateId);
    return state.id;
  }
  state.id = candidateId;
  state.dir = sandboxDir;
  return candidateId;
}

const sameSandboxPath = (a: string, b: string) =>
  process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;

/** Paginates `workspaces.list` (beyond Paseo's 200-entry default page) to find an existing owned sandbox workspace. */
async function findExistingSandboxWorkspace(paseo: PaseoApi, sandboxDir: string): Promise<string | null> {
  if (typeof paseo.workspaces.list !== "function") return null;
  let cursor: string | undefined;
  const seenCursors = new Set<string>();
  for (let pageIndex = 0; pageIndex < SANDBOX_LIST_MAX_PAGES; pageIndex++) {
    const listed = await paseo.workspaces.list({
      includeBackground: true,
      page: { limit: SANDBOX_LIST_PAGE_LIMIT, ...(cursor ? { cursor } : {}) },
    });
    for (const ws of listed?.entries ?? []) {
      if (ws.metadata?.[SANDBOX_WORKSPACE_METADATA_KEY] !== true || ws.archivingAt || !ws.id) continue;
      if (typeof ws.workspaceDirectory !== "string" || ws.workspaceDirectory === "") continue;
      if (sameSandboxPath(ws.workspaceDirectory, sandboxDir)) return ws.id;
      try {
        const resolved = await realpath(ws.workspaceDirectory);
        if (sameSandboxPath(resolved, sandboxDir)) return ws.id;
      } catch {
        // workspace directory no longer exists or cannot be resolved
      }
    }
    const nextCursor = listed?.pageInfo?.hasMore ? (listed.pageInfo.nextCursor ?? undefined) : undefined;
    if (!nextCursor || seenCursors.has(nextCursor)) break;
    seenCursors.add(nextCursor);
    cursor = nextCursor;
  }
  return null;
}

function defaultSandboxParentDir(): string {
  return process.env.PASEO_HOME ? join(process.env.PASEO_HOME, "gitflux-ai") : join(homedir(), ".paseo", "gitflux-ai");
}

async function ensurePrivateDirectory(dirPath: string, label: string): Promise<void> {
  let info;
  try {
    info = await lstat(dirPath);
  } catch {
    await mkdir(dirPath, { recursive: true, mode: 0o700 });
    info = await lstat(dirPath);
  }
  if (info.isSymbolicLink() || !info.isDirectory()) {
    throw new GitError("AI_UNAVAILABLE", `GitFlux AI ${label} must be a regular directory (not a symlink)`);
  }
  if (process.platform !== "win32") {
    const uid = typeof process.getuid === "function" ? process.getuid() : null;
    if (uid !== null && info.uid !== uid) {
      throw new GitError("AI_UNAVAILABLE", `GitFlux AI ${label} is not owned by the current daemon user`);
    }
    if ((info.mode & 0o077) !== 0) {
      await chmod(dirPath, 0o700);
      const rechecked = await lstat(dirPath);
      if (rechecked.isSymbolicLink() || !rechecked.isDirectory() || (rechecked.mode & 0o077) !== 0) {
        throw new GitError("AI_UNAVAILABLE", `GitFlux AI ${label} permissions could not be restricted to 0700`);
      }
    }
  }
}

/**
 * Validates that the sandbox lives beneath a private host-owned parent directory, is a non-symlink 0700 directory
 * owned by the current user, and contains zero files before launching any provider inside it.
 */
async function ensureVerifiedEmptySandboxDir(parentOverride?: string): Promise<string> {
  const parentDir = parentOverride ?? defaultSandboxParentDir();
  await ensurePrivateDirectory(parentDir, "sandbox parent directory");
  const sandboxDir = join(parentDir, "sandbox");
  await ensurePrivateDirectory(sandboxDir, "sandbox directory");
  const entries = await readdir(sandboxDir);
  if (entries.length > 0) {
    throw new GitError(
      "AI_UNAVAILABLE",
      "GitFlux AI sandbox directory is not empty; clear unexpected files before generating commit messages",
    );
  }
  return realpath(sandboxDir);
}

function clearCachedSandboxWorkspace(paseo: PaseoApi): void {
  const state = sandboxWorkspaces.get(paseo);
  if (state) {
    state.id = undefined;
    state.dir = undefined;
    state.epoch += 1;
  }
}

/**
 * Ensures one persistent, explicitly owned background workspace over a verified empty host-owned directory.
 * Creating this workspace with NO agent and NO prompt prevents Paseo's `workspaceAutoName.scheduleForDirectory`
 * from ever sending commit evidence to a secondary metadata-generation provider, and reusing one workspace
 * avoids accumulating host registry records across repeated generations. Shared provisioning has its own
 * bounded deadline so a hung workspace.create never poisons subsequent callers.
 */
async function ensureSandboxWorkspace(
  paseo: PaseoApi,
  signal: AbortSignal,
  makeAbortError: () => GitError,
  options: { parentDir?: string; provisionTimeoutMs: number },
): Promise<string> {
  if (!paseo.workspaces || typeof paseo.workspaces.ref !== "function" || typeof paseo.workspaces.create !== "function") {
    throw new GitError("AI_UNAVAILABLE", "Paseo workspace isolation API is unavailable on this host");
  }
  const sandboxDir = await ensureVerifiedEmptySandboxDir(options.parentDir);

  let state = sandboxWorkspaces.get(paseo);
  if (!state) {
    state = { epoch: 0, outstandingCreates: 0 };
    sandboxWorkspaces.set(paseo, state);
  }
  if (state.id && state.dir === sandboxDir) return state.id;
  if (state.pending && state.pendingDir === sandboxDir) return raceAbort(state.pending, signal, makeAbortError);

  const provisionEpoch = state.epoch;
  const work = (async () => {
    try {
      const existingId = await findExistingSandboxWorkspace(paseo, sandboxDir);
      if (existingId) {
        if (state.epoch === provisionEpoch && !state.id) {
          state.id = existingId;
          state.dir = sandboxDir;
        }
        return state.id && state.dir === sandboxDir ? state.id : existingId;
      }
    } catch {
      // fall through to creating the owned sandbox workspace
    }
    if (state.outstandingCreates >= SANDBOX_MAX_OUTSTANDING_CREATES) {
      throw new GitError(
        "AI_UNAVAILABLE",
        "Too many unresolved Paseo sandbox workspace creations are still in flight on this host; wait for the daemon to recover and try again",
      );
    }
    state.outstandingCreates += 1;
    let createWs: Promise<{ id?: string }>;
    try {
      createWs = Promise.resolve(
        paseo.workspaces.create({
          source: { kind: "directory", path: sandboxDir },
          background: true,
          title: "GitFlux AI Sandbox",
          idempotencyKey: nextSandboxIdempotencyKey(),
          metadata: { [SANDBOX_WORKSPACE_METADATA_KEY]: true },
        }),
      );
    } catch (error) {
      state.outstandingCreates = Math.max(0, state.outstandingCreates - 1);
      throw error;
    }
    // Reconcile even if the outer provisioning race times out: adopts the first winner or archives any late duplicate,
    // and always releases the outstanding-create slot once Paseo settles.
    const settled = createWs
      .then((created) => {
        if (!created?.id) {
          throw new GitError("AI_UNAVAILABLE", "Paseo did not return an ID for the isolated GitFlux AI sandbox workspace");
        }
        return reconcileSandboxWorkspace(paseo, state, created.id, sandboxDir, provisionEpoch);
      })
      .finally(() => {
        state.outstandingCreates = Math.max(0, state.outstandingCreates - 1);
      });
    settled.catch(() => {});
    return settled;
  })();
  work.catch(() => {});

  let provisionTimer: ReturnType<typeof setTimeout> | undefined;
  const provision = Promise.race([
    work,
    new Promise<never>((_resolve, reject) => {
      provisionTimer = setTimeout(() => {
        reject(new GitError("TIMEOUT", "Timed out while provisioning the isolated GitFlux AI sandbox workspace"));
      }, options.provisionTimeoutMs);
      provisionTimer.unref?.();
    }),
  ]).finally(() => {
    if (provisionTimer !== undefined) clearTimeout(provisionTimer);
    if (state.pending === provision) {
      state.pending = undefined;
      state.pendingDir = undefined;
    }
  });

  state.pending = provision;
  state.pendingDir = sandboxDir;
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
  subscribers: Set<(event: unknown) => Promise<void>>;
  lastProgress: unknown | null;
  cancelled: boolean;
  error: unknown | null;
  done: Promise<void>;
}

interface SettledJob {
  inputHash: string;
  result: unknown | null;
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
        expectedResolvedScope: input.expectedResolvedScope ?? "",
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

function hashReviewInput(cwd: string, input: ReviewInput): string {
  return createHash("sha1")
    .update(
      JSON.stringify({
        cwd,
        scope: input.scope,
        amend: input.amend,
        providerId: input.providerId ?? "",
        modelId: input.modelId ?? "",
        thinkingOptionId: input.thinkingOptionId ?? "",
        language: input.language ?? "",
        uiLocale: input.uiLocale ?? "",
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
  expectedResolvedScope?: "staged" | "all" | "unstaged";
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

interface ReviewInput {
  cwd: string;
  requestId: string;
  workspaceId?: string;
  scope: "auto" | "staged" | "all" | "unstaged";
  amend: boolean;
  providerId?: string;
  modelId?: string;
  thinkingOptionId?: string;
  language?: "follow-ui" | "en" | "zh-CN";
  uiLocale?: string;
  includeUntrackedContent?: boolean;
}

interface EphemeralTurnMessages {
  timeout: string;
  cancelled: string;
  disabled: string;
  permission: string;
  failed: string;
  busy: string;
}

interface EphemeralTurnHelpers {
  paseo: PaseoApi;
  saved: AiCommitSettings;
  signal: AbortSignal;
  isTimedOut: () => boolean;
  makeAbortError: () => GitError;
  remainingMs: () => number;
  runModel: (options: {
    task: "commit-message" | "diff-review" | "explain" | "draft-notes";
    idempotencyKey: string;
    title: string;
    providerId?: string;
    modelId?: string;
    thinkingOptionId?: string;
    buildPrompt: (inlineSystemPrompt: boolean) => { systemPrompt: string; userPrompt: string };
    outputSchema: Record<string, unknown>;
    onGenerating: (resolved: ResolvedModel) => Promise<void>;
    onParsing: (resolved: ResolvedModel) => Promise<void>;
  }) => Promise<{ rawText: string; resolvedModel: ResolvedModel }>;
}

/**
 * Runs one isolated, tool-free, background ephemeral Paseo agent turn with a single end-to-end deadline,
 * verified host provider configuration, verified empty 0700 sandbox workspace, abort-safe creation, timeline
 * text extraction fallback, and bounded archival cleanup. Shared across commit generation, diff review, explain,
 * and PR/changelog drafting.
 */
async function withEphemeralAiTurn<TResult>(
  deps: ServerDeps,
  paseoMaybe: ServerPaseoApi | undefined,
  cwd: string,
  outerSignal: AbortSignal,
  messages: EphemeralTurnMessages,
  body: (helpers: EphemeralTurnHelpers) => Promise<TResult>,
): Promise<TResult> {
  const generateTimeoutMs = deps.aiGenerateTimeoutMs;
  const archiveTimeoutMs = deps.aiArchiveTimeoutMs;
  const deadlineAt = Date.now() + generateTimeoutMs;

  // Arm a single end-to-end deadline signal at admission so stalled SDK calls (including agents.create with
  // timeout: 0, timeline.refetch, or workspace provisioning) are interrupted cleanly when the deadline expires.
  const runController = new AbortController();
  let timedOut = false;
  const makeAbortError = (): GitError =>
    timedOut ? new GitError("TIMEOUT", messages.timeout) : new GitError("AI_CANCELLED", messages.cancelled);
  const onOuterAbort = () => runController.abort();
  if (outerSignal.aborted) {
    runController.abort();
  } else {
    outerSignal.addEventListener("abort", onOuterAbort, { once: true });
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
      throw new GitError("TIMEOUT", messages.timeout);
    }
    return left;
  };

  const handleRef: { current: PaseoAgentHandle | null } = { current: null };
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
    void archiveHandle(handleRef.current);
  };
  runController.signal.addEventListener("abort", onRunAbort, { once: true });

  try {
    if (!providersOf(paseoMaybe) || !paseoMaybe) {
      throw new GitError("AI_UNAVAILABLE", "Paseo AI providers are unavailable on this host");
    }
    const paseo = paseoMaybe;
    const saved = await raceAbort(deps.aiSettings(), runController.signal, makeAbortError);
    if (!saved.enabled) {
      throw new GitError("AI_UNAVAILABLE", messages.disabled);
    }

    const runModel: EphemeralTurnHelpers["runModel"] = async (opts) => {
      const resolvedModel = await raceAbort(
        resolveModelSelection(paseo, cwd, {
          providerId: opts.providerId !== undefined ? opts.providerId : saved.providerId,
          modelId: opts.modelId !== undefined ? opts.modelId : saved.modelId,
          thinkingOptionId: opts.thinkingOptionId !== undefined ? opts.thinkingOptionId : saved.thinkingOptionId,
        }),
        runController.signal,
        makeAbortError,
      );
      remainingMs();

      const { launch } = await raceAbort(
        resolveProviderLaunch(paseo, cwd, resolvedModel),
        runController.signal,
        makeAbortError,
      );
      remainingMs();

      const prompt = opts.buildPrompt(Boolean(launch.inlineSystemPrompt));
      const agentConfig = buildAgentConfigForLaunch(resolvedModel, launch, prompt.systemPrompt);
      remainingMs();

      const sandboxOpts = {
        parentDir: deps.aiSandboxParentDir,
        provisionTimeoutMs: Math.min(deps.aiSandboxProvisionTimeoutMs, remainingMs()),
      };
      const sandboxWorkspaceId = await ensureSandboxWorkspace(paseo, runController.signal, makeAbortError, sandboxOpts);
      remainingMs();

      await opts.onGenerating(resolvedModel);

      const createInWorkspace = (wsId: string) =>
        paseo.workspaces.ref(wsId).agents.create({
          background: true,
          autoArchive: true,
          idempotencyKey: opts.idempotencyKey,
          title: opts.title,
          labels: { plugin: "gitflux", task: opts.task },
          config: agentConfig,
          prompt: prompt.userPrompt,
          ...(launch.useOutputSchema ? { outputSchema: opts.outputSchema } : {}),
        });

      const createPromise = createInWorkspace(sandboxWorkspaceId).catch(async (error) => {
        const msg = error instanceof Error ? error.message : String(error);
        if (
          /workspace\b.*(?:not found|has no available directory|archived|unavailable)/i.test(msg) &&
          !runController.signal.aborted
        ) {
          clearCachedSandboxWorkspace(paseo);
          const recreatedId = await ensureSandboxWorkspace(paseo, runController.signal, makeAbortError, {
            parentDir: deps.aiSandboxParentDir,
            provisionTimeoutMs: Math.min(deps.aiSandboxProvisionTimeoutMs, remainingMs()),
          });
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

      const activeHandle = await raceAbort(createPromise, runController.signal, makeAbortError);
      handleRef.current = activeHandle;
      const waitResult = await raceAbort(activeHandle.waitForFinish(remainingMs()), runController.signal, makeAbortError);
      remainingMs();

      if (waitResult.status === "permission") {
        throw new GitError("AI_GENERATION_FAILED", messages.permission);
      }
      if (waitResult.status === "timeout") {
        throw new GitError("TIMEOUT", messages.timeout);
      }
      if (waitResult.status === "error") {
        throw new GitError("AI_GENERATION_FAILED", redact(waitResult.error ?? messages.failed));
      }

      await opts.onParsing(resolvedModel);

      let rawText = waitResult.lastMessage?.trim() ?? "";
      if (!rawText && activeHandle.timeline && typeof activeHandle.timeline.refetch === "function") {
        try {
          const timeline = await raceAbort(
            activeHandle.timeline.refetch({ direction: "tail", limit: 6, wholeTurns: true }),
            runController.signal,
            makeAbortError,
          );
          rawText = extractLastAssistantText(timeline).trim();
        } catch (error) {
          if (runController.signal.aborted) throw error;
        }
      }
      return { rawText, resolvedModel };
    };

    return await body({
      paseo,
      saved,
      signal: runController.signal,
      isTimedOut: () => timedOut,
      makeAbortError,
      remainingMs,
      runModel,
    });
  } finally {
    clearTimeout(deadlineTimer);
    outerSignal.removeEventListener("abort", onOuterAbort);
    runController.signal.removeEventListener("abort", onRunAbort);
    // Bound cleanup separately so a hung archive RPC cannot permanently wedge active job capacity.
    if (handleRef.current) {
      let archiveTimer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        archiveHandle(handleRef.current),
        new Promise<void>((resolveTimer) => {
          archiveTimer = setTimeout(resolveTimer, archiveTimeoutMs);
          archiveTimer.unref?.();
        }),
      ]);
      if (archiveTimer !== undefined) clearTimeout(archiveTimer);
    }
  }
}

const COMMIT_MESSAGES: EphemeralTurnMessages = {
  timeout: "Commit message generation timed out",
  cancelled: "Commit message generation was cancelled",
  disabled: "AI commit message generation is turned off in GitFlux settings",
  permission: "The model requested tool permissions, which are disabled for commit message generation",
  failed: "The selected model failed to generate a commit message",
  busy: "Too many concurrent AI commit generations are running on this host",
};

const REVIEW_MESSAGES: EphemeralTurnMessages = {
  timeout: "Diff review timed out",
  cancelled: "Diff review was cancelled",
  disabled: "AI commit message generation is turned off in GitFlux settings",
  permission: "The model requested tool permissions, which are disabled for diff review",
  failed: "The selected model failed to review the diff",
  busy: "Too many concurrent AI tasks are running on this host",
};

async function executeGeneration(
  input: GenerateInput,
  ctx: SubscriptionHandlerContext<typeof aiGenerateCommitSub.event>,
  signal: AbortSignal,
  emit: (event: AiGenerateEvent) => Promise<void>,
): Promise<AiGenerateEvent> {
  return withEphemeralAiTurn(ctx.deps, ctx.paseo, ctx.cwd, signal, COMMIT_MESSAGES, async (turn) => {
    // Enforce the daemon's saved privacy restriction: a stale/loading client can never opt into untracked content
    // when the host saved `includeUntrackedContent: false`.
    const includeUntrackedContent = turn.saved.includeUntrackedContent && (input.includeUntrackedContent ?? true);
    await emit({ type: "progress", phase: "collecting" });

    let collected;
    try {
      collected = await collectAiCommitContext(ctx, {
        scope: input.scope ?? turn.saved.defaultScope,
        expectedResolvedScope: input.expectedResolvedScope,
        amend: input.amend,
        includeUntrackedContent,
        timeoutMs: Math.min(AI_COLLECT_TIMEOUT_MS, turn.remainingMs()),
        signal: turn.signal,
        includePatches: true,
      });
    } catch (error) {
      if (turn.signal.aborted && turn.isTimedOut()) throw turn.makeAbortError();
      throw error;
    }

    turn.remainingMs();

    if (!collected.hasChanges && !input.amend) {
      throw new GitError("NOTHING_TO_COMMIT", `No changes found in scope '${collected.resolvedScope}'`);
    }

    await emit({
      type: "progress",
      phase: "resolving-model",
      resolvedScope: collected.resolvedScope,
      fileCount: collected.totalFiles,
    });

    const { rawText, resolvedModel } = await turn.runModel({
      task: "commit-message",
      idempotencyKey: `gitflux:commit-msg:${input.requestId}`,
      title: "GitFlux commit message",
      providerId: input.providerId,
      modelId: input.modelId,
      thinkingOptionId: input.thinkingOptionId,
      outputSchema: AI_COMMIT_OUTPUT_SCHEMA,
      buildPrompt: (inlineSystemPrompt) =>
        buildCommitPrompt({
          branch: collected.branch,
          resolvedScope: collected.resolvedScope,
          amend: input.amend,
          style: input.style ?? turn.saved.style,
          language: input.language ?? turn.saved.language,
          uiLocale: input.uiLocale,
          customPrompt: input.customPrompt !== undefined ? input.customPrompt : turn.saved.customPrompt,
          draftMessage: input.draftMessage ? redactContent(input.draftMessage) : undefined,
          previousCommitMessage: collected.previousCommitMessage,
          recentCommits: collected.recentCommits,
          files: collected.files,
          diffEvidence: collected.diffEvidence,
          truncated: collected.truncated,
          sensitiveSkipped: collected.sensitiveSkipped,
          inlineSystemPrompt,
        }),
      onGenerating: (resolved) =>
        emit({
          type: "progress",
          phase: "generating",
          resolvedScope: collected.resolvedScope,
          fileCount: collected.totalFiles,
          provider: resolved.providerId,
          model: resolved.modelId,
        }),
      onParsing: (resolved) =>
        emit({
          type: "progress",
          phase: "parsing",
          resolvedScope: collected.resolvedScope,
          fileCount: collected.totalFiles,
          provider: resolved.providerId,
          model: resolved.modelId,
        }),
    });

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
  });
}

async function executeReview(
  input: ReviewInput,
  ctx: SubscriptionHandlerContext<typeof aiReviewDiffSub.event>,
  signal: AbortSignal,
  emit: (event: AiReviewEvent) => Promise<void>,
): Promise<AiReviewEvent> {
  return withEphemeralAiTurn(ctx.deps, ctx.paseo, ctx.cwd, signal, REVIEW_MESSAGES, async (turn) => {
    const includeUntrackedContent = turn.saved.includeUntrackedContent && (input.includeUntrackedContent ?? true);
    await emit({ type: "progress", phase: "collecting" });

    let collected;
    try {
      collected = await collectAiCommitContext(ctx, {
        scope: input.scope ?? turn.saved.defaultScope,
        amend: input.amend,
        includeUntrackedContent,
        timeoutMs: Math.min(AI_COLLECT_TIMEOUT_MS, turn.remainingMs()),
        signal: turn.signal,
        includePatches: true,
      });
    } catch (error) {
      if (turn.signal.aborted && turn.isTimedOut()) throw turn.makeAbortError();
      throw error;
    }

    turn.remainingMs();

    if (!collected.hasChanges && !input.amend) {
      throw new GitError("NOTHING_TO_COMMIT", `No changes found in scope '${collected.resolvedScope}'`);
    }

    await emit({
      type: "progress",
      phase: "resolving-model",
      resolvedScope: collected.resolvedScope,
      fileCount: collected.totalFiles,
    });

    const { rawText, resolvedModel } = await turn.runModel({
      task: "diff-review",
      idempotencyKey: `gitflux:diff-review:${input.requestId}`,
      title: "GitFlux diff review",
      providerId: input.providerId,
      modelId: input.modelId,
      thinkingOptionId: input.thinkingOptionId,
      outputSchema: AI_REVIEW_OUTPUT_SCHEMA,
      buildPrompt: (inlineSystemPrompt) =>
        buildDiffReviewPrompt({
          branch: collected.branch,
          resolvedScope: collected.resolvedScope,
          amend: input.amend,
          language: input.language ?? turn.saved.language,
          uiLocale: input.uiLocale,
          previousCommitMessage: collected.previousCommitMessage,
          files: collected.files,
          diffEvidence: collected.diffEvidence,
          truncated: collected.truncated,
          sensitiveSkipped: collected.sensitiveSkipped,
          inlineSystemPrompt,
        }),
      onGenerating: (resolved) =>
        emit({
          type: "progress",
          phase: "generating",
          resolvedScope: collected.resolvedScope,
          fileCount: collected.totalFiles,
          provider: resolved.providerId,
          model: resolved.modelId,
        }),
      onParsing: (resolved) =>
        emit({
          type: "progress",
          phase: "parsing",
          resolvedScope: collected.resolvedScope,
          fileCount: collected.totalFiles,
          provider: resolved.providerId,
          model: resolved.modelId,
        }),
    });

    const parsed = parseAiReviewOutput(rawText);
    return {
      type: "result",
      summary: parsed.summary,
      risk: parsed.risk,
      findings: parsed.findings,
      provider: resolvedModel.providerId,
      model: resolvedModel.modelId,
      resolvedScope: collected.resolvedScope,
      fingerprint: collected.fingerprint,
      filesIncluded: collected.filesIncluded,
      totalFiles: collected.totalFiles,
      truncated: collected.truncated,
      sensitiveSkipped: collected.sensitiveSkipped,
    };
  });
}

async function runDedupedAiSubscription<TEvent extends { type: string }>(options: {
  key: string;
  inputHash: string;
  signal: AbortSignal;
  push: (event: TEvent) => Promise<void>;
  cancelMessage: string;
  busyMessage: string;
  execute: (signal: AbortSignal, emit: (event: TEvent) => Promise<void>) => Promise<TEvent>;
}): Promise<void> {
  const { key, inputHash, signal, push, cancelMessage, busyMessage, execute } = options;
  if (signal.aborted) return;

  pruneSettledLedger();

  const settled = settledJobs.get(key);
  if (settled) {
    if (settled.inputHash !== inputHash) {
      throw new GitError("INVALID_ARGUMENT", "requestId was already used with different generation inputs");
    }
    if (settled.result) {
      await push(settled.result as TEvent);
      return;
    }
    if (settled.error) throw settled.error;
    return;
  }

  const pushToSubscriber = (event: unknown) => push(event as TEvent);
  let job = activeJobs.get(key);

  if (job) {
    if (job.inputHash !== inputHash) {
      throw new GitError("INVALID_ARGUMENT", "requestId is already running with different generation inputs");
    }
    if (job.cancelled) {
      throw new GitError("AI_CANCELLED", cancelMessage);
    }
    job.subscribers.add(pushToSubscriber);
  } else {
    if (activeJobs.size >= AI_ACTIVE_JOBS_MAX) {
      throw new GitError("REPOSITORY_BUSY", busyMessage);
    }
    const controller = new AbortController();
    const subscribers = new Set<(event: unknown) => Promise<void>>([pushToSubscriber]);
    const created: ActiveJob = {
      inputHash,
      controller,
      subscribers,
      lastProgress: null,
      cancelled: false,
      error: null,
      done: Promise.resolve(),
    };
    const emit = async (event: TEvent) => {
      if (event.type === "progress") created.lastProgress = event;
      await Promise.all([...created.subscribers].map((send) => send(event).catch(() => {})));
    };
    activeJobs.set(key, created);
    created.done = execute(controller.signal, emit)
      .then(async (resultEvent) => {
        if (!controller.signal.aborted && !created.cancelled) {
          settledJobs.set(key, { inputHash, result: resultEvent, error: null, updatedAt: Date.now() });
          pruneSettledLedger();
          await Promise.all([...created.subscribers].map((send) => send(resultEvent).catch(() => {})));
        } else {
          const cancelError = new GitError("AI_CANCELLED", cancelMessage);
          created.cancelled = true;
          created.error = cancelError;
          settledJobs.set(key, { inputHash, result: null, error: cancelError, updatedAt: Date.now() });
          pruneSettledLedger();
        }
      })
      .catch((error) => {
        if (controller.signal.aborted || created.cancelled) {
          const cancelError = new GitError("AI_CANCELLED", cancelMessage);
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
        // Release active capacity ONLY after execute's bounded cleanup finishes.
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
  signal.addEventListener("abort", onSubAbort, { once: true });
  if (signal.aborted) {
    onSubAbort();
    return;
  }

  try {
    if (job.lastProgress && activeJobs.get(key) === job && !job.cancelled) {
      await push(job.lastProgress as TEvent);
    }
    await job.done;
    if (signal.aborted || job.cancelled) return;
    if (job.error) throw job.error;
  } finally {
    signal.removeEventListener("abort", onSubAbort);
    job.subscribers.delete(pushToSubscriber);
  }
}

async function runGenerateSubscription(
  input: GenerateInput,
  ctx: SubscriptionHandlerContext<typeof aiGenerateCommitSub.event>,
): Promise<void> {
  return runDedupedAiSubscription<AiGenerateEvent>({
    key: `commit-message\0${ctx.cwd}\0${input.requestId}`,
    inputHash: hashGenerateInput(ctx.cwd, input),
    signal: ctx.signal,
    push: (event) => ctx.push(event),
    cancelMessage: COMMIT_MESSAGES.cancelled,
    busyMessage: COMMIT_MESSAGES.busy,
    execute: (signal, emit) => executeGeneration(input, ctx, signal, emit),
  });
}

async function runReviewSubscription(
  input: ReviewInput,
  ctx: SubscriptionHandlerContext<typeof aiReviewDiffSub.event>,
): Promise<void> {
  return runDedupedAiSubscription<AiReviewEvent>({
    key: `diff-review\0${ctx.cwd}\0${input.requestId}`,
    inputHash: hashReviewInput(ctx.cwd, input),
    signal: ctx.signal,
    push: (event) => ctx.push(event),
    cancelMessage: REVIEW_MESSAGES.cancelled,
    busyMessage: REVIEW_MESSAGES.busy,
    execute: (signal, emit) => executeReview(input, ctx, signal, emit),
  });
}

interface ExplainInput {
  cwd: string;
  requestId: string;
  workspaceId?: string;
  target: AiExplainTarget;
  providerId?: string;
  modelId?: string;
  thinkingOptionId?: string;
  language?: "follow-ui" | "en" | "zh-CN";
  uiLocale?: string;
}

interface DraftNotesInput {
  cwd: string;
  requestId: string;
  workspaceId?: string;
  kind: AiDraftKind;
  from: string;
  to: string;
  mode: CompareMode;
  providerId?: string;
  modelId?: string;
  thinkingOptionId?: string;
  language?: "follow-ui" | "en" | "zh-CN";
  uiLocale?: string;
}

const EXPLAIN_MESSAGES: EphemeralTurnMessages = {
  timeout: "AI explanation timed out",
  cancelled: "AI explanation was cancelled",
  disabled: "AI commit message generation is turned off in GitFlux settings",
  permission: "The model requested tool permissions, which are disabled for AI explanation",
  failed: "The selected model failed to explain the changes",
  busy: "Too many concurrent AI tasks are running on this host",
};

const DRAFT_MESSAGES: EphemeralTurnMessages = {
  timeout: "PR/Changelog draft generation timed out",
  cancelled: "PR/Changelog draft generation was cancelled",
  disabled: "AI commit message generation is turned off in GitFlux settings",
  permission: "The model requested tool permissions, which are disabled for draft generation",
  failed: "The selected model failed to draft notes",
  busy: "Too many concurrent AI tasks are running on this host",
};

function hashExplainInput(cwd: string, input: ExplainInput): string {
  return createHash("sha1")
    .update(
      JSON.stringify({
        cwd,
        target: input.target,
        providerId: input.providerId ?? "",
        modelId: input.modelId ?? "",
        thinkingOptionId: input.thinkingOptionId ?? "",
        language: input.language ?? "",
        uiLocale: input.uiLocale ?? "",
      }),
    )
    .digest("hex");
}

function hashDraftNotesInput(cwd: string, input: DraftNotesInput): string {
  return createHash("sha1")
    .update(
      JSON.stringify({
        cwd,
        kind: input.kind,
        from: input.from,
        to: input.to,
        mode: input.mode,
        providerId: input.providerId ?? "",
        modelId: input.modelId ?? "",
        thinkingOptionId: input.thinkingOptionId ?? "",
        language: input.language ?? "",
        uiLocale: input.uiLocale ?? "",
      }),
    )
    .digest("hex");
}

async function executeExplain(
  input: ExplainInput,
  ctx: SubscriptionHandlerContext<typeof aiExplainSub.event>,
  signal: AbortSignal,
  emit: (event: AiExplainEvent) => Promise<void>,
): Promise<AiExplainEvent> {
  return withEphemeralAiTurn(ctx.deps, ctx.paseo, ctx.cwd, signal, EXPLAIN_MESSAGES, async (turn) => {
    await emit({ type: "progress", phase: "collecting" });
    let collected;
    try {
      collected = await collectAiHistoryContext(ctx, {
        target: input.target,
        timeoutMs: Math.min(AI_COLLECT_TIMEOUT_MS, turn.remainingMs()),
        signal: turn.signal,
      });
    } catch (error) {
      if (turn.signal.aborted && turn.isTimedOut()) throw turn.makeAbortError();
      throw error;
    }
    turn.remainingMs();

    await emit({ type: "progress", phase: "resolving-model", fileCount: collected.totalFiles });

    const { rawText, resolvedModel } = await turn.runModel({
      task: "explain",
      idempotencyKey: `gitflux:explain:${input.requestId}`,
      title: "GitFlux explain changes",
      providerId: input.providerId,
      modelId: input.modelId,
      thinkingOptionId: input.thinkingOptionId,
      outputSchema: AI_EXPLAIN_OUTPUT_SCHEMA,
      buildPrompt: (inlineSystemPrompt) =>
        buildExplainPrompt({
          kind: collected.kind,
          label: collected.label,
          base: collected.base,
          commitHeader: collected.commitHeader,
          commitMessage: collected.commitMessage,
          commits: collected.commits,
          commitCount: collected.commitCount,
          files: collected.files,
          diffEvidence: collected.diffEvidence,
          truncated: collected.truncated,
          sensitiveSkipped: collected.sensitiveSkipped,
          language: input.language ?? turn.saved.language,
          uiLocale: input.uiLocale,
          inlineSystemPrompt,
        }),
      onGenerating: (resolved) =>
        emit({
          type: "progress",
          phase: "generating",
          fileCount: collected.totalFiles,
          provider: resolved.providerId,
          model: resolved.modelId,
        }),
      onParsing: (resolved) =>
        emit({
          type: "progress",
          phase: "parsing",
          fileCount: collected.totalFiles,
          provider: resolved.providerId,
          model: resolved.modelId,
        }),
    });

    const parsed = parseAiExplainOutput(rawText);
    return {
      type: "result",
      title: parsed.title,
      summary: parsed.summary,
      highlights: parsed.highlights,
      risks: parsed.risks,
      references: parsed.references,
      provider: resolvedModel.providerId,
      model: resolvedModel.modelId,
      filesIncluded: collected.filesIncluded,
      totalFiles: collected.totalFiles,
      commitCount: collected.commitCount,
      truncated: collected.truncated,
      sensitiveSkipped: collected.sensitiveSkipped,
      ...(collected.base ? { base: collected.base } : {}),
    };
  });
}

async function executeDraftNotes(
  input: DraftNotesInput,
  ctx: SubscriptionHandlerContext<typeof aiDraftNotesSub.event>,
  signal: AbortSignal,
  emit: (event: AiDraftNotesEvent) => Promise<void>,
): Promise<AiDraftNotesEvent> {
  return withEphemeralAiTurn(ctx.deps, ctx.paseo, ctx.cwd, signal, DRAFT_MESSAGES, async (turn) => {
    await emit({ type: "progress", phase: "collecting" });
    let collected;
    try {
      collected = await collectAiHistoryContext(ctx, {
        target: { kind: "compare", from: input.from, to: input.to, mode: input.mode },
        timeoutMs: Math.min(AI_COLLECT_TIMEOUT_MS, turn.remainingMs()),
        signal: turn.signal,
      });
    } catch (error) {
      if (turn.signal.aborted && turn.isTimedOut()) throw turn.makeAbortError();
      throw error;
    }
    turn.remainingMs();

    await emit({ type: "progress", phase: "resolving-model", fileCount: collected.totalFiles });

    const { rawText, resolvedModel } = await turn.runModel({
      task: "draft-notes",
      idempotencyKey: `gitflux:draft-notes:${input.requestId}`,
      title: "GitFlux draft notes",
      providerId: input.providerId,
      modelId: input.modelId,
      thinkingOptionId: input.thinkingOptionId,
      outputSchema: AI_DRAFT_NOTES_OUTPUT_SCHEMA,
      buildPrompt: (inlineSystemPrompt) =>
        buildDraftNotesPrompt({
          draftKind: input.kind,
          kind: "compare",
          label: collected.label,
          base: collected.base,
          commits: collected.commits,
          commitCount: collected.commitCount,
          files: collected.files,
          diffEvidence: collected.diffEvidence,
          truncated: collected.truncated,
          sensitiveSkipped: collected.sensitiveSkipped,
          language: input.language ?? turn.saved.language,
          uiLocale: input.uiLocale,
          inlineSystemPrompt,
        }),
      onGenerating: (resolved) =>
        emit({
          type: "progress",
          phase: "generating",
          fileCount: collected.totalFiles,
          provider: resolved.providerId,
          model: resolved.modelId,
        }),
      onParsing: (resolved) =>
        emit({
          type: "progress",
          phase: "parsing",
          fileCount: collected.totalFiles,
          provider: resolved.providerId,
          model: resolved.modelId,
        }),
    });

    const parsed = parseAiDraftNotesOutput(rawText);
    return {
      type: "result",
      kind: input.kind,
      title: parsed.title,
      markdown: parsed.markdown,
      provider: resolvedModel.providerId,
      model: resolvedModel.modelId,
      filesIncluded: collected.filesIncluded,
      totalFiles: collected.totalFiles,
      commitCount: collected.commitCount,
      truncated: collected.truncated,
      sensitiveSkipped: collected.sensitiveSkipped,
      ...(collected.base ? { base: collected.base } : {}),
    };
  });
}

async function runExplainSubscription(
  input: ExplainInput,
  ctx: SubscriptionHandlerContext<typeof aiExplainSub.event>,
): Promise<void> {
  return runDedupedAiSubscription<AiExplainEvent>({
    key: `explain\0${ctx.cwd}\0${input.requestId}`,
    inputHash: hashExplainInput(ctx.cwd, input),
    signal: ctx.signal,
    push: (event) => ctx.push(event),
    cancelMessage: EXPLAIN_MESSAGES.cancelled,
    busyMessage: EXPLAIN_MESSAGES.busy,
    execute: (signal, emit) => executeExplain(input, ctx, signal, emit),
  });
}

async function runDraftNotesSubscription(
  input: DraftNotesInput,
  ctx: SubscriptionHandlerContext<typeof aiDraftNotesSub.event>,
): Promise<void> {
  return runDedupedAiSubscription<AiDraftNotesEvent>({
    key: `draft-notes\0${ctx.cwd}\0${input.requestId}`,
    inputHash: hashDraftNotesInput(ctx.cwd, input),
    signal: ctx.signal,
    push: (event) => ctx.push(event),
    cancelMessage: DRAFT_MESSAGES.cancelled,
    busyMessage: DRAFT_MESSAGES.busy,
    execute: (signal, emit) => executeDraftNotes(input, ctx, signal, emit),
  });
}
