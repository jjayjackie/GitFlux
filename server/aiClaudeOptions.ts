// Pure Claude provider options for GitFlux's ephemeral commit-message agents on Paseo 0.18.1+.
// Zero external imports so both the server bundle and `scripts/plugin-load.mjs` (verifying against the real
// Paseo 0.18.1 `ClaudeProviderOptionsSchema`, `ClaudeAgentClient`, `SessionAttachments`, and
// `@anthropic-ai/claude-agent-sdk`) test the exact same option builder.

export const CLAUDE_DISALLOWED_TOOLS: readonly string[] = [
  "mcp__*",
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

export const CLAUDE_DENY_RULES: readonly string[] = ["*", ...CLAUDE_DISALLOWED_TOOLS];

export type ClaudeCommitProviderOptions = {
  fast_mode: false;
  ultracode: false;
  allowedTools: string[];
  disallowedTools: string[];
  additionalDirectories: string[];
  settings: {
    permissions: {
      allow: string[];
      ask: string[];
      deny: string[];
    };
  };
  extraArgs: Record<string, string | null>;
};

export const CLAUDE_COMMIT_SESSION_NAME = "GitFlux commit message";

/**
 * Builds strict Paseo 0.18.1 `ClaudeProviderOptionsSchema`-validated options that:
 * - disable all built-in tools (`extraArgs.tools = ""`) and deny all built-in & MCP tools (`allowedTools: []`,
 *   `disallowedTools`, `additionalDirectories: []`, and `permissions: { allow: [], ask: [], deny: ["*", "mcp__*", ...] }`),
 *   blocking tools contributed by Paseo, host provider defaults, or other plugins;
 * - ignore filesystem `.mcp.json` discovery (`extraArgs["strict-mcp-config"] = null`) and disable transcript persistence
 *   (`extraArgs["no-session-persistence"] = null`);
 * - suppress Claude Code native auto-titling and auxiliary background model calls via a static `--name` session title plus
 *   `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1`, `CLAUDE_CODE_DISABLE_TERMINAL_TITLE=1`, `CLAUDE_CODE_DISABLE_AUTO_MEMORY=1`,
 *   `CLAUDE_CODE_DISABLE_BACKGROUND_TASKS=1`, `CLAUDE_CODE_DISABLE_AGENT_PROGRESS_SUMMARIES=1`,
 *   `CLAUDE_CODE_DISABLE_FEEDBACK_SURVEY=1`, `CLAUDE_CODE_DISABLE_CLAUDE_MDS=1`,
 *   `CLAUDE_CODE_DISABLE_MODEL_ACCESS_FALLBACK=1`, and pinning `ANTHROPIC_SMALL_FAST_MODEL` / `ANTHROPIC_DEFAULT_HAIKU_MODEL`
 *   to the selected model ID as defense in depth;
 * - force Paseo 0.18.1's `buildSettingsOptions` (`ultracode: false`, `fast_mode: false`) to fold `extraArgs.settings`
 *   (`disableAllHooks: true`, `disableBundledSkills: true`, `enableAllProjectMcpServers: false`, `autoMemoryEnabled: false`,
 *   `env`, `permissions`) into `Options.settings` on EVERY model (fastMode and non-fastMode) so a nonempty host provider
 *   default `options.settings` (such as `settings.sandbox` or `settings.permissions`) can never replace or drop
 *   `disableAllHooks: true`. (Note: per Claude Agent SDK documentation, organization-managed policy hooks retain higher
 *   precedence than non-managed `disableAllHooks`.)
 */
export function buildClaudeCommitProviderOptions(modelId?: string): ClaudeCommitProviderOptions {
  const trimmedModel = modelId?.trim() ?? "";
  const env: Record<string, string> = {
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    CLAUDE_CODE_DISABLE_TERMINAL_TITLE: "1",
    CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1",
    CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: "1",
    CLAUDE_CODE_DISABLE_AGENT_PROGRESS_SUMMARIES: "1",
    CLAUDE_CODE_DISABLE_FEEDBACK_SURVEY: "1",
    CLAUDE_CODE_DISABLE_CLAUDE_MDS: "1",
    CLAUDE_CODE_DISABLE_MODEL_ACCESS_FALLBACK: "1",
    ...(trimmedModel !== ""
      ? {
          ANTHROPIC_SMALL_FAST_MODEL: trimmedModel,
          ANTHROPIC_DEFAULT_HAIKU_MODEL: trimmedModel,
        }
      : {}),
  };
  const permissions = {
    allow: [] as string[],
    ask: [] as string[],
    deny: [...CLAUDE_DENY_RULES],
  };
  return {
    fast_mode: false,
    ultracode: false,
    allowedTools: [],
    disallowedTools: [...CLAUDE_DISALLOWED_TOOLS],
    additionalDirectories: [],
    settings: {
      permissions: {
        allow: [],
        ask: [],
        deny: [...CLAUDE_DENY_RULES],
      },
    },
    extraArgs: {
      tools: "",
      "strict-mcp-config": null,
      "no-session-persistence": null,
      name: CLAUDE_COMMIT_SESSION_NAME,
      settings: JSON.stringify({
        disableAllHooks: true,
        disableBundledSkills: true,
        enableAllProjectMcpServers: false,
        autoMemoryEnabled: false,
        // Override any user-level `~/.claude/settings.json` fallbackModel chain so an overloaded primary model fails
        // instead of silently dispatching commit diffs to a different model.
        fallbackModel: [],
        env,
        permissions,
      }),
    },
  };
}
