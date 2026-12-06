// A segmented control: one of a few options, side by side. Supports "pill" (default, for dialogs and inline toggles)
// and "underline" (VS Code-style panel tab strip for the narrow layout's Changes / Graph / Branches switch).
//
// Usage:
//   <Segmented
//     label={t("shell.viewSwitcher")}
//     variant="underline"
//     value={tab}
//     options={[{ value: "changes", label: t("shell.changes") }, { value: "graph", label: t("shell.graph") }]}
//     onChange={setTab}
//     testID="ag-narrow-tabs"            // each option gets `${testID}-${value}`
//   />

import type { ReactNode } from "react";
import { Pressable, View } from "react-native";
import type { PressableStateCallbackType, StyleProp, ViewStyle } from "react-native";
import { useHint } from "./floating/Tooltip.tsx";
import { Glyph } from "./Glyph.tsx";
import type { IconSource } from "./Glyph.tsx";
import { T } from "./Text.tsx";
import { useTheme } from "./theme.ts";

export interface SegmentedOption<Value extends string> {
  value: Value;
  label: string;
  icon?: IconSource;
  /** What hovering shows; defaults to the label. */
  hint?: string;
  /** A count after the label. */
  count?: number;
  /** Reserve the full badge width in underline tabs even when the count is absent. */
  reserveCount?: boolean;
  disabled?: boolean;
}

export type SegmentedVariant = "pill" | "underline";

const MAX_COUNT_LABEL = "99+";

export interface SegmentedProps<Value extends string> {
  /** What the control chooses, for screen readers. */
  label: string;
  value: Value;
  options: readonly SegmentedOption<Value>[];
  onChange: (value: Value) => void;
  /** Visual style: "pill" (enclosed bar, default) or "underline" (VS Code-style flat tab strip). */
  variant?: SegmentedVariant;
  /** Icons only, the labels as hints: for tight toolbars. */
  iconOnly?: boolean;
  /** Controls at the right end of an underline row, outside the tablist. */
  trailing?: ReactNode;
  /** Reduce spacing in the underline row when horizontal space is tight. */
  tight?: boolean;
  style?: StyleProp<ViewStyle>;
  testID?: string;
}

export function Segmented<Value extends string>({ label, value, options, onChange, variant = "pill", iconOnly, trailing, tight, style, testID }: SegmentedProps<Value>) {
  const th = useTheme();
  const tabs = options.map((option) => (
    <Segment
      key={option.value}
      option={option}
      selected={option.value === value}
      variant={variant}
      iconOnly={iconOnly}
      onPress={() => onChange(option.value)}
      testID={testID ? `${testID}-${option.value}` : undefined}
    />
  ));

  if (variant === "underline") {
    return (
      <View
        testID={testID}
        style={[
          {
            flexDirection: "row",
            alignItems: "stretch",
            paddingHorizontal: tight ? th.space.sm : th.space.md,
            gap: th.space.xs,
            borderBottomWidth: 1,
            borderColor: th.c.border,
            backgroundColor: th.c.surface0,
          },
          style,
        ]}
      >
        <View
          accessibilityRole="tablist"
          accessibilityLabel={label}
          style={{ flex: 1, minWidth: 0, flexDirection: "row", gap: tight ? th.space.sm : th.space.lg }}
        >
          {tabs}
        </View>
        {trailing != null && <View style={{ justifyContent: "center", flexShrink: 0 }}>{trailing}</View>}
      </View>
    );
  }

  return (
    <View
      accessibilityRole="tablist"
      accessibilityLabel={label}
      testID={testID}
      style={[
        { flexDirection: "row", padding: 2, gap: 2, borderRadius: th.radius.md, backgroundColor: th.c.surface2 },
        style,
      ]}
    >
      {tabs}
    </View>
  );
}

function Segment<Value extends string>({
  option,
  selected,
  variant,
  iconOnly,
  onPress,
  testID,
}: {
  option: SegmentedOption<Value>;
  selected: boolean;
  variant: SegmentedVariant;
  iconOnly?: boolean;
  onPress: () => void;
  testID?: string;
}) {
  const th = useTheme();
  const hover = useHint(option.hint ?? (iconOnly ? option.label : undefined));
  const underline = variant === "underline";
  const count = option.count === undefined ? null : underline && option.count > 99 ? MAX_COUNT_LABEL : String(option.count);
  const reserveBadgeWidth = underline && option.reserveCount === true;
  const hideBadgeSizer = count !== MAX_COUNT_LABEL;
  const countText = count === null ? null : (
    <T size={underline ? th.small - 1 : th.small} weight={underline ? "600" : "400"} tone="muted">
      {count}
    </T>
  );
  return (
    <Pressable
      {...hover}
      accessibilityRole="tab"
      accessibilityLabel={option.label}
      accessibilityState={{ selected, disabled: option.disabled === true }}
      aria-selected={selected}
      testID={testID}
      onPress={option.disabled ? undefined : onPress}
      style={({ pressed, hovered }: PressableStateCallbackType & { hovered?: boolean }) =>
        underline
          ? {
              flexGrow: 0,
              flexShrink: 1,
              minWidth: 0,
              minHeight: th.compact ? 36 : 30,
              paddingHorizontal: 2,
              paddingTop: 4,
              paddingBottom: 5,
              borderBottomWidth: 2,
              borderBottomColor: selected ? th.c.accent : "transparent",
              marginBottom: -1,
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "center",
              gap: th.space.xs,
              opacity: option.disabled ? 0.45 : pressed ? 0.72 : !selected && hovered ? 0.95 : 1,
            }
          : {
              // Grows to share a wide row, never narrower than its words (`flex: 1` on the web is a zero basis, which cut them).
              flexGrow: iconOnly ? 0 : 1,
              flexShrink: 0,
              minHeight: th.row,
              paddingHorizontal: th.space.md,
              borderRadius: th.radius.sm,
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "center",
              gap: th.space.xs,
              backgroundColor: selected ? th.c.surface0 : !option.disabled && hovered ? th.hover : undefined,
              opacity: option.disabled ? 0.45 : pressed ? 0.7 : 1,
            }
      }
    >
      {({ hovered }: PressableStateCallbackType & { hovered?: boolean }) => {
        const color = selected || (underline && hovered && !option.disabled) ? th.c.foreground : th.c.foregroundMuted;
        const reserveLabelWidth = underline && !selected;
        const label = (
          <T
            size={th.small + 1}
            color={color}
            weight={selected ? "600" : "400"}
            lines={1}
            style={reserveLabelWidth ? { position: "absolute", left: 0, right: 0 } : undefined}
          >
            {option.label}
          </T>
        );
        return (
          <>
            {option.icon !== undefined && <Glyph icon={option.icon} color={color} size={th.icon - 2} />}
            {!iconOnly && (
              underline ? (
                <View style={{ flexShrink: 1, minWidth: 0 }}>
                  {/* Match the selected label's width so toggling it leaves adjacent tabs in place. */}
                  {reserveLabelWidth && (
                    <View aria-hidden style={{ opacity: 0, pointerEvents: "none" }}>
                      <T size={th.small + 1} weight="600" lines={1}>{option.label}</T>
                    </View>
                  )}
                  {label}
                </View>
              ) : label
            )}
            {!iconOnly && (count !== null || reserveBadgeWidth) && (
              <View
                style={
                  underline
                    ? {
                        minWidth: 16,
                        flexShrink: 0,
                        height: 15,
                        paddingHorizontal: 4,
                        borderRadius: 8,
                        backgroundColor: count === null ? undefined : selected ? th.c.surface2 : th.c.surface1,
                        alignItems: "center",
                        justifyContent: "center",
                      }
                    : undefined
                }
              >
                {reserveBadgeWidth ? (
                  <>
                    <View aria-hidden={hideBadgeSizer} style={hideBadgeSizer ? { opacity: 0, pointerEvents: "none" } : undefined}>
                      <T size={th.small - 1} weight="600" tone="muted">{MAX_COUNT_LABEL}</T>
                    </View>
                    {hideBadgeSizer && countText && (
                      <View style={{ position: "absolute", top: 0, right: 0, bottom: 0, left: 0, alignItems: "center", justifyContent: "center" }}>
                        {countText}
                      </View>
                    )}
                  </>
                ) : countText}
              </View>
            )}
          </>
        );
      }}
    </Pressable>
  );
}
