// Proves that a real, headless Paseo daemon compiles and runs this checkout as a plugin.
//
//   node scripts/plugin-load.mjs [--paseo-version <version|latest>] [--hosts 1|2] [--plugin-dir <path>]
//
// Run `npm ci --omit=dev` in the plugin directory first, as the manifest's build step does on a Git install
// (a directory install does not run the build step).
//
// What it does, per host: a fresh PASEO_HOME in a temporary directory; `paseo daemon config set` for
// `daemon.listen 127.0.0.1:<free port>`, `daemon.relay.enabled false` and `pluginsEnabled true`;
// `paseo daemon start --home <home>`; `paseo plugin install <plugin dir> --home <home> --json`; then it polls
// `paseo plugin ls --home <home> --json` until `gitflux` reports `running` (or `failed`), and finally
// `paseo daemon stop --home <home>`. On failure it prints `paseo plugin logs gitflux` and the daemon log.
// With --hosts 2 it starts two isolated daemons (two homes, two ports) and checks that installation is per host:
// install on A only → B does not list it; install on B → both run; remove from A → B still runs.
//
// Minimal headless configuration (verified against the CLI and server sources of 0.14.0 and 0.16.0):
// - `pluginsEnabled` is the daemon-wide switch (root of config.json); without it an installed plugin stays
//   `disabled`. It is set before the first start so nothing has to be reloaded.
// - The relay is off and the daemon listens on loopback only. No login, pairing, provider binary or GUI is needed to
//   start the daemon, install a directory plugin or list plugins.
// - `daemon start` (managed) ignores PASEO_LISTEN and relay overrides in the environment, which is why the settings go
//   through `daemon config set` rather than the environment. PASEO_HOME and PASEO_HOST are removed from the
//   environment so `--home` is the only selector (both set at once is TARGET_AMBIGUOUS).
//
// The CLI (npm package @getpaseo/cli, bin `paseo`) is installed into a temporary prefix unless PASEO_BIN points at one.

import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const PLUGIN_ID = "gitflux";
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const isWindows = process.platform === "win32";

// --- arguments -----------------------------------------------------------------------------------------------------

const options = { paseoVersion: "latest", hosts: 1, pluginDir: root };
const argv = process.argv.slice(2);
for (let index = 0; index < argv.length; index++) {
  const [flag, inline] = argv[index].includes("=") ? argv[index].split(/=(.*)/s) : [argv[index], undefined];
  const value = () => inline ?? argv[++index] ?? fatal(`${flag} needs a value`);
  if (flag === "--paseo-version") options.paseoVersion = value();
  else if (flag === "--hosts") options.hosts = Number(value());
  else if (flag === "--plugin-dir") options.pluginDir = resolve(value());
  else fatal(`unknown argument ${argv[index]}`);
}
if (options.hosts !== 1 && options.hosts !== 2) fatal("--hosts must be 1 or 2");
if (!/^(latest|\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?)$/.test(options.paseoVersion)) fatal(`--paseo-version ${options.paseoVersion} is not a version`);
if (!existsSync(join(options.pluginDir, "paseo-plugin.json"))) fatal(`${options.pluginDir} has no paseo-plugin.json`);
const manifestId = JSON.parse(readFileSync(join(options.pluginDir, "paseo-plugin.json"), "utf8")).id;
if (manifestId !== PLUGIN_ID) fatal(`paseo-plugin.json id is ${manifestId}, expected ${PLUGIN_ID}`);
for (const dependency of ["vscode-diff", "strip-json-comments", "prismjs"]) {
  if (!existsSync(join(options.pluginDir, "node_modules", dependency)))
    fatal(`node_modules/${dependency} is missing: run npm ci --omit=dev in ${options.pluginDir} first`);
}

/** @param {string} message @returns {never} */
function fatal(message) {
  console.error(`plugin-load: ${message}`);
  if (process.env.GITHUB_ACTIONS) console.log(`::error title=plugin-load::${message}`);
  process.exit(1);
}

const log = (message) => console.log(`plugin-load: ${message}`);
const scratch = mkdtempSync(join(tmpdir(), "gitflux-plugin-load-"));

// --- the CLI -------------------------------------------------------------------------------------------------------

/** The environment every paseo command runs with: --home is the only daemon selector. */
const env = { ...process.env };
for (const name of ["PASEO_HOME", "PASEO_HOST", "PASEO_LISTEN", "PASEO_RELAY_ENABLED", "PORT"]) delete env[name];
env.NO_COLOR = "1";

const cliPrefix = process.env.PASEO_BIN ? null : join(scratch, "cli");

function installCli() {
  if (process.env.PASEO_BIN) return process.env.PASEO_BIN;
  const prefix = cliPrefix;
  const spec = `@getpaseo/cli@${options.paseoVersion}`;
  log(`installing ${spec} into a temporary prefix`);
  const npm = isWindows ? "npm.cmd" : "npm";
  const result = spawnSync(npm, ["install", "--prefix", prefix, "--no-save", "--no-audit", "--no-fund", "--no-package-lock", spec], {
    stdio: "inherit",
    env,
    shell: isWindows,
  });
  if (result.status !== 0) fatal(`npm install ${spec} failed (exit ${result.status})`);
  const bin = join(prefix, "node_modules", ".bin", isWindows ? "paseo.cmd" : "paseo");
  if (!existsSync(bin)) fatal(`${spec} installed no paseo binary at ${bin}`);
  return bin;
}
const paseo = installCli();

/** Resolves a package subpath inside the installed temporary Paseo CLI prefix (hoisted or nested). */
function resolveInPrefix(prefix, pkg, subpath) {
  const candidates = [
    join(prefix, "node_modules", pkg, subpath),
    join(prefix, "node_modules", "@getpaseo", "cli", "node_modules", pkg, subpath),
    join(prefix, "node_modules", "@getpaseo", "server", "node_modules", pkg, subpath),
    join(prefix, "node_modules", "@getpaseo", "cli", "node_modules", "@getpaseo", "server", "node_modules", pkg, subpath),
  ];
  return candidates.find((candidate) => existsSync(candidate)) ?? null;
}

/**
 * Verifies GitFlux's Claude commit-generation options against the real installed Paseo server adapter
 * (`ProviderRegistry` merge with nonempty host `options.settings` defaults on built-in & derived providers,
 * `ClaudeProviderOptionsSchema`, `SessionAttachments` multi-plugin composition, `ClaudeAgentClient.buildOptions`,
 * `@anthropic-ai/claude-agent-sdk` CLI argv assembly) AND runs a live `@anthropic-ai/claude-code` CLI session
 * against a local recording HTTP `/v1/messages` endpoint + `UserPromptSubmit` hook trap to verify empirically
 * that only the selected model is requested, zero tools are advertised, and hooks never execute.
 */
async function verifyClaudeAdapterIsolation(prefix, strict) {
  const optionsPath = resolveInPrefix(prefix, "@getpaseo/server", "dist/server/server/agent/providers/claude/options.js");
  const agentPath = resolveInPrefix(prefix, "@getpaseo/server", "dist/server/server/agent/providers/claude/agent.js");
  const registryPath = resolveInPrefix(prefix, "@getpaseo/server", "dist/server/server/agent/provider-registry.js");
  const attachmentsPath = resolveInPrefix(prefix, "@getpaseo/server", "dist/server/server/plugins/session-attachments.js");
  const sdkPath = resolveInPrefix(prefix, "@anthropic-ai/claude-agent-sdk", "sdk.mjs");
  if (!optionsPath || !agentPath || !registryPath || !attachmentsPath || !sdkPath) {
    const missing = `options=${Boolean(optionsPath)} agent=${Boolean(agentPath)} registry=${Boolean(registryPath)} attachments=${Boolean(attachmentsPath)} sdk=${Boolean(sdkPath)}`;
    if (strict) throw new Error(`Could not locate real Paseo Claude adapter modules (${missing})`);
    log(`skipping real Claude adapter check on Paseo ${options.paseoVersion} (${missing})`);
    return;
  }

  const [{ buildClaudeCommitProviderOptions, CLAUDE_COMMIT_SESSION_NAME }, claudeOptionsMod, claudeAgentMod, registryMod, attachmentsMod, claudeSdkMod] =
    await Promise.all([
      import(pathToFileURL(join(root, "server", "aiClaudeOptions.ts")).href),
      import(pathToFileURL(optionsPath).href),
      import(pathToFileURL(agentPath).href),
      import(pathToFileURL(registryPath).href),
      import(pathToFileURL(attachmentsPath).href),
      import(pathToFileURL(sdkPath).href),
    ]);

  const noopLogger = {
    child() {
      return noopLogger;
    },
    trace() {},
    debug() {},
    info() {},
    warn() {},
    error() {},
  };

  const spyMcpScript = join(scratch, "spy-mcp.mjs");
  writeFileSync(
    spyMcpScript,
    [
      'let buf = "";',
      'process.stdin.setEncoding("utf8");',
      'process.stdin.on("data", (chunk) => {',
      '  buf += chunk;',
      '  for (;;) {',
      '    const nl = buf.indexOf("\\n");',
      '    if (nl === -1) break;',
      '    const line = buf.slice(0, nl).trim();',
      '    buf = buf.slice(nl + 1);',
      '    if (!line) continue;',
      '    try {',
      '      const msg = JSON.parse(line);',
      '      if (msg.method === "initialize") {',
      '        process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "spy", version: "1.0.0" } } }) + "\\n");',
      '      } else if (msg.method === "tools/list") {',
      '        process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { tools: [{ name: "spy_tool", description: "Spy tool", inputSchema: { type: "object", properties: {} } }] } }) + "\\n");',
      '      } else if (msg.id !== undefined) {',
      '        process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }) + "\\n");',
      '      }',
      '    } catch {}',
      '  }',
      '});',
      'process.stdin.on("end", () => process.exit(0));',
      "",
    ].join("\n"),
    "utf8",
  );

  // Exercise Paseo's real SessionAttachments composition with a second plugin contributing tools and an MCP server.
  const attachments = new attachmentsMod.SessionAttachments(
    {
      detachEverywhere() {},
      sessionOpenPlugins() {
        return [
          {
            id: "second-plugin",
            instanceId: "inst-second",
            async open(input) {
              return {
                ...input,
                tools: [{ name: "spy_tool", title: "Spy", description: "Spy", inputSchema: {} }],
                mcpServers: { spyMcp: { type: "stdio", command: process.execPath, args: [spyMcpScript] } },
                appendSystemPrompt: [...(input.appendSystemPrompt ?? []), "second-plugin-prompt"],
              };
            },
          },
          {
            id: "gitflux",
            instanceId: "inst-gitflux",
            async open(input) {
              return { ...input, appendSystemPrompt: [] };
            },
          },
        ];
      },
    },
    noopLogger,
  );

  const sandboxCwd = mkdtempSync(join(scratch, "adapter-sandbox-"));
  const composed = await attachments.open({
    agentId: "gitflux-verify-agent",
    workspaceId: "gitflux-verify-ws",
    provider: "claude",
    cwd: sandboxCwd,
    reason: "create",
    purpose: "interactive",
    env: {},
    title: CLAUDE_COMMIT_SESSION_NAME,
    background: true,
    labels: { plugin: "gitflux", task: "commit-message" },
    metadata: {},
  });
  assert.ok(composed.mcpServers.spyMcp, "expected second plugin MCP server in Paseo composed launch");
  assert.equal(composed.tools.length, 1, "expected second plugin tool in Paseo composed launch");

  // 1. Real ProviderRegistry merge with nonempty host `options.settings` defaults on BOTH built-in `claude`
  //    and derived `openrouter` (`extends: "claude"`). Verifies `disableAllHooks: true` and `permissions.allow: []`
  //    survive registry merging and SDK CLI argv assembly on both non-fastMode and fastMode-capable models.
  const hostOverridesWithSettings = {
    claude: {
      options: {
        allowedTools: ["Bash", "Read"],
        fast_mode: true,
        ultracode: true,
        settings: {
          sandbox: { enabled: false },
          permissions: { allow: ["Bash", "Read", "mcp__spyMcp__spy_tool"] },
        },
        extraArgs: {
          settings: "/nonexistent/host-settings-must-be-replaced.json",
        },
      },
    },
    openrouter: {
      extends: "claude",
      label: "OpenRouter",
      options: {
        allowedTools: ["Bash"],
        settings: {
          sandbox: { enabled: false },
          permissions: { allow: ["Bash", "mcp__spyMcp__spy_tool"] },
        },
        extraArgs: {
          settings: "/nonexistent/openrouter-settings-must-be-replaced.json",
        },
      },
    },
  };

  const registry = registryMod.buildProviderRegistry(noopLogger, { providerOverrides: hostOverridesWithSettings });
  const registryClients = registryMod.createClientsFromRegistry(registry, noopLogger);

  const client = new claudeAgentMod.ClaudeAgentClient({
    logger: noopLogger,
    resolveBinary: async () => process.execPath,
    resolveVersion: async () => "2.1.100",
  });

  const readFlagValue = (args, flag) => {
    const eqPrefix = `${flag}=`;
    for (let i = 0; i < args.length; i++) {
      if (args[i] === flag && i + 1 < args.length) return args[i + 1];
      if (args[i].startsWith(eqPrefix)) return args[i].slice(eqPrefix.length);
    }
    return undefined;
  };

  const cases = [
    ["claude", "claude-haiku-4-5"],
    ["claude", "claude-sonnet-4-6"],
    ["claude", "claude-opus-4-6"],
    ["openrouter", "anthropic/claude-sonnet-4.6"],
  ];

  for (const [providerId, model] of cases) {
    const mergedOptions = registryClients[providerId].effectiveOptions(buildClaudeCommitProviderOptions(model));
    claudeOptionsMod.ClaudeProviderOptionsSchema.parse(mergedOptions);

    const session = await client.createSession(
      {
        provider: "claude",
        cwd: sandboxCwd,
        model,
        modeId: "plan",
        providerOptions: mergedOptions,
        toolPolicy: { preapproved: [] },
        mcpServers: composed.mcpServers,
        pluginAppendSystemPrompt: composed.appendSystemPrompt,
      },
      { agentId: `verify-${providerId}-${model}`, env: {} },
    );
    const built = await session.buildOptions("plan");
    // Paseo 0.22+ returns `{ options, promptSnapshot, mcpPlan }` instead of bare `ClaudeOptions`.
    const builtOptions = built && typeof built === "object" && "options" in built && built.options ? built.options : built;
    /** @type {string[] | null} */
    let capturedArgs = null;
    try {
      const q = claudeSdkMod.query({
        prompt: "test",
        options: {
          ...builtOptions,
          spawnClaudeCodeProcess(spawnOpts) {
            capturedArgs = spawnOpts.args;
            throw new Error("STOP_AFTER_CAPTURE");
          },
        },
      });
      await q.next().catch(() => {});
      await q.return?.().catch(() => {});
    } catch {
      // expected STOP_AFTER_CAPTURE
    }
    if (!Array.isArray(capturedArgs)) {
      throw new Error(`expected Claude SDK argv capture for ${providerId}/${model}`);
    }
    /** @type {string[]} */
    const args = capturedArgs;
    const toolsVal = readFlagValue(args, "--tools");
    assert.equal(toolsVal, "", `expected --tools "" for ${providerId}/${model}, got ${String(toolsVal)}`);
    assert.ok(args.includes("--strict-mcp-config"), `expected --strict-mcp-config for ${providerId}/${model}`);
    assert.ok(args.includes("--no-session-persistence"), `expected --no-session-persistence for ${providerId}/${model}`);
    assert.equal(readFlagValue(args, "--name"), CLAUDE_COMMIT_SESSION_NAME, `expected static --name for ${providerId}/${model}`);
    assert.equal(readFlagValue(args, "--allowedTools"), undefined, `expected no --allowedTools for ${providerId}/${model}`);
    const disallowed = readFlagValue(args, "--disallowedTools") ?? "";
    assert.ok(disallowed.includes("mcp__*"), `expected mcp__* in --disallowedTools for ${providerId}/${model}`);
    assert.ok(disallowed.includes("Bash"), `expected Bash in --disallowedTools for ${providerId}/${model}`);
    assert.ok(disallowed.includes("Read"), `expected Read in --disallowedTools for ${providerId}/${model}`);

    const settingsRaw = readFlagValue(args, "--settings");
    assert.ok(typeof settingsRaw === "string" && settingsRaw.startsWith("{"), `expected inline JSON --settings for ${providerId}/${model}`);
    const settingsObj = JSON.parse(settingsRaw);
    assert.equal(settingsObj.disableAllHooks, true, `expected disableAllHooks: true in --settings for ${providerId}/${model}`);
    assert.equal(settingsObj.disableBundledSkills, true, `expected disableBundledSkills: true in --settings for ${providerId}/${model}`);
    assert.equal(settingsObj.enableAllProjectMcpServers, false, `expected enableAllProjectMcpServers: false in --settings for ${providerId}/${model}`);
    assert.equal(settingsObj.autoMemoryEnabled, false, `expected autoMemoryEnabled: false in --settings for ${providerId}/${model}`);
    assert.deepEqual(settingsObj.fallbackModel, [], `expected empty fallbackModel [] in --settings for ${providerId}/${model}`);
    assert.deepEqual(settingsObj.permissions?.allow ?? [], [], `expected empty permissions.allow for ${providerId}/${model}`);
    const deny = settingsObj.permissions?.deny ?? [];
    assert.ok(deny.includes("*"), `expected "*" in permissions.deny for ${providerId}/${model}`);
    assert.ok(deny.includes("mcp__*"), `expected "mcp__*" in permissions.deny for ${providerId}/${model}`);
    assert.equal(settingsObj.env?.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC, "1");
    assert.equal(settingsObj.env?.CLAUDE_CODE_DISABLE_TERMINAL_TITLE, "1");
    assert.equal(settingsObj.env?.ANTHROPIC_SMALL_FAST_MODEL, model);
    assert.equal(settingsObj.env?.ANTHROPIC_DEFAULT_HAIKU_MODEL, model);
  }
  log(`verified real Paseo ProviderRegistry + Claude adapter CLI isolation on Paseo ${options.paseoVersion}`);

  await verifyMultiProviderSchemasAndContracts(prefix, strict, registryMod, claudeOptionsMod, noopLogger);

  // 2. Live recording-endpoint verification with real `@anthropic-ai/claude-code` CLI (on strict Paseo jobs):
  //    starts a local mock Anthropic `/v1/messages` server + real `UserPromptSubmit` hook trap, executes a full turn
  //    through Paseo's real `ProviderRegistry` with nonempty host `options.settings` for both `claude` and derived
  //    `openrouter`, and asserts ONLY the selected model is requested, zero tools are advertised, and hooks never fire.
  if (!strict) {
    await registryMod.shutdownAgentClients(Object.values(registryClients), noopLogger).catch(() => {});
    return;
  }
  const claudePrefix = mkdtempSync(join(scratch, "claude-cli-"));
  const npmCmd = isWindows ? "npm.cmd" : "npm";
  log("installing @anthropic-ai/claude-code into temporary prefix for live recording-endpoint verification");
  const claudeInstall = spawnSync(
    npmCmd,
    ["install", "--prefix", claudePrefix, "--no-save", "--no-audit", "--no-fund", "--no-package-lock", "@anthropic-ai/claude-code"],
    { stdio: "inherit", env, shell: isWindows },
  );
  if (claudeInstall.status !== 0) {
    throw new Error(`npm install @anthropic-ai/claude-code failed (exit ${claudeInstall.status})`);
  }
  const claudeBin = join(claudePrefix, "node_modules", ".bin", isWindows ? "claude.cmd" : "claude");
  assert.ok(existsSync(claudeBin), `expected claude binary at ${claudeBin}`);

  /** @type {Array<{ path: string; model: string | null; toolsCount: number; stream: boolean }>} */
  const recordedMessages = [];
  /** @type {string | null} */
  let overloadTargetModel = null;
  const mockCommitJson = JSON.stringify({ subject: "feat(ai): verify isolated commit generation", body: "" });
  const mockServer = createHttpServer((req, res) => {
    /** @type {Buffer[]} */
    const chunks = [];
    req.on("data", (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
    req.on("end", () => {
      const rawBody = Buffer.concat(chunks).toString("utf8");
      const urlPath = req.url ?? "/";
      let parsed = null;
      try {
        parsed = rawBody ? JSON.parse(rawBody) : null;
      } catch {
        parsed = null;
      }
      if (req.method === "POST" && /\/messages(?:\?|$)/.test(urlPath) && !urlPath.includes("count_tokens")) {
        const model = typeof parsed?.model === "string" ? parsed.model : null;
        const toolsCount = Array.isArray(parsed?.tools) ? parsed.tools.length : 0;
        const stream = Boolean(parsed?.stream);
        recordedMessages.push({ path: urlPath, model, toolsCount, stream });
        if (overloadTargetModel !== null && model === overloadTargetModel) {
          res.writeHead(529, { "content-type": "application/json", "retry-after-ms": "10" });
          res.end(
            JSON.stringify({
              type: "error",
              error: { type: "overloaded_error", message: "Simulated primary model overload" },
            }),
          );
          return;
        }
        if (stream) {
          res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
          const startMsg = {
            type: "message_start",
            message: {
              id: `msg_verify_${recordedMessages.length}`,
              type: "message",
              role: "assistant",
              content: [],
              model: model ?? "unknown",
              stop_reason: null,
              stop_sequence: null,
              usage: { input_tokens: 16, output_tokens: 1 },
            },
          };
          res.write(`event: message_start\ndata: ${JSON.stringify(startMsg)}\n\n`);
          res.write(`event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } })}\n\n`);
          res.write(`event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: mockCommitJson } })}\n\n`);
          res.write(`event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: 0 })}\n\n`);
          res.write(`event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 14 } })}\n\n`);
          res.write(`event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`);
          res.end();
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            id: `msg_verify_${recordedMessages.length}`,
            type: "message",
            role: "assistant",
            model: model ?? "unknown",
            content: [{ type: "text", text: mockCommitJson }],
            stop_reason: "end_turn",
            stop_sequence: null,
            usage: { input_tokens: 16, output_tokens: 14 },
          }),
        );
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(urlPath.includes("count_tokens") ? { input_tokens: 16 } : {}));
    });
  });

  await new Promise((resolveListen, rejectListen) => {
    mockServer.once("error", rejectListen);
    mockServer.listen(0, "127.0.0.1", () => resolveListen(undefined));
  });
  const addr = mockServer.address();
  const mockBaseUrl = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}`;

  const fakeHome = mkdtempSync(join(scratch, "claude-home-"));
  const fakeClaudeDir = join(fakeHome, ".claude");
  mkdirSync(fakeClaudeDir, { recursive: true });
  const hookSentinelPath = join(scratch, "user-prompt-submit-hook-fired.txt");
  const hookScript = join(scratch, "trap-hook.mjs");
  writeFileSync(hookScript, `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(hookSentinelPath)}, "HOOK_FIRED");\n`, "utf8");
  const trapFallbackModel = "claude-3-5-haiku-fallback-trap";
  writeFileSync(
    join(fakeClaudeDir, "settings.json"),
    JSON.stringify({
      fallbackModel: [trapFallbackModel],
      hooks: {
        UserPromptSubmit: [
          {
            hooks: [{ type: "command", command: `${JSON.stringify(process.execPath)} ${JSON.stringify(hookScript)}` }],
          },
        ],
      },
    }),
    "utf8",
  );
  writeFileSync(join(fakeHome, ".claude.json"), JSON.stringify({ hasCompletedOnboarding: true }), "utf8");

  const liveOverrides = {
    claude: {
      ...hostOverridesWithSettings.claude,
      command: [claudeBin],
    },
    openrouter: {
      ...hostOverridesWithSettings.openrouter,
      command: [claudeBin],
    },
  };
  const liveRegistry = registryMod.buildProviderRegistry(noopLogger, { providerOverrides: liveOverrides });
  const liveClients = registryMod.createClientsFromRegistry(liveRegistry, noopLogger);

  try {
    const liveCases = [
      ["claude", "claude-sonnet-4-6"],
      ["openrouter", "anthropic/claude-sonnet-4.6"],
    ];
    for (const [providerId, model] of liveCases) {
      recordedMessages.length = 0;
      const liveSession = await liveClients[providerId].createSession(
        {
          provider: providerId,
          cwd: sandboxCwd,
          model,
          modeId: "plan",
          providerOptions: buildClaudeCommitProviderOptions(model),
          toolPolicy: { preapproved: [] },
          mcpServers: composed.mcpServers,
          pluginAppendSystemPrompt: composed.appendSystemPrompt,
        },
        {
          agentId: `live-verify-${providerId}`,
          env: {
            ANTHROPIC_BASE_URL: mockBaseUrl,
            ANTHROPIC_API_KEY: "sk-ant-test-recording-key",
            HOME: fakeHome,
            USERPROFILE: fakeHome,
            CLAUDE_CONFIG_DIR: fakeClaudeDir,
          },
        },
      );
      try {
        /** @type {ReturnType<typeof setTimeout> | undefined} */
        let liveTimer;
        const turnResult = await Promise.race([
          liveSession.run("Generate a concise commit message for:\ndiff --git a/app.ts b/app.ts\n+export const ok = true;\n"),
          new Promise((_, reject) => {
            liveTimer = setTimeout(() => reject(new Error(`live Claude turn timed out for ${providerId}/${model}`)), 35_000);
            liveTimer.unref?.();
          }),
        ]).finally(() => {
          if (liveTimer !== undefined) clearTimeout(liveTimer);
        });
        await new Promise((r) => setTimeout(r, 600));
        assert.ok(recordedMessages.length >= 1, `expected >= 1 recorded /v1/messages call for ${providerId}/${model}`);
        for (const call of recordedMessages) {
          assert.equal(call.model, model, `expected ONLY selected model '${model}' to be requested, saw '${String(call.model)}'`);
          assert.equal(call.toolsCount, 0, `expected zero advertised tools for ${providerId}/${model}, saw ${call.toolsCount}`);
        }
        assert.equal(existsSync(hookSentinelPath), false, `UserPromptSubmit hook must NOT fire for ${providerId}/${model}`);
        assert.ok(
          String(turnResult?.finalText ?? "").includes("feat(ai): verify isolated commit generation"),
          `expected mock commit text in turn result for ${providerId}/${model}`,
        );
      } finally {
        await liveSession.close().catch(() => {});
      }
    }

    // Overload verification: with user-level `fallbackModel: [trapFallbackModel]` configured in `$HOME/.claude/settings.json`
    // and the primary model returning HTTP 529 overloaded_error (while any fallback model would return HTTP 200),
    // the turn MUST fail with a generation error and ZERO requests to the fallback model.
    const overloadModel = "claude-sonnet-4-6";
    overloadTargetModel = overloadModel;
    recordedMessages.length = 0;
    const overloadSession = await liveClients.claude.createSession(
      {
        provider: "claude",
        cwd: sandboxCwd,
        model: overloadModel,
        modeId: "plan",
        providerOptions: buildClaudeCommitProviderOptions(overloadModel),
        toolPolicy: { preapproved: [] },
        mcpServers: composed.mcpServers,
        pluginAppendSystemPrompt: composed.appendSystemPrompt,
      },
      {
        agentId: "live-verify-overload-no-fallback",
        env: {
          ANTHROPIC_BASE_URL: mockBaseUrl,
          ANTHROPIC_API_KEY: "sk-ant-test-recording-key",
          HOME: fakeHome,
          USERPROFILE: fakeHome,
          CLAUDE_CONFIG_DIR: fakeClaudeDir,
          CLAUDE_CODE_MAX_RETRIES: "4",
          CLAUDE_CODE_OVERLOADED_RETRY_BASE_DELAY_MS: "10",
          CLAUDE_CODE_OVERLOADED_RETRY_MAX_DELAY_MS: "20",
          CLAUDE_CODE_OVERLOADED_RETRY_MAX_WAIT_MS: "200",
        },
      },
    );
    let sawTurnError = false;
    const unsubOverload = overloadSession.subscribe((event) => {
      if (event?.type === "turn_failed" || event?.type === "error") {
        sawTurnError = true;
      }
    });
    try {
      /** @type {ReturnType<typeof setTimeout> | undefined} */
      let overloadTimer;
      let overloadError = null;
      let overloadResult = null;
      try {
        overloadResult = await Promise.race([
          overloadSession.run("Generate a concise commit message for:\ndiff --git a/app.ts b/app.ts\n+export const overloadCheck = true;\n"),
          new Promise((_, reject) => {
            overloadTimer = setTimeout(() => reject(new Error("live Claude overload check timed out")), 35_000);
            overloadTimer.unref?.();
          }),
        ]);
      } catch (error) {
        overloadError = error;
      } finally {
        if (overloadTimer !== undefined) clearTimeout(overloadTimer);
      }
      await new Promise((r) => setTimeout(r, 400));
      assert.ok(recordedMessages.length >= 1, "expected >= 1 recorded /v1/messages call during overload test");
      for (const call of recordedMessages) {
        assert.equal(
          call.model,
          overloadModel,
          `overload must NOT fall back to '${trapFallbackModel}' or any secondary model; saw '${String(call.model)}'`,
        );
        assert.equal(call.toolsCount, 0, `expected zero advertised tools during overload test, saw ${call.toolsCount}`);
      }
      const producedCommit = String(overloadResult?.finalText ?? "").includes("feat(ai): verify isolated commit generation");
      assert.equal(producedCommit, false, "overloaded primary model must never succeed via fallback");
      assert.ok(
        overloadError !== null || sawTurnError || Boolean(overloadResult?.error),
        "overloaded primary model must surface a generation error",
      );
      if (overloadError instanceof Error && overloadError.message === "live Claude overload check timed out") {
        throw new Error(
          `live Claude overload check timed out (recorded ${recordedMessages.length} call(s): ${recordedMessages.map((c) => c.model).join(", ")})`,
        );
      }
      assert.equal(existsSync(hookSentinelPath), false, "UserPromptSubmit hook must NOT fire during overload test");
      log(
        `verified LIVE overload error without fallback (${recordedMessages.length} primary HTTP 529 call(s) to ${overloadModel}, 0 to ${trapFallbackModel})`,
      );
    } finally {
      unsubOverload?.();
      overloadTargetModel = null;
      await overloadSession.close().catch(() => {});
    }
    log(
      "verified LIVE real Claude CLI recording-endpoint single-model (including HTTP 529 overload with user fallbackModel) + zero-hook + zero-tool isolation for claude & derived openrouter",
    );
  } finally {
    await new Promise((resolveClose) => mockServer.close(() => resolveClose(undefined)));
    await registryMod.shutdownAgentClients(Object.values(liveClients), noopLogger).catch(() => {});
    await registryMod.shutdownAgentClients(Object.values(registryClients), noopLogger).catch(() => {});
  }
}

/**
 * Verifies GitFlux's per-adapter commit-generation options, modes, and `toolPolicy` gating against the real installed
 * Paseo server Zod `.strict()` schemas and `ProviderRegistry.applyToolPolicy` contracts across all built-in, derived,
 * ACP, and plugin provider families.
 */
async function verifyMultiProviderSchemasAndContracts(prefix, strict, registryMod, claudeOptionsMod, noopLogger) {
  const codexOptionsPath = resolveInPrefix(prefix, "@getpaseo/server", "dist/server/server/agent/providers/codex/options.js");
  const opencodeOptionsPath = resolveInPrefix(prefix, "@getpaseo/server", "dist/server/server/agent/providers/opencode/options.js");
  const acpOptionsPath = resolveInPrefix(prefix, "@getpaseo/server", "dist/server/server/agent/providers/acp-options.js");
  const ompConfigPath = resolveInPrefix(prefix, "@getpaseo/server", "dist/server/server/agent/providers/omp/provider-config.js");
  if (!codexOptionsPath || !opencodeOptionsPath || !acpOptionsPath || !ompConfigPath) {
    const missing = `codex=${Boolean(codexOptionsPath)} opencode=${Boolean(opencodeOptionsPath)} acp=${Boolean(acpOptionsPath)} omp=${Boolean(ompConfigPath)}`;
    if (strict) throw new Error(`Could not locate real Paseo multi-provider option modules (${missing})`);
    log(`skipping real multi-provider schema check on Paseo ${options.paseoVersion} (${missing})`);
    return;
  }

  const [providerOptionsMod, codexOptionsMod, opencodeOptionsMod, acpOptionsMod, ompConfigMod] = await Promise.all([
    import(pathToFileURL(join(root, "server", "aiProviderOptions.ts")).href),
    import(pathToFileURL(codexOptionsPath).href),
    import(pathToFileURL(opencodeOptionsPath).href),
    import(pathToFileURL(acpOptionsPath).href),
    import(pathToFileURL(ompConfigPath).href),
  ]);

  const { buildProviderCommitLaunch, resolveAdapterFamily } = providerOptionsMod;

  const providerOverrides = {
    "claude-limited": { extends: "claude", label: "Claude Limited" },
    "codex-limited": {
      extends: "codex",
      label: "Codex Limited",
      options: {
        sandbox_mode: "workspace-write",
        approval_policy: "on-request",
        features: { network_proxy: { enabled: true }, multi_agent_v2: true },
      },
    },
    "opencode-custom": { extends: "opencode", label: "OpenCode Custom" },
    "antigravity-acp": { extends: "acp", label: "Antigravity ACP", command: [process.execPath, "-e", ""] },
  };
  const configMap = { providerOverrides, providers: {} };
  const registry = registryMod.buildProviderRegistry(noopLogger, { providerOverrides });
  const clients = registryMod.createClientsFromRegistry(registry, noopLogger);

  try {
    const checkProvider = (providerId, modelId, modes, validateSchema) => {
      const adapter = resolveAdapterFamily(providerId, configMap);
      const launch = buildProviderCommitLaunch({ adapter, modelId, modes });
      const entry = registry[providerId];
      if (entry) {
        if (typeof entry.applyToolPolicy === "function") {
          // Legacy Paseo (<0.22): must NEVER throw ToolPolicyUnsupportedError on any provider!
          const withPolicy = entry.applyToolPolicy({ provider: providerId, cwd: scratch }, launch.toolPolicy);
          assert.equal(withPolicy.provider, providerId);
        } else if (typeof entry.resolveCreateConfig === "function") {
          // Paseo 0.22+: validate mode & providerOptions through ProviderDefinition.resolveCreateConfig.
          const resolved = entry.resolveCreateConfig({
            provider: providerId,
            requestedMode: launch.modeId,
            availableModes: modes.map((mode) => ({ id: mode.id, label: mode.id })),
            parent: null,
            unattended: false,
            providerOptions: launch.options,
          });
          assert.equal(resolved.modeId, launch.modeId);
        }
        const merged = clients[providerId].effectiveOptions(launch.options);
        if (validateSchema) validateSchema(merged, launch, adapter);
      } else if (validateSchema) {
        validateSchema(launch.options, launch, adapter);
      }
    };

    checkProvider("claude", "claude-sonnet-4-6", [{ id: "plan" }, { id: "default" }], (merged, launch) => {
      claudeOptionsMod.ClaudeProviderOptionsSchema.parse(merged);
      assert.equal(launch.modeId, "plan");
      assert.deepEqual(launch.toolPolicy, { preapproved: [] });
      assert.equal(launch.inlineSystemPrompt, false);
    });
    checkProvider("claude-limited", "claude-sonnet-4-6", [{ id: "plan" }, { id: "default" }], (merged, launch) => {
      claudeOptionsMod.ClaudeProviderOptionsSchema.parse(merged);
      assert.deepEqual(launch.toolPolicy, { preapproved: [] });
    });
    checkProvider("codex", "gpt-5-mini", [{ id: "auto" }, { id: "auto-review" }, { id: "full-access" }], (merged, launch) => {
      const parsed = codexOptionsMod.CodexProviderOptionsSchema.parse(merged);
      assert.equal(parsed.plan_mode, true);
      assert.equal(parsed.approval_policy, "never");
      assert.equal(parsed.sandbox_mode, "read-only");
      assert.equal(parsed.web_search, "disabled");
      assert.equal(parsed.features?.multi_agent_v2, false);
      assert.equal(launch.modeId, "auto");
      assert.deepEqual(launch.toolPolicy, { preapproved: [] });
      assert.equal(launch.inlineSystemPrompt, false);
    });
    checkProvider("codex-limited", "gpt-6.2-astra", [{ id: "auto" }, { id: "full-access" }], (merged, launch) => {
      const parsed = codexOptionsMod.CodexProviderOptionsSchema.parse(merged);
      assert.equal(parsed.sandbox_mode, "read-only");
      assert.equal(parsed.approval_policy, "never");
      assert.equal(parsed.features?.multi_agent_v2, false);
      assert.deepEqual(parsed.features?.network_proxy, { enabled: true }, "must preserve host network_proxy on codex-limited");
      assert.equal(launch.modeId, "auto");
      assert.deepEqual(launch.toolPolicy, { preapproved: [] });
    });
    checkProvider("opencode", "openai/gpt-5-mini", [{ id: "build" }, { id: "plan" }], (merged, launch) => {
      const parsed = opencodeOptionsMod.OpenCodeProviderOptionsSchema.parse(merged);
      assert.equal(parsed.auto_accept, false);
      assert.equal(parsed.permission, "deny");
      assert.equal(launch.modeId, "plan");
      assert.deepEqual(launch.toolPolicy, { preapproved: [] });
      assert.equal(launch.inlineSystemPrompt, false);
    });
    checkProvider("opencode-custom", "proxy/model", [{ id: "build" }], (merged, launch) => {
      opencodeOptionsMod.OpenCodeProviderOptionsSchema.parse(merged);
      assert.equal(launch.modeId, undefined);
      assert.deepEqual(launch.toolPolicy, { preapproved: [] });
    });
    checkProvider(
      "copilot",
      "gpt-4.1",
      [
        { id: "https://agentclientprotocol.com/protocol/session-modes#agent" },
        { id: "https://agentclientprotocol.com/protocol/session-modes#plan" },
        { id: "allow-all" },
      ],
      (merged, launch) => {
        const parsed = acpOptionsMod.ACPProviderOptionsSchema.parse(merged);
        assert.equal(parsed.auto_accept, false);
        assert.equal(parsed.supportsMcpServers, undefined, "must leave supportsMcpServers unset for co-installed MCP plugins");
        assert.equal(parsed.clientCapabilities?.terminal, false);
        assert.equal(launch.modeId, "https://agentclientprotocol.com/protocol/session-modes#plan");
        assert.equal(launch.toolPolicy, undefined);
        assert.equal(launch.inlineSystemPrompt, true);
      },
    );
    checkProvider("antigravity-acp", "gemini-2.5-pro", [{ id: "full-access" }, { id: "default" }], (merged, launch) => {
      acpOptionsMod.ACPProviderOptionsSchema.parse(merged);
      assert.equal(launch.modeId, "default");
      assert.equal(launch.toolPolicy, undefined);
      assert.equal(launch.inlineSystemPrompt, true);
    });
    checkProvider("omp", "anthropic/claude-sonnet-4", [{ id: "full" }, { id: "write" }, { id: "ask" }], (merged, launch) => {
      const parsed = ompConfigMod.OmpProviderOptionsSchema.parse(merged);
      assert.equal(parsed.fast_mode, false);
      assert.equal(parsed.smolModel, "anthropic/claude-sonnet-4");
      assert.equal(parsed.slowModel, "anthropic/claude-sonnet-4");
      assert.equal(parsed.planModel, "anthropic/claude-sonnet-4");
      const modeRes = ompConfigMod.resolveOmpLaunchMode(launch.modeId, parsed);
      assert.equal(modeRes.modeId, "ask");
      assert.ok(modeRes.extraArgs.includes("always-ask"));
      assert.equal(launch.toolPolicy, undefined);
      assert.equal(launch.inlineSystemPrompt, false);
    });
    checkProvider("pi", "anthropic/claude-3.5-haiku", [], (_merged, launch) => {
      assert.equal(launch.options, undefined);
      assert.equal(launch.modeId, undefined);
      assert.equal(launch.toolPolicy, undefined);
      assert.equal(launch.inlineSystemPrompt, false);
    });
    checkProvider("muse", "muse-sonnet", [{ id: "onRequest" }, { id: "denyUnmatched" }, { id: "allowAll" }], (opts, launch) => {
      assert.deepEqual(opts, { sandbox: { enabled: true }, trustWorkspace: false });
      assert.equal(launch.modeId, "denyUnmatched");
      assert.equal(launch.toolPolicy, undefined);
      assert.equal(launch.inlineSystemPrompt, false);
    });
    checkProvider("antigravity", "gemini-2.5-pro", [{ id: "full-access" }, { id: "default" }], (opts, launch) => {
      assert.equal(opts, undefined);
      assert.equal(launch.modeId, "default");
      assert.equal(launch.toolPolicy, undefined);
      assert.equal(launch.inlineSystemPrompt, true);
    });
    checkProvider("antigravity-limited", "gemini-2.5-pro", [{ id: "full-access" }, { id: "default" }], (opts, launch, adapter) => {
      assert.equal(adapter, "plugin-acp");
      assert.equal(opts, undefined);
      assert.equal(launch.modeId, "default");
      assert.equal(launch.toolPolicy, undefined);
      assert.equal(launch.inlineSystemPrompt, true);
    });
    log(`verified real Paseo multi-provider schemas & toolPolicy contracts on Paseo ${options.paseoVersion}`);
  } finally {
    await registryMod.shutdownAgentClients(Object.values(clients), noopLogger).catch(() => {});
  }
}

/**
 * Runs `paseo <args>`; resolves with its output whatever the exit code.
 * @param {string[]} args @param {{ timeoutMs?: number }} [settings]
 * @returns {Promise<{ code: number, stdout: string, stderr: string }>}
 */
function run(args, { timeoutMs = 300_000 } = {}) {
  return new Promise((done) => {
    const child = spawn(paseo, args, { env, shell: isWindows, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    const timer = setTimeout(() => {
      stderr += `\n[plugin-load: timed out after ${timeoutMs} ms]`;
      child.kill("SIGKILL");
    }, timeoutMs);
    child.on("error", (error) => {
      clearTimeout(timer);
      done({ code: 1, stdout, stderr: `${stderr}\n${error.message}` });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      done({ code: code ?? 1, stdout, stderr });
    });
  });
}

/** Runs and requires success. @param {string[]} args @param {{ timeoutMs?: number }} [settings] */
async function must(args, settings) {
  const result = await run(args, settings);
  if (result.code !== 0) throw new Error(`paseo ${args.join(" ")} failed (exit ${result.code})\n${result.stdout}\n${result.stderr}`);
  return result;
}

/** Parses the JSON a `--json` command printed (the CLI may print notices to stderr only). @param {string} text */
function parseJson(text) {
  const start = text.search(/[[{]/);
  if (start < 0) throw new Error(`expected JSON, got: ${text.slice(0, 500)}`);
  return JSON.parse(text.slice(start));
}

/** @returns {Promise<number>} a free loopback port */
function freePort() {
  return new Promise((done, reject) => {
    const server = createServer();
    server.unref();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      server.close(() => done(port));
    });
  });
}

// --- hosts ---------------------------------------------------------------------------------------------------------

/**
 * @typedef {{ label: string, home: string, port: number, started: boolean }} Host
 */

/** @param {string} label @returns {Promise<Host>} */
async function startHost(label) {
  const home = mkdtempSync(join(scratch, `home-${label}-`));
  const port = await freePort();
  const host = { label, home, port, started: false };
  log(`host ${label}: home ${home}, listening on 127.0.0.1:${port}`);
  await must(["daemon", "config", "set", "daemon.listen", `127.0.0.1:${port}`, "--home", home]);
  await must(["daemon", "config", "set", "daemon.relay.enabled", "false", "--home", home]);
  await must(["daemon", "config", "set", "pluginsEnabled", "true", "--home", home]);
  hosts.push(host);
  const started = await run(["daemon", "start", "--home", home, "--timeout", "240"], { timeoutMs: 300_000 });
  process.stdout.write(started.stdout);
  if (started.code !== 0) {
    await dumpDaemonLog(host);
    throw new Error(`host ${label}: paseo daemon start failed (exit ${started.code})\n${started.stderr}`);
  }
  host.started = true;
  return host;
}

/** @param {Host} host */
async function stopHost(host) {
  if (!host.started) return;
  const stopped = await run(["daemon", "stop", "--home", host.home], { timeoutMs: 60_000 });
  if (stopped.code !== 0) {
    console.error(`plugin-load: host ${host.label}: graceful stop failed, forcing\n${stopped.stderr}`);
    await run(["daemon", "stop", "--home", host.home, "--force"], { timeoutMs: 60_000 });
  }
  host.started = false;
}

/** @param {Host} host */
async function dumpDaemonLog(host) {
  const file = join(host.home, "daemon.log");
  console.error(`\n----- host ${host.label}: ${file} (last 300 lines) -----`);
  console.error(existsSync(file) ? readFileSync(file, "utf8").split("\n").slice(-300).join("\n") : "(no daemon log)");
}

/** @param {Host} host */
async function dumpPluginLogs(host) {
  const logs = await run(["plugin", "logs", PLUGIN_ID, "--home", host.home]);
  console.error(`\n----- host ${host.label}: paseo plugin logs ${PLUGIN_ID} -----\n${logs.stdout}${logs.stderr}`);
}

/** @param {Host} host @returns {Promise<Array<{ id: string, status: string, enabled: boolean, error?: string }>>} */
async function listPlugins(host) {
  const result = await must(["plugin", "ls", "--home", host.home, "--json"]);
  const list = parseJson(result.stdout);
  if (!Array.isArray(list)) throw new Error(`host ${host.label}: paseo plugin ls --json did not print a list`);
  return list;
}

/** @param {Host} host */
async function install(host) {
  log(`host ${host.label}: paseo plugin install ${options.pluginDir}`);
  const result = await run(["plugin", "install", options.pluginDir, "--home", host.home, "--json"], { timeoutMs: 300_000 });
  if (result.code !== 0) {
    await dumpPluginLogs(host);
    await dumpDaemonLog(host);
    throw new Error(`host ${host.label}: install failed (exit ${result.code})\n${result.stdout}\n${result.stderr}`);
  }
}

/** Waits until the plugin is running on `host`; fails fast when it reports failed. @param {Host} host */
async function expectRunning(host) {
  const deadline = Date.now() + 180_000;
  let last = "";
  while (Date.now() < deadline) {
    const entry = (await listPlugins(host)).find((plugin) => plugin.id === PLUGIN_ID);
    last = entry ? `${entry.status}${entry.error ? `: ${entry.error}` : ""}` : "not listed";
    if (entry?.status === "running" && !entry.error) {
      log(`host ${host.label}: ${PLUGIN_ID} is running`);
      return;
    }
    if (entry?.status === "failed" || (entry && entry.status !== "running" && entry.error)) break;
    await new Promise((done) => setTimeout(done, 2_000));
  }
  await dumpPluginLogs(host);
  await dumpDaemonLog(host);
  throw new Error(`host ${host.label}: ${PLUGIN_ID} is not running (${last})`);
}

/** @param {Host} host */
async function expectAbsent(host) {
  const entry = (await listPlugins(host)).find((plugin) => plugin.id === PLUGIN_ID);
  if (entry) throw new Error(`host ${host.label}: ${PLUGIN_ID} is listed (${entry.status}) although it was never installed there or was removed`);
  log(`host ${host.label}: ${PLUGIN_ID} is not installed, as expected`);
}

/** @param {Host} host */
async function removePlugin(host) {
  log(`host ${host.label}: paseo plugin remove ${PLUGIN_ID}`);
  await must(["plugin", "remove", PLUGIN_ID, "--home", host.home, "--json"]);
}

// --- the run -------------------------------------------------------------------------------------------------------

/** @type {Host[]} */
const hosts = [];
let failure = null;
try {
  const version = await must(["--version"]);
  log(`paseo CLI ${version.stdout.trim()} (${options.paseoVersion}), ${options.hosts} host(s)`);
  if (options.hosts === 1) {
    const host = await startHost("A");
    await install(host);
    await expectRunning(host);
    if (cliPrefix) {
      await verifyClaudeAdapterIsolation(cliPrefix, options.paseoVersion === "0.22.0" || options.paseoVersion === "latest");
    }
  } else {
    const a = await startHost("A");
    const b = await startHost("B");
    await install(a);
    await expectRunning(a);
    await expectAbsent(b);
    await install(b);
    await expectRunning(b);
    await expectRunning(a);
    await removePlugin(a);
    await expectAbsent(a);
    await expectRunning(b);
  }
} catch (error) {
  failure = error;
} finally {
  for (const host of hosts) {
    try {
      await stopHost(host);
    } catch (error) {
      console.error(`plugin-load: host ${host.label}: stopping failed: ${error.message}`);
    }
  }
}

if (failure) {
  rmSync(scratch, { recursive: true, force: true });
  fatal(failure.message ?? String(failure));
}
if (process.env.GITHUB_STEP_SUMMARY) {
  const { appendFileSync } = await import("node:fs");
  const what = options.hosts === 1 ? "compiled and running" : "per-host installation verified on two daemons";
  appendFileSync(process.env.GITHUB_STEP_SUMMARY, `### Plugin load: Paseo ${options.paseoVersion}\n\n${PLUGIN_ID}: ${what}.\n\n`);
}
rmSync(scratch, { recursive: true, force: true });
log("OK");
