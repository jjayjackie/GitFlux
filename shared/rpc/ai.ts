// AI commit message RPCs and streaming generation subscription, powered by the host Paseo daemon's configured
// providers and custom models (SDK 0.18.1+).

import { defineRpc, defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";
import { AI_PROMPT_MAX, MESSAGE_MAX, NAME_MAX } from "../limits.ts";
import { countSchema, cwdSchema, hashSchema, invalid, revisionSchema } from "../schemas.ts";
import { aiCommitLanguageSchema, aiCommitScopeSchema, aiCommitStyleSchema } from "../settings.ts";
import { compareModeSchema } from "./history.ts";

export const aiResolvedScopeSchema = z.enum(["staged", "all", "unstaged", "amend"]);
export type AiResolvedScope = z.infer<typeof aiResolvedScopeSchema>;

export const aiThinkingOptionSchema = z.object({
  id: z.string(),
  label: z.string(),
  isDefault: z.boolean().optional(),
});
export type AiThinkingOption = z.infer<typeof aiThinkingOptionSchema>;

export const aiModelEntrySchema = z.object({
  id: z.string(),
  label: z.string(),
  description: z.string().optional(),
  isDefault: z.boolean(),
  defaultThinkingOptionId: z.string().nullable(),
  thinkingOptions: z.array(aiThinkingOptionSchema),
});
export type AiModelEntry = z.infer<typeof aiModelEntrySchema>;

export const aiProviderIneligibleCodeSchema = z.enum([
  "unsupported_host_override",
  "unverified_host_config",
]);
export type AiProviderIneligibleCode = z.infer<typeof aiProviderIneligibleCodeSchema>;

export const aiProviderEntrySchema = z.object({
  id: z.string(),
  label: z.string(),
  source: z.enum(["builtin", "custom"]),
  status: z.string(),
  enabled: z.boolean(),
  error: z.string().nullable(),
  /** Whether this provider's Paseo adapter passes GitFlux's verified tool-denial and hook-isolation checks. */
  commitEligible: z.boolean().default(true),
  /** Stable machine-readable code for localized UI messaging when `commitEligible` is false. */
  ineligibleCode: aiProviderIneligibleCodeSchema.nullable().default(null),
  /** Human-readable explanation when `commitEligible` is false. */
  ineligibleReason: z.string().nullable().default(null),
  models: z.array(aiModelEntrySchema),
});
export type AiProviderEntry = z.infer<typeof aiProviderEntrySchema>;

/** Lists Paseo providers and their known models on this host. Never throws when Paseo AI is unavailable. */
export const aiCatalogRpc = defineRpc({
  name: "git.ai.catalog",
  input: z.object({
    cwd: cwdSchema.optional(),
  }),
  output: z.object({
    available: z.boolean(),
    reason: z.string().nullable(),
    providers: z.array(aiProviderEntrySchema),
  }),
});

/** Fetches live models for one specific Paseo provider (builtin or custom). */
export const aiModelsRpc = defineRpc({
  name: "git.ai.models",
  input: z.object({
    cwd: cwdSchema.optional(),
    providerId: z.string().trim().min(1, invalid("providerId cannot be empty")).max(NAME_MAX, invalid("providerId is too long")),
  }),
  output: z.object({
    providerId: z.string(),
    models: z.array(aiModelEntrySchema),
    error: z.string().nullable(),
  }),
});

/** Summarizes what files and diff scope AI commit generation will inspect, without invoking any model. */
export const aiCommitContextRpc = defineRpc({
  name: "git.ai.commit-context",
  input: z.object({
    cwd: cwdSchema,
    scope: aiCommitScopeSchema.default("auto"),
    amend: z.boolean().default(false),
    includeUntrackedContent: z.boolean().default(true),
    /** When true, performs a lightweight index/scope count probe only (skips content hashing and diff patches). */
    scopeOnly: z.boolean().default(false),
  }),
  output: z.object({
    resolvedScope: aiResolvedScopeSchema,
    fingerprint: z.string(),
    hasChanges: z.boolean(),
    totalFiles: countSchema,
    stagedCount: countSchema,
    unstagedCount: countSchema,
    untrackedCount: countSchema,
    filesIncluded: countSchema,
    filesSummarized: countSchema,
    sensitiveSkipped: countSchema,
    truncated: z.boolean(),
  }),
});

export const aiGenerateProgressPhaseSchema = z.enum(["collecting", "resolving-model", "generating", "parsing"]);
export type AiGenerateProgressPhase = z.infer<typeof aiGenerateProgressPhaseSchema>;

export const aiGenerateEventSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("progress"),
    phase: aiGenerateProgressPhaseSchema,
    resolvedScope: aiResolvedScopeSchema.optional(),
    fileCount: countSchema.optional(),
    provider: z.string().optional(),
    model: z.string().optional(),
  }),
  z.object({
    type: z.literal("result"),
    subject: z.string(),
    body: z.string(),
    message: z.string(),
    provider: z.string(),
    model: z.string(),
    resolvedScope: aiResolvedScopeSchema,
    fingerprint: z.string(),
    filesIncluded: countSchema,
    totalFiles: countSchema,
    truncated: z.boolean(),
    sensitiveSkipped: countSchema,
    fallbackNotice: z.string().optional(),
  }),
]);
export type AiGenerateEvent = z.infer<typeof aiGenerateEventSchema>;

/** Streams progress and the final generated commit message from a chosen Paseo provider/model (supports cancel). */
export const aiGenerateCommitSub = defineSubscription({
  name: "git.ai.generate-commit",
  input: z.object({
    cwd: cwdSchema,
    requestId: z.string().trim().min(1, invalid("requestId cannot be empty")).max(128, invalid("requestId is too long")),
    workspaceId: z.string().trim().min(1).max(NAME_MAX).optional(),
    scope: aiCommitScopeSchema.default("auto"),
    expectedResolvedScope: z.enum(["staged", "all", "unstaged"]).optional(),
    amend: z.boolean().default(false),
    providerId: z.string().trim().max(NAME_MAX).optional(),
    modelId: z.string().trim().max(NAME_MAX).optional(),
    thinkingOptionId: z.string().trim().max(NAME_MAX).optional(),
    style: aiCommitStyleSchema.optional(),
    language: aiCommitLanguageSchema.optional(),
    uiLocale: z.string().trim().max(32).optional(),
    customPrompt: z.string().max(AI_PROMPT_MAX).optional(),
    draftMessage: z.string().max(MESSAGE_MAX).optional(),
    includeUntrackedContent: z.boolean().optional(),
  }),
  event: aiGenerateEventSchema,
});

// --- local daemon secret scan (no LLM call, strictly redacted output) -----------------------------

export const aiSecretFindingKindSchema = z.enum([
  "github-token",
  "gitlab-token",
  "bitbucket-token",
  "atlassian-token",
  "aws-access-key",
  "slack-token",
  "npm-token",
  "stripe-key",
  "google-api-key",
  "api-key",
  "jwt",
  "private-key",
  "auth-header",
  "url-credential",
  "secret-assignment",
  "sensitive-file",
]);
export type AiSecretFindingKind = z.infer<typeof aiSecretFindingKindSchema>;

export const aiSecretSeveritySchema = z.enum(["high", "medium"]);
export type AiSecretSeverity = z.infer<typeof aiSecretSeveritySchema>;

export const aiSecretFindingSchema = z.object({
  path: z.string(),
  source: z.enum(["staged", "changes"]),
  line: z.number().int().positive().nullable(),
  kind: aiSecretFindingKindSchema,
  severity: aiSecretSeveritySchema,
  /** Redacted preview of the matching line; raw secret values are never returned. */
  snippet: z.string(),
});
export type AiSecretFinding = z.infer<typeof aiSecretFindingSchema>;

/** Scans added diff lines and sensitive paths 100% locally on the daemon; works even when AI is disabled. */
export const aiScanSecretsRpc = defineRpc({
  name: "git.ai.scan-secrets",
  input: z.object({
    cwd: cwdSchema,
    scope: aiCommitScopeSchema.default("auto"),
    includeUntracked: z.boolean().default(true),
  }),
  output: z.object({
    resolvedScope: z.enum(["staged", "all", "unstaged"]),
    filesScanned: countSchema,
    truncated: z.boolean(),
    findings: z.array(aiSecretFindingSchema),
  }),
});

// --- pre-commit AI diff review --------------------------------------------------------------------

export const aiReviewSeveritySchema = z.enum(["error", "warning", "info"]);
export type AiReviewSeverity = z.infer<typeof aiReviewSeveritySchema>;

export const aiReviewRiskSchema = z.enum(["low", "medium", "high"]);
export type AiReviewRisk = z.infer<typeof aiReviewRiskSchema>;

export const aiReviewFindingSchema = z.object({
  severity: aiReviewSeveritySchema,
  category: z.string(),
  path: z.string(),
  line: z.number().int().positive().nullable(),
  title: z.string(),
  detail: z.string(),
  suggestion: z.string(),
});
export type AiReviewFinding = z.infer<typeof aiReviewFindingSchema>;

export const aiReviewEventSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("progress"),
    phase: aiGenerateProgressPhaseSchema,
    resolvedScope: aiResolvedScopeSchema.optional(),
    fileCount: countSchema.optional(),
    provider: z.string().optional(),
    model: z.string().optional(),
  }),
  z.object({
    type: z.literal("result"),
    summary: z.string(),
    risk: aiReviewRiskSchema,
    findings: z.array(aiReviewFindingSchema),
    provider: z.string(),
    model: z.string(),
    resolvedScope: aiResolvedScopeSchema,
    fingerprint: z.string(),
    filesIncluded: countSchema,
    totalFiles: countSchema,
    truncated: z.boolean(),
    sensitiveSkipped: countSchema,
  }),
]);
export type AiReviewEvent = z.infer<typeof aiReviewEventSchema>;

/** Streams progress and structured pre-commit diff review findings from an isolated tool-free Paseo agent. */
export const aiReviewDiffSub = defineSubscription({
  name: "git.ai.review-diff",
  input: z.object({
    cwd: cwdSchema,
    requestId: z.string().trim().min(1, invalid("requestId cannot be empty")).max(128, invalid("requestId is too long")),
    workspaceId: z.string().trim().min(1).max(NAME_MAX).optional(),
    scope: aiCommitScopeSchema.default("auto"),
    amend: z.boolean().default(false),
    providerId: z.string().trim().max(NAME_MAX).optional(),
    modelId: z.string().trim().max(NAME_MAX).optional(),
    thinkingOptionId: z.string().trim().max(NAME_MAX).optional(),
    language: aiCommitLanguageSchema.optional(),
    uiLocale: z.string().trim().max(32).optional(),
    includeUntrackedContent: z.boolean().optional(),
  }),
  event: aiReviewEventSchema,
});

// --- AI commit / range explain & PR / changelog drafts --------------------------------------------

export const aiExplainTargetSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("commit"),
    hash: hashSchema,
  }),
  z.object({
    kind: z.literal("compare"),
    from: revisionSchema,
    to: revisionSchema,
    mode: compareModeSchema.default("direct"),
  }),
]);
export type AiExplainTarget = z.infer<typeof aiExplainTargetSchema>;

export const aiExplainRefSchema = z.object({
  label: z.string(),
  path: z.string(),
  hash: z.string(),
});
export type AiExplainRef = z.infer<typeof aiExplainRefSchema>;

export const aiExplainEventSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("progress"),
    phase: aiGenerateProgressPhaseSchema,
    fileCount: countSchema.optional(),
    provider: z.string().optional(),
    model: z.string().optional(),
  }),
  z.object({
    type: z.literal("result"),
    title: z.string(),
    summary: z.string(),
    highlights: z.array(z.string()),
    risks: z.array(z.string()),
    references: z.array(aiExplainRefSchema),
    provider: z.string(),
    model: z.string(),
    filesIncluded: countSchema,
    totalFiles: countSchema,
    commitCount: countSchema,
    truncated: z.boolean(),
    sensitiveSkipped: countSchema,
    base: hashSchema.optional(),
  }),
]);
export type AiExplainEvent = z.infer<typeof aiExplainEventSchema>;

/** Streams structured explanation for a single commit or a revision range from an isolated tool-free Paseo agent. */
export const aiExplainSub = defineSubscription({
  name: "git.ai.explain",
  input: z.object({
    cwd: cwdSchema,
    requestId: z.string().trim().min(1, invalid("requestId cannot be empty")).max(128, invalid("requestId is too long")),
    workspaceId: z.string().trim().min(1).max(NAME_MAX).optional(),
    target: aiExplainTargetSchema,
    providerId: z.string().trim().max(NAME_MAX).optional(),
    modelId: z.string().trim().max(NAME_MAX).optional(),
    thinkingOptionId: z.string().trim().max(NAME_MAX).optional(),
    language: aiCommitLanguageSchema.optional(),
    uiLocale: z.string().trim().max(32).optional(),
  }),
  event: aiExplainEventSchema,
});

export const aiDraftKindSchema = z.enum(["pr", "changelog"]);
export type AiDraftKind = z.infer<typeof aiDraftKindSchema>;

export const aiDraftNotesEventSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("progress"),
    phase: aiGenerateProgressPhaseSchema,
    fileCount: countSchema.optional(),
    provider: z.string().optional(),
    model: z.string().optional(),
  }),
  z.object({
    type: z.literal("result"),
    kind: aiDraftKindSchema,
    title: z.string(),
    markdown: z.string(),
    provider: z.string(),
    model: z.string(),
    filesIncluded: countSchema,
    totalFiles: countSchema,
    commitCount: countSchema,
    truncated: z.boolean(),
    sensitiveSkipped: countSchema,
    base: hashSchema.optional(),
  }),
]);
export type AiDraftNotesEvent = z.infer<typeof aiDraftNotesEventSchema>;

/** Streams a PR description or Changelog Markdown draft for a revision range from an isolated tool-free Paseo agent. */
export const aiDraftNotesSub = defineSubscription({
  name: "git.ai.draft-notes",
  input: z.object({
    cwd: cwdSchema,
    requestId: z.string().trim().min(1, invalid("requestId cannot be empty")).max(128, invalid("requestId is too long")),
    workspaceId: z.string().trim().min(1).max(NAME_MAX).optional(),
    kind: aiDraftKindSchema,
    from: revisionSchema,
    to: revisionSchema,
    mode: compareModeSchema.default("merge-base"),
    providerId: z.string().trim().max(NAME_MAX).optional(),
    modelId: z.string().trim().max(NAME_MAX).optional(),
    thinkingOptionId: z.string().trim().max(NAME_MAX).optional(),
    language: aiCommitLanguageSchema.optional(),
    uiLocale: z.string().trim().max(32).optional(),
  }),
  event: aiDraftNotesEventSchema,
});
