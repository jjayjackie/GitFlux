// The commits the graph has loaded for a repository, by hash: every cached page of its log (git.history.log), read
// reactively from the host's query cache without asking git again. The dialogs and the commit details use it for
// subjects, parents and ancestry where it has them.

import { useQueryClient } from "@tanstack/react-query";
import { useCallback, useMemo, useRef, useSyncExternalStore } from "react";
import type { Log } from "../../../shared/rpc/history.ts";
import type { Commit } from "../../../shared/schemas.ts";
import { useHost } from "../../state/host.ts";
import { keys } from "../../state/keys.ts";

function logDataSignature(queryClient: ReturnType<typeof useQueryClient>, prefix: readonly unknown[]): string {
  const queries = queryClient.getQueryCache().findAll({ queryKey: prefix });
  if (queries.length === 0) return "";
  return queries
    .map((query) => `${query.queryHash}:${query.state.dataUpdatedAt}:${query.state.data === undefined ? 0 : 1}`)
    .sort()
    .join("|");
}

export function useLoadedCommits(cwd: string): ReadonlyMap<string, Commit> {
  const queryClient = useQueryClient();
  const { id } = useHost();
  const versionRef = useRef(0);
  const sigRef = useRef("");
  const subscribe = useCallback(
    (onStoreChange: () => void) => {
      const prefix = keys.log(id, cwd);
      sigRef.current = logDataSignature(queryClient, prefix);
      return queryClient.getQueryCache().subscribe((event) => {
        const key = event.query.queryKey;
        if (!prefix.every((part, index) => key[index] === part)) return;
        if (event.type !== "added" && event.type !== "removed" && event.type !== "updated") return;
        const nextSig = logDataSignature(queryClient, prefix);
        if (nextSig === sigRef.current) return;
        sigRef.current = nextSig;
        versionRef.current += 1;
        onStoreChange();
      });
    },
    [queryClient, id, cwd],
  );
  const version = useSyncExternalStore(
    subscribe,
    () => versionRef.current,
    () => versionRef.current,
  );
  return useMemo(() => {
    void version;
    const map = new Map<string, Commit>();
    for (const [, data] of queryClient.getQueriesData<Log>({ queryKey: keys.log(id, cwd) })) {
      for (const commit of data?.commits ?? []) if (!map.has(commit.hash)) map.set(commit.hash, commit);
    }
    return map;
  }, [queryClient, id, cwd, version]);
}
