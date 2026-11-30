// Paseo 0.18.1 sidebar workspace row badge: surfaces Git conflicts, dirty change counts, and ahead/behind status
// directly on Paseo's workspace list row using our three-node codicon.gitBranch icon and shared query cache.

import type { PluginWorkspaceRowBadgeItemProps } from "@getpaseo/plugin/client";
import { useWorkspace } from "@getpaseo/plugin/client";
import { WorkspaceRowBadge } from "@getpaseo/plugin/client/ui";
import type { WorkspaceRowBadgeTone } from "@getpaseo/plugin/client/ui";
import { useMemo } from "react";
import { repoStatusRpc } from "../../../shared/rpc/repo.ts";
import { useT } from "../../i18n/messages.ts";
import { HostProvider } from "../../state/host.ts";
import { useGitQuery } from "../../state/rpc.ts";
import * as codicon from "../../ui/codicons.ts";

export function WorkspaceGitBadge({ theme, host, layout, workspaceId }: PluginWorkspaceRowBadgeItemProps) {
  const value = useMemo(() => ({ theme, layout, host: { id: host.id, label: host.label } }), [theme, layout, host.id, host.label]);
  return (
    <HostProvider value={value}>
      <BadgeInner workspaceId={workspaceId} />
    </HostProvider>
  );
}

function BadgeInner({ workspaceId }: { workspaceId: string }) {
  const { t } = useT();
  const workspace = useWorkspace(workspaceId);
  const cwd = workspace && workspace.projectKind === "git" && workspace.directory ? workspace.directory : null;
  const query = useGitQuery(repoStatusRpc, cwd ? { cwd } : null, { staleTime: 25_000, refetchInterval: 30_000 });
  const status = query.data;
  if (!status) return null;

  const conflicts = status.conflicts.length;
  const dirtyPaths = new Set<string>();
  for (const file of status.staged) dirtyPaths.add(file.path);
  for (const file of status.changes) dirtyPaths.add(file.path);
  const dirty = dirtyPaths.size;
  if (conflicts === 0 && dirty === 0 && status.ahead === 0 && status.behind === 0) return null;

  const plus = status.cutAt !== null ? "+" : "";
  const parts: string[] = [];
  if (conflicts > 0) parts.push(`${conflicts}${plus}!`);
  else if (dirty > 0) parts.push(`${dirty}${plus}*`);
  if (status.ahead > 0) parts.push(`↑${status.ahead}`);
  if (status.behind > 0) parts.push(`↓${status.behind}`);

  const tone: WorkspaceRowBadgeTone = conflicts > 0 ? "danger" : dirty > 0 ? "warning" : "info";
  const label = parts.join(" ");
  const icon = conflicts > 0 ? codicon.gitBranchConflicts : status.staged.length > 0 ? codicon.gitBranchStagedChanges : dirty > 0 ? codicon.gitBranchChanges : codicon.gitBranch;

  return (
    <WorkspaceRowBadge
      icon={icon}
      label={label}
      tone={tone}
      accessibilityLabel={t("panel.workspaceBadgeLabel", { status: label })}
    />
  );
}
