// The commits the graph has loaded for a repository, by hash: every cached page of its log (git.history.log), read
// reactively from the host's query cache without asking git again. The dialogs and the commit details use it for
// subjects, parents and ancestry where it has them.

import { useQueryClient } from "@tanstack/react-query";
import { useCallback, useMemo, useRef, useSyncExternalStore } from "react";
import type { Log } from "../../../shared/rpc/history.ts";
import type { Commit } from "../../../shared/schemas.ts";
import { useHost } from "../../state/host.ts";
import { keys } from "../../state/keys.ts";

export function useLoadedCommits(cwd: string): ReadonlyMap<string, Commit> {
  const queryClient = useQueryClient();
  const { id } = useHost();
  const versionRef = useRef(0);
  const subscribe = useCallback(
    (onStoreChange: () => void) => {
      const prefix = keys.log(id, cwd);
      return queryClient.getQueryCache().subscribe((event) => {
        const key = event.query.queryKey;
        if (prefix.every((part, index) => key[index] === part)) {
          versionRef.current += 1;
          onStoreChange();
        }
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
