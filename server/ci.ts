import {
  CI_CACHE_MAX,
  CI_CACHE_TTL_MS,
  CI_PARALLEL_MAX,
  CI_RUNS_MAX,
  CI_TOOL_OUTPUT_MAX,
  CI_TOOL_TIMEOUT_MS,
} from "../shared/limits.ts";
import { ciStatusRpc, type CiStatus } from "../shared/rpc/ci.ts";
import { ciForge, parseCiStatus, type CiForge } from "./ciParse.ts";
import { gitEnv } from "./core/env.ts";
import { mapLimit, runTool } from "./core/exec.ts";
import { handle, type Registrar, type ServerDeps } from "./core/handler.ts";
import { parseRemotes } from "./remote.ts";

/** Undefined is an unavailable tool or forge. Null is a successful lookup with no runs. */
type Result = CiStatus | null | undefined;

async function fetchStatus(cwd: string, forge: CiForge, hash: string): Promise<Result> {
  const github = forge.host === "github.com";
  const endpoint = github
    ? `repos/${forge.project}/actions/runs?head_sha=${hash}&per_page=${CI_RUNS_MAX + 1}`
    : `projects/${encodeURIComponent(forge.project)}/pipelines?sha=${hash}&per_page=${CI_RUNS_MAX + 1}`;
  try {
    const { stdout } = await runTool(github ? "gh" : "glab", ["api", "--hostname", forge.host, "--method", "GET", endpoint], {
      cwd,
      timeoutMs: CI_TOOL_TIMEOUT_MS,
      maxBytes: CI_TOOL_OUTPUT_MAX,
      env: gitEnv("read", {
        extra: github
          ? { GH_PROMPT_DISABLED: "1", GH_NO_UPDATE_NOTIFIER: "1", GH_TELEMETRY: "false", GH_DEBUG: undefined, DEBUG: undefined }
          : { GLAB_NO_PROMPT: "1", GLAB_SEND_TELEMETRY: "0", GLAB_DEBUG: "0" },
      }),
    });
    return parseCiStatus(forge, hash, stdout);
  } catch {
    return undefined;
  }
}

export function register(server: Registrar, deps: ServerDeps): void {
  const cache = new Map<string, { expires: number; result: Promise<Result> }>();
  const unavailable = new Map<string, number>();
  const lookup = (cwd: string, forge: CiForge, forgeKey: string, hash: string) => {
    const key = `${forgeKey}\0${hash}`;
    const now = Date.now();
    const cached = cache.get(key);
    if (cached && cached.expires > now) return cached.result;
    cache.delete(key);
    if (cache.size >= CI_CACHE_MAX) {
      const oldest = cache.keys().next();
      if (!oldest.done) cache.delete(oldest.value);
    }
    const result = fetchStatus(cwd, forge, hash);
    cache.set(key, { expires: now + CI_CACHE_TTL_MS, result });
    return result;
  };

  handle(server, deps, ciStatusRpc, { kind: "read", lock: false }, async ({ hashes }, ctx) => {
    const remoteOutput = await ctx.git(["remote", "-v"], { timeoutMs: CI_TOOL_TIMEOUT_MS }).then(({ stdout }) => stdout, () => "");
    const remotes = parseRemotes(remoteOutput);
    const configured = remotes.map((remote) => ({ name: remote.name, forge: ciForge(remote.fetchUrl) })).filter((remote) => remote.forge !== null);
    const forge = configured.find((remote) => remote.name === "origin")?.forge ?? configured[0]?.forge;
    if (!forge) return { statuses: [] };

    const forgeKey = `${ctx.cwd}\0${forge.host}/${forge.project}`;
    const unavailableUntil = unavailable.get(forgeKey);
    if (unavailableUntil !== undefined) {
      if (unavailableUntil > Date.now()) return { statuses: [] };
      unavailable.delete(forgeKey);
    }

    const [first, ...rest] = new Set(hashes);
    if (!first) return { statuses: [] };
    const initial = await lookup(ctx.cwd, forge, forgeKey, first);
    if (initial === undefined) {
      if (unavailable.size >= CI_CACHE_MAX && !unavailable.has(forgeKey)) {
        const oldest = unavailable.keys().next();
        if (!oldest.done) unavailable.delete(oldest.value);
      }
      unavailable.set(forgeKey, Date.now() + CI_CACHE_TTL_MS);
      return { statuses: [] };
    }
    const results = await mapLimit(rest, CI_PARALLEL_MAX, (hash) => lookup(ctx.cwd, forge, forgeKey, hash));
    return { statuses: [initial, ...results].filter((status): status is CiStatus => status != null) };
  });
}
