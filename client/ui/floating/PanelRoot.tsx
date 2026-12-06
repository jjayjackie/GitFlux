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
  const pendingMenu = useRef<{ id: number; items: MenuItem[] } | null>(null);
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
    pendingMenu.current = null;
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
        if (!root.current) {
          pendingMenu.current = null;
          return 0;
        }
        const id = ++menuSeq.current;
        const trigger = isPoint(anchor) ? null : anchor;
        pendingMenu.current = { id, items };
        locate(anchor, (place) => {
          if (menuSeq.current !== id) return;
          const latestItems = pendingMenu.current?.id === id ? pendingMenu.current.items : items;
          pendingMenu.current = null;
          show({ id, place, items: latestItems, trigger });
        });
        return id;
      },
      updateMenu: (id, items) => {
        if (id <= 0 || menuSeq.current !== id) return;
        if (pendingMenu.current?.id === id) {
          if (items.length === 0) {
            pendingMenu.current = null;
            menuSeq.current += 1;
            return;
          }
          pendingMenu.current = { id, items };
          return;
        }
        const current = shownRef.current;
        if (!current || !("items" in current) || current.id !== id) return;
        if (items.length === 0) {
          closeMenuForLayout();
          return;
        }
        show({ ...current, items });
      },
      isMenuOpen: (id) => {
        if (id <= 0 || menuSeq.current !== id) return false;
        if (pendingMenu.current?.id === id) return true;
        const current = shownRef.current;
        return current !== null && "items" in current && current.id === id;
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

/** Non-empty disabled reasons shared by at least two rows in one menu level, in first-seen order. */
function sharedDisabledReasons(items: readonly MenuItem[]): string[] {
  const counts = new Map<string, number>();
  for (const item of items) {
    if (isSeparator(item) || !item.disabled) continue;
    const reason = item.reason?.trim();
    if (!reason) continue;
    counts.set(reason, (counts.get(reason) ?? 0) + 1);
  }
  const shared: string[] = [];
  for (const [reason, count] of counts) {
    if (count >= 2) shared.push(reason);
  }
  return shared;
}

/** A menu's height before it is drawn: shared notice banner, rows, separators, and unique disabled reasons. */
function estimate(items: MenuItem[], th: Theme) {
  const shared = sharedDisabledReasons(items);
  const sharedSet = shared.length > 0 ? new Set(shared) : null;
  let height = 2 * MENU_INSET + (shared.length > 0 ? shared.length * (th.small + 4) + 12 : 0);
  for (const item of items) {
    if (isSeparator(item)) {
      height += 9;
    } else {
      const reason = item.disabled ? item.reason?.trim() : undefined;
      const inlineReason = Boolean(reason && !(sharedSet?.has(reason) ?? false));
      height += th.row + 4 + (inlineReason ? th.small + 4 : 0);
    }
  }
  return height;
}

const enabled = (item: MenuItem): item is MenuAction => !isSeparator(item) && !item.disabled;

type MenuPath = readonly string[];

const PATH_SEP = "\u0000";
const pathKey = (path: MenuPath): string => path.join(PATH_SEP);

function findAction(items: readonly MenuItem[], id: string): MenuAction | undefined {
  for (const item of items) {
    if (!isSeparator(item) && item.id === id) return item;
  }
  return undefined;
}

function expanded(path: MenuPath, open: MenuPath): boolean {
  return path.every((id, depth) => open[depth] === id);
}

function itemsAt(items: MenuItem[], path: MenuPath): MenuItem[] {
  for (const id of path) {
    const row = findAction(items, id);
    if (!row || !enabled(row) || !row.submenu) return [];
    items = row.submenu;
  }
  return items;
}

/** Trims an open submenu path at the first missing, disabled, or non-submenu entry. */
function clampOpenPath(items: MenuItem[], path: MenuPath): MenuPath {
  let current = items;
  let valid = 0;
  for (const id of path) {
    const row = findAction(current, id);
    if (!row || !enabled(row) || !row.submenu) break;
    current = row.submenu;
    valid += 1;
  }
  return valid === path.length ? path : path.slice(0, valid);
}

/** Keeps focus on the same entry by id when still visible and enabled, else walks up to the nearest enabled ancestor. */
function clampFocusedPath(items: MenuItem[], open: MenuPath, path: MenuPath | null): MenuPath | null {
  if (path === null || path.length === 0) return null;
  const parent = path.slice(0, -1);
  if (expanded(parent, open)) {
    const row = findAction(itemsAt(items, parent), path[path.length - 1]);
    if (row && enabled(row)) return path;
  }
  for (let len = Math.min(parent.length, open.length + 1); len >= 1; len -= 1) {
    const ancestor = path.slice(0, len);
    const ancestorParent = ancestor.slice(0, -1);
    if (!expanded(ancestorParent, open)) continue;
    const row = findAction(itemsAt(items, ancestorParent), ancestor[len - 1]);
    if (row && enabled(row)) return ancestor;
  }
  return null;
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
  const [rowOffsets, setRowOffsets] = useState<ReadonlyMap<string, number>>(() => new Map());
  const [scrollTop, setScrollTop] = useState(0);
  const mac = isMac();
  const width = Math.max(0, Math.min(MENU_WIDTH, place.panel.width - 2 * EDGE));
  // A menu opened from a button lines up with its right edge; one opened at a point starts there. Either way it stays inside.
  const wanted = place.width === 0 ? place.x : place.x + place.width - width;
  const left = Math.max(EDGE, Math.min(wanted, place.panel.width - width - EDGE));
  // Pin the initial top so inline expansions and live item updates never shift the menu under the pointer.
  const [top] = useState(() => {
    const initialHeight = Math.min(estimate(items, th), place.panel.height - 2 * EDGE);
    const position = vertical(place, initialHeight);
    return "top" in position ? position.top : place.panel.height - position.bottom - initialHeight;
  });
  const effectiveOpen = clampOpenPath(items, open);
  const effectiveFocused = clampFocusedPath(items, effectiveOpen, focused);
  const rootId = effectiveOpen.at(0);
  const flyoutItems = rootId === undefined ? [] : itemsAt(items, [rootId]);
  const rowTop = rootId === undefined ? top : top + MENU_INSET + (rowOffsets.get(rootId) ?? 0) - scrollTop;
  const layout = submenuLayout(place.panel, { left, width }, rowTop, estimate(flyoutItems, th));
  const flyoutOpen = layout.mode === "flyout" && rootId !== undefined;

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
    const node = rowRefs.current.get(pathKey(path));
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
    if (effectiveOpen !== open) setOpen(effectiveOpen);
    if (effectiveFocused !== focused) {
      setFocused(effectiveFocused);
      if (effectiveFocused !== null && ownsFocus()) focusRow(effectiveFocused);
    }
    if (pendingFocus.current !== null) {
      const nextPending = clampFocusedPath(items, effectiveOpen, pendingFocus.current);
      if (nextPending === null) pendingFocus.current = null;
      else focusRow(nextPending);
    }
  }, [items, open, effectiveOpen, focused, effectiveFocused, ownsFocus, focusRow]);

  const changeOpen = (next: MenuPath, focus?: MenuPath) => {
    // When hover hides the focused child, return to its visible parent. Hover alone never takes keyboard focus.
    let restore = effectiveFocused;
    while (restore !== null && !expanded(restore.slice(0, -1), next)) {
      restore = restore.slice(0, -1);
    }
    setOpen(next);
    if (focus !== undefined) {
      focusRow(focus);
    } else if (restore !== null && restore !== effectiveFocused) {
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
      if (!fromKeyboard && expanded(path, effectiveOpen)) {
        changeOpen(path.slice(0, -1));
      } else {
        const first = fromKeyboard ? item.submenu.find(enabled) : undefined;
        changeOpen(expanded(path, effectiveOpen) ? effectiveOpen : path, first === undefined ? undefined : [...path, first.id]);
      }
      return;
    }
    onClose(true);
    item.onPress?.();
  };
  // The keyboard, on the web: arrows move DOM focus, Enter/Space/ArrowRight act strictly on the focused row.
  const handleKey = (event: WebKeyEvent) => {
    const parent = effectiveFocused?.slice(0, -1) ?? [];
    const current = itemsAt(items, parent);
    const currentId = effectiveFocused?.at(-1);
    const item = currentId === undefined ? undefined : findAction(current, currentId);
    switch (event.key) {
      case "ArrowDown":
      case "ArrowUp": {
        const ids = current.filter(enabled).map((row) => row.id);
        if (ids.length > 0) {
          const forward = event.key === "ArrowDown";
          const at = currentId === undefined ? -1 : ids.indexOf(currentId);
          const next = at === -1 ? (forward ? 0 : ids.length - 1) : (at + (forward ? 1 : -1) + ids.length) % ids.length;
          const nextId = ids[next];
          if (flyoutOpen && parent.length === 0 && nextId !== effectiveOpen[0]) setOpen([]);
          focusRow([...parent, nextId]);
        }
        break;
      }
      case "Enter":
      case " ":
      case "ArrowRight":
        if (effectiveFocused !== null && item && enabled(item) && (event.key !== "ArrowRight" || item.submenu)) choose(item, effectiveFocused, true);
        break;
      case "ArrowLeft":
      case "Escape": {
        const back = event.key === "ArrowLeft" && parent.length > 0 ? parent : effectiveOpen;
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
      if (expanded(path, effectiveOpen)) return;
      const timer = setTimeout(() => {
        opening.current = null;
        latest.current.changeOpen(path);
      }, SUBMENU_OPEN_MS);
      opening.current = { key, timer };
    } else if (path.length === 1) {
      closeFlyoutSoon();
    }
  };

  const focusedKey = effectiveFocused ? pathKey(effectiveFocused) : undefined;
  const renderRows = (rows: MenuItem[], parent: MenuPath): ReactNode => {
    const marks = rows.some((item) => !isSeparator(item) && (item.icon !== undefined || item.checked !== undefined));
    const shared = sharedDisabledReasons(rows);
    const sharedSet = shared.length > 0 ? new Set(shared) : null;
    return (
      <>
        {shared.length > 0 && (
          <View
            accessibilityRole="text"
            testID={parent.length === 0 ? "ag-menu-notice" : `ag-menu-notice-${parent.join("-")}`}
            style={{
              flexDirection: "row",
              alignItems: "flex-start",
              gap: 6,
              marginHorizontal: 4,
              marginBottom: 4,
              paddingHorizontal: 8,
              paddingVertical: 5,
              borderRadius: th.radius.sm,
              backgroundColor: th.c.surface2,
              borderWidth: 1,
              borderColor: th.c.border,
            }}
          >
            <View style={{ paddingTop: 1, flexShrink: 0 }}>
              <Glyph icon="Info" size={th.small + 2} color={th.c.foregroundMuted} />
            </View>
            <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
              {shared.map((reason) => (
                <T key={reason} size={th.small} tone="muted" lines={2}>
                  {reason}
                </T>
              ))}
            </View>
          </View>
        )}
        {rows.map((item) => {
          if (isSeparator(item)) return <View key={item.id} style={{ height: 1, marginVertical: 4, backgroundColor: th.c.border }} />;
          const path = [...parent, item.id];
          const key = pathKey(path);
          const isOpen = expanded(path, effectiveOpen);
          const inline = parent.length > 0 || layout.mode === "inline";
          const trimmedReason = item.disabled ? item.reason?.trim() : undefined;
          const hideReason = Boolean(trimmedReason && sharedSet?.has(trimmedReason));
          return (
            <Fragment key={item.id}>
              <MenuRow
                item={item}
                active={key === focusedKey || key === hovered || isOpen}
                expanded={item.submenu ? isOpen : undefined}
                inline={inline}
                marks={marks}
                hideReason={hideReason}
                mac={mac}
                setNode={(node) => {
                  if (node) rowRefs.current.set(key, node);
                  else rowRefs.current.delete(key);
                }}
                onLayout={!inline && item.submenu ? (event) => {
                  const y = event.nativeEvent.layout.y;
                  setRowOffsets((offsets) => (offsets.get(item.id) === y ? offsets : new Map(offsets).set(item.id, y)));
                } : undefined}
                onFocus={() => setFocused(path)}
                onBlur={() => setFocused((current) => (current !== null && pathKey(current) === key ? null : current))}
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
        })}
      </>
    );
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
      {layout.mode === "flyout" && rootId !== undefined && (
        <View
          ref={flyoutRef}
          accessibilityRole="menu"
          testID="ag-menu-submenu"
          onPointerEnter={cancelHover}
          onPointerLeave={(event) => { if (event.nativeEvent.pointerType !== "touch") leaveSurface(); }}
          style={[surface, th.shadow, { left: layout.left, width: layout.width, top: layout.top }]}
        >
          <ScrollView style={{ maxHeight: scrollHeight(layout.top) }} keyboardShouldPersistTaps="handled">
            {renderRows(flyoutItems, [rootId])}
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
  hideReason,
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
  hideReason: boolean;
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
        paddingLeft: 8,
        paddingRight: 12,
        paddingVertical: 2,
        borderRadius: th.radius.sm,
        opacity: item.disabled ? 0.5 : 1,
        backgroundColor: pressed && !item.disabled ? th.c.surface2 : active ? th.hover : undefined,
      })}
    >
      <View style={{ flexDirection: "row", alignItems: "center", gap: th.space.sm, minWidth: 0 }}>
        {marks && (
          <View style={{ width: th.icon, alignItems: "center", flexShrink: 0 }}>
            {item.checked ? <Glyph icon={codicon.check} color={color} /> : item.icon !== undefined ? <Glyph icon={item.icon} color={item.danger ? color : undefined} /> : null}
          </View>
        )}
        <T color={color} lines={1} style={{ flex: 1, minWidth: 0 }}>
          {item.label}
        </T>
        {item.shortcut !== undefined && (
          <T size={th.small} tone="muted" lines={1} style={{ flexShrink: 0, paddingRight: 2 }}>
            {formatChord(item.shortcut, mac)}
          </T>
        )}
        {item.submenu && (
          <View style={{ flexShrink: 0 }}>
            <Glyph icon={inline && expanded ? codicon.chevronDown : codicon.chevronRight} size={th.icon - 2} color={th.c.foregroundMuted} />
          </View>
        )}
      </View>
      {!hideReason && item.disabled && item.reason ? (
        <T size={th.small} tone="muted" lines={2} style={{ paddingLeft: marks ? th.icon + th.space.sm : 0 }}>
          {item.reason}
        </T>
      ) : null}
    </Pressable>
  );
}
