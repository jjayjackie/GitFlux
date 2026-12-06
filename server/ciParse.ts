import { CI_RECENT_RUNS_PER_PAGE, CI_RUN_NAME_MAX, CI_RUN_URL_MAX, CI_RUNS_MAX } from "../shared/limits.ts";
import type { CiRun, CiState, CiStatus } from "../shared/rpc/ci.ts";
import { hashSchema } from "../shared/schemas.ts";
import { redact } from "./core/sanitize.ts";

export interface CiForge {
  host: "github.com" | "gitlab.com";
  project: string;
}

/** Recognise HTTPS, SSH and scp-style fetch URLs for the public forges. */
export function ciForge(remote: string): CiForge | null {
  const scp = /^(?:[\w.-]+@)?(github\.com|gitlab\.com):([^/].*)$/i.exec(remote);
  let url: URL;
  try {
    url = new URL(scp ? `ssh://${scp[1]}/${scp[2]}` : remote);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "ssh:") return null;
  if (url.password || (url.protocol === "https:" && url.username) || url.search || url.hash || url.port) return null;
  const host = url.hostname.toLowerCase();
  if (host !== "github.com" && host !== "gitlab.com") return null;
  const parts = url.pathname.replace(/^\//, "").replace(/\/$/, "").replace(/\.git$/, "").split("/");
  if (parts.length < 2 || (host === "github.com" && parts.length !== 2)) return null;
  if (!parts.every((part) => /^[\w.-]+$/.test(part) && part !== "." && part !== ".." && redact(part) === part)) return null;
  return { host, project: parts.join("/") };
}

/** Status names returned by GitHub Actions and GitLab pipelines. */
function runState(status: unknown): CiState {
  switch (status) {
    case "success":
      return "success";
    case "failure":
    case "failed":
    case "timed_out":
    case "startup_failure":
    case "action_required":
    case "stale":
      return "failure";
    case "requested":
    case "waiting":
    case "queued":
    case "in_progress":
    case "created":
    case "pending":
    case "running":
    case "preparing":
    case "manual":
    case "scheduled":
    case "waiting_for_resource":
    case "waiting_for_callback":
    case "canceling":
      return "pending";
    default:
      return "neutral";
  }
}

const PRIORITY: readonly CiState[] = ["failure", "pending", "success", "neutral"];

function parseCiRuns(forge: CiForge, stdout: string, onlyHash?: string) {
  const payload: unknown = JSON.parse(stdout);
  const github = forge.host === "github.com";
  const response = payload as { workflow_runs?: unknown; total_count?: unknown } | null;
  const entries: unknown = github ? response?.workflow_runs : payload;
  if (!Array.isArray(entries)) throw new Error("Invalid CI response");
  const totalCount = typeof response?.total_count === "number" ? response.total_count : undefined;
  const byHash = new Map<string, { runs: CiRun[]; truncated: boolean }>();
  const base = `https://${forge.host}/${forge.project}${github ? "/actions/runs" : "/-/pipelines"}`;
  for (const entry of entries) {
    if (!entry || typeof entry !== "object") continue;
    const run = entry as { id?: unknown; name?: unknown; sha?: unknown; head_sha?: unknown; conclusion?: unknown; status?: unknown };
    const hash = github ? run.head_sha : run.sha;
    if (typeof hash !== "string" || (onlyHash === undefined ? !hashSchema.safeParse(hash).success : hash !== onlyHash)) continue;
    if (typeof run.id !== "number" || !Number.isSafeInteger(run.id) || run.id < 1) continue;
    const url = `${base}/${run.id}`;
    if (url.length > CI_RUN_URL_MAX) continue;
    let group = byHash.get(hash);
    if (!group) {
      group = { runs: [], truncated: false };
      byHash.set(hash, group);
    }
    if (group.truncated || group.runs.some((item) => item.id === run.id)) continue;
    if (group.runs.length === CI_RUNS_MAX) {
      group.truncated = true;
      continue;
    }
    const name = typeof run.name === "string" ? redact(run.name).trim().slice(0, CI_RUN_NAME_MAX) || null : null;
    const state = runState(github && run.status === "completed" ? run.conclusion : run.status);
    group.runs.push({ id: run.id, name, state, url });
  }
  const statuses = new Map<string, CiStatus>();
  for (const [hash, { runs, truncated }] of byHash) {
    const state = PRIORITY.find((state) => runs.some((run) => run.state === state)) ?? "neutral";
    const filteredPageCut = hash === onlyHash && github && totalCount !== undefined && totalCount > CI_RUNS_MAX;
    statuses.set(hash, { hash, state, runs, truncated: truncated || filteredPageCut });
  }
  return { statuses, totalCount, count: entries.length };
}

/** Parse only the fields needed by the UI. Links are made from the validated forge and numeric run ID. */
export function parseCiStatus(forge: CiForge, hash: string, stdout: string): CiStatus | null {
  return parseCiRuns(forge, stdout, hash).statuses.get(hash) ?? null;
}

export function parseCiBatch(forge: CiForge, stdout: string): { statuses: ReadonlyMap<string, CiStatus>; hasMore: boolean } {
  const { statuses, totalCount, count } = parseCiRuns(forge, stdout);
  // GitLab's JSON response has no total; a full page may have more pipelines behind it.
  const hasMore = totalCount === undefined ? count >= CI_RECENT_RUNS_PER_PAGE : totalCount > count;
  return { statuses, hasMore };
}
