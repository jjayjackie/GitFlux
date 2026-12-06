// Things that fold: a titled section (Branches, Tags, Staged Changes…) with a count and actions, a group heading inside
// one, and the chevron. Adapted from upstream's Heading and Chevron (paseo-source-control: client/ui.tsx): a section's title bar is a
// button, as VS Code's pane header is (paneview.ts); its actions lie over it rather than in it, since a button holds no
// other. A group is a row of a tree (abstractTree.ts: "treeitem").
//
// Usage:
//   <Section title={t("branch.title")} count={local.length} collapsed={c} onToggle={toggle}
//            actions={<IconButton icon="Plus" label={t(…)} onPress={create} />} testID="ag-section-branches">
//     <List … />
//   </Section>
//   <Heading title={t(…)} collapsed={c} onToggle={toggle} count={n} group>{actions}</Heading>

import type { ReactNode } from "react";
import { Pressable, View } from "react-native";
import type { PressableStateCallbackType, StyleProp, ViewStyle } from "react-native";
import { useT } from "../i18n/messages.ts";
import * as codicon from "./codicons.ts";
import { Glyph } from "./Glyph.tsx";
import { T } from "./Text.tsx";
import { useTheme } from "./theme.ts";

export interface HeadingProps {
  title: string;
  collapsed: boolean;
  onToggle: () => void;
  /** Whether the heading toggles collapse (false draws a static section title bar without a fold chevron). */
  collapsible?: boolean;
  /** How many things it holds. */
  count?: number;
  /** Custom formatted count text (e.g. "2/5" while a filter is active). */
  countLabel?: string;
  /** Flat VS Code-style sub-section heading without heavy filled bar / double horizontal dividers. */
  subtle?: boolean;
  /** A group of rows inside a section: a step in, in plain text, a tree item. */
  group?: boolean;
  /** Pressing the chevron apart from the rest of the title (a group whose title also selects). */
  onChevron?: () => void;
  /** Its actions: shown while it is open. */
  children?: ReactNode;
  testID?: string;
}

export function Heading({ title, collapsed, onToggle, collapsible = true, count, countLabel, subtle = false, group, onChevron, children, testID }: HeadingProps) {
  const th = useTheme();
  const displayCount = countLabel ?? (count !== undefined ? String(count) : null);
  const style = group
    ? ({ flexDirection: "row", alignItems: "center", gap: 4, height: th.row, paddingLeft: 12, paddingRight: 8 } as const)
    : subtle
      ? ({
          flexDirection: "row",
          alignItems: "center",
          gap: 4,
          height: th.row,
          paddingLeft: 8,
          paddingRight: 8,
          backgroundColor: "transparent",
        } as const)
      : ({
          flexDirection: "row",
          alignItems: "center",
          gap: 4,
          height: th.row,
          paddingLeft: 8,
          paddingRight: 8,
          backgroundColor: th.c.surface1,
          borderTopWidth: 1,
          borderBottomWidth: collapsed ? 0 : 1,
          borderColor: th.c.border,
        } as const);
  const number =
    displayCount !== null ? (
      group ? (
        <T size={th.small} tone="muted" align="center" style={{ minWidth: 12 }}>
          {displayCount}
        </T>
      ) : (
        <View
          style={{
            minWidth: 18,
            height: 16,
            paddingHorizontal: 5,
            borderRadius: 8,
            backgroundColor: th.c.surface2,
            alignItems: "center",
            justifyContent: "center",
          }}
        >
          <T size={th.small - 1} weight="600" tone="muted" align="center">
            {displayCount}
          </T>
        </View>
      )
    ) : null;
  if (group)
    return (
      <Pressable
        role="treeitem"
        accessibilityLabel={title}
        aria-expanded={!collapsed}
        onPress={onToggle}
        style={({ hovered, pressed }: PressableStateCallbackType & { hovered?: boolean }) => [style, pressed || hovered ? { backgroundColor: th.hover } : null]}
        testID={testID}
      >
        <Chevron collapsed={collapsed} label={title} onPress={onChevron} />
        <T lines={1} style={{ flex: 1, minWidth: 0 }}>
          {title}
        </T>
        {!collapsed && children}
        {number}
      </Pressable>
    );
  return (
    <View style={style} testID={testID}>
      {collapsible && (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={title}
          aria-expanded={!collapsed}
          onPress={onToggle}
          style={({ hovered, pressed }: PressableStateCallbackType & { hovered?: boolean }) => ({
            position: "absolute",
            top: 0,
            right: 0,
            bottom: 0,
            left: 0,
            backgroundColor: pressed || hovered ? th.hover : undefined,
          })}
          testID={testID ? `${testID}-toggle` : undefined}
        />
      )}
      <View aria-hidden={collapsible ? true : undefined} style={{ flex: 1, minWidth: 0, flexDirection: "row", alignItems: "center", gap: 4, pointerEvents: collapsible ? "none" : "auto" }}>
        {collapsible && <Chevron collapsed={collapsed} label={title} />}
        <T
          size={subtle ? th.small + 1 : th.small}
          weight="600"
          color={subtle ? th.c.foreground : th.c.foregroundMuted}
          lines={1}
          style={{ flex: 1, minWidth: 0, textTransform: subtle ? "none" : "uppercase", letterSpacing: subtle ? 0 : 0.4 }}
        >
          {title}
        </T>
      </View>
      {!collapsed && children}
      {number && (
        <View aria-hidden style={{ pointerEvents: "none" }}>
          {number}
        </View>
      )}
    </View>
  );
}

export interface ChevronProps {
  collapsed: boolean;
  /** What it folds, for its accessibility label ("Expand Branches"). */
  label: string;
  /** Given, the chevron is a button of its own. */
  onPress?: () => void;
}

/** The arrow that says whether something is folded. */
export function Chevron({ collapsed, label, onPress }: ChevronProps) {
  const th = useTheme();
  const { t } = useT();
  const icon = <Glyph icon={collapsed ? codicon.chevronRight : codicon.chevronDown} size={th.small + 5} />;
  if (!onPress) return icon;
  return (
    <Pressable accessibilityRole="button" accessibilityLabel={collapsed ? t("common.expand", { name: label }) : t("common.collapse", { name: label })} hitSlop={4} onPress={onPress}>
      {icon}
    </Pressable>
  );
}

export interface SectionProps {
  title: string;
  collapsed: boolean;
  onToggle: () => void;
  count?: number;
  /** Custom formatted count text (e.g. "2/5" while filtered). */
  countLabel?: string;
  /** Flat VS Code-style heading without filled background or double dividers. */
  subtle?: boolean;
  /** Buttons in the title bar, shown while the section is open. */
  actions?: ReactNode;
  children?: ReactNode;
  /** The body takes the room left (a list that scrolls); otherwise the section is as tall as its content. */
  fill?: boolean;
  style?: StyleProp<ViewStyle>;
  testID?: string;
}

/** A section: its title bar, which folds it, and its body. A folded section keeps its actions to itself, as in VS Code. */
export function Section({ title, collapsed, onToggle, count, countLabel, subtle = false, actions, children, fill, style, testID }: SectionProps) {
  return (
    <View style={[fill && !collapsed ? { flex: 1, minHeight: 0 } : null, style]} testID={testID}>
      <Heading
        title={title}
        collapsed={collapsed}
        onToggle={onToggle}
        count={count}
        countLabel={countLabel}
        subtle={subtle}
        testID={testID ? `${testID}-heading` : undefined}
      >
        {actions}
      </Heading>
      {!collapsed && (fill ? <View style={{ flex: 1, minHeight: 0 }}>{children}</View> : children)}
    </View>
  );
}
