import {
  CI_CACHE_MAX,
  CI_CACHE_TTL_MS,
  CI_FALLBACK_SHA_MAX,
  CI_PARALLEL_MAX,
  CI_RECENT_RUNS_PER_PAGE,
  CI_RETRY_TTL_MS,
  CI_RUNS_MAX,
  CI_TOOL_OUTPUT_MAX,
  CI_TOOL_TIMEOUT_MS,
} from "../shared/limits.ts";
import { ciStatusRpc, type CiStatus } from "../shared/rpc/ci.ts";
import { ciForge, parseCiBatch, parseCiStatus, type CiForge } from "./ciParse.ts";
import { gitEnv } from "./core/env.ts";
import { isGitError } from "./core/errors.ts";
import { mapLimit, runTool } from "./core/exec.ts";
import { handle, type Registrar, type ServerDeps } from "./core/handler.ts";
import { parseRemotes } from "./remote.ts";

type Result<T> = { kind: "ok"; data: T } | { kind: "unavailable" } | { kind: "retryable" };

function unavailable(error: unknown): boolean {
  if (!isGitError(error) || error.code !== "UNKNOWN") return false;
  const { detail } = error;
  if (/rate limit|too many requests/i.test(detail)) return false;
  const missingCli = /^(?:gh|glab) was not found$/i.test(detail);
  const denied = /\b(?:HTTP (?:401|403|404)|401 Unauthorized|403 Forbidden|404 (?:\w+ )?Not Found)\b/i.test(detail);
  const authRequired = /\b(?:gh|glab) auth login\b|not logged in|authentication (?:required|failed)/i.test(detail);
  return missingCli || denied || authRequired;
}

async function fetchCi<T>(cwd: string, forge: CiForge, parse: (stdout: string) => T, hash?: string): Promise<Result<T>> {
  const github = forge.host === "github.com";
  const query = hash === undefined
    ? `per_page=${CI_RECENT_RUNS_PER_PAGE}`
    : `${github ? "head_sha" : "sha"}=${hash}&per_page=${CI_RUNS_MAX + 1}`;
  const endpoint = github
    ? `repos/${forge.project}/actions/runs?${query}`
    : `projects/${encodeURIComponent(forge.project)}/pipelines?${query}`;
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
    return { kind: "ok", data: parse(stdout) };
  } catch (error) {
    return unavailable(error) ? { kind: "unavailable" } : { kind: "retryable" };
  }
}

function createCiCache<T>() {
  const cache = new Map<string, { expires: number; result: Result<T> }>();
  const inFlight = new Map<string, Promise<Result<T>>>();
  const read = (key: string): Result<T> | undefined => {
    const cached = cache.get(key);
    if (cached && cached.expires > Date.now()) return cached.result;
    cache.delete(key);
    return undefined;
  };
  const lookup = (key: string, fetch: () => Promise<Result<T>>): Promise<Result<T>> => {
    const active = inFlight.get(key);
    if (active) return active;
    const cached = read(key);
    if (cached) return Promise.resolve(cached);
    const request = fetch().then((result) => {
      if (cache.size >= CI_CACHE_MAX) {
        const oldest = cache.keys().next();
        if (!oldest.done) cache.delete(oldest.value);
      }
      const ttl = result.kind === "retryable" ? CI_RETRY_TTL_MS : CI_CACHE_TTL_MS;
      cache.set(key, { expires: Date.now() + ttl, result });
      return result;
    }).finally(() => inFlight.delete(key));
    inFlight.set(key, request);
    return request;
  };
  return { read, lookup };
}

export function register(server: Registrar, deps: ServerDeps): void {
  const recent = createCiCache<ReturnType<typeof parseCiBatch>>();
  const bySha = createCiCache<CiStatus | null>();

  handle(server, deps, ciStatusRpc, { kind: "read", lock: false }, async ({ hashes }, ctx) => {
    const remoteOutput = await ctx.git(["remote", "-v"], { timeoutMs: CI_TOOL_TIMEOUT_MS }).then(({ stdout }) => stdout, () => null);
    if (remoteOutput === null) return { statuses: [], retryable: true as const };
    const remotes = parseRemotes(remoteOutput);
    const configured = remotes.map((remote) => ({ name: remote.name, forge: ciForge(remote.fetchUrl) })).filter((remote) => remote.forge !== null);
    const forge = configured.find((remote) => remote.name === "origin")?.forge ?? configured[0]?.forge;
    if (!forge) return { statuses: [] };

    const forgeKey = `${ctx.cwd}\0${forge.host}/${forge.project}`;
    const batch = await recent.lookup(forgeKey, () => fetchCi(ctx.cwd, forge, (stdout) => parseCiBatch(forge, stdout)));
    if (batch.kind === "unavailable") return { statuses: [] };
    if (batch.kind === "retryable") return { statuses: [], retryable: true as const };

    const requested = [...new Set(hashes)];
    const byHash = new Map(batch.data.statuses);
    let retryable = false;
    let partial = false;
    if (batch.data.hasMore) {
      const addFallback = (hash: string, result: Result<CiStatus | null>) => {
        if (result.kind === "ok" && result.data) byHash.set(hash, result.data);
        if (result.kind === "retryable") retryable = true;
      };
      const misses: string[] = [];
      for (const hash of requested) {
        if (byHash.has(hash)) continue;
        const cached = bySha.read(`${forgeKey}\0${hash}`);
        if (cached) addFallback(hash, cached);
        else if (misses.length < CI_FALLBACK_SHA_MAX) misses.push(hash);
        else partial = true;
      }
      await mapLimit(misses, CI_PARALLEL_MAX, async (hash) => {
        const result = await bySha.lookup(`${forgeKey}\0${hash}`, () => fetchCi(ctx.cwd, forge, (stdout) => parseCiStatus(forge, hash, stdout), hash));
        addFallback(hash, result);
      });
    }
    const statuses = requested.flatMap((hash) => byHash.get(hash) ?? []);
    return {
      statuses,
      ...(retryable ? { retryable: true as const } : {}),
      ...(partial ? { partial: true as const } : {}),
    };
  });
}
