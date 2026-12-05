import { CI_RUN_NAME_MAX, CI_RUN_URL_MAX, CI_RUNS_MAX } from "../shared/limits.ts";
import type { CiRun, CiState, CiStatus } from "../shared/rpc/ci.ts";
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

/** Parse only the fields needed by the UI. Links are made from the validated forge and numeric run ID. */
export function parseCiStatus(forge: CiForge, hash: string, stdout: string): CiStatus | null {
  const payload: unknown = JSON.parse(stdout);
  const github = forge.host === "github.com";
  const response = payload as { workflow_runs?: unknown; total_count?: unknown } | null;
  const entries: unknown = github ? response?.workflow_runs : payload;
  if (!Array.isArray(entries)) throw new Error("Invalid CI response");
  const runs: CiRun[] = [];
  const ids = new Set<number>();
  const stateTotals = new Set<CiState>();
  const base = `https://${forge.host}/${forge.project}${github ? "/actions/runs" : "/-/pipelines"}`;
  let truncated = github && typeof response?.total_count === "number" && response.total_count > CI_RUNS_MAX;
  for (const entry of entries) {
    if (!entry || typeof entry !== "object") continue;
    const run = entry as { id?: unknown; name?: unknown; sha?: unknown; head_sha?: unknown; conclusion?: unknown; status?: unknown };
    if ((github ? run.head_sha : run.sha) !== hash) continue;
    if (typeof run.id !== "number" || !Number.isSafeInteger(run.id) || run.id < 1 || ids.has(run.id)) continue;
    const url = `${base}/${run.id}`;
    if (url.length > CI_RUN_URL_MAX) continue;
    if (runs.length === CI_RUNS_MAX) {
      truncated = true;
      break;
    }
    ids.add(run.id);
    const name = typeof run.name === "string" ? redact(run.name).trim().slice(0, CI_RUN_NAME_MAX) || null : null;
    const state = runState(github && run.status === "completed" ? run.conclusion : run.status);
    runs.push({ id: run.id, name, state, url });
    stateTotals.add(state);
  }
  if (!runs.length) return null;
  return { hash, state: PRIORITY.find((state) => stateTotals.has(state)) ?? "neutral", runs, truncated };
}
