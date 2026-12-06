// The panel's root and its floating layer: hints, menus and hover cards are drawn here, over everything else, so that
// no list can cut them off and nothing is drawn outside the panel. A menu or a card shows one at a time; a hint shows
// over either. Adapted from upstream's PanelRoot (paseo-source-control: client/ui.tsx), with menus that take icons, shortcuts,
// disabled reasons, separators and submenus, stay inside the panel, and answer the keyboard on the web.
//
// Usage (layout/Panel.tsx does this once; ui/Dialog.tsx puts a layer inside each dialog):
//   <PanelRoot>{…the panel…}</PanelRoot>
// Then anywhere below: useHint(text), useMenu(), useContextMenu(items), useHoverCard(render), usePanelRoot().

import { useEffect, useMemo, useRef, useState } from "react";
import type { ReactNode, RefObject } from "react";
import { Pressable, ScrollView, View } from "react-native";
import type { PressableStateCallbackType, StyleProp, ViewStyle } from "react-native";
import { useT } from "../../i18n/messages.ts";
import { formatChord } from "../../shortcuts.ts";
import { bindBackdropContextMenu, focusElement, isMac, isWeb, onWindowKeyDown, scrollElementIntoView, suppressContextMenu } from "../../web.ts";
import * as codicon from "../codicons.ts";
import { Glyph } from "../Glyph.tsx";
import { T } from "../Text.tsx";
import { useTheme } from "../theme.ts";
import type { Theme } from "../theme.ts";
import { FloatingContext, isPoint, isSeparator } from "./context.ts";
import type { Anchor, Floating, MenuAction, MenuItem } from "./context.ts";

/** A box inside the panel, and the panel's size. */
interface Box {
  x: number;
  y: number;
  width: number;
  height: number;
}
interface Place extends Box {
  panel: { width: number; height: number };
}
interface Card {
  card: ReactNode;
  pinned: boolean;
  at: { top: number } | { bottom: number };
  room: number;
}
interface Menu {
  id: number;
  place: Place;
  items: MenuItem[];
  trigger: View | null;
}

interface MenuFrame {
  title?: string;
  items: MenuItem[];
  parentIndex?: number;
}

const ROOM = 160; // the least height a card is put in
const EDGE = 4; // what floating things keep clear of the panel's edges
const MENU_WIDTH = 256; // the widest a menu is; narrower panels get a narrower one
const FILL = { position: "absolute", top: 0, right: 0, bottom: 0, left: 0 } as const;

/**
 * Where a card goes (upstream's placeCard). VS Code's hover sits beside the list; a panel can draw nothing outside
 * itself, so a card goes above the section its row is in when there is room there, and else into the section, on the
 * side away from the row, so that the pointer can go on down or up the rows.
 */
function placeCard(row: Box, area: Box | null, panel: Place["panel"]): Omit<Card, "card" | "pinned"> {
  if (area && area.y - 8 >= ROOM) return { at: { bottom: panel.height - area.y + 4 }, room: area.y - 8 };
  const { y, height } = area ?? { y: 0, height: panel.height };
  return row.y + row.height / 2 < y + height / 2
    ? { at: { bottom: panel.height - y - height + 4 }, room: y + height - row.y - row.height - 8 }
    : { at: { top: y + 4 }, room: row.y - y - 8 };
}

/** Under the anchor, or over it when there is no room below, or pressed against the panel's bottom when neither fits. */
function vertical(at: Place, needs: number): ViewStyle {
  const below = at.y + at.height + 2;
  if (below + needs <= at.panel.height - EDGE) return { top: below };
  if (at.y - 2 - needs >= EDGE) return { bottom: at.panel.height - at.y + 2 };
  return { top: Math.max(EDGE, at.panel.height - needs - EDGE) };
}

export interface PanelRootProps {
  children: ReactNode;
  /** Fill the space given (the panel); false inside a dialog, which sizes to its content. */
  fill?: boolean;
  style?: StyleProp<ViewStyle>;
  testID?: string;
}

export function PanelRoot({ children, fill = true, style, testID }: PanelRootProps) {
  const th = useTheme();
  const root = useRef<View>(null);
  const [hint, setHint] = useState<(Place & { text: string }) | null>(null);
  const [shown, show] = useState<Menu | Card | null>(null);
  const menuSeq = useRef(0);
  const leaving = useRef<ReturnType<typeof setTimeout>>(undefined);
  // React tells of the pointer coming onto the card before the row hears it leave, so the card remembers it.
  const onCard = useRef(false);
  const carded = useRef(false);
  carded.current = shown !== null && "card" in shown;
  useEffect(() => () => clearTimeout(leaving.current), []);

  const floating = useMemo<Floating>(() => {
    const measureRoot = (then: (panel: Place["panel"], left: number, top: number) => void) =>
      root.current?.measureInWindow((left, top, width, height) => then({ width, height }, left, top));
    const locate = (anchor: Anchor, then: (place: Place) => void) =>
      measureRoot((panel, left, top) => {
        if (isPoint(anchor)) then({ x: anchor.x - left, y: anchor.y - top, width: 0, height: 0, panel });
        else anchor.measureInWindow((x, y, width, height) => then({ x: x - left, y: y - top, width, height, panel }));
      });
    const keep = () => clearTimeout(leaving.current);
    return {
      root,
      hint: (anchor, text) => locate(anchor, (place) => setHint({ ...place, text })),
      unhint: () => setHint(null),
      menu: (anchor, items) => {
        setHint(null);
        const id = ++menuSeq.current;
        const trigger = isPoint(anchor) ? null : anchor;
        locate(anchor, (place) => {
          if (menuSeq.current !== id) return;
          show({ id, place, items, trigger });
        });
      },
      closeMenu: () => {
        menuSeq.current += 1;
        show((current) => (current && "items" in current ? null : current));
      },
      // A card does not take the place of an open menu, and only a pinned card stays when the pointer leaves it.
      card: (row, area, content, pinned) =>
        locate(row, (place) => {
          const put = (around: Box | null) => {
            keep();
            onCard.current = false;
            show((current) => (current && "items" in current ? current : { card: content, pinned, ...placeCard(place, around, place.panel) }));
          };
          if (area) locate(area, put);
          else put(null);
        }),
      uncard: () => {
        keep();
        if (onCard.current) return;
        leaving.current = setTimeout(() => show((current) => (current && "card" in current && !current.pinned ? null : current)), 300);
      },
      keep,
      carded: () => carded.current,
    };
  }, []);

  const closeMenu = (restoreFocus = true) => {
    menuSeq.current += 1;
    const trigger = shown && "items" in shown ? shown.trigger : null;
    show(null);
    if (!restoreFocus) return;
    if (!focusElement(trigger)) focusElement(root.current); // return focus to trigger when still attached, else panel root
  };
  const box = { position: "absolute", borderWidth: 1, borderColor: th.c.border } as const;
  const fromRight = (at: Place) => ({ right: Math.max(EDGE, at.panel.width - at.x - at.width) });

  return (
    <FloatingContext.Provider value={floating}>
      <View ref={root} focusable={fill} testID={testID} style={[fill ? { flex: 1, minHeight: 0, minWidth: 0 } : null, { backgroundColor: th.c.surface0 }, style]}>
        {children}
        {shown && "card" in shown && (
          <>
            {shown.pinned && <FloatingBackdrop rootRef={root} onDismiss={() => show(null)} />}
            {/* Not a Pressable: its hover ends when the pointer comes onto a button inside it. */}
            <View
              onPointerEnter={() => {
                onCard.current = true;
                floating.keep();
              }}
              onPointerLeave={() => {
                onCard.current = false;
                floating.uncard();
              }}
              style={[box, th.shadow, { left: 8, right: 8, borderRadius: th.radius.lg, backgroundColor: th.c.surface1 }, shown.at]}
            >
              <ScrollView style={{ maxHeight: Math.max(ROOM / 2, shown.room) }} contentContainerStyle={{ padding: 10 }}>
                {shown.card}
              </ScrollView>
            </View>
          </>
        )}
        {shown && "items" in shown && (
          <>
            {/* Anything outside the menu closes it; right-clicking another row smoothly switches the menu to it. */}
            <FloatingBackdrop rootRef={root} onDismiss={() => closeMenu(true)} />
            <MenuSurface key={shown.id} place={shown.place} items={shown.items} onClose={closeMenu} />
          </>
        )}
        {hint && (
          // A hint reaches towards the middle of the panel, and lets the pointer through.
          <View
            testID="ag-hint"
            style={[
              box,
              { maxWidth: Math.min(260, hint.panel.width - 2 * EDGE), paddingVertical: 3, paddingHorizontal: 7, borderRadius: th.radius.sm, backgroundColor: th.c.surface2, pointerEvents: "none" },
              hint.x + hint.width / 2 < hint.panel.width / 2 ? { left: Math.max(EDGE, hint.x) } : fromRight(hint),
              vertical(hint, 28),
            ]}
          >
            <T size={th.small}>{hint.text}</T>
          </View>
        )}
      </View>
    </FloatingContext.Provider>
  );
}

function FloatingBackdrop({ rootRef, onDismiss }: { rootRef: RefObject<View | null>; onDismiss: () => void }) {
  const backdropRef = useRef<View>(null);
  const latestDismiss = useRef(onDismiss);
  latestDismiss.current = onDismiss;
  useEffect(() => bindBackdropContextMenu(backdropRef.current, rootRef.current, () => latestDismiss.current()), [rootRef]);
  return <Pressable ref={backdropRef} accessible={false} onPress={isWeb ? undefined : () => latestDismiss.current()} style={FILL} />;
}

/** A menu's height before it is drawn: rows, separators, the lines that say why an entry is disabled. */
function estimate(items: MenuItem[], th: Theme, back: boolean) {
  let height = 10 + (back ? th.row + 11 : 0);
  for (const item of items) height += isSeparator(item) ? 9 : th.row + 4 + (item.disabled && item.reason ? th.small + 4 : 0);
  return height;
}

const enabled = (item: MenuItem): item is MenuAction => !isSeparator(item) && !item.disabled;

function MenuSurface({ place, items, onClose }: { place: Place; items: MenuItem[]; onClose: (restoreFocus?: boolean) => void }) {
  const th = useTheme();
  const { t } = useT();
  const surfaceRef = useRef<View>(null);
  const backRef = useRef<View>(null);
  const rowRefs = useRef(new Map<number, View>());
  const pendingFocus = useRef<"none" | "scroll" | "focus">("none");
  useEffect(() => suppressContextMenu(surfaceRef.current), []);
  // Submenus open in place of their parent with the parent label as header; Back (or ArrowLeft, or Escape) returns to it.
  // Keep keyboard focus (`focused`) separate from pointer hover (`hovered`) so stray mouse hover never hijacks Enter.
  const [stack, setStack] = useState<MenuFrame[]>([{ items }]);
  const [focused, setFocused] = useState<number | null>(null);
  const [hovered, setHovered] = useState<number | null>(null);
  const frame = stack[stack.length - 1];
  const current = frame.items;
  const nested = stack.length > 1;
  const mac = isMac();
  const width = Math.max(140, Math.min(MENU_WIDTH, place.panel.width - 2 * EDGE));
  const needs = estimate(current, th, nested);
  const height = Math.min(needs, place.panel.height - 2 * EDGE);
  // A menu opened from a button lines up with its right edge; one opened at a point starts there. Either way it stays inside.
  const wanted = place.width === 0 ? place.x : place.x + place.width - width;
  const left = Math.min(Math.max(EDGE, wanted), place.panel.width - width - EDGE);

  useEffect(() => {
    const mode = pendingFocus.current;
    if (mode === "none") return;
    pendingFocus.current = "none";
    const node = focused !== null ? rowRefs.current.get(focused) : nested ? backRef.current : null;
    if (!node) return;
    scrollElementIntoView(node);
    if (mode === "focus") focusElement(node);
  }, [focused, nested, stack.length]);

  const choose = (item: MenuAction, index: number, fromKeyboard = false) => {
    if (item.disabled) return;
    if (item.submenu) {
      rowRefs.current.clear();
      const first = fromKeyboard ? item.submenu.findIndex(enabled) : -1;
      pendingFocus.current = fromKeyboard ? "focus" : "none";
      setStack([...stack, { title: item.label, items: item.submenu, parentIndex: index }]);
      setFocused(first === -1 ? null : first);
      setHovered(null);
      return;
    }
    onClose(true);
    item.onPress?.();
  };
  const back = () => {
    if (!nested) return onClose(true);
    rowRefs.current.clear();
    const parent = stack[stack.length - 2];
    const restore = frame.parentIndex;
    const nextFocused = restore !== undefined && restore < parent.items.length && enabled(parent.items[restore]) ? restore : null;
    pendingFocus.current = nextFocused !== null ? "focus" : "none";
    setStack(stack.slice(0, -1));
    setFocused(nextFocused);
    setHovered(null);
  };

  // The keyboard, on the web: arrows move DOM focus, Enter/Space/ArrowRight act strictly on the focused row.
  const latest = useRef({ current, focused, choose, back, onClose });
  latest.current = { current, focused, choose, back, onClose };
  useEffect(
    () =>
      onWindowKeyDown((event) => {
        const { current, focused, choose, back, onClose } = latest.current;
        const step = (delta: number) => {
          const indexes = current.map((item, index) => (enabled(item) ? index : -1)).filter((index) => index !== -1);
          if (indexes.length === 0) return;
          const at = focused === null ? -1 : indexes.indexOf(focused);
          const next = at === -1 ? (delta > 0 ? 0 : indexes.length - 1) : (at + delta + indexes.length) % indexes.length;
          pendingFocus.current = "focus";
          setFocused(indexes[next]);
          setHovered(null);
        };
        const item = focused === null ? undefined : current[focused];
        switch (event.key) {
          case "ArrowDown":
            step(1);
            return true;
          case "ArrowUp":
            step(-1);
            return true;
          case "Enter":
          case " ":
            if (focused !== null && item && enabled(item)) choose(item, focused, true);
            else if (stack.length > 1 && !current.some(enabled)) back();
            return true;
          case "ArrowRight":
            if (focused !== null && item && enabled(item) && item.submenu) choose(item, focused, true);
            return true;
          case "ArrowLeft":
            back();
            return true;
          case "Escape":
            if (stack.length > 1) back();
            else onClose(true);
            return true;
          case "Tab":
            onClose(false);
            return false;
          default:
            return false;
        }
      }),
    [stack.length],
  );

  const marks = current.some((item) => !isSeparator(item) && (item.icon !== undefined || item.checked !== undefined));
  return (
    <View
      ref={surfaceRef}
      accessibilityRole="menu"
      testID="ag-menu"
      style={[
        { position: "absolute", width, left, maxHeight: place.panel.height - 2 * EDGE, borderWidth: 1, borderColor: th.c.border, borderRadius: th.radius.md, backgroundColor: th.c.surface1, paddingVertical: 5 },
        th.shadow,
        vertical(place, height),
      ]}
    >
      <ScrollView style={{ maxHeight: height - 10 }} keyboardShouldPersistTaps="handled">
        {nested && (
          <>
            <Pressable
              ref={backRef}
              accessibilityRole="menuitem"
              accessibilityLabel={t("common.submenuBack")}
              testID="ag-menu-back"
              onFocus={() => setFocused(null)}
              onPress={back}
              style={({ pressed, hovered: rowHovered }: PressableStateCallbackType & { hovered?: boolean }) => ({
                height: th.row + 4,
                flexDirection: "row",
                alignItems: "center",
                gap: th.space.sm,
                marginHorizontal: 4,
                paddingHorizontal: 8,
                borderRadius: th.radius.sm,
                backgroundColor: pressed ? th.c.surface2 : rowHovered ? th.hover : undefined,
              })}
            >
              <Glyph icon="ChevronLeft" size={th.icon - 2} color={th.c.foregroundMuted} />
              <T size={th.small + 1} weight="600" tone="muted" lines={1} style={{ flex: 1, minWidth: 0 }}>
                {frame.title ?? t("common.back")}
              </T>
            </Pressable>
            <View style={{ height: 1, marginVertical: 4, backgroundColor: th.c.border }} />
          </>
        )}
        {current.map((item, index) =>
          isSeparator(item) ? (
            <View key={item.id} style={{ height: 1, marginVertical: 4, backgroundColor: th.c.border }} />
          ) : (
            <MenuRow
              key={item.id}
              item={item}
              active={index === focused || index === hovered}
              marks={marks}
              mac={mac}
              setNode={(node) => {
                if (node) rowRefs.current.set(index, node);
                else rowRefs.current.delete(index);
              }}
              onFocus={() => setFocused(index)}
              onBlur={() => setFocused((prev) => (prev === index ? null : prev))}
              onHoverIn={() => setHovered(index)}
              onHoverOut={() => setHovered((prev) => (prev === index ? null : prev))}
              onPress={() => choose(item, index, false)}
            />
          ),
        )}
      </ScrollView>
    </View>
  );
}

function MenuRow({
  item,
  active,
  marks,
  mac,
  setNode,
  onFocus,
  onBlur,
  onHoverIn,
  onHoverOut,
  onPress,
}: {
  item: MenuAction;
  active: boolean;
  marks: boolean;
  mac: boolean;
  setNode: (node: View | null) => void;
  onFocus: () => void;
  onBlur: () => void;
  onHoverIn: () => void;
  onHoverOut: () => void;
  onPress: () => void;
}) {
  const th = useTheme();
  const color = item.danger ? th.c.statusDanger : th.c.foreground;
  return (
    <Pressable
      ref={setNode}
      accessibilityRole="menuitem"
      accessibilityLabel={item.label}
      accessibilityHint={item.disabled && item.reason ? item.reason : undefined}
      accessibilityState={{ disabled: item.disabled === true, checked: item.checked }}
      aria-disabled={item.disabled === true}
      testID={item.testID}
      onFocus={item.disabled ? undefined : onFocus}
      onBlur={onBlur}
      onHoverIn={onHoverIn}
      onHoverOut={onHoverOut}
      // Not the disabled prop: that would also stop the hover that shows which entry the pointer is over.
      onPress={item.disabled ? undefined : onPress}
      style={({ pressed }) => ({
        minHeight: th.row + 4,
        justifyContent: "center",
        marginHorizontal: 4,
        paddingHorizontal: 8,
        paddingVertical: 2,
        borderRadius: th.radius.sm,
        opacity: item.disabled ? 0.5 : 1,
        backgroundColor: pressed && !item.disabled ? th.c.surface2 : active ? th.hover : undefined,
      })}
    >
      <View style={{ flexDirection: "row", alignItems: "center", gap: th.space.sm }}>
        {marks && (
          <View style={{ width: th.icon, alignItems: "center" }}>
            {item.checked ? <Glyph icon={codicon.check} color={color} /> : item.icon !== undefined ? <Glyph icon={item.icon} color={item.danger ? color : undefined} /> : null}
          </View>
        )}
        <T color={color} lines={1} style={{ flex: 1, minWidth: 0 }}>
          {item.label}
        </T>
        {item.shortcut !== undefined && (
          <T size={th.small} tone="muted">
            {formatChord(item.shortcut, mac)}
          </T>
        )}
        {item.submenu && <Glyph icon={codicon.chevronRight} size={th.icon - 2} color={th.c.foregroundMuted} />}
      </View>
      {item.disabled && item.reason ? (
        <T size={th.small} tone="muted" lines={2} style={{ paddingLeft: marks ? th.icon + th.space.sm : 0 }}>
          {item.reason}
        </T>
      ) : null}
    </Pressable>
  );
}
