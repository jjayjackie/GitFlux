// The panel's root and its floating layer: hints, menus and hover cards are drawn here, over everything else, so that
// no list can cut them off and nothing is drawn outside the panel. A menu or a card shows one at a time; a hint shows
// over either. Adapted from upstream's PanelRoot (paseo-source-control: client/ui.tsx), with menus that take icons, shortcuts,
// disabled reasons, separators and submenus, stay inside the panel, and answer the keyboard on the web.
//
// Usage (layout/Panel.tsx does this once; ui/Dialog.tsx puts a layer inside each dialog):
//   <PanelRoot>{…the panel…}</PanelRoot>
// Then anywhere below: useHint(text), useMenu(), useContextMenu(items), useHoverCard(render), usePanelRoot().

import { Fragment, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { ReactNode, RefObject } from "react";
import { Pressable, ScrollView, View } from "react-native";
import type { LayoutChangeEvent, StyleProp, ViewStyle } from "react-native";
import { formatChord } from "../../shortcuts.ts";
import { afterLayout, bindBackdropContextMenu, containsActiveElement, focusElement, isFocusLost, isMac, isWeb, onWindowKeyDown, scrollElementIntoView, suppressContextMenu, watchFocusWithin } from "../../web.ts";
import type { WebKeyEvent } from "../../web.ts";
import * as codicon from "../codicons.ts";
import { Glyph } from "../Glyph.tsx";
import { T } from "../Text.tsx";
import { useTheme } from "../theme.ts";
import type { Theme } from "../theme.ts";
import { FloatingContext, isPoint, isSeparator } from "./context.ts";
import type { Anchor, Floating, MenuAction, MenuItem } from "./context.ts";
import { EDGE, MENU_WIDTH, submenuLayout } from "./menuLayout.ts";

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

const ROOM = 160; // the least height a card is put in
const MENU_INSET = 6; // border plus vertical padding
const SUBMENU_OPEN_MS = 140;
const SUBMENU_CLOSE_MS = 220;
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
function vertical(at: Place, needs: number): { top: number } | { bottom: number } {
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
  const panelSize = useRef<Place["panel"] | null>(null);
  const [hint, setHint] = useState<(Place & { text: string }) | null>(null);
  const [shown, setShown] = useState<Menu | Card | null>(null);
  const shownRef = useRef<Menu | Card | null>(null);
  const focusOwned = useRef(false);
  const ownsFocus = useCallback(() => focusOwned.current, []);
  const menuSeq = useRef(0);
  const cancelRestore = useRef<(() => void) | null>(null);
  const leaving = useRef<ReturnType<typeof setTimeout>>(undefined);
  // React tells of the pointer coming onto the card before the row hears it leave, so the card remembers it.
  const onCard = useRef(false);
  useEffect(() => () => clearTimeout(leaving.current), []);
  const show = useCallback((next: Menu | Card | null) => {
    shownRef.current = next;
    setShown(next);
  }, []);
  const cancelFocusRestore = useCallback(() => {
    cancelRestore.current?.();
    cancelRestore.current = null;
  }, []);
  useLayoutEffect(() => {
    const panel = root.current;
    focusOwned.current = containsActiveElement(panel);
    const stopWatching = watchFocusWithin(panel, (within) => {
      focusOwned.current = within;
    });
    return () => {
      stopWatching();
      focusOwned.current = false;
      cancelFocusRestore();
    };
  }, [cancelFocusRestore]);

  const dismissMenu = useCallback((restore: boolean, deferFallback: boolean) => {
    menuSeq.current += 1;
    const menu = shownRef.current;
    if (!menu || !("items" in menu)) return;
    const { trigger } = menu;
    show(null);
    cancelFocusRestore();
    if (!restore) return;
    if (!focusElement(trigger)) focusElement(root.current);
    if (deferFallback) {
      // A layout breakpoint can unmount the trigger after the immediate restore.
      cancelRestore.current = afterLayout(() => {
        cancelRestore.current = null;
        if (focusOwned.current && isFocusLost() && !focusElement(trigger)) focusElement(root.current);
      });
    }
  }, [cancelFocusRestore, show]);

  const closeMenuForLayout = useCallback(() => {
    const hadFocus = focusOwned.current && (containsActiveElement(root.current) || isFocusLost());
    dismissMenu(hadFocus, true);
  }, [dismissMenu]);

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
        cancelFocusRestore();
        focusOwned.current = containsActiveElement(root.current);
        setHint(null);
        const id = ++menuSeq.current;
        const trigger = isPoint(anchor) ? null : anchor;
        locate(anchor, (place) => {
          if (menuSeq.current !== id) return;
          show({ id, place, items, trigger });
        });
      },
      closeMenu: closeMenuForLayout,
      // A card does not take the place of an open menu, and only a pinned card stays when the pointer leaves it.
      card: (row, area, content, pinned) =>
        locate(row, (place) => {
          const put = (around: Box | null) => {
            keep();
            onCard.current = false;
            const current = shownRef.current;
            if (!current || "card" in current) show({ card: content, pinned, ...placeCard(place, around, place.panel) });
          };
          if (area) locate(area, put);
          else put(null);
        }),
      uncard: () => {
        keep();
        if (onCard.current) return;
        leaving.current = setTimeout(() => {
          const current = shownRef.current;
          if (current && "card" in current && !current.pinned) show(null);
        }, 300);
      },
      keep,
      carded: () => shownRef.current !== null && "card" in shownRef.current,
    };
  }, [cancelFocusRestore, closeMenuForLayout, show]);

  const closeMenu = (restoreFocus = true) => dismissMenu(restoreFocus, false);
  const onLayout = (event: LayoutChangeEvent) => {
    const { width, height } = event.nativeEvent.layout;
    const previous = panelSize.current;
    panelSize.current = { width, height };
    if (previous && previous.width > 0 && previous.height > 0 && (previous.width !== width || previous.height !== height)) {
      closeMenuForLayout();
    }
  };
  const box = { position: "absolute", borderWidth: 1, borderColor: th.c.border } as const;
  const fromRight = (at: Place) => ({ right: Math.max(EDGE, at.panel.width - at.x - at.width) });

  return (
    <FloatingContext.Provider value={floating}>
      <View ref={root} onLayout={onLayout} focusable={fill} testID={testID} style={[fill ? { flex: 1, minHeight: 0, minWidth: 0 } : null, { backgroundColor: th.c.surface0 }, style]}>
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
            <MenuSurface key={shown.id} place={shown.place} items={shown.items} ownsFocus={ownsFocus} onClose={closeMenu} />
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
function estimate(items: MenuItem[], th: Theme) {
  let height = 2 * MENU_INSET;
  for (const item of items) height += isSeparator(item) ? 9 : th.row + 4 + (item.disabled && item.reason ? th.small + 4 : 0);
  return height;
}

const enabled = (item: MenuItem): item is MenuAction => !isSeparator(item) && !item.disabled;

type MenuPath = readonly number[];

function expanded(path: MenuPath, open: MenuPath): boolean {
  return path.every((index, depth) => open[depth] === index);
}

function itemsAt(items: MenuItem[], path: MenuPath): MenuItem[] {
  for (const index of path) {
    const row = items[index];
    if (!row || !enabled(row) || !row.submenu) return [];
    items = row.submenu;
  }
  return items;
}

function MenuSurface({ place, items, ownsFocus, onClose }: {
  place: Place;
  items: MenuItem[];
  ownsFocus: () => boolean;
  onClose: (restoreFocus?: boolean) => void;
}) {
  const th = useTheme();
  const surfaceRef = useRef<View>(null);
  const flyoutRef = useRef<View>(null);
  const rowRefs = useRef(new Map<string, View>());
  const pendingFocus = useRef<MenuPath | null>(null);
  const opening = useRef<{ key: string; timer: ReturnType<typeof setTimeout> } | null>(null);
  const closing = useRef<ReturnType<typeof setTimeout>>(undefined);
  const [open, setOpen] = useState<MenuPath>([]);
  const [focused, setFocused] = useState<MenuPath | null>(null);
  const [hovered, setHovered] = useState<string | null>(null);
  const [rowOffsets, setRowOffsets] = useState<Record<number, number>>({});
  const [scrollTop, setScrollTop] = useState(0);
  const mac = isMac();
  const width = Math.max(0, Math.min(MENU_WIDTH, place.panel.width - 2 * EDGE));
  const height = Math.min(estimate(items, th), place.panel.height - 2 * EDGE);
  // A menu opened from a button lines up with its right edge; one opened at a point starts there. Either way it stays inside.
  const wanted = place.width === 0 ? place.x : place.x + place.width - width;
  const left = Math.max(EDGE, Math.min(wanted, place.panel.width - width - EDGE));
  const position = vertical(place, height);
  // Keep the top fixed as inline rows expand so the parent row stays under the pointer.
  const top = "top" in position ? position.top : place.panel.height - position.bottom - height;
  const rootIndex = open.at(0);
  const flyoutItems = rootIndex === undefined ? [] : itemsAt(items, [rootIndex]);
  const rowTop = rootIndex === undefined ? top : top + MENU_INSET + (rowOffsets[rootIndex] ?? 0) - scrollTop;
  const layout = submenuLayout(place.panel, { left, width }, rowTop, estimate(flyoutItems, th));
  const flyoutOpen = layout.mode === "flyout" && rootIndex !== undefined;

  const cancelOpen = (key?: string) => {
    const pending = opening.current;
    if (!pending || (key !== undefined && key !== pending.key)) return;
    clearTimeout(pending.timer);
    opening.current = null;
  };
  const cancelClose = () => clearTimeout(closing.current);
  useLayoutEffect(() => () => {
    clearTimeout(opening.current?.timer);
    clearTimeout(closing.current);
  }, []);
  useEffect(() => suppressContextMenu(surfaceRef.current), []);
  useEffect(() => suppressContextMenu(flyoutRef.current), [flyoutOpen]);

  const focusRow = useCallback((path: MenuPath) => {
    const node = rowRefs.current.get(path.join("/"));
    if (!node) {
      pendingFocus.current = path;
      return;
    }
    pendingFocus.current = null;
    scrollElementIntoView(node);
    focusElement(node);
    setFocused(path);
  }, []);
  useLayoutEffect(() => {
    if (pendingFocus.current !== null) focusRow(pendingFocus.current);
  }, [open, focusRow]);

  const changeOpen = (next: MenuPath, focus?: MenuPath) => {
    // When hover hides the focused child, return to its visible parent. Hover alone never takes keyboard focus.
    let restore = focused;
    while (restore !== null && !expanded(restore.slice(0, -1), next)) {
      restore = restore.slice(0, -1);
    }
    setOpen(next);
    if (focus !== undefined) {
      focusRow(focus);
    } else if (restore !== null && restore !== focused) {
      if (ownsFocus()) {
        focusRow(restore);
      } else {
        pendingFocus.current = null;
        setFocused(null);
      }
    }
  };

  const cancelHover = () => {
    cancelOpen();
    cancelClose();
  };

  const choose = (item: MenuAction, path: MenuPath, fromKeyboard = false) => {
    if (item.disabled) return;
    cancelHover();
    if (item.submenu) {
      if (!fromKeyboard && expanded(path, open)) {
        changeOpen(path.slice(0, -1));
      } else {
        const first = fromKeyboard ? item.submenu.findIndex(enabled) : -1;
        changeOpen(expanded(path, open) ? open : path, first === -1 ? undefined : [...path, first]);
      }
      return;
    }
    onClose(true);
    item.onPress?.();
  };
  // The keyboard, on the web: arrows move DOM focus, Enter/Space/ArrowRight act strictly on the focused row.
  const handleKey = (event: WebKeyEvent) => {
    const parent = focused?.slice(0, -1) ?? [];
    const current = itemsAt(items, parent);
    const index = focused?.at(-1);
    const item = index === undefined ? undefined : current[index];
    switch (event.key) {
      case "ArrowDown":
      case "ArrowUp": {
        const indexes = current.flatMap((row, index) => enabled(row) ? [index] : []);
        if (indexes.length > 0) {
          const forward = event.key === "ArrowDown";
          const at = index === undefined ? -1 : indexes.indexOf(index);
          const next = at === -1 ? (forward ? 0 : indexes.length - 1) : (at + (forward ? 1 : -1) + indexes.length) % indexes.length;
          const nextIndex = indexes[next];
          if (flyoutOpen && parent.length === 0 && nextIndex !== open[0]) setOpen([]);
          focusRow([...parent, nextIndex]);
        }
        break;
      }
      case "Enter":
      case " ":
      case "ArrowRight":
        if (focused !== null && item && enabled(item) && (event.key !== "ArrowRight" || item.submenu)) choose(item, focused, true);
        break;
      case "ArrowLeft":
      case "Escape": {
        const back = event.key === "ArrowLeft" && parent.length > 0 ? parent : open;
        if (back.length === 0) onClose(true);
        else changeOpen(back.slice(0, -1), back);
        break;
      }
      case "Tab":
        cancelHover();
        onClose(false);
        return false;
      default:
        return false;
    }
    cancelHover();
    setHovered(null);
    return true;
  };
  const latest = useRef({ handleKey, changeOpen });
  latest.current = { handleKey, changeOpen };
  useEffect(() => onWindowKeyDown((event) => latest.current.handleKey(event)), []);

  const closeFlyoutSoon = () => {
    if (!flyoutOpen) return;
    cancelClose();
    closing.current = setTimeout(() => latest.current.changeOpen([]), SUBMENU_CLOSE_MS);
  };
  const leaveSurface = () => {
    cancelOpen();
    closeFlyoutSoon();
  };
  const hoverRow = (item: MenuAction, path: MenuPath, key: string, inline: boolean) => {
    setHovered(key);
    cancelOpen();
    // Auto-expand on hover only for side flyouts: inline vertical accordions shift sibling rows under a stationary
    // pointer when collapsing, causing cascading hover leapfrog (e.g. Remote -> Stash -> Tags).
    if (inline) return;
    if (enabled(item) && item.submenu) {
      cancelClose();
      if (expanded(path, open)) return;
      const timer = setTimeout(() => {
        opening.current = null;
        latest.current.changeOpen(path);
      }, SUBMENU_OPEN_MS);
      opening.current = { key, timer };
    } else if (path.length === 1) {
      closeFlyoutSoon();
    }
  };

  const focusedKey = focused?.join("/");
  const renderRows = (rows: MenuItem[], parent: MenuPath): ReactNode => {
    const marks = rows.some((item) => !isSeparator(item) && (item.icon !== undefined || item.checked !== undefined));
    return rows.map((item, index) => {
      if (isSeparator(item)) return <View key={item.id} style={{ height: 1, marginVertical: 4, backgroundColor: th.c.border }} />;
      const path = [...parent, index];
      const key = path.join("/");
      const isOpen = expanded(path, open);
      const inline = parent.length > 0 || layout.mode === "inline";
      return (
        <Fragment key={item.id}>
          <MenuRow
            item={item}
            active={key === focusedKey || key === hovered || isOpen}
            expanded={item.submenu ? isOpen : undefined}
            inline={inline}
            marks={marks}
            mac={mac}
            setNode={(node) => {
              if (node) rowRefs.current.set(key, node);
              else rowRefs.current.delete(key);
            }}
            onLayout={!inline && item.submenu ? (event) => {
              const y = event.nativeEvent.layout.y;
              setRowOffsets((offsets) => offsets[index] === y ? offsets : { ...offsets, [index]: y });
            } : undefined}
            onFocus={() => setFocused(path)}
            onBlur={() => setFocused((current) => current?.join("/") === key ? null : current)}
            onHoverIn={() => hoverRow(item, path, key, inline)}
            onHoverOut={() => {
              cancelOpen(key);
              setHovered((current) => current === key ? null : current);
            }}
            onPressIn={cancelHover}
            onPress={() => choose(item, path)}
          />
          {inline && isOpen && item.submenu && (
            <View style={{ marginLeft: th.space.lg, borderLeftWidth: 1, borderColor: th.c.border }}>
              {renderRows(item.submenu, path)}
            </View>
          )}
        </Fragment>
      );
    });
  };

  const surface = { position: "absolute", borderWidth: 1, borderColor: th.c.border, borderRadius: th.radius.md, backgroundColor: th.c.surface1, paddingVertical: MENU_INSET - 1 } as const;
  const scrollHeight = (y: number) => Math.max(0, place.panel.height - EDGE - y - 2 * MENU_INSET);
  return (
    <>
      <View
        ref={surfaceRef}
        accessibilityRole="menu"
        testID="ag-menu"
        onPointerEnter={cancelClose}
        onPointerLeave={(event) => { if (event.nativeEvent.pointerType !== "touch") leaveSurface(); }}
        style={[surface, th.shadow, { width, left, top }]}
      >
        <ScrollView
          style={{ maxHeight: scrollHeight(top) }}
          keyboardShouldPersistTaps="handled"
          onScroll={layout.mode === "flyout" ? (event) => setScrollTop(event.nativeEvent.contentOffset.y) : undefined}
          scrollEventThrottle={16}
        >
          {renderRows(items, [])}
        </ScrollView>
      </View>
      {layout.mode === "flyout" && rootIndex !== undefined && (
        <View
          ref={flyoutRef}
          accessibilityRole="menu"
          testID="ag-menu-submenu"
          onPointerEnter={cancelHover}
          onPointerLeave={(event) => { if (event.nativeEvent.pointerType !== "touch") leaveSurface(); }}
          style={[surface, th.shadow, { left: layout.left, width: layout.width, top: layout.top }]}
        >
          <ScrollView style={{ maxHeight: scrollHeight(layout.top) }} keyboardShouldPersistTaps="handled">
            {renderRows(flyoutItems, [rootIndex])}
          </ScrollView>
        </View>
      )}
    </>
  );
}

function MenuRow({
  item,
  active,
  expanded,
  inline,
  marks,
  mac,
  setNode,
  onLayout,
  onFocus,
  onBlur,
  onHoverIn,
  onHoverOut,
  onPressIn,
  onPress,
}: {
  item: MenuAction;
  active: boolean;
  expanded?: boolean;
  inline: boolean;
  marks: boolean;
  mac: boolean;
  setNode: (node: View | null) => void;
  onLayout?: (event: LayoutChangeEvent) => void;
  onFocus: () => void;
  onBlur: () => void;
  onHoverIn: () => void;
  onHoverOut: () => void;
  onPressIn: () => void;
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
      accessibilityState={{ disabled: item.disabled === true, checked: item.checked, expanded }}
      aria-disabled={item.disabled === true}
      testID={item.testID}
      onLayout={onLayout}
      onFocus={item.disabled ? undefined : onFocus}
      onBlur={onBlur}
      onHoverIn={onHoverIn}
      onHoverOut={onHoverOut}
      // Not the disabled prop: that would also stop the hover that shows which entry the pointer is over.
      onPressIn={item.disabled ? undefined : onPressIn}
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
        {item.submenu && <Glyph icon={inline && expanded ? codicon.chevronDown : codicon.chevronRight} size={th.icon - 2} color={th.c.foregroundMuted} />}
      </View>
      {item.disabled && item.reason ? (
        <T size={th.small} tone="muted" lines={2} style={{ paddingLeft: marks ? th.icon + th.space.sm : 0 }}>
          {item.reason}
        </T>
      ) : null}
    </Pressable>
  );
}
