// Pure multi-provider option & launch builders for GitFlux's ephemeral commit-message agents on Paseo 0.18.1+.
// Zero external npm imports so both the server bundle and `scripts/plugin-load.mjs` (validating against real Paseo
// provider option schemas and `ProviderRegistry.applyToolPolicy`) exercise the exact same logic.

import { buildClaudeCommitProviderOptions } from "./aiClaudeOptions.ts";

export type AiAdapterFamily =
  | "claude"
  | "codex"
  | "opencode"
  | "copilot"
  | "acp"
  | "omp"
  | "pi"
  | "muse"
  | "plugin-acp"
  | "generic";

export interface ProviderConfigSpecLike {
  label?: string;
  enabled?: boolean;
  extends?: string;
  options?: unknown;
  params?: unknown;
}

export interface ProviderConfigMapLike {
  providerOverrides: Record<string, ProviderConfigSpecLike>;
  providers: Record<string, ProviderConfigSpecLike>;
}

export interface ProviderModeLike {
  id: string;
}

export interface ProviderCommitLaunch {
  modeId?: string;
  toolPolicy?: { preapproved: never[] };
  options?: Record<string, unknown>;
  /**
   * True for adapters whose underlying protocol (e.g. generic/plugin ACP) does not reliably forward
   * `config.systemPrompt`, so GitFlux embeds `<system_instructions>` directly at the top of the user prompt once.
   */
  inlineSystemPrompt: boolean;
  /**
   * True only for adapters that enforce `outputSchema` natively without requiring a tool call (`claude`, `codex`).
   * OpenCode v2 converts `outputSchema` into a required `paseo_structured_output` tool call, which conflicts with
   * `permission: "deny"` and tool-free raw JSON synthesis; all other providers rely on `parseAiCommitOutput`.
   */
  useOutputSchema: boolean;
}

export type CodexCommitProviderOptions = {
  plan_mode: true;
  approval_policy: "never";
  sandbox_mode: "read-only";
  web_search: "disabled";
  features: {
    multi_agent_v2: false;
  };
};

export type OpenCodeCommitProviderOptions = {
  auto_accept: false;
  permission: "deny";
};

export type AcpCommitProviderOptions = {
  auto_accept: false;
  clientCapabilities: {
    fs: {
      readTextFile: false;
      writeTextFile: false;
    };
    terminal: false;
  };
};

export type OmpCommitProviderOptions = {
  fast_mode: false;
  smolModel?: string;
  slowModel?: string;
  planModel?: string;
};

export type MuseCommitProviderOptions = {
  sandbox: {
    enabled: true;
  };
  trustWorkspace: false;
};

/** Built-in Paseo manifest adapters that cannot be shadowed by `extends`. */
const BUILTIN_ADAPTER_BY_ID: Readonly<Record<string, AiAdapterFamily>> = {
  claude: "claude",
  codex: "codex",
  opencode: "opencode",
  copilot: "copilot",
  omp: "omp",
  pi: "pi",
};

/** Plugin-registered and configured ACP adapters that CAN be shadowed by a configured provider with `extends`. */
const SHADOWABLE_ADAPTER_BY_ID: Readonly<Record<string, AiAdapterFamily>> = {
  cursor: "acp",
  kimi: "acp",
  kiro: "acp",
  traecli: "acp",
  muse: "muse",
  antigravity: "plugin-acp",
  fx: "plugin-acp",
  goose: "plugin-acp",
  hermes: "plugin-acp",
  hoplite: "plugin-acp",
};

const COPILOT_PLAN_MODE = "https://agentclientprotocol.com/protocol/session-modes#plan";
const COPILOT_AGENT_MODE = "https://agentclientprotocol.com/protocol/session-modes#agent";

const UNATTENDED_MODE_IDS = new Set([
  "bypassPermissions",
  "full-access",
  "allow-all",
  "allowAll",
  "full",
]);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Resolves the underlying Paseo adapter family for built-in, plugin, and derived custom (`extends`) providers.
 * Mirrors Paseo's `ProviderRegistry`: built-in IDs take precedence over `extends`, whereas shadowable plugin IDs
 * (such as `muse` or `antigravity`) honor a configured `extends` first before falling back to the plugin adapter.
 */
export function resolveAdapterFamily(providerId: string, configMap?: ProviderConfigMapLike): AiAdapterFamily {
  const visited = new Set<string>();
  let current = providerId.trim();
  for (let depth = 0; depth <= 5 && current; depth++) {
    const lower = current.toLowerCase();
    const builtin = BUILTIN_ADAPTER_BY_ID[lower];
    if (builtin) return builtin;
    if (visited.has(current)) break;
    visited.add(current);
    const rawSpec: unknown = configMap?.providerOverrides[current] ?? configMap?.providers[current];
    const extended = isPlainRecord(rawSpec) ? rawSpec.extends : undefined;
    if (typeof extended === "string" && extended.trim() !== "") {
      const next = extended.trim();
      if (next.toLowerCase() === "acp") return "acp";
      current = next;
      continue;
    }
    const plugin = SHADOWABLE_ADAPTER_BY_ID[lower];
    if (plugin) return plugin;
    break;
  }
  const lower = current.toLowerCase();
  if (lower.startsWith("antigravity")) return "plugin-acp";
  if (lower.startsWith("muse")) return "muse";
  return "generic";
}

/** Validated against Paseo's `.strict()` `CodexProviderOptionsSchema`. */
export function buildCodexCommitProviderOptions(): CodexCommitProviderOptions {
  return {
    plan_mode: true,
    approval_policy: "never",
    sandbox_mode: "read-only",
    web_search: "disabled",
    features: {
      multi_agent_v2: false,
    },
  };
}

/** Validated against Paseo's `.strict()` `OpenCodeProviderOptionsSchema`. Denies all built-in and MCP tools. */
export function buildOpenCodeCommitProviderOptions(): OpenCodeCommitProviderOptions {
  return {
    auto_accept: false,
    permission: "deny",
  };
}

/**
 * Validated against Paseo's `ACPProviderOptionsSchema`. Leaves `supportsMcpServers` unset so co-installed plugins
 * attaching MCP servers do not fail Paseo's `requireExternalMcpSupport` guard.
 */
export function buildAcpCommitProviderOptions(): AcpCommitProviderOptions {
  return {
    auto_accept: false,
    clientCapabilities: {
      fs: {
        readTextFile: false,
        writeTextFile: false,
      },
      terminal: false,
    },
  };
}

/** Validated against Paseo's `.strict()` `OmpProviderOptionsSchema`. Pins auxiliary roles to the selected model. */
export function buildOmpCommitProviderOptions(modelId?: string): OmpCommitProviderOptions {
  const trimmedModel = modelId?.trim() ?? "";
  return {
    fast_mode: false,
    ...(trimmedModel !== ""
      ? {
          smolModel: trimmedModel,
          slowModel: trimmedModel,
          planModel: trimmedModel,
        }
      : {}),
  };
}

/** Validated against Muse Code's `.strict()` `optionsSchema` while preserving host `sandbox.network` when set. */
export function buildMuseCommitProviderOptions(): MuseCommitProviderOptions {
  return {
    sandbox: {
      enabled: true,
    },
    trustWorkspace: false,
  };
}

function findModeId(modes: readonly ProviderModeLike[], candidates: readonly string[]): string | undefined {
  for (const id of candidates) {
    if (modes.some((mode) => mode.id === id)) return id;
  }
  return undefined;
}

function findPlanOrSafeModeId(modes: readonly ProviderModeLike[], preferred: readonly string[]): string | undefined {
  const exact = findModeId(modes, preferred);
  if (exact) return exact;
  const suffixPlan = modes.find((mode) => mode.id.endsWith("#plan"));
  if (suffixPlan) return suffixPlan.id;
  const suffixAgent = modes.find((mode) => mode.id.endsWith("#agent"));
  if (suffixAgent) return suffixAgent.id;
  return modes.find((mode) => !UNATTENDED_MODE_IDS.has(mode.id))?.id;
}

/**
 * Constructs per-adapter launch settings matching Paseo 0.18.1+ provider contracts:
 * - Only `claude`, `codex`, and `opencode` set `toolPolicy: { preapproved: [] }` (`supportsExactMcpPreapproval: true`).
 * - All other providers omit `toolPolicy` so Paseo never throws `ToolPolicyUnsupportedError`.
 * - Every adapter's `options` strictly conforms to its Paseo schema (or stays `undefined` for schema-less/strict-minimal providers).
 */
export function buildProviderCommitLaunch(input: {
  adapter: AiAdapterFamily;
  modelId: string;
  modes: readonly ProviderModeLike[];
}): ProviderCommitLaunch {
  const { adapter, modelId, modes } = input;
  switch (adapter) {
    case "claude":
      return {
        modeId: findModeId(modes, ["plan", "default"]),
        toolPolicy: { preapproved: [] },
        options: buildClaudeCommitProviderOptions(modelId),
        inlineSystemPrompt: false,
        useOutputSchema: true,
      };
    case "codex":
      return {
        modeId: findModeId(modes, ["auto", "auto-review"]),
        toolPolicy: { preapproved: [] },
        options: buildCodexCommitProviderOptions(),
        inlineSystemPrompt: false,
        useOutputSchema: true,
      };
    case "opencode":
      return {
        modeId: findModeId(modes, ["plan"]),
        toolPolicy: { preapproved: [] },
        options: buildOpenCodeCommitProviderOptions(),
        inlineSystemPrompt: false,
        useOutputSchema: false,
      };
    case "copilot":
      return {
        modeId: findPlanOrSafeModeId(modes, [COPILOT_PLAN_MODE, COPILOT_AGENT_MODE]),
        options: buildAcpCommitProviderOptions(),
        inlineSystemPrompt: true,
        useOutputSchema: false,
      };
    case "acp":
      return {
        modeId: findPlanOrSafeModeId(modes, ["plan", "default", "agent"]),
        options: buildAcpCommitProviderOptions(),
        inlineSystemPrompt: true,
        useOutputSchema: false,
      };
    case "omp":
      return {
        modeId: findModeId(modes, ["ask", "write"]),
        options: buildOmpCommitProviderOptions(modelId),
        inlineSystemPrompt: false,
        useOutputSchema: false,
      };
    case "pi":
      return {
        inlineSystemPrompt: false,
        useOutputSchema: false,
      };
    case "muse":
      return {
        modeId: findModeId(modes, ["denyUnmatched", "onRequest", "promptUnmatched"]),
        options: buildMuseCommitProviderOptions(),
        inlineSystemPrompt: false,
        useOutputSchema: false,
      };
    case "plugin-acp":
      return {
        modeId: findPlanOrSafeModeId(modes, ["plan", "default"]),
        inlineSystemPrompt: true,
        useOutputSchema: false,
      };
    case "generic":
      return {
        modeId: findPlanOrSafeModeId(modes, ["plan", "denyUnmatched", "ask", "default", "onRequest"]),
        inlineSystemPrompt: true,
        useOutputSchema: false,
      };
  }
}
