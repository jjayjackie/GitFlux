// Reusable filterable quick-pick dialog (modeled on SwitchBranchDialog.tsx) for toolbar menu actions that need a
// branch, remote, tag, stash, or worktree before opening an existing dialog or running a mutation.
// `openRpcQuickPick` mounts `RpcQuickPickDialog` inside DialogHost so the RPC query runs lazily only when opened.

import type { PluginRpcContract } from "@getpaseo/plugin";
import { useMemo, useState } from "react";
import type { ComponentType } from "react";
import { View } from "react-native";
import type { ZodType, input as ZodInput, output as ZodOutput } from "zod";
import { useT } from "../../i18n/messages.ts";
import { useGitQuery } from "../../state/rpc.ts";
import { Button } from "../../ui/Button.tsx";
import { DialogFrame } from "../../ui/Dialog.tsx";
import type { DialogProps, Dialogs } from "../../ui/Dialog.tsx";
import { Glyph } from "../../ui/Glyph.tsx";
import type { IconSource } from "../../ui/Glyph.tsx";
import { List } from "../../ui/List.tsx";
import { Row } from "../../ui/Row.tsx";
import { SearchField } from "../../ui/SearchField.tsx";
import { T } from "../../ui/Text.tsx";
import { useTheme } from "../../ui/theme.ts";

/** One selectable row inside QuickPickDialog. */
export interface QuickPickOption<Value> {
  key: string;
  label: string;
  /** Muted secondary detail shown beside the label (subject, URL, branch, path…). */
  description?: string;
  /** Optional extra text matched by the filter box. */
  searchText?: string;
  icon?: IconSource;
  iconColor?: string;
  disabled?: boolean;
  /** Why the row is disabled, shown inline and read to screen readers. */
  reason?: string | null;
  value: Value;
  testID?: string;
}

export interface QuickPickDialogProps<Value> {
  title: string;
  icon?: IconSource;
  filterLabel: string;
  hint?: string;
  empty: string;
  loading?: boolean;
  error?: unknown;
  onRetry?: () => void;
  options: readonly QuickPickOption<Value>[];
  onPick: (value: Value) => void;
  testID?: string;
}

/** Rows shown in the picker's list. */
const VISIBLE_ROWS = 12;

export function QuickPickDialog<Value>({
  open,
  onClose,
  title,
  icon,
  filterLabel,
  hint,
  empty,
  loading,
  error,
  onRetry,
  options,
  onPick,
  testID = "ag-quick-pick",
}: DialogProps & QuickPickDialogProps<Value>) {
  const th = useTheme();
  const { t } = useT();
  const [filter, setFilter] = useState("");
  const needle = filter.trim().toLowerCase();

  const filtered = useMemo(() => {
    if (needle === "") return [...options];
    return options.filter(
      (option) =>
        option.label.toLowerCase().includes(needle) ||
        (option.description !== undefined && option.description.toLowerCase().includes(needle)) ||
        (option.searchText !== undefined && option.searchText.toLowerCase().includes(needle)),
    );
  }, [options, needle]);

  const firstEnabled = useMemo(() => filtered.find((option) => !option.disabled), [filtered]);

  const pick = (option: QuickPickOption<Value> | undefined) => {
    if (!option || option.disabled) return;
    onClose();
    onPick(option.value);
  };

  return (
    <DialogFrame
      open={open}
      onClose={onClose}
      title={title}
      icon={icon}
      scrollable={false}
      testID={testID}
      footer={<Button label={t("common.cancel")} onPress={onClose} testID={`${testID}-cancel`} />}
    >
      <SearchField
        label={filterLabel}
        value={filter}
        onChange={setFilter}
        onSubmit={() => pick(firstEnabled)}
        autoFocus
        testID={`${testID}-filter`}
      />
      <T size={th.small} tone="muted">
        {hint ?? t("toolbar.picker.hint")}
      </T>
      <View style={{ height: th.row * VISIBLE_ROWS, borderWidth: 1, borderColor: th.c.border, borderRadius: th.radius.sm, overflow: "hidden" }}>
        <List
          data={filtered}
          keyOf={(option) => option.key}
          loading={loading}
          error={error}
          onRetry={onRetry}
          empty={empty}
          testID={`${testID}-list`}
          renderRow={(option) => {
            const detail = option.disabled && option.reason ? option.reason : option.description;
            const a11yLabel = detail ? `${option.label}: ${detail}` : option.label;
            return (
              <Row
                accessibilityLabel={a11yLabel}
                focused={needle !== "" && firstEnabled?.key === option.key}
                disabled={option.disabled}
                onPress={() => pick(option)}
                testID={option.testID}
              >
                {option.icon !== undefined && <Glyph icon={option.icon} color={option.iconColor} />}
                <T lines={1} style={{ flexShrink: 1 }}>
                  {option.label}
                </T>
                {detail !== undefined && detail !== "" && (
                  <T lines={1} size={th.small} tone="muted" style={{ flex: 1, minWidth: 0 }}>
                    {detail}
                  </T>
                )}
              </Row>
            );
          }}
        />
      </View>
    </DialogFrame>
  );
}

export interface RpcQuickPickDialogProps<I extends ZodType, O extends ZodType, Value> {
  contract: PluginRpcContract<I, O>;
  input: ZodInput<I>;
  mapOptions: (data: ZodOutput<O>) => readonly QuickPickOption<Value>[];
  title: string;
  icon?: IconSource;
  filterLabel: string;
  hint?: string;
  empty: string;
  onPick: (value: Value) => void;
  testID?: string;
}

export function RpcQuickPickDialog<I extends ZodType, O extends ZodType, Value>({
  open,
  onClose,
  contract,
  input,
  mapOptions,
  title,
  icon,
  filterLabel,
  hint,
  empty,
  onPick,
  testID,
}: DialogProps & RpcQuickPickDialogProps<I, O, Value>) {
  const query = useGitQuery(contract, input);
  const options = useMemo(() => (query.data === undefined ? [] : mapOptions(query.data)), [query.data, mapOptions]);
  return (
    <QuickPickDialog
      open={open}
      onClose={onClose}
      title={title}
      icon={icon}
      filterLabel={filterLabel}
      hint={hint}
      empty={empty}
      loading={query.isLoading}
      error={query.error}
      onRetry={() => void query.refetch()}
      options={options}
      onPick={onPick}
      testID={testID}
    />
  );
}

/** Opens an RPC-backed QuickPickDialog inside DialogHost so the list is fetched lazily on open. */
export function openRpcQuickPick<I extends ZodType, O extends ZodType, Value>(
  dialogs: Dialogs,
  props: RpcQuickPickDialogProps<I, O, Value>,
): () => void {
  const Component: ComponentType<RpcQuickPickDialogProps<I, O, Value> & DialogProps> = RpcQuickPickDialog;
  return dialogs.open(Component, props);
}
