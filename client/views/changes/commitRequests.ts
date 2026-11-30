// How the `commit` command (Ctrl/Cmd+Enter, the Command Center's "Commit") reaches the commit composer. The command is
// handled by views/toolbar/SyncActions.tsx, which is always mounted; the composer is drawn only while the Changes pane
// is (not on the narrow layout's Graph tab, not while the pane is folded). So:
//   - a mounted composer of the repository takes the request: it commits when its message and the repository allow a
//     commit, and otherwise puts the cursor in the message box;
//   - with none mounted, SyncActions shows the Changes pane and the request waits (PENDING_MS) for the composer that
//     then mounts, which puts the cursor in its box (or commits, by the same rule).
// Keyed `hostId \0 cwd` (architecture §6). Pure (no React): unit-tested.

/** How long a request waits for a composer to mount. */
export const PENDING_MS = 5_000;

const composers = new Map<string, (() => void)[]>();
const pending = new Map<string, number>();
const aiGenerators = new Map<string, (() => void)[]>();
const pendingAi = new Map<string, number>();

const scope = (hostId: string, cwd: string) => `${hostId}\u0000${cwd}`;

function registerTarget(
  targets: Map<string, (() => void)[]>,
  waiting: Map<string, number>,
  hostId: string,
  cwd: string,
  take: () => void,
  now: number,
): () => void {
  const key = scope(hostId, cwd);
  targets.set(key, [...(targets.get(key) ?? []), take]);
  const asked = waiting.get(key);
  if (asked !== undefined) {
    waiting.delete(key);
    if (now - asked < PENDING_MS) take();
  }
  return () => {
    const rest = (targets.get(key) ?? []).filter((other) => other !== take);
    if (rest.length === 0) targets.delete(key);
    else targets.set(key, rest);
  };
}

function dispatchTarget(
  targets: Map<string, (() => void)[]>,
  waiting: Map<string, number>,
  hostId: string,
  cwd: string,
  now: number,
): boolean {
  const key = scope(hostId, cwd);
  const list = targets.get(key);
  if (list && list.length > 0) {
    list[list.length - 1]();
    return true;
  }
  waiting.set(key, now);
  return false;
}

/** A composer of `cwd` takes commit requests while mounted; returns the remover. A request waiting for one is handed over. */
export function registerComposer(hostId: string, cwd: string, take: () => void, now = Date.now()): () => void {
  return registerTarget(composers, pending, hostId, cwd, take, now);
}

/** Asks the most recently mounted composer of `cwd` to commit. False when none is mounted: the request then waits. */
export function requestCommit(hostId: string, cwd: string, now = Date.now()): boolean {
  return dispatchTarget(composers, pending, hostId, cwd, now);
}

/** An AI commit bar of `cwd` takes generate requests while mounted; returns the remover. A waiting request is handed over. */
export function registerAiGenerator(hostId: string, cwd: string, take: () => void, now = Date.now()): () => void {
  return registerTarget(aiGenerators, pendingAi, hostId, cwd, take, now);
}

/** Asks the most recently mounted AI commit bar of `cwd` to generate (or cancel if running). False when unmounted. */
export function requestAiGenerate(hostId: string, cwd: string, now = Date.now()): boolean {
  return dispatchTarget(aiGenerators, pendingAi, hostId, cwd, now);
}

/** Forgets one host's composers, AI generators and waiting requests, or everything. */
export function clearCommitRequests(hostId?: string): void {
  if (hostId === undefined) {
    composers.clear();
    pending.clear();
    aiGenerators.clear();
    pendingAi.clear();
    return;
  }
  const prefix = `${hostId}\u0000`;
  for (const key of [...composers.keys()]) if (key.startsWith(prefix)) composers.delete(key);
  for (const key of [...pending.keys()]) if (key.startsWith(prefix)) pending.delete(key);
  for (const key of [...aiGenerators.keys()]) if (key.startsWith(prefix)) aiGenerators.delete(key);
  for (const key of [...pendingAi.keys()]) if (key.startsWith(prefix)) pendingAi.delete(key);
}
