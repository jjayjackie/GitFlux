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

export interface ClaudeCommitProviderOptions {
  allowedTools: string[];
  disallowedTools: string[];
  extraArgs: Record<string, string | null>;
}

/**
 * Builds strict Paseo 0.18.1 `ClaudeProviderOptionsSchema`-validated options that:
 * - disable all built-in tools (`extraArgs.tools = ""`) and deny all built-in & MCP tools (`allowedTools: []`,
 *   `disallowedTools`, and `permissions.deny: ["*", "mcp__*", ...]`), blocking tools contributed by Paseo or other plugins;
 * - ignore filesystem `.mcp.json` discovery (`extraArgs["strict-mcp-config"] = null`);
 * - suppress user, project, local, and plugin hooks including `UserPromptSubmit` (`disableAllHooks: true`) via inline JSON
 *   `extraArgs.settings` while omitting top-level `settings` so `@anthropic-ai/claude-agent-sdk` passes `extraArgs.settings`
 *   verbatim when `fastMode`/`ultracode` are inactive AND Paseo's `buildSettingsOptions` folds it cleanly into `Options.settings`
 *   when `fastMode`/`ultracode` are active.
 */
export function buildClaudeCommitProviderOptions(): ClaudeCommitProviderOptions {
  return {
    allowedTools: [],
    disallowedTools: [...CLAUDE_DISALLOWED_TOOLS],
    extraArgs: {
      tools: "",
      "strict-mcp-config": null,
      settings: JSON.stringify({
        disableAllHooks: true,
        disableBundledSkills: true,
        enableAllProjectMcpServers: false,
        permissions: {
          deny: [...CLAUDE_DENY_RULES],
        },
      }),
    },
  };
}
