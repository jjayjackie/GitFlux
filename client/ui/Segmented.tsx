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
  disabled?: boolean;
}

export type SegmentedVariant = "pill" | "underline";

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
  style?: StyleProp<ViewStyle>;
  testID?: string;
}

export function Segmented<Value extends string>({ label, value, options, onChange, variant = "pill", iconOnly, style, testID }: SegmentedProps<Value>) {
  const th = useTheme();
  const underline = variant === "underline";
  return (
    <View
      accessibilityRole="tablist"
      accessibilityLabel={label}
      testID={testID}
      style={[
        underline
          ? {
              flexDirection: "row",
              alignItems: "stretch",
              paddingHorizontal: th.space.md,
              gap: th.compact ? 20 : 18,
              borderBottomWidth: 1,
              borderColor: th.c.border,
              backgroundColor: th.c.surface0,
            }
          : {
              flexDirection: "row",
              padding: 2,
              gap: 2,
              borderRadius: th.radius.md,
              backgroundColor: th.c.surface2,
            },
        style,
      ]}
    >
      {options.map((option) => (
        <Segment
          key={option.value}
          option={option}
          selected={option.value === value}
          variant={variant}
          iconOnly={iconOnly}
          onPress={() => onChange(option.value)}
          testID={testID ? `${testID}-${option.value}` : undefined}
        />
      ))}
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
  const count = option.count !== undefined ? String(option.count) : null;
  const underline = variant === "underline";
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
              flexShrink: 0,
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
              gap: 5,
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
        return (
          <>
            {option.icon !== undefined && <Glyph icon={option.icon} color={color} size={th.icon - 2} />}
            {!iconOnly && (
              <T size={th.small + 1} color={color} weight={selected ? "600" : "400"} lines={1}>
                {option.label}
              </T>
            )}
            {!iconOnly && count !== null && (
              <View
                style={
                  underline
                    ? {
                        minWidth: 16,
                        height: 15,
                        paddingHorizontal: 4,
                        borderRadius: 8,
                        backgroundColor: selected ? th.c.surface2 : th.c.surface1,
                        alignItems: "center",
                        justifyContent: "center",
                      }
                    : undefined
                }
              >
                <T size={underline ? th.small - 1 : th.small} weight={underline ? "600" : "400"} tone="muted">
                  {count}
                </T>
              </View>
            )}
          </>
        );
      }}
    </Pressable>
  );
}
