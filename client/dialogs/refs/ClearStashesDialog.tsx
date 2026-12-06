// Drop every stash (`git stash clear`). Opened only when the `allowForceDelete` setting allows it (the daemon checks
// again); lists every reviewed stash as lost and sends `confirm: true` bound to the full reviewed snapshot (`expected`).
// Fails closed if the stash list is truncated past LIST_MAX. If the list changed externally (`STALE_STATE`), reloads
// the live list and asks the user to reconfirm.

import { useRpc } from "@getpaseo/plugin/client";
import { useToast } from "@getpaseo/plugin/client/ui";
import { useEffect, useRef, useState } from "react";
import { View } from "react-native";
import { LIST_MAX } from "../../../shared/limits.ts";
import { stashClearRpc, stashListRpc } from "../../../shared/rpc/stash.ts";
import type { StashEntry } from "../../../shared/schemas.ts";
import { useT } from "../../i18n/messages.ts";
import { useHost } from "../../state/host.ts";
import { useGitMutation } from "../../state/rpc.ts";
import { Banner } from "../../ui/Banner.tsx";
import { Button } from "../../ui/Button.tsx";
import { DialogFrame } from "../../ui/Dialog.tsx";
import type { DialogProps } from "../../ui/Dialog.tsx";
import { ErrorNotice } from "../../ui/ErrorNotice.tsx";
import { List } from "../../ui/List.tsx";
import { T } from "../../ui/Text.tsx";
import { useTheme } from "../../ui/theme.ts";
import { errorCode } from "./shared.tsx";

const MAX_VISIBLE_ROWS = 10;

export interface ClearStashesDialogProps {
  cwd: string;
  /** The stashes as listed: each is named as lost. */
  stashes: readonly StashEntry[];
  /** Whether the reviewed list was truncated at LIST_MAX. */
  truncated?: boolean;
}

export function ClearStashesDialog({ open, onClose, cwd, stashes, truncated = false }: DialogProps & ClearStashesDialogProps) {
  const th = useTheme();
  const { t } = useT();
  const toast = useToast();
  const host = useHost();
  const callStashList = useRpc(stashListRpc);
  const [reviewed, setReviewed] = useState<readonly StashEntry[]>(stashes);
  const [isTruncated, setIsTruncated] = useState(truncated);
  const [changed, setChanged] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const busyRef = useRef(false);
  const mounted = useRef(true);
  const scopeRef = useRef({ cwd, hostId: host.id, version: 0 });
  if (scopeRef.current.cwd !== cwd || scopeRef.current.hostId !== host.id) {
    scopeRef.current = { cwd, hostId: host.id, version: scopeRef.current.version + 1 };
  }
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const clear = useGitMutation(stashClearRpc, { cwd, label: "stashing", successMessage: t("stash.clearDialog.cleared") });

  if (isTruncated) {
    return (
      <DialogFrame
        open={open}
        onClose={onClose}
        title={t("stash.clearDialog.title")}
        icon="TriangleAlert"
        testID="ag-clear-stashes"
        footer={<Button label={t("common.close")} onPress={onClose} testID="ag-clear-stashes-cancel" />}
      >
        <Banner tone="warning" text={t("stash.clearDialog.truncated", { count: LIST_MAX })} testID="ag-clear-stashes-truncated" />
      </DialogFrame>
    );
  }

  const confirm = async () => {
    if (busyRef.current || reviewed.length === 0) return;
    busyRef.current = true;
    setBusy(true);
    setError(null);
    const { cwd: capturedCwd, hostId: capturedHostId, version: capturedVersion } = scopeRef.current;
    const isCurrent = () =>
      mounted.current &&
      scopeRef.current.cwd === capturedCwd &&
      scopeRef.current.hostId === capturedHostId &&
      scopeRef.current.version === capturedVersion;
    let shouldClose = false;
    try {
      await clear.runAsync({
        confirm: true,
        expected: { hashes: reviewed.map((stash) => stash.hash) },
      });
      shouldClose = true;
    } catch (failure) {
      const code = errorCode(failure);
      if (code === "OUTPUT_TOO_LARGE") {
        if (isCurrent()) {
          setIsTruncated(true);
          toast.show(t("stash.clearDialog.truncated", { count: LIST_MAX }), { variant: "warning" });
          shouldClose = true;
        }
      } else if (code === "STALE_STATE") {
        try {
          const fresh = await callStashList({ cwd: capturedCwd });
          if (!isCurrent()) return;
          if (fresh.truncated) {
            setIsTruncated(true);
            toast.show(t("stash.clearDialog.truncated", { count: LIST_MAX }), { variant: "warning" });
            shouldClose = true;
          } else if (fresh.stashes.length === 0) {
            toast.show(t("stash.empty"), { variant: "info" });
            shouldClose = true;
          } else {
            setReviewed(fresh.stashes);
            setChanged(true);
          }
        } catch (reloadFailure) {
          if (isCurrent()) setError(reloadFailure);
        }
      } else if (isCurrent()) {
        setError(failure);
      }
    } finally {
      busyRef.current = false;
      if (mounted.current) setBusy(false);
    }
    if (shouldClose && isCurrent()) onClose();
  };

  const listHeight = Math.min(Math.max(reviewed.length, 1), MAX_VISIBLE_ROWS) * th.row;

  return (
    <DialogFrame
      open={open}
      onClose={onClose}
      title={t("stash.clearDialog.title")}
      icon="TriangleAlert"
      locked={busy}
      scrollable={false}
      testID="ag-clear-stashes"
      footer={
        <>
          <Button label={t("common.cancel")} onPress={onClose} disabled={busy} testID="ag-clear-stashes-cancel" />
          <Button
            variant="danger"
            label={t("stash.clearDialog.submit")}
            onPress={() => void confirm()}
            busy={busy}
            disabled={reviewed.length === 0}
            testID="ag-clear-stashes-confirm"
          />
        </>
      }
    >
      <T>{t("stash.clearDialog.body")}</T>
      <View style={{ gap: th.space.xs }}>
        <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: th.space.sm }}>
          <T size={th.small + 1} tone="muted" weight="600">
            {t("common.willBeLost")}
          </T>
          <T size={th.small} tone="muted">
            {t("common.items", { count: reviewed.length })}
          </T>
        </View>
        <View
          style={{
            height: listHeight,
            borderRadius: th.radius.sm,
            borderWidth: 1,
            borderColor: th.c.border,
            backgroundColor: th.c.surface2,
            overflow: "hidden",
          }}
        >
          <List
            data={reviewed}
            keyOf={(stash) => `${stash.ref}:${stash.hash}`}
            empty={t("stash.empty")}
            testID="ag-clear-stashes-list"
            renderRow={(stash) => {
              const line = `${stash.ref}: ${stash.message}`;
              return (
                <View style={{ height: th.row, justifyContent: "center", paddingHorizontal: th.space.sm }}>
                  <T size={th.small + 1} mono selectable lines={1}>
                    {line}
                  </T>
                </View>
              );
            }}
          />
        </View>
      </View>
      {changed && <Banner tone="warning" text={t("stash.clearDialog.changed")} testID="ag-clear-stashes-changed" />}
      <T size={th.small + 1} tone="danger">
        {t("common.cannotUndo")}
      </T>
      {error !== null && <ErrorNotice error={error} compact testID="ag-clear-stashes-error" />}
    </DialogFrame>
  );
}
