// What VS Code's hover over a commit shows (and upstream's CommitCard in paseo-source-control: client/Graph.tsx): who made it and when,
// its full message, how much it changed, its refs and its hash. The message and the counts come from git.history.show,
// read once per commit (a commit never changes). Also the counts line the commit details reuse.

import { openExternalUrl } from "@getpaseo/plugin/client";
import { useToast } from "@getpaseo/plugin/client/ui";
import { Pressable, View } from "react-native";
import { CI_CACHE_TTL_MS } from "../../../shared/limits.ts";
import { ciStatusRpc, type CiState, type CiStatus } from "../../../shared/rpc/ci.ts";
import { historyShowRpc } from "../../../shared/rpc/history.ts";
import type { Ref, Stats } from "../../../shared/schemas.ts";
import { useT } from "../../i18n/messages.ts";
import { useFormatTime } from "../../state/format.ts";
import { usePrefs } from "../../state/prefs.ts";
import { useGitQuery } from "../../state/rpc.ts";
import * as codicon from "../../ui/codicons.ts";
import { ErrorNotice } from "../../ui/ErrorNotice.tsx";
import { Tooltip } from "../../ui/floating/Tooltip.tsx";
import { Glyph } from "../../ui/Glyph.tsx";
import type { IconSource } from "../../ui/Glyph.tsx";
import { IconButton } from "../../ui/IconButton.tsx";
import { Spinner } from "../../ui/Spinner.tsx";
import { T, useToneColor } from "../../ui/Text.tsx";
import type { Tone } from "../../ui/Text.tsx";
import { useTheme } from "../../ui/theme.ts";
import { useCopy } from "./commitActions.ts";
import type { Followed } from "./model.ts";
import { shortHash } from "./model.ts";
import { RefBadges } from "./RefBadges.tsx";

/** Lines of the message a card shows before it is cut: the commit details show the rest. */
const CARD_MESSAGE_LINES = 20;
const isExternalHttpUrl = (value: string) => /^https:\/\//i.test(value);

const CI_MARKS: Record<CiState, { icon: IconSource; tone: Tone }> = {
  success: { icon: codicon.check, tone: "success" },
  failure: { icon: "X", tone: "danger" },
  pending: { icon: codicon.history, tone: "warning" },
  neutral: { icon: codicon.remove, tone: "muted" },
};

export function CiBadge({ state }: { state: CiState }) {
  const th = useTheme();
  const { t } = useT();
  const { icon, tone } = CI_MARKS[state];
  const color = useToneColor(tone);
  const labels = {
    success: t("graph.ci.state.success"),
    failure: t("graph.ci.state.failure"),
    pending: t("graph.ci.state.pending"),
    neutral: t("graph.ci.state.neutral"),
  };
  const label = labels[state];
  return (
    <Tooltip text={label}>
      <View accessible accessibilityLabel={label} testID="ag-ci-badge">
        <Glyph icon={icon} color={color} size={th.small + 3} />
      </View>
    </Tooltip>
  );
}

export function CiRuns({ cwd, hash, ci }: { cwd: string; hash: string; ci?: CiStatus }) {
  const th = useTheme();
  const { t } = useT();
  const toast = useToast();
  const { prefs } = usePrefs();
  const query = useGitQuery(ciStatusRpc, prefs.showCiStatus && (!ci || ci.state === "pending") ? { cwd, hashes: [hash] } : null, {
    staleTime: CI_CACHE_TTL_MS,
    refetchInterval: (data) => data?.statuses.some((status) => status.state === "pending") ? CI_CACHE_TTL_MS : false,
  });
  const status = query.data ? query.data.statuses[0] : ci;
  if (!prefs.showCiStatus || !status) return null;
  return (
    <View style={{ gap: th.space.xs }} testID="ag-ci-runs">
      <T weight="600">{t("graph.ci.runs")}</T>
      {status.runs.map((run) => {
        const name = run.name ?? t("graph.ci.run", { id: run.id });
        return (
          <Pressable
            key={run.id}
            accessibilityRole="link"
            accessibilityLabel={t("graph.ci.openRun", { name })}
            onPress={() => {
              if (!isExternalHttpUrl(run.url)) {
                toast.error(t("graph.ci.openFailed"));
                return;
              }
              void openExternalUrl(run.url).catch(() => toast.error(t("graph.ci.openFailed")));
            }}
            style={{ flexDirection: "row", alignItems: "center", gap: th.space.xs }}
          >
            <CiBadge state={run.state} />
            <T lines={1} tone="accent" style={{ flexShrink: 1, minWidth: 0 }}>{name}</T>
          </Pressable>
        );
      })}
      {status.truncated && <T size={th.small} tone="muted">{t("graph.ci.truncated")}</T>}
    </View>
  );
}

/** "3 files changed, 7 insertions(+), 1 deletion(-)", in VS Code's words and colours, leaving out a count of nothing. */
export function CommitStats({ stats, compact }: { stats: Stats; compact?: boolean }) {
  const th = useTheme();
  const { t } = useT();
  return (
    <View style={{ flexDirection: "row", flexWrap: "wrap", columnGap: th.space.sm }}>
      <T size={compact ? th.small + 1 : undefined}>{compact ? t("graph.stats.filesShort", { count: stats.files }) : t("graph.stats.files", { count: stats.files })}</T>
      {stats.insertions > 0 && (
        <T size={compact ? th.small + 1 : undefined} tone="success">
          {compact ? t("graph.stats.added", { count: stats.insertions }) : t("graph.stats.insertions", { count: stats.insertions })}
        </T>
      )}
      {stats.deletions > 0 && (
        <T size={compact ? th.small + 1 : undefined} tone="danger">
          {compact ? t("graph.stats.removed", { count: stats.deletions }) : t("graph.stats.deletions", { count: stats.deletions })}
        </T>
      )}
    </View>
  );
}

export interface CommitCardProps {
  cwd: string;
  commit: { hash: string; author: string; time: number; refs: readonly Ref[] };
  lane: number;
  followed: Followed;
  current: string | null;
  ci?: CiStatus;
}

export function CommitCard({ cwd, commit, lane, followed, current, ci }: CommitCardProps) {
  const th = useTheme();
  const { t } = useT();
  const formatTime = useFormatTime();
  const copy = useCopy();
  const detail = useGitQuery(historyShowRpc, { cwd, hash: commit.hash }, { staleTime: Infinity });
  const rule = <View style={{ height: 1, backgroundColor: th.c.border }} />;
  const when = t("graph.card.when", { relative: formatTime(commit.time, "relative"), absolute: formatTime(commit.time, "absolute") });
  return (
    <View style={{ gap: th.space.md, maxWidth: 520 }} testID="ag-graph-card">
      <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: th.space.xs }}>
        <Glyph icon={codicon.account} size={th.small + 3} color={th.c.foreground} />
        <T weight="600">{commit.author}</T>
        <Glyph icon={codicon.history} size={th.small + 3} color={th.c.foreground} />
        <T style={{ flexShrink: 1 }}>{when}</T>
      </View>
      {detail.error ? (
        <ErrorNotice error={detail.error} compact />
      ) : !detail.data ? (
        <Spinner />
      ) : (
        <>
          <T selectable lines={CARD_MESSAGE_LINES}>
            {detail.data.body.trimEnd()}
          </T>
          {rule}
          {detail.data.stats.files > 0 && (
            <>
              <CommitStats stats={detail.data.stats} />
              {rule}
            </>
          )}
        </>
      )}
      {commit.refs.length > 0 && (
        <>
          <RefBadges refs={commit.refs} lane={lane} followed={followed} current={current} still />
          {rule}
        </>
      )}
      <CiRuns cwd={cwd} hash={commit.hash} ci={ci} />
      <View style={{ flexDirection: "row", alignItems: "center", gap: th.space.xs }}>
        <Glyph icon={codicon.gitCommit} size={th.small + 3} />
        <T mono size={th.small} selectable>
          {shortHash(commit.hash)}
        </T>
        <IconButton icon={codicon.copy} label={t("graph.menu.copyHash")} onPress={() => copy(commit.hash, t("graph.copiedHash"))} testID="ag-graph-card-copy" />
      </View>
    </View>
  );
}
