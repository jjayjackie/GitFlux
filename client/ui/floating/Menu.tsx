// Menus: primary actions sit inline, everything else in a menu that opens three ways (architecture §9) — right-click on
// the web, a long press on touch, and a trailing "more" button always.
//
// Usage:
//   const items = (): MenuItem[] => [
//     { id: "checkout", label: t(…), icon: codicon.gitBranch, onPress: checkout },
//     separator("s1"),
//     { id: "delete", label: t("common.delete"), danger: true, disabled: !gate.allowed, reason: gate.reason, onPress: remove },
//   ];
//   const menu = useContextMenu(items);
//   <Row {...menu.rowProps} onPress={select}>…<MoreButton items={items} /></Row>
//
//   const { open } = useMenu();  open(buttonRef.current, items)   // against a view
//   open({ x, y }, items)                                          // at a point in the window

import { useEffect, useRef } from "react";
import type { RefObject } from "react";
import type { View } from "react-native";
import { useT } from "../../i18n/messages.ts";
import { bindContextMenu } from "../../web.ts";
import { IconButton } from "../IconButton.tsx";
import { useFloating } from "./context.ts";
import type { Anchor, Floating, MenuItem } from "./context.ts";

export type { MenuAction, MenuItem, MenuSeparator } from "./context.ts";
export { isSeparator, separator } from "./context.ts";

/** Items, or a function that builds them when the menu opens (cheaper for long lists of rows). */
export type MenuItems = MenuItem[] | (() => MenuItem[]);

const build = (items: MenuItems) => (typeof items === "function" ? items() : items);

/** Pushes fresh items into an already-open (or pending-measurement) menu on re-render; zero work while closed. */
function useLiveMenu(floating: Floating, menuId: RefObject<number>, items: MenuItems | undefined, disabled?: boolean) {
  useEffect(() => {
    const id = menuId.current;
    if (id === 0) return;
    if (!floating.isMenuOpen(id)) {
      menuId.current = 0;
      return;
    }
    if (disabled) {
      menuId.current = 0;
      floating.closeMenu();
      return;
    }
    if (items === undefined) return;
    const built = build(items);
    if (built.length === 0) {
      menuId.current = 0;
      floating.closeMenu();
    } else {
      floating.updateMenu(id, built);
    }
  });
}

export interface UseMenuOptions {
  disabled?: boolean;
}

/** Opens and closes menus. Choosing an entry, pressing anywhere else, or Escape closes it. */
export function useMenu(items?: MenuItems, options: UseMenuOptions = {}) {
  const floating = useFloating();
  const menuId = useRef(0);
  const lastSource = useRef<MenuItems | undefined>(undefined);
  const latest = useRef({ items, disabled: options.disabled });
  latest.current = { items, disabled: options.disabled };
  const liveSource = items ?? (typeof lastSource.current === "function" ? lastSource.current : undefined);
  useLiveMenu(floating, menuId, liveSource, options.disabled);
  return {
    open: (anchor: Anchor | null, nextItems?: MenuItems): number => {
      if (latest.current.disabled || !anchor) return 0;
      const source = nextItems ?? latest.current.items;
      if (source === undefined) return 0;
      const built = build(source);
      if (built.length === 0) return 0;
      lastSource.current = source;
      const id = floating.menu(anchor, built);
      menuId.current = id;
      return id;
    },
    update: (nextItems: MenuItems) => {
      const id = menuId.current;
      if (id === 0) return;
      if (!floating.isMenuOpen(id)) {
        menuId.current = 0;
        return;
      }
      lastSource.current = nextItems;
      const built = build(nextItems);
      if (built.length === 0) {
        menuId.current = 0;
        floating.closeMenu();
      } else {
        floating.updateMenu(id, built);
      }
    },
    isOpen: (): boolean => {
      const id = menuId.current;
      if (id === 0) return false;
      if (!floating.isMenuOpen(id)) {
        menuId.current = 0;
        return false;
      }
      return true;
    },
    close: () => {
      menuId.current = 0;
      floating.closeMenu();
    },
  };
}

/**
 * A context menu for a row. Spread `rowProps` into the row's Pressable (or ui/Row.tsx): it brings the ref the menu is
 * measured against, right-click on the web (through client/web.ts) and a long press on touch. `open()` opens it from
 * code. Without items (or `disabled`) nothing opens.
 */
export function useContextMenu(items: MenuItems, options: { disabled?: boolean } = {}) {
  const floating = useFloating();
  const ref = useRef<View>(null);
  const menuId = useRef(0);
  const latest = useRef({ items, disabled: options.disabled });
  latest.current = { items, disabled: options.disabled };
  useLiveMenu(floating, menuId, items, options.disabled);
  const openAt = (anchor: Anchor | null): boolean => {
    if (latest.current.disabled || !anchor) return false;
    const built = build(latest.current.items);
    if (built.length === 0) return false;
    const id = floating.menu(anchor, built);
    menuId.current = id;
    return id !== 0;
  };
  // Right-click, on the web: React Native has no onContextMenu, so web.ts listens on the element itself.
  useEffect(() => bindContextMenu(ref.current, (point) => openAt(point)), []);
  return {
    rowProps: { ref, onLongPress: () => openAt(ref.current), delayLongPress: 450 },
    open: () => openAt(ref.current),
  };
}

export interface MoreButtonProps {
  items: MenuItems;
  /** Defaults to "More actions". */
  label?: string;
  disabled?: boolean;
  /** Runs when pressing the button opens the menu (e.g. to enable lazy queries). */
  onOpen?: () => void;
  testID?: string;
}

/** The trailing "⋯" button that opens a menu. Every row with a context menu has one, for those with no right button. */
export function MoreButton({ items, label, disabled, onOpen, testID }: MoreButtonProps) {
  const { t } = useT();
  const { open } = useMenu(items, { disabled });
  const ref = useRef<View>(null);
  return (
    <IconButton
      ref={ref}
      icon="Ellipsis"
      label={label ?? t("common.moreActions")}
      disabled={disabled}
      testID={testID}
      onPress={() => {
        if (open(ref.current, items) !== 0) onOpen?.();
      }}
    />
  );
}
