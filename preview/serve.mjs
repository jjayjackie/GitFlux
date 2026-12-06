// Serves the preview on 127.0.0.1 and answers its RPCs with the plugin's real daemon half (preview/dist/server.mjs,
// built by build.mjs from index.server.ts), run against a fake PluginServerContext.
//
//   node preview/build.mjs && node preview/serve.mjs     then open http://127.0.0.1:4173/?cwd=/path/to/a/workspace
//
// Environment: PORT (default 4173); ALLOWED_ROOT, a directory every RPC's `cwd` must lie inside (e2e sets it to the
// fixture directory, so a test can never touch a real repository).
//
// Each host id (`?host=` in the page, the first segment of /rpc/<host>/<method>) gets its own instance of the daemon
// half (a separate module instance, so module-level caches are not shared), its own handlers and its own settings
// documents, as two daemons would. Like Paseo, the context parses an RPC's input with the contract's input schema
// once before the handler sees it, and checks the handler's answer against the output schema. A handler's error
// reaches the page with its message unchanged, byte for byte.

import { defineSettings, settingsRpc } from "@getpaseo/plugin";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const serverBundle = join(here, "dist", "server.mjs");
if (!existsSync(serverBundle)) {
  console.error("preview: preview/dist/server.mjs is missing; run node preview/build.mjs first");
  process.exit(1);
}
const port = Number(process.env.PORT ?? 4173);
const allowedRoot = process.env.ALLOWED_ROOT ? realpathSync(resolve(process.env.ALLOWED_ROOT)) : null;
const MAX_BODY = 8 * 1024 * 1024;

const pages = {
  "/": ["index.html", "text/html; charset=utf-8"],
  "/index.html": ["index.html", "text/html; charset=utf-8"],
  "/preview.js": ["dist/preview.js", "text/javascript; charset=utf-8"],
  "/preview.js.map": ["dist/preview.js.map", "application/json"],
};

// --- settings, as Paseo's host store keeps them (in memory here) ---------------------------------------------------

/** The SDK host store's way of turning a failure into the message the client sees. @param {unknown} error */
function settingsMessage(error) {
  if (error && typeof error === "object" && "issues" in error && Array.isArray(error.issues)) return error.issues.map((issue) => issue.message).join("\n");
  return error instanceof Error ? error.message : String(error);
}
const revisionOf = (raw) => createHash("sha256").update(raw).digest("hex");

/**
 * One host's settings documents: read / write / reset with revision checks, validated by the definition's schema,
 * and subscribers told of every change.
 */
function createSettingsStore() {
  /** @type {Map<string, string>} raw JSON envelope per settings id */
  const stored = new Map();
  let queue = Promise.resolve();
  /** @template T @param {() => Promise<T>} work @returns {Promise<T>} */
  const serial = (work) => {
    const pending = queue.then(work);
    queue = pending.then(
      () => undefined,
      () => undefined,
    );
    return pending;
  };
  const current = (id) => {
    const raw = stored.get(id) ?? null;
    return { raw, revision: raw === null ? "missing" : revisionOf(raw) };
  };

  return {
    /** @param {any} definition */
    async read(definition) {
      const { raw, revision } = current(definition.id);
      try {
        const envelope = raw === null ? null : JSON.parse(raw);
        if (envelope && envelope.version !== definition.version) throw new Error(`Settings version ${envelope.version} requires a migration`);
        const values = await definition.schema.parseAsync(envelope?.values ?? {});
        return { status: "ready", values, revision };
      } catch (error) {
        return { status: "invalid", revision, error: settingsMessage(error) };
      }
    },
    /** @param {any} definition @param {string} revision @param {unknown} values @param {(state: any) => void} notify */
    async write(definition, revision, values, notify) {
      const now = current(definition.id);
      if (now.revision !== revision) return { status: "conflict", error: "Settings changed on another client. Reload before saving again." };
      let parsed;
      try {
        parsed = await definition.schema.parseAsync(values);
        JSON.stringify(parsed);
      } catch (error) {
        return { status: "invalid", error: settingsMessage(error) };
      }
      const raw = JSON.stringify({ version: definition.version, values: parsed });
      stored.set(definition.id, raw);
      const nextRevision = revisionOf(raw);
      notify({ status: "ready", values: structuredClone(parsed), revision: nextRevision });
      return { status: "saved", values: parsed, revision: nextRevision };
    },
    serial,
  };
}

// --- one fake PluginServerContext per host --------------------------------------------------------------------------

/** @type {Map<string, Promise<{ handlers: Map<string, { contract: any, handler: Function }>, subscriptions: Map<string, { contract: any, handler: Function }> }>>} */
const hosts = new Map();

const unavailablePaseo = new Proxy(
  {},
  {
    get(_target, property) {
      if (property === "then" || typeof property === "symbol") return undefined;
      throw new Error(`The handler context's paseo.${String(property)} is not available in the preview`);
    },
  },
);

/** Deterministic Paseo stand-in for E2E AI flows (activated only by `?aiFixture=1`). */
function createPreviewFixturePaseo() {
  const entries = [
    {
      provider: "claude",
      status: "ready",
      enabled: true,
      source: "builtin",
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
        {
          provider: "claude",
          id: "claude-sonnet-4",
          label: "Claude Sonnet 4",
          isSelectable: true,
        },
      ],
    },
    {
      provider: "antigravity",
      status: "ready",
      enabled: true,
      source: "builtin",
      label: "Antigravity",
      models: [
        {
          provider: "antigravity",
          id: "gemini-2.5-pro",
          label: "Gemini 2.5 Pro",
          isDefault: true,
          isSelectable: true,
          defaultThinkingOptionId: "medium",
          thinkingOptions: [
            { id: "low", label: "Low" },
            { id: "medium", label: "Medium", isDefault: true },
            { id: "high", label: "High" },
          ],
        },
        {
          provider: "antigravity",
          id: "gemini-2.5-flash",
          label: "Gemini 2.5 Flash",
          isSelectable: true,
        },
      ],
    },
    {
      provider: "codex",
      status: "ready",
      enabled: true,
      source: "builtin",
      label: "Codex",
      models: [
        {
          provider: "codex",
          id: "gpt-5-mini",
          label: "GPT-5 Mini",
          isDefault: true,
          isSelectable: true,
          defaultThinkingOptionId: "medium",
          thinkingOptions: [
            { id: "low", label: "Low" },
            { id: "medium", label: "Medium", isDefault: true },
            { id: "high", label: "High" },
          ],
        },
        {
          provider: "codex",
          id: "gpt-5",
          label: "GPT-5",
          isSelectable: true,
          defaultThinkingOptionId: "high",
          thinkingOptions: [
            { id: "medium", label: "Medium" },
            { id: "high", label: "High", isDefault: true },
          ],
        },
      ],
    },
    {
      provider: "codex-limited",
      status: "ready",
      enabled: true,
      source: "custom",
      label: "Codex Limited",
      models: [
        {
          provider: "codex-limited",
          id: "gpt-6.2-astra",
          label: "GPT-6.2 Astra",
          isDefault: true,
          isSelectable: true,
          defaultThinkingOptionId: "xhigh",
          thinkingOptions: [
            { id: "medium", label: "Medium" },
            { id: "high", label: "High" },
            { id: "xhigh", label: "Extra High", isDefault: true },
          ],
        },
      ],
    },
    {
      provider: "copilot",
      status: "ready",
      enabled: true,
      source: "builtin",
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
      source: "builtin",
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
      source: "builtin",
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
      provider: "opencode",
      status: "ready",
      enabled: true,
      source: "builtin",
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
      provider: "pi",
      status: "ready",
      enabled: true,
      source: "builtin",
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
      provider: "openrouter",
      status: "ready",
      enabled: true,
      source: "custom",
      label: "OpenRouter",
      models: [
        {
          provider: "openrouter",
          id: "anthropic/claude-3.5-haiku",
          label: "Claude 3.5 Haiku",
          isDefault: true,
          isSelectable: true,
          defaultThinkingOptionId: "low",
          thinkingOptions: [
            { id: "low", label: "Low", isDefault: true },
            { id: "high", label: "High" },
          ],
        },
        {
          provider: "openrouter",
          id: "openai/gpt-4.1-mini",
          label: "GPT-4.1 Mini",
          isSelectable: true,
        },
      ],
    },
  ];
  let nextId = 1;
  let nextWorkspaceId = 1;
  /** @type {Array<{ id: string, workspaceDirectory?: string, background?: boolean, metadata?: Record<string, unknown>, archivingAt?: null }>} */
  const workspaces = [];
  /** @param {any} options */
  const createAgent = async (options) => {
    const id = `preview-ai-${nextId++}`;
    const prompt = String(options?.prompt ?? "");
    const providerModel = String(options?.config?.provider ?? "claude/claude-3.5-haiku");
    let archived = false;
    /** @type {(() => void) | null} */
    let wake = null;
    return {
      id,
      async waitForFinish(timeoutMs = 30_000) {
        if (prompt.includes("[AI_FIXTURE_FAIL]")) {
          return { status: "error", final: null, error: "Fixture simulated provider error", lastMessage: null };
        }
        const delayMs = prompt.includes("[AI_FIXTURE_SLOW]") ? Math.min(2500, timeoutMs) : 35;
        await new Promise((resolve) => {
          const timer = setTimeout(() => {
            wake = null;
            resolve(undefined);
          }, delayMs);
          wake = () => {
            clearTimeout(timer);
            resolve(undefined);
          };
        });
        if (archived) {
          return { status: "error", final: null, error: "Archived", lastMessage: null };
        }
        const task = String(options?.labels?.task ?? "commit-message");
        const isZh = /Simplified Chinese/i.test(prompt);
        const scopeMatch = /scope:\s*([a-z]+)/i.exec(prompt);
        const scope = scopeMatch ? scopeMatch[1].toLowerCase() : "staged";

        if (task === "explain") {
          const isCompare = /target:\s*compare/i.test(prompt);
          const payload = JSON.stringify({
            title: isZh
              ? isCompare
                ? "区间变更概览"
                : "提交变更解析"
              : isCompare
                ? "Range change overview"
                : "Commit change explanation",
            summary: isZh
              ? `由 ${providerModel} 基于已脱敏差异生成的${isCompare ? "对比区间" : "单次提交"}说明。`
              : `Grounded ${isCompare ? "range" : "commit"} explanation generated by ${providerModel}.`,
            highlights: isZh
              ? ["更新核心应用逻辑与状态记录", "保持既有接口兼容"]
              : ["Updates core application logic and startup logging", "Preserves existing public exports"],
            risks: isZh ? ["请确认下游依赖与日志格式兼容"] : ["Confirm downstream consumers handle updated log format"],
            references: [{ label: "src/app.js", path: "src/app.js", hash: "" }],
          });
          return { status: "idle", final: null, error: null, lastMessage: payload };
        }

        if (task === "draft-notes") {
          const isChangelog = /draft_kind:\s*changelog/i.test(prompt);
          const payload = JSON.stringify(
            isChangelog
              ? {
                  title: isZh ? "变更日志草稿" : "Changelog Draft",
                  markdown: isZh
                    ? "### 新增\n- 补充启动日志与健康检查能力\n\n### 修复\n- 完善边界条件校验"
                    : "### Added\n- Add startup logging and health check endpoint\n\n### Fixed\n- Harden boundary checks",
                }
              : {
                  title: isZh ? "feat: 更新分支改动" : "feat: update branch changes",
                  markdown: isZh
                    ? "## 概述\n汇总当前对比区间的核心改动。\n\n## 主要改动\n- 更新启动日志与健康检查\n\n## 验证清单\n- [ ] 已完成 CI 检查"
                    : "## Summary\nSummarizes changes in the selected comparison range.\n\n## Key Changes\n- Update startup logging and health check\n\n## Verification\n- [ ] CI checks pass",
                },
          );
          return { status: "idle", final: null, error: null, lastMessage: payload };
        }

        if (task === "diff-review") {
          const payload = JSON.stringify({
            summary: isZh
              ? `已完成对 ${scope} 范围变更的预提交审阅（${providerModel}）。`
              : `Reviewed ${scope} changes with ${providerModel}; one minor check recommended.`,
            risk: "medium",
            findings: [
              {
                severity: "warning",
                category: "correctness",
                path: "src/app.js",
                line: 4,
                title: isZh ? "确认启动日志时间戳格式" : "Verify startup log timestamp format",
                detail: isZh
                  ? "启动日志新增了 Date.now() 毫秒时间戳，请确认下游日志解析器兼容。"
                  : "Added Date.now() timestamp to startup log; confirm downstream parsers expect it.",
                suggestion: isZh ? "如需可读时间可改为 ISO 字符串。" : "Consider new Date().toISOString() for readability.",
              },
            ],
          });
          return { status: "idle", final: null, error: null, lastMessage: payload };
        }

        const ticketMatch = /TICKET-\d+/.exec(prompt);
        const isConcise = /Ultra-concise single subject line/i.test(prompt);
        const isDetailed = /structured body/i.test(prompt);
        const scopeZh = scope === "staged" ? "暂存" : scope === "amend" ? "修补" : "工作区";
        let subject;
        if (isConcise) {
          subject = isZh ? `精简：更新${scopeZh}变更` : `short: update ${scope}`;
        } else if (scope === "amend") {
          subject = isZh ? "feat(app): 修补最近一次提交" : "feat(app): amend head commit";
        } else {
          subject = isZh ? `feat(app): 更新${scopeZh}变更` : `feat(app): update ${scope} changes`;
        }
        const bodyLines = isConcise ? [] : [`Generated by fixture for ${providerModel}.`];
        if (isDetailed) {
          bodyLines.push(isZh ? "- 补充变更动机与主要影响说明" : "- Document motivation and primary impact");
        }
        if (ticketMatch) bodyLines.push(`Refs: ${ticketMatch[0]}`);
        const payload = JSON.stringify({ subject, body: bodyLines.join("\n") });
        return { status: "idle", final: null, error: null, lastMessage: payload };
      },
      timeline: {
        async refetch() {
          return { entries: [] };
        },
      },
      async archive() {
        archived = true;
        wake?.();
        return { archivedAt: new Date().toISOString() };
      },
      async detach() {},
    };
  };
  return {
    providers: {
      async waitForReady() {
        return { entries };
      },
      async snapshot() {
        return { entries };
      },
      async listAvailable() {
        return {
          providers: entries.map((entry) => ({ provider: entry.provider, available: true })),
          fetchedAt: new Date().toISOString(),
          requestId: "preview",
        };
      },
      async listModels(provider) {
        const entry = entries.find((item) => item.provider === provider);
        return {
          provider,
          models: entry ? entry.models : [],
          error: null,
          fetchedAt: new Date().toISOString(),
          requestId: "preview",
        };
      },
      async listModes(provider) {
        const modesByProvider = {
          claude: [
            { id: "plan", label: "Plan Mode" },
            { id: "default", label: "Always Ask" },
          ],
          openrouter: [
            { id: "plan", label: "Plan Mode" },
            { id: "default", label: "Always Ask" },
          ],
          codex: [
            { id: "auto", label: "Default Permissions" },
            { id: "auto-review", label: "Auto-review" },
            { id: "full-access", label: "Full Access" },
          ],
          "codex-limited": [
            { id: "auto", label: "Default Permissions" },
            { id: "auto-review", label: "Auto-review" },
            { id: "full-access", label: "Full Access" },
          ],
          opencode: [
            { id: "build", label: "Build" },
            { id: "plan", label: "Plan" },
          ],
          copilot: [
            { id: "https://agentclientprotocol.com/protocol/session-modes#agent", label: "Agent" },
            { id: "https://agentclientprotocol.com/protocol/session-modes#plan", label: "Plan" },
            { id: "allow-all", label: "Allow All" },
          ],
          antigravity: [
            { id: "full-access", label: "Full access" },
            { id: "default", label: "Default" },
          ],
          muse: [
            { id: "onRequest", label: "Ask" },
            { id: "denyUnmatched", label: "Strict" },
            { id: "allowAll", label: "Allow All" },
          ],
          omp: [
            { id: "full", label: "Full Access" },
            { id: "write", label: "Write Approval" },
            { id: "ask", label: "Always Ask" },
          ],
          pi: [],
        };
        return {
          provider,
          modes: modesByProvider[provider] ?? [{ id: "default", label: "Default" }],
          error: null,
          fetchedAt: new Date().toISOString(),
          requestId: "preview",
        };
      },
    },
    config: {
      async get() {
        return {
          requestId: "preview",
          config: {
            providerOverrides: {
              openrouter: { extends: "claude" },
              "codex-limited": { extends: "codex" },
            },
          },
        };
      },
    },
    workspaces: {
      async list() {
        return { entries: [...workspaces], requestId: "preview", pageInfo: { hasMore: false, nextCursor: null } };
      },
      async create(options) {
        const ws = {
          id: `preview-ws-${nextWorkspaceId++}`,
          workspaceDirectory: options?.source?.kind === "directory" ? options.source.path : undefined,
          background: Boolean(options?.background),
          metadata: options?.metadata ?? {},
          archivingAt: null,
        };
        workspaces.push(ws);
        return { id: ws.id };
      },
      ref() {
        return {
          agents: {
            create: createAgent,
          },
        };
      },
    },
    agents: {
      create: createAgent,
    },
  };
}

/** @param {string} hostId */
async function createHost(hostId) {
  /** @type {Map<string, { contract: any, handler: Function }>} */
  const handlers = new Map();
  /** @type {Map<string, { contract: any, handler: Function }>} */
  const subscriptions = new Map();
  const settings = createSettingsStore();
  const settingsIds = new Set();

  const register = (contract, handler) => {
    if (!contract || typeof contract.name !== "string" || !contract.input || (!contract.output && !contract.event)) {
      throw new Error("server.handle needs an RPC or subscription contract");
    }
    if (typeof handler !== "function") throw new Error(`server.handle(${contract.name}) needs a handler function`);
    if (handlers.has(contract.name) || subscriptions.has(contract.name)) throw new Error(`Duplicate RPC handler: ${contract.name}`);
    if (contract.event && !contract.output) subscriptions.set(contract.name, { contract, handler });
    else handlers.set(contract.name, { contract, handler });
  };

  const implemented = {
    handle: register,
    addHook() {
      return () => {};
    },
    registerSettings(definition) {
      defineSettings(definition);
      if (definition.scope !== "host") throw new Error("Device settings belong to the client");
      if (settingsIds.has(definition.id)) throw new Error(`Duplicate settings: ${definition.id}`);
      settingsIds.add(definition.id);
      const listeners = new Set();
      const notify = (state) => {
        for (const listener of listeners) {
          Promise.resolve()
            .then(() => listener(structuredClone(state)))
            .catch((error) => console.error(`Plugin settings subscriber failed for ${definition.id}`, error));
        }
      };
      const read = () => settings.serial(() => settings.read(definition));
      const rpc = settingsRpc(definition.id);
      register(rpc.read, () => read());
      register(rpc.write, (input) => settings.serial(() => settings.write(definition, input.revision, input.values, notify)));
      register(rpc.reset, (input) => settings.serial(() => settings.write(definition, input.revision, {}, notify)));
      return {
        read,
        subscribe(listener) {
          listeners.add(listener);
          return () => {
            listeners.delete(listener);
          };
        },
      };
    },
  };
  const context = new Proxy(implemented, {
    get(target, property, receiver) {
      if (typeof property === "symbol" || property in target) return Reflect.get(target, property, receiver);
      if (property === "then") return undefined;
      return () => {
        throw new Error(`server.${property} is not supported by the preview: add it to preview/serve.mjs if the plugin now uses it`);
      };
    },
  });

  // A module instance of its own per host: the query string makes it a different module to Node.
  const module = await import(`${pathToFileURL(serverBundle).href}?host=${encodeURIComponent(hostId)}`);
  if (typeof module.default !== "function") throw new Error("index.server.ts has no default export function");
  await module.default(context);
  console.log(`preview: host ${hostId}: ${handlers.size} RPC handler(s), ${subscriptions.size} subscription(s)`);
  return { handlers, subscriptions };
}

function hostFor(hostId) {
  let host = hosts.get(hostId);
  if (!host) {
    host = createHost(hostId);
    hosts.set(hostId, host);
  }
  return host;
}

// --- requests ------------------------------------------------------------------------------------------------------

/** @param {import("node:http").IncomingMessage} request */
async function readBody(request) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > MAX_BODY) throw new Error("Request body too large");
    chunks.push(chunk);
  }
  const text = Buffer.concat(chunks).toString("utf8");
  return text ? JSON.parse(text) : null;
}

/** Refuses a `cwd` outside ALLOWED_ROOT (after resolving symbolic links). @param {unknown} input */
function checkAllowed(input) {
  if (!allowedRoot || !input || typeof input !== "object" || !("cwd" in input)) return;
  const cwd = /** @type {{ cwd: unknown }} */ (input).cwd;
  if (typeof cwd !== "string" || !isAbsolute(cwd)) return; // the handler's own validation answers that
  let real = resolve(cwd);
  try {
    real = realpathSync(real);
  } catch {
    // A path that does not exist cannot be inside; compare it as written.
  }
  const inside = relative(allowedRoot, real);
  if (inside === "" || (!inside.startsWith("..") && !isAbsolute(inside))) return;
  throw new Error(`Preview: ${cwd} is outside ALLOWED_ROOT (${allowedRoot}); the preview refuses to run git there`);
}

const message = (error) => (error instanceof Error ? error.message : String(error));

const fixturePaseo = createPreviewFixturePaseo();

function paseoFor(request) {
  return request.headers["x-preview-ai-fixture"] === "1" || process.env.PREVIEW_AI_FIXTURE === "1" ? fixturePaseo : unavailablePaseo;
}

async function answerRpc(hostId, method, request) {
  const host = await hostFor(hostId);
  const entry = host.handlers.get(method);
  if (!entry) return { status: 404, body: { ok: false, message: `Unknown plugin RPC method: ${method}` } };
  const raw = await readBody(request);
  let input;
  try {
    input = await entry.contract.input.parseAsync(raw);
  } catch (error) {
    return { status: 400, body: { ok: false, message: message(error) } };
  }
  try {
    checkAllowed(input);
  } catch (error) {
    return { status: 403, body: { ok: false, message: message(error) } };
  }
  let value;
  try {
    value = await entry.handler(input, { paseo: paseoFor(request) });
  } catch (error) {
    return { status: 500, body: { ok: false, message: message(error) } };
  }
  const checked = await entry.contract.output.safeParseAsync(value);
  if (!checked.success) {
    console.error(`preview: ${method} answered outside its output schema:`, checked.error);
    return { status: 500, body: { ok: false, message: `Preview: ${method} returned output that does not match its contract: ${checked.error.message}` } };
  }
  return { status: 200, body: { ok: true, value } };
}

/** @param {string} hostId @param {string} method @param {import("node:http").IncomingMessage} request @param {import("node:http").ServerResponse} response */
async function answerSubscription(hostId, method, request, response) {
  const writeLine = (payload) => {
    if (!response.writableEnded) response.write(`${JSON.stringify(payload)}\n`);
  };
  const closeWith = (error) => {
    writeLine(error ? { type: "closed", error } : { type: "closed" });
    if (!response.writableEnded) response.end();
  };
  response.writeHead(200, { "content-type": "application/x-ndjson; charset=utf-8", "cache-control": "no-store" });
  const host = await hostFor(hostId);
  const entry = host.subscriptions.get(method);
  if (!entry) {
    closeWith(`Unknown plugin subscription: ${method}`);
    return;
  }
  let raw;
  try {
    raw = await readBody(request);
  } catch (error) {
    closeWith(message(error));
    return;
  }
  let input;
  try {
    input = await entry.contract.input.parseAsync(raw);
  } catch (error) {
    closeWith(message(error));
    return;
  }
  try {
    checkAllowed(input);
  } catch (error) {
    closeWith(message(error));
    return;
  }

  const controller = new AbortController();
  const { signal } = controller;
  response.on("close", () => {
    if (!response.writableEnded) controller.abort();
  });

  let acknowledged = false;
  /** @type {unknown[]} */
  const pendingEvents = [];
  const push = async (event) => {
    if (signal.aborted) return;
    entry.contract.event.parse(event);
    if (!acknowledged) {
      pendingEvents.push(event);
      return;
    }
    writeLine({ type: "event", event });
  };

  let result;
  try {
    result = entry.handler(input, { paseo: paseoFor(request), push, signal });
  } catch (error) {
    controller.abort();
    closeWith(message(error));
    return;
  }
  acknowledged = true;
  writeLine({ type: "ready" });
  for (const event of pendingEvents) {
    if (!signal.aborted) writeLine({ type: "event", event });
  }
  pendingEvents.length = 0;

  if (result && typeof result.then === "function") {
    try {
      await result;
      if (!signal.aborted) closeWith();
    } catch (error) {
      if (!signal.aborted) closeWith(message(error));
    }
  } else {
    signal.addEventListener("abort", () => {
      if (!response.writableEnded) response.end();
    }, { once: true });
  }
}

const server = createServer(async (request, response) => {
  const send = (status, type, content) => {
    response.writeHead(status, { "content-type": type, "cache-control": "no-store" });
    response.end(content);
  };
  try {
    const { pathname } = new URL(request.url ?? "/", "http://127.0.0.1");
    const rpc = /^\/rpc\/([^/]+)\/([^/]+)$/.exec(pathname);
    const sub = /^\/sub\/([^/]+)\/([^/]+)$/.exec(pathname);
    if (request.method === "POST" && rpc) {
      const result = await answerRpc(decodeURIComponent(rpc[1]), decodeURIComponent(rpc[2]), request);
      // Always HTTP 200: a failed RPC is the plugin's answer, not a transport failure (and the browser would log a
      // non-2xx response as a console error). The intended status travels in a header for debugging.
      response.setHeader("x-preview-status", String(result.status));
      send(200, "application/json", JSON.stringify(result.body));
    } else if (request.method === "POST" && sub) {
      await answerSubscription(decodeURIComponent(sub[1]), decodeURIComponent(sub[2]), request, response);
    } else if (request.method === "GET" && pathname === "/healthz") {
      send(200, "text/plain", "ok");
    } else if (request.method === "GET" && Object.hasOwn(pages, pathname)) {
      const [file, type] = pages[pathname];
      send(200, type, readFileSync(join(here, file)));
    } else {
      send(404, "text/plain", "Not found");
    }
  } catch (error) {
    console.error(error);
    if (!response.headersSent) send(500, "application/json", JSON.stringify({ ok: false, message: message(error) }));
  }
});

server.listen(port, "127.0.0.1", () => {
  const example = allowedRoot ?? process.cwd();
  console.log(`preview: http://127.0.0.1:${port}/?cwd=${encodeURIComponent(example)}${allowedRoot ? ` (RPCs limited to ${allowedRoot})` : ""}`);
});
