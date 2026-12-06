// The Graph pane, bottom of the centre column (architecture §9): the commit graph with lanes and refs, search (message,
// author, hash, path, content) and filters, paging, multi-selection, and every action on a commit in its menu.
// layout/Panel.tsx renders `GraphView` with these props (keyed by `cwd`).
//
// Adapted from upstream's History (paseo-source-control: client/Panel.tsx) and graph (paseo-source-control: client/Graph.tsx): the lanes
// (./lanes.ts), the rows of changes to pull and to push (./pending.ts), the hover card and the ref colours are
// upstream's; reading the history again whenever HEAD or a ref moves is upstream's too. With a search or a filter the
// list is flat: the lanes of a filtered history would join commits that are not parent and child.
//
// The pane folds: `usePane("graph")` says whether, and the heading toggles it. The graph's scope, search and filters are
// kept with the tab in `useView().view.graph`.

import { useQueryClient } from "@tanstack/react-query";
import { useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { ReactNode, RefObject } from "react";
import { Pressable, View } from "react-native";
import type { GestureResponderEvent, PressableStateCallbackType, TextInput as NativeTextInput } from "react-native";
import { CI_CACHE_MAX, CI_CACHE_TTL_MS, CI_RETRY_TTL_MS, LOG_PAGE, LOG_PAGE_MAX } from "../../../shared/limits.ts";
import { ciStatusRpc, type CiStatus } from "../../../shared/rpc/ci.ts";
import { historyLogRpc, isFilterEmpty } from "../../../shared/rpc/history.ts";
import type { Log, LogFilter, LogScope } from "../../../shared/rpc/history.ts";
import type { Commit } from "../../../shared/schemas.ts";
import { SnapshotsDialog } from "../../dialogs/history/SnapshotsDialog.tsx";
import { useT } from "../../i18n/messages.ts";
import { NarrowTabActionsContext, useLayoutMode, usePane } from "../../layout/pane.ts";
import { useFormatTime } from "../../state/format.ts";
import { useHost } from "../../state/host.ts";
import { keys } from "../../state/keys.ts";
import { usePrefs } from "../../state/prefs.ts";
import { useGitQuery, useInvalidateRepo } from "../../state/rpc.ts";
import { useCommand, useDetail, useDispatch } from "../../state/selection.ts";
import { useView } from "../../state/view.ts";
import { Button } from "../../ui/Button.tsx";
import * as codicon from "../../ui/codicons.ts";
import { useDialogs } from "../../ui/Dialog.tsx";
import { EmptyState } from "../../ui/EmptyState.tsx";
import { ErrorNotice } from "../../ui/ErrorNotice.tsx";
import { separator } from "../../ui/floating/context.ts";
import type { MenuItem } from "../../ui/floating/context.ts";
import { CardArea } from "../../ui/floating/HoverCard.tsx";
import { MoreButton, useMenu } from "../../ui/floating/Menu.tsx";
import { useHint } from "../../ui/floating/Tooltip.tsx";
import { Glyph } from "../../ui/Glyph.tsx";
import { IconButton } from "../../ui/IconButton.tsx";
import { List } from "../../ui/List.tsx";
import type { ListProps } from "../../ui/List.tsx";
import { SearchField } from "../../ui/SearchField.tsx";
import { Heading } from "../../ui/Section.tsx";
import { T } from "../../ui/Text.tsx";
import { useTheme } from "../../ui/theme.ts";
import { ciWindow, type VisibleRange } from "./ciWindow.ts";
import { useCommitActions, useRepoStatus } from "./commitActions.ts";
import type { CommitTarget } from "./commitActions.ts";
import { CommitRow } from "./CommitRow.tsx";
import { layout } from "./lanes.ts";
import { ancestry, EMPTY_SELECTION, newestFirst, oldestFirst, pressMode, pruneSelection, select, shortHash, targetsOf, widestRail } from "./model.ts";
import type { Followed, GraphSelection } from "./model.ts";
import { withPending } from "./pending.ts";
import type { Row } from "./pending.ts";
import { useGraphOnly, shortRef } from "./only.ts";
import { MOST_LANES } from "./Rails.tsx";

export interface GraphViewProps {
  /** The selected repository's root. */
  cwd: string;
}

type Field = NonNullable<LogFilter["field"]>;
const FIELDS: readonly Field[] = ["message", "author", "hash", "path", "content"];
const FIELD_LABELS = {
  message: "graph.field.message",
  author: "graph.field.author",
  hash: "graph.field.hash",
  path: "graph.field.path",
  content: "graph.field.content",
} as const;

const NONE: readonly Commit[] = [];
const INITIAL_CI_RANGE: VisibleRange = [0, 0];

export function GraphView({ cwd }: GraphViewProps) {
  const { t } = useT();
  const pane = usePane("graph");
  const search = useRef<NativeTextInput>(null);
  // Asked to focus the search while folded or collapsed in narrow mode: reveal, then focus once mounted.
  const [focusToken, setFocusToken] = useState(0);
  useCommand(["focus-search"], (command) => {
    if (command.type !== "focus-search" || command.area !== "graph") return false; // another area's: pass it on
    if (pane.collapsed) pane.toggle();
    setFocusToken((n) => n + 1);
  });
  return (
    <View testID="ag-graph" style={{ flex: 1, minHeight: 0 }}>
      {pane.titled && <Heading title={t("shell.graph")} collapsed={pane.collapsed} onToggle={pane.toggle} collapsible={pane.collapsible} testID="ag-pane-graph" />}
      {!pane.collapsed && <Graph key={cwd} cwd={cwd} searchRef={search} focusToken={focusToken} />}
    </View>
  );
}

function Graph({ cwd, searchRef, focusToken }: { cwd: string; searchRef: RefObject<NativeTextInput | null>; focusToken: number }) {
  const th = useTheme();
  const { t } = useT();
  const narrow = useLayoutMode() === "narrow";
  const setNarrowTabActions = useContext(NarrowTabActionsContext);
  const [paneWidth, setPaneWidth] = useState(0);
  // Adapt row and header density to the Graph pane's own width so dragging a wide split narrow protects subject & CI.
  const compactRows = narrow || (paneWidth > 0 && paneWidth < 520);
  const compactHeader = narrow || (paneWidth > 0 && paneWidth < 420);
  const { view, setView } = useView();
  const { prefs } = usePrefs();
  const dialogs = useDialogs();
  const host = useHost();
  const queryClient = useQueryClient();
  const invalidateRepo = useInvalidateRepo();
  const formatTime = useFormatTime();
  const [detail, setDetail] = useDetail();
  const dispatch = useDispatch();
  const status = useRepoStatus(cwd);
  const actions = useCommitActions(cwd);
  const fieldAnchor = useRef<View>(null);
  const fieldHint = useHint(t("graph.field.label"));
  const [searchOpen, setSearchOpen] = useState(() => view.graph.search !== "");
  const handledFocus = useRef(0);

  useEffect(() => {
    if (focusToken <= handledFocus.current) return;
    handledFocus.current = focusToken;
    if (narrow) {
      setSearchOpen(true);
      setTimeout(() => searchRef.current?.focus(), 0);
    } else {
      searchRef.current?.focus();
    }
  }, [focusToken, narrow, searchRef]);

  const graph = view.graph;
  const showNarrowSearch = searchOpen || graph.search !== "";
  const scope = graph.scope ?? prefs.graphScope;
  // "Show only this branch" (a ref's menu): the history of the refs chosen in this repository, instead of the scope.
  const only = useGraphOnly(cwd);
  const logScope = useMemo<LogScope>(() => (only.refs === null ? scope : { refs: [...only.refs] }), [only.refs, scope]);
  const scopeKey = only.refs === null ? scope : only.refs.join("\u0000");
  const text = graph.search.trim();
  const filter = useMemo<LogFilter | undefined>(() => {
    if (text === "" && !graph.noMerges) return undefined;
    return text === "" ? { field: graph.field, noMerges: graph.noMerges } : { text, field: graph.field, noMerges: graph.noMerges };
  }, [text, graph.field, graph.noMerges]);
  const filtered = !isFilterEmpty(filter);
  const filterKey = JSON.stringify(filter ?? null);

  const head = status.data?.head ?? null;
  const branch = status.data?.branch ?? null;
  const ready = status.data !== undefined && head !== null;
  const stamp = `${head ?? ""}\u0000${status.data?.refs ?? ""}`;
  const queryEpochKey = `${cwd}\u0000${scopeKey}\u0000${filterKey}\u0000${stamp}`;

  // Incremental skip-based paging: each "Load more" reads only the next LOG_PAGE commits instead of re-fetching 0..N.
  const [page, setPage] = useState(0);
  const [accumulated, setAccumulated] = useState<{
    key: string;
    pages: ReadonlyMap<number, readonly Commit[]>;
    commits: readonly Commit[];
    sync: Log["sync"];
    more: boolean;
  }>({
    key: "",
    pages: new Map(),
    commits: NONE,
    sync: null,
    more: false,
  });

  useEffect(() => {
    setPage(0);
  }, [cwd, scopeKey, filterKey]);

  const log = useGitQuery(historyLogRpc, ready ? { cwd, scope: logScope, limit: LOG_PAGE, skip: page * LOG_PAGE, filter } : null, { keepPrevious: true });

  // Whenever HEAD or any ref moves, drop cached tail pages (skip > 0) so paging into the new history can never
  // splice pre-rewrite commits from TanStack Query's cache, and re-read page 0 against the new snapshot.
  const lastStamp = useRef(stamp);
  const epochStartedAt = useRef(0);
  const refetch = log.refetch;
  useEffect(() => {
    if (lastStamp.current === stamp) return;
    const hadPrevious = lastStamp.current !== "\u0000" && lastStamp.current !== "";
    lastStamp.current = stamp;
    if (hadPrevious) {
      epochStartedAt.current = Date.now();
      queryClient.removeQueries({
        queryKey: keys.log(host.id, cwd),
        predicate: (query) => {
          const params = query.queryKey[5] as { skip?: number } | undefined;
          return (params?.skip ?? 0) > 0;
        },
      });
    }
    if (page !== 0) {
      setPage(0);
      if (hadPrevious) void queryClient.invalidateQueries({ queryKey: keys.log(host.id, cwd) });
    } else if (ready) {
      void refetch();
    }
  }, [stamp, page, ready, refetch, queryClient, host.id, cwd]);

  // Merge newly arrived pages into the ordered page map for the active epoch.
  useEffect(() => {
    if (!ready || !log.data || log.isPlaceholderData) return;
    if (log.isFetching && log.dataUpdatedAt < epochStartedAt.current) return;
    if (page > 0 && log.dataUpdatedAt < epochStartedAt.current) return;
    const incoming = log.data;
    setAccumulated((prev) => {
      const nextPages = page === 0 || prev.key !== queryEpochKey ? new Map<number, readonly Commit[]>() : new Map(prev.pages);
      nextPages.set(page, incoming.commits);
      const seen = new Set<string>();
      const merged: Commit[] = [];
      const orderedKeys = [...nextPages.keys()].sort((a, b) => a - b);
      for (const pageIndex of orderedKeys) {
        for (const commit of nextPages.get(pageIndex) ?? NONE) {
          if (seen.has(commit.hash)) continue;
          seen.add(commit.hash);
          merged.push(commit);
        }
      }
      return {
        key: queryEpochKey,
        pages: nextPages,
        commits: merged,
        sync: page === 0 || prev.key !== queryEpochKey ? incoming.sync : prev.sync,
        more: incoming.more,
      };
    });
  }, [ready, log.data, log.isPlaceholderData, log.isFetching, log.dataUpdatedAt, page, queryEpochKey]);

  const useAccumulated = accumulated.key === queryEpochKey && accumulated.pages.size > 0;
  const commits = useAccumulated ? accumulated.commits : (log.data?.commits ?? NONE);
  const sync = useAccumulated ? accumulated.sync : (log.data?.sync ?? null);
  const more = useAccumulated ? accumulated.more : (log.data?.more ?? false);
  const names = useMemo(() => ({ branch: branch ?? (head ? shortHash(head) : ""), upstream: status.data?.upstream ?? "" }), [branch, head, status.data?.upstream]);
  // Incoming and outgoing rows belong to the current branch's history: not drawn when the graph shows other refs only.
  const limited = only.refs !== null;
  const rows = useMemo<Row[]>(() => (filtered || limited ? [...commits] : withPending(commits, sync, names)), [filtered, limited, commits, sync, names]);
  const [viewport, setViewport] = useState({ scopeKey, filterKey, range: INITIAL_CI_RANGE });
  const visibleRows = viewport.scopeKey === scopeKey && viewport.filterKey === filterKey ? viewport.range : INITIAL_CI_RANGE;
  const ciTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const trackVisible = useRef<NonNullable<ListProps<Row>["onViewableItemsChanged"]>>(({ viewableItems }) => {
    let first = Infinity;
    let last = -1;
    for (const { index } of viewableItems) {
      if (index == null) continue;
      first = Math.min(first, index);
      last = Math.max(last, index);
    }
    if (last < 0) return;
    clearTimeout(ciTimer.current);
    ciTimer.current = setTimeout(() => {
      setViewport((current) => current.range[0] === first && current.range[1] === last ? current : { ...current, range: [first, last] });
    }, 200);
  }).current;
  useEffect(() => {
    setViewport((current) => current.scopeKey === scopeKey && current.filterKey === filterKey
      ? current
      : { scopeKey, filterKey, range: INITIAL_CI_RANGE });
    return () => clearTimeout(ciTimer.current);
  }, [scopeKey, filterKey]);
  const ciHashes = useMemo(() => {
    const { start, first, end } = ciWindow(rows.length, visibleRows);
    // The server spends its older-SHA fallback budget in request order.
    const windowRows = [...rows.slice(first, end), ...rows.slice(start, first).reverse()];
    return windowRows.filter((row) => !row.pending).map((row) => row.hash);
  }, [rows, visibleRows]);
  const queryCi = prefs.showCiStatus && ready && !log.isPlaceholderData && ciHashes.length > 0;
  const ci = useGitQuery(ciStatusRpc, queryCi ? { cwd, hashes: ciHashes } : null, {
    staleTime: CI_CACHE_TTL_MS,
    refetchInterval: (data) => {
      if (data?.retryable) return CI_RETRY_TTL_MS;
      return data?.statuses.some((status) => status.state === "pending") ? CI_CACHE_TTL_MS : false;
    },
  });
  // The repository-keyed graph retains badges when the query window moves.
  const [ciByHash, setCiByHash] = useState<ReadonlyMap<string, CiStatus>>(() => new Map());
  useEffect(() => {
    if (!prefs.showCiStatus) {
      setCiByHash((current) => current.size === 0 ? current : new Map());
      return;
    }
    if (!queryCi || !ci.data) return;
    const { statuses, partial, retryable } = ci.data;
    setCiByHash((current) => {
      if (current.size === 0 && statuses.length === 0) return current;
      const next = new Map(current);
      if (!partial && !retryable) {
        for (const hash of ciHashes) next.delete(hash);
      }
      for (const status of statuses) {
        next.delete(status.hash);
        next.set(status.hash, status);
      }
      for (const hash of next.keys()) {
        if (next.size <= CI_CACHE_MAX) break;
        next.delete(hash);
      }
      return next;
    });
  }, [prefs.showCiStatus, queryCi, ci.data, ciHashes]);
  const rails = useMemo(() => (filtered ? null : layout(rows)), [filtered, rows]);
  const lanesCut = rails !== null && widestRail(rails) > MOST_LANES;
  const order = useMemo(() => rows.filter((row) => !row.pending).map((row) => row.hash), [rows]);
  const followed = useMemo<Followed>(() => ({ upstream: status.data?.upstream ?? null, base: status.data?.base ?? null, all: scope === "all" || limited }), [status.data?.upstream, status.data?.base, scope, limited]);

  const [selection, setSelection] = useState<GraphSelection>(EMPTY_SELECTION);
  useEffect(() => setSelection((current) => pruneSelection(current, order)), [order]);
  const shownHash = detail.kind === "commit" ? detail.hash : null;

  const setGraph = useCallback((patch: Partial<typeof graph>) => setView({ graph: { ...graph, ...patch } }), [setView, graph]);
  const clearFilter = () => setGraph({ search: "", noMerges: false });
  const toggleNarrowSearch = useCallback(() => {
    if (showNarrowSearch) {
      setSearchOpen(false);
      if (graph.search !== "") setGraph({ search: "" });
    } else {
      setSearchOpen(true);
      setTimeout(() => searchRef.current?.focus(), 0);
    }
  }, [showNarrowSearch, graph.search, setGraph, searchRef]);

  const press = (row: Row, event: GestureResponderEvent) => {
    if (row.pending) {
      setSelection(EMPTY_SELECTION);
      setDetail({ kind: "compare", from: row.pending.from, to: row.pending.to });
      return;
    }
    const mode = pressMode(event);
    setSelection((current) => select(current, order, row.hash, mode));
    if (mode === "single") setDetail({ kind: "commit", hash: row.hash });
  };

  const comparePair = (keys: readonly string[]) => {
    if (keys.length !== 2) return null;
    const [from, to] = oldestFirst(keys, order);
    return { from, to };
  };

  const targetOf = (row: Row): CommitTarget => {
    const keys = targetsOf(selection, row.hash);
    const inSelection = selection.keys.includes(row.hash);
    return {
      hash: row.hash,
      subject: row.subject,
      refs: row.refs,
      ancestry: filtered ? "unknown" : ancestry(commits, head, row.hash),
      picks: oldestFirst(keys, order),
      reverts: newestFirst(keys, order),
      compare: inSelection ? comparePair(selection.keys) : null,
      selection: { selected: inSelection, toggle: () => setSelection((current) => select(current, order, row.hash, "toggle")) },
    };
  };

  const fieldItems = (): MenuItem[] =>
    FIELDS.map((field) => ({ id: field, label: t(FIELD_LABELS[field]), checked: field === graph.field, onPress: () => setGraph({ field }), testID: `ag-graph-field-${field}` }));
  const fieldMenu = useMenu(fieldItems);
  const moreItems = useCallback(
    (): MenuItem[] => [
      { id: "scope", label: scope === "all" ? t("graph.scope.showCurrent") : t("graph.scope.showAll"), icon: codicon.gitBranch, onPress: () => setGraph({ scope: scope === "all" ? "current" : "all", only: null }) },
      { id: "merges", label: t("graph.noMerges"), checked: graph.noMerges, onPress: () => setGraph({ noMerges: !graph.noMerges }) },
      ...(narrow
        ? [
            separator("refresh-sep"),
            { id: "refresh", label: t("common.refresh"), icon: codicon.refresh, onPress: () => void invalidateRepo(cwd), testID: "ag-graph-refresh" },
          ]
        : []),
      separator("safety-sep"),
      { id: "snapshots", label: t("graph.snapshots"), icon: codicon.history, onPress: () => dialogs.open(SnapshotsDialog, { cwd }), testID: "ag-graph-snapshots" },
    ],
    [scope, t, graph.noMerges, narrow, invalidateRepo, cwd, dialogs, setGraph],
  );

  const searchToggleLabel = t("graph.search");
  const narrowActions = useMemo(
    () => (
      <>
        <IconButton icon="Search" label={searchToggleLabel} toggled={showNarrowSearch} onPress={toggleNarrowSearch} testID="ag-graph-filter-toggle" />
        <MoreButton items={moreItems} testID="ag-graph-more" />
      </>
    ),
    [searchToggleLabel, showNarrowSearch, toggleNarrowSearch, moreItems],
  );
  useLayoutEffect(() => {
    if (!narrow || !setNarrowTabActions) return;
    setNarrowTabActions(narrowActions);
  }, [narrow, narrowActions, setNarrowTabActions]);
  useLayoutEffect(() => {
    if (!narrow || !setNarrowTabActions) return;
    return () => setNarrowTabActions(null);
  }, [narrow, setNarrowTabActions]);

  const capped = !filtered && more && commits.length >= LOG_PAGE_MAX;
  const footer = filtered && more ? (
    <T size={th.small} tone="muted" style={{ padding: th.space.md }}>
      {t("graph.searchCapped", { count: commits.length })}
    </T>
  ) : capped ? (
    <T size={th.small} tone="muted" style={{ padding: th.space.md }}>
      {t("graph.capped", { count: LOG_PAGE_MAX })}
    </T>
  ) : undefined;

  const header = narrow ? (
    showNarrowSearch ? (
      <View style={{ flexDirection: "row", alignItems: "center", gap: th.space.xs, paddingHorizontal: th.space.md, paddingVertical: th.space.xs, borderBottomWidth: 1, borderColor: th.c.border }}>
        <SearchField
          ref={searchRef}
          label={t("graph.search")}
          placeholder={t("graph.searchIn", { field: t(FIELD_LABELS[graph.field]) })}
          value={graph.search}
          onChange={(search) => setGraph({ search })}
          debounceMs={300}
          count={filtered && log.data ? t("common.results", { count: commits.length }) : undefined}
          style={{ flex: 1, minWidth: 80 }}
          testID="ag-graph-search"
        />
        <View ref={fieldAnchor} collapsable={false} style={{ flexShrink: 0 }}>
          <Pressable
            {...fieldHint}
            accessibilityRole="button"
            accessibilityLabel={t(FIELD_LABELS[graph.field])}
            onPress={() => fieldMenu.open(fieldAnchor.current, fieldItems)}
            testID="ag-graph-field"
            style={({ pressed, hovered }: PressableStateCallbackType & { hovered?: boolean }) => ({
              flexDirection: "row",
              alignItems: "center",
              gap: 2,
              height: th.row + 4,
              paddingHorizontal: th.space.sm,
              borderRadius: th.radius.md,
              borderWidth: 1,
              borderColor: th.c.border,
              backgroundColor: pressed ? th.c.surface2 : hovered ? th.hover : th.c.surface1,
            })}
          >
            <T size={th.small} tone="muted" weight="500" lines={1}>
              {t(FIELD_LABELS[graph.field])}
            </T>
            <Glyph icon={codicon.chevronDown} size={th.icon - 5} color={th.c.foregroundMuted} />
          </Pressable>
        </View>
      </View>
    ) : null
  ) : (
    <View style={{ flexDirection: "row", alignItems: "center", gap: th.space.xs, paddingHorizontal: th.space.sm, paddingVertical: th.space.xs, borderBottomWidth: 1, borderColor: th.c.border }}>
      <SearchField
        ref={searchRef}
        label={t("graph.search")}
        placeholder={t("graph.searchIn", { field: t(FIELD_LABELS[graph.field]) })}
        value={graph.search}
        onChange={(search) => setGraph({ search })}
        debounceMs={300}
        count={filtered && log.data ? t("common.results", { count: commits.length }) : undefined}
        style={{ flex: 1, minWidth: 80 }}
        testID="ag-graph-search"
      />
      <View ref={fieldAnchor} collapsable={false}>
        <Button
          small
          variant="ghost"
          label={t(FIELD_LABELS[graph.field])}
          hint={t("graph.field.label")}
          onPress={() => fieldMenu.open(fieldAnchor.current, fieldItems)}
          testID="ag-graph-field"
        />
      </View>
      {!compactHeader && (
        <IconButton
          icon={codicon.gitBranch}
          label={scope === "all" ? t("graph.scope.showCurrent") : t("graph.scope.showAll")}
          toggled={scope === "all"}
          onPress={() => setGraph({ scope: scope === "all" ? "current" : "all", only: null })}
          testID="ag-graph-scope"
        />
      )}
      {!compactHeader && <IconButton icon="GitMerge" label={t("graph.noMerges")} toggled={graph.noMerges} onPress={() => setGraph({ noMerges: !graph.noMerges })} testID="ag-graph-no-merges" />}
      <IconButton icon={codicon.refresh} label={t("common.refresh")} onPress={() => void invalidateRepo(cwd)} testID="ag-graph-refresh" />
      <MoreButton items={moreItems} testID="ag-graph-more" />
    </View>
  );

  let body;
  if (status.error && !status.data) body = <ErrorNotice error={status.error} onRetry={() => void status.refetch()} testID="ag-graph-error" />;
  else if (status.data && head === null) body = <EmptyState icon={codicon.gitCommit} title={t("graph.empty")} testID="ag-graph-empty" />;
  else
    body = (
      <CardArea style={{ flex: 1, minHeight: 0 }}>
        <List<Row>
          data={rows}
          keyOf={(row) => row.hash}
          extraData={[selection, shownHash, followed, formatTime, compactRows, ciByHash, prefs.showCiStatus]}
          onViewableItemsChanged={trackVisible}
          renderRow={(row, info) => (
            <CommitRow
              cwd={cwd}
              row={row}
              rail={rails ? rails[info.index] : null}
              selected={selection.keys.length > 1 ? selection.keys.includes(row.hash) : row.hash === shownHash}
              head={row.hash === head}
              followed={followed}
              current={branch}
              ci={prefs.showCiStatus ? ciByHash.get(row.hash) : undefined}
              narrow={compactRows}
              time={row.pending ? "" : formatTime(row.time)}
              onPress={press}
              menu={row.pending ? [] : () => actions(targetOf(row))}
            />
          )}
          loading={!status.data || (ready && log.isPending)}
          error={log.error ?? undefined}
          onRetry={() => void log.refetch()}
          empty={filtered ? t("graph.noMatches") : t("graph.empty")}
          hasMore={!filtered && more && commits.length < LOG_PAGE_MAX}
          loadingMore={log.isFetching && page > 0}
          onLoadMore={() => {
            if (!log.isFetching && !filtered && more && commits.length < LOG_PAGE_MAX) {
              setPage((current) => current + 1);
            }
          }}
          footer={footer}
          accessibilityLabel={t("graph.title")}
          testID="ag-graph-list"
        />
      </CardArea>
    );

  const pair = comparePair(selection.keys);
  return (
    <View style={{ flex: 1, minHeight: 0 }} onLayout={(event) => setPaneWidth(event.nativeEvent.layout.width)}>
      {header}
      {limited && (
        <Notice testID="ag-graph-only" text={t("graph.only.notice", { names: (only.refs ?? []).map(shortRef).join(", ") })}>
          <Button small variant="ghost" label={t("graph.only.clear")} onPress={only.clear} testID="ag-graph-only-clear" />
        </Notice>
      )}
      {filtered && (
        <Notice testID="ag-graph-filtered" text={t("graph.filtered")}>
          <Button small variant="ghost" label={t("graph.clearFilter")} onPress={clearFilter} testID="ag-graph-clear-filter" />
        </Notice>
      )}
      {lanesCut && <Notice testID="ag-graph-lanes-cut" text={t("graph.lanesCut", { count: MOST_LANES })} />}
      {selection.keys.length > 1 && (
        <Notice testID="ag-graph-selection" text={t("graph.selected", { count: selection.keys.length })}>
          {pair && <Button small variant="ghost" label={t("graph.menu.compareSelected")} onPress={() => setDetail({ kind: "compare", from: pair.from, to: pair.to })} testID="ag-graph-selection-compare" />}
          <Button
            small
            variant="ghost"
            label={t("graph.menu.cherryPickMany", { count: selection.keys.length })}
            disabled={head === null}
            onPress={() => dispatch({ type: "cherry-pick", hashes: oldestFirst(selection.keys, order) })}
            testID="ag-graph-selection-cherry-pick"
          />
          <Button
            small
            variant="ghost"
            label={t("graph.menu.revertMany", { count: selection.keys.length })}
            disabled={head === null}
            onPress={() => dispatch({ type: "revert", hashes: newestFirst(selection.keys, order) })}
            testID="ag-graph-selection-revert"
          />
          <IconButton icon="X" label={t("graph.clearSelection")} onPress={() => setSelection(EMPTY_SELECTION)} testID="ag-graph-selection-clear" />
        </Notice>
      )}
      {body}
    </View>
  );
}

/** A one-line note above the list, with its actions. */
function Notice({ text, children, testID }: { text: string; children?: ReactNode; testID: string }) {
  const th = useTheme();
  return (
    <View
      testID={testID}
      style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: th.space.sm, minHeight: th.row, paddingHorizontal: th.space.md, backgroundColor: th.c.surface1, borderBottomWidth: 1, borderColor: th.c.border }}
    >
      <T size={th.small + 1} tone="muted" style={{ flex: 1, minWidth: 120 }}>
        {text}
      </T>
      {children}
    </View>
  );
}
