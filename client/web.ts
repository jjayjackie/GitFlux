// Every browser API the panel uses, and nothing else touches one (architecture §3, §9). On iOS and Android each function
// is a harmless no-op: native apps give plugins no hardware-keyboard or right-click API, which is a documented limit.
//
// The project type-checks without the DOM library, so the few DOM shapes used here are declared structurally below and
// reached through `globalThis`, never as globals. A React Native Web view's ref is its DOM element; elsewhere it is a
// native handle that these functions recognise as "not an element" and ignore.
//
// Usage:
//   useEffect(() => registerShortcuts(rootRef.current, (chord, event) => handled), []);
//   useEffect(() => bindContextMenu(rowRef.current, ({ x, y }) => openMenuAt(x, y)), []);
//   useEffect(() => onWindowKeyDown((event) => handled), []);   // while a menu is open
//   isMac() ? "⌘" : "Ctrl"

import { Platform } from "react-native";
import type { ViewStyle } from "react-native";

/** The parts of a DOM KeyboardEvent / MouseEvent read here. */
export interface WebKeyEvent {
  key: string;
  code?: string;
  ctrlKey: boolean;
  metaKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
  repeat?: boolean;
  isComposing?: boolean;
  target: unknown;
  preventDefault(): void;
  stopPropagation(): void;
}
interface WebMouseEvent {
  button?: number;
  clientX: number;
  clientY: number;
  shiftKey?: boolean;
  preventDefault(): void;
  stopPropagation(): void;
}
interface WebWheelEvent {
  deltaY: number;
  deltaMode?: number;
  preventDefault(): void;
}
interface WebElement {
  addEventListener(type: string, listener: (event: never) => void, options?: boolean | { passive?: boolean }): void;
  removeEventListener(type: string, listener: (event: never) => void, options?: boolean): void;
  parentElement?: WebElement | null;
  contains?(other: unknown): boolean;
  tagName?: string;
  isContentEditable?: boolean;
  getAttribute?(name: string): string | null;
  querySelector?(selector: string): { click(): void } | null;
  isConnected?: boolean;
  focus?(): void;
  scrollIntoView?(options?: { block?: "nearest" | "start" | "center" | "end" }): void;
}
interface WebDocument {
  activeElement?: unknown;
  body?: WebElement;
  documentElement?: WebElement;
  addEventListener?: WebElement["addEventListener"];
  removeEventListener?: WebElement["removeEventListener"];
  hasFocus?(): boolean;
  elementsFromPoint?(x: number, y: number): WebElement[];
}
interface WebStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}
interface WebGlobals {
  navigator?: { userAgent?: string; platform?: string };
  document?: WebDocument;
  localStorage?: WebStorage;
  getSelection?(): { removeAllRanges?(): void } | null;
  addEventListener?: WebElement["addEventListener"];
  removeEventListener?: WebElement["removeEventListener"];
  requestAnimationFrame?(callback: () => void): number;
  cancelAnimationFrame?(frame: number): void;
}

export const isWeb = Platform.OS === "web";

const web = (): WebGlobals => globalThis as unknown as WebGlobals;

function asElement(node: unknown): WebElement | null {
  if (!isWeb || node === null || typeof node !== "object") return null;
  const element = node as Partial<WebElement>;
  return typeof element.addEventListener === "function" && typeof element.removeEventListener === "function" ? (element as WebElement) : null;
}

function isInside(root: WebElement, node: unknown): boolean {
  return node !== null && node !== undefined && (root === node || root.contains?.(node) === true);
}

/** Whether the keyboard has ⌘ rather than Ctrl: a Mac in a browser, or an Apple device. */
export function isMac(): boolean {
  if (!isWeb) return Platform.OS === "ios";
  const navigator = web().navigator;
  const agent = `${navigator?.platform ?? ""} ${navigator?.userAgent ?? ""}`;
  return /Mac|iPhone|iPad|iPod/.test(agent);
}

/**
 * A key press as a chord: modifiers in the order Mod, Alt, Shift, then the key. Mod is ⌘ on a Mac and Ctrl elsewhere.
 * Letters and digits are read from the physical key (`KeyF` → "F"), so Alt+F is "Alt+F" even where Alt types "ƒ";
 * other keys by what they type ("?", "/", "Enter", "Escape", "ArrowUp"), and Shift is then implied, not named, for a
 * single printable character ("?" rather than "Shift+/").
 */
export function chordOf(event: Pick<WebKeyEvent, "key" | "code" | "ctrlKey" | "metaKey" | "altKey" | "shiftKey">, mac = isMac()): string {
  const physical = /^(?:Key([A-Z])|Digit([0-9]))$/.exec(event.code ?? "");
  const key = physical ? (physical[1] ?? physical[2]) : event.key.length === 1 ? event.key.toUpperCase() : event.key;
  const printable = !physical && event.key.length === 1;
  const parts: string[] = [];
  if (mac ? event.metaKey : event.ctrlKey) parts.push("Mod");
  if (event.altKey) parts.push("Alt");
  if (event.shiftKey && !printable) parts.push("Shift");
  parts.push(key === " " ? "Space" : key);
  return parts.join("+");
}

/** Whether a key event comes from somewhere text is typed. */
function typing(target: unknown): boolean {
  const element = target as Partial<WebElement> | null;
  if (!element || typeof element !== "object") return false;
  const tag = typeof element.tagName === "string" ? element.tagName.toUpperCase() : "";
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || element.isContentEditable === true;
}

/**
 * Listens for key presses inside `element` (the panel's root): they reach it only while focus is inside the panel, so
 * shortcuts never fire in another part of the app. `handler` gets the chord and returns true when it acted; the event
 * is then stopped. Presses in a text field are ignored unless `allowInInput(chord)` says otherwise (Mod+Enter to
 * commit, Escape). Returns the remover; a no-op on native.
 */
export function registerShortcuts(element: unknown, handler: (chord: string, event: WebKeyEvent) => boolean, allowInInput: (chord: string) => boolean = () => false): () => void {
  const target = asElement(element);
  if (!target) return () => {};
  const listener = (event: WebKeyEvent) => {
    if (event.isComposing) return;
    const chord = chordOf(event);
    if (typing(event.target) && !allowInInput(chord)) return;
    if (handler(chord, event)) {
      event.preventDefault();
      event.stopPropagation();
    }
  };
  target.addEventListener("keydown", listener as (event: never) => void);
  return () => target.removeEventListener("keydown", listener as (event: never) => void);
}

/**
 * Listens for key presses anywhere in the window, before anything else hears them: for an open menu, which takes the
 * arrows, Enter and Escape. `handler` returns true when it used the key. Returns the remover; a no-op on native.
 */
export function onWindowKeyDown(handler: (event: WebKeyEvent) => boolean): () => void {
  const globals = web();
  if (!isWeb || typeof globals.addEventListener !== "function" || typeof globals.removeEventListener !== "function") return () => {};
  const listener = (event: WebKeyEvent) => {
    if (handler(event)) {
      event.preventDefault();
      event.stopPropagation();
    }
  };
  globals.addEventListener("keydown", listener as (event: never) => void, true);
  return () => globals.removeEventListener?.("keydown", listener as (event: never) => void, true);
}

type ContextMenuOpener = (point: { x: number; y: number }) => boolean | void;
const contextMenuTargets = new WeakMap<WebElement, ContextMenuOpener>();

/**
 * Opens a context menu on right-click (or the keyboard's menu key) over `element`, instead of the browser's: `open`
 * gets the pointer's position in the window and returns false if no menu opened (e.g. disabled row). Shift+right-click
 * keeps the browser's menu. Returns the remover; a no-op on native, where useContextMenu falls back to a long press.
 */
export function bindContextMenu(element: unknown, open: ContextMenuOpener): () => void {
  const target = asElement(element);
  if (!target) return () => {};
  contextMenuTargets.set(target, open);
  const listener = (event: WebMouseEvent) => {
    if (event.shiftKey) return;
    event.preventDefault();
    event.stopPropagation();
    open({ x: event.clientX, y: event.clientY });
  };
  target.addEventListener("contextmenu", listener as (event: never) => void);
  return () => {
    if (contextMenuTargets.get(target) === open) contextMenuTargets.delete(target);
    target.removeEventListener("contextmenu", listener as (event: never) => void);
  };
}

/**
 * Handles primary clicks and right-clicks on a floating backdrop while a menu or pinned hover card is open:
 * - Primary click (`click`, button 0) dismisses the overlay without firing on right-click (`button === 2`),
 *   preventing `Pressable.onPress` from unmounting the backdrop before `contextmenu` fires on Windows/Linux
 *   or dismissing a freshly switched menu on macOS `mouseup`.
 * - Right-click (`contextmenu`) prevents the host/browser native menu, hit-tests underneath the backdrop inside
 *   `root` for another `bindContextMenu` target to open seamlessly in one click, and otherwise dismisses.
 */
export function bindBackdropContextMenu(backdrop: unknown, root: unknown, onDismiss: () => void): () => void {
  const target = asElement(backdrop);
  if (!target) return () => {};
  const rootElement = asElement(root);
  const onClick = (event: WebMouseEvent) => {
    if (event.button !== undefined && event.button !== 0) return;
    event.stopPropagation();
    onDismiss();
  };
  const onContextMenu = (event: WebMouseEvent) => {
    if (event.shiftKey) return;
    event.preventDefault();
    event.stopPropagation();
    const point = { x: event.clientX, y: event.clientY };
    const stack = web().document?.elementsFromPoint?.(point.x, point.y) ?? [];
    const backdropIndex = stack.indexOf(target);
    const hit = backdropIndex >= 0 ? stack[backdropIndex + 1] : stack[0];
    let node: WebElement | null | undefined = hit;
    while (node && node !== target) {
      if (rootElement && typeof rootElement.contains === "function" && !rootElement.contains(node)) {
        break;
      }
      const opener = contextMenuTargets.get(node);
      if (opener && opener(point) !== false) {
        return;
      }
      if (node === rootElement) break;
      node = node.parentElement;
    }
    onDismiss();
  };
  target.addEventListener("click", onClick as (event: never) => void);
  target.addEventListener("contextmenu", onContextMenu as (event: never) => void);
  return () => {
    target.removeEventListener("click", onClick as (event: never) => void);
    target.removeEventListener("contextmenu", onContextMenu as (event: never) => void);
  };
}

/** Suppresses the host/browser native context menu over a floating menu surface (Shift+right-click still allowed). */
export function suppressContextMenu(element: unknown): () => void {
  const target = asElement(element);
  if (!target) return () => {};
  const listener = (event: WebMouseEvent) => {
    if (event.shiftKey) return;
    event.preventDefault();
    event.stopPropagation();
  };
  target.addEventListener("contextmenu", listener as (event: never) => void);
  return () => target.removeEventListener("contextmenu", listener as (event: never) => void);
}

/** Presses the first link inside `element`: how ui/FileOpener.tsx opens a file in Paseo's own tab. False if none. */
export function clickFirstLink(element: unknown): boolean {
  const target = asElement(element);
  const link = target?.querySelector?.("a") ?? null;
  if (!link) return false;
  link.click();
  return true;
}

/**
 * Turns the mouse wheel over `element` into `scroll(pixels)` (down is positive; lines and pages are converted at 16 and
 * 400 pixels). When `scroll` returns true the page does not scroll as well. For the diff's overview ruler, which
 * scrolls the diff. Returns the remover; a no-op on native.
 */
export function onWheel(element: unknown, scroll: (pixels: number) => boolean): () => void {
  const target = asElement(element);
  if (!target) return () => {};
  const listener = (event: WebWheelEvent) => {
    const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? 400 : 1;
    if (scroll(event.deltaY * unit)) event.preventDefault();
  };
  target.addEventListener("wheel", listener as (event: never) => void, { passive: false });
  return () => target.removeEventListener("wheel", listener as (event: never) => void);
}

/** Clears the page's text selection, so a new one can start on the other side of a diff. A no-op on native. */
export function clearTextSelection(): void {
  if (isWeb) web().getSelection?.()?.removeAllRanges?.();
}

/** Moves keyboard focus to `element` when attached and verifies focus actually landed there. A no-op on native. */
export function focusElement(element: unknown): boolean {
  const target = asElement(element);
  if (!target || target.isConnected === false || typeof target.focus !== "function") return false;
  target.focus();
  const doc = web().document;
  return doc && "activeElement" in doc ? doc.activeElement === target : true;
}

export function containsActiveElement(element: unknown): boolean {
  const target = asElement(element);
  if (!target || target.isConnected === false) return false;
  const active = asElement(web().document?.activeElement);
  return isInside(target, active);
}

/** Tracks where focus moves, even if removing the focused node later leaves no active element. */
export function watchFocusWithin(element: unknown, onChange: (within: boolean) => void): () => void {
  const target = asElement(element);
  const doc = web().document;
  if (!target || !doc?.addEventListener || !doc.removeEventListener) return () => {};

  let stopped = false;
  const onFocusIn = () => onChange(containsActiveElement(target));
  const onPointerPress = (event: { target: unknown }) => {
    if (!isInside(target, event.target)) onChange(false);
    else if (containsActiveElement(target)) onChange(true);
  };
  const onFocusOut = (event: { target: unknown; relatedTarget?: unknown }) => {
    if (event.relatedTarget !== null && event.relatedTarget !== undefined) return;
    const source = asElement(event.target);
    if (!source || !isInside(target, source)) return;

    // Let the layout finish removing the source before treating the event as an explicit blur.
    queueMicrotask(() => {
      if (!stopped && source.isConnected !== false && !containsActiveElement(target)) onChange(false);
    });
  };
  doc.addEventListener("focusin", onFocusIn, true);
  doc.addEventListener("pointerdown", onPointerPress, true);
  doc.addEventListener("mousedown", onPointerPress, true);
  doc.addEventListener("focusout", onFocusOut, true);
  return () => {
    stopped = true;
    doc.removeEventListener?.("focusin", onFocusIn, true);
    doc.removeEventListener?.("pointerdown", onPointerPress, true);
    doc.removeEventListener?.("mousedown", onPointerPress, true);
    doc.removeEventListener?.("focusout", onFocusOut, true);
  };
}

export function isFocusLost(): boolean {
  if (!isWeb) return false;
  const doc = web().document;
  if (doc?.hasFocus?.() === false) return false;
  const active = doc?.activeElement;
  return active === null || active === undefined || active === doc?.body || active === doc?.documentElement;
}

/** Runs after the browser's layout frame and returns a function that cancels the callback. */
export function afterLayout(fn: () => void): () => void {
  if (!isWeb) return () => {};
  const globals = web();
  if (!globals.requestAnimationFrame || !globals.cancelAnimationFrame) {
    const timer = setTimeout(fn, 0);
    return () => clearTimeout(timer);
  }

  let timer: ReturnType<typeof setTimeout> | undefined;
  const frame = globals.requestAnimationFrame(() => {
    timer = setTimeout(fn, 0);
  });
  return () => {
    globals.cancelAnimationFrame?.(frame);
    clearTimeout(timer);
  };
}

/** Scrolls `element` into the nearest edge of its scroll container (for keyboard menu navigation). A no-op on native. */
export function scrollElementIntoView(element: unknown): void {
  const target = asElement(element);
  if (!target || target.isConnected === false) return;
  target.scrollIntoView?.({ block: "nearest" });
}

/** Styles React Native's types do not know, which only mean something in a browser: the pointer and text selection. */
export function webStyle(style: { cursor?: string; userSelect?: "none" | "text" | "auto" }): ViewStyle | null {
  return isWeb ? (style as unknown as ViewStyle) : null;
}

const REPO_STORAGE_PREFIX = "gitflux:activeRepo:";

/** Reads the last active repository root for a host + workspace across reloads (web/desktop only; null on native). */
export function readStoredRepo(hostId: string, workspaceId: string): string | null {
  if (!isWeb) return null;
  try {
    const value = web().localStorage?.getItem(`${REPO_STORAGE_PREFIX}${hostId}:${workspaceId}`);
    return value && value.length > 0 ? value : null;
  } catch {
    return null;
  }
}

/** Persists or clears the active repository root for a host + workspace so a standalone Diff tab can validate reload state. */
export function writeStoredRepo(hostId: string, workspaceId: string, root: string | null): void {
  if (!isWeb) return;
  const key = `${REPO_STORAGE_PREFIX}${hostId}:${workspaceId}`;
  try {
    if (root === null) web().localStorage?.removeItem(key);
    else web().localStorage?.setItem(key, root);
  } catch {
    // Full or unavailable storage only skips cross-reload repo validation.
  }
}

/** Reads a small JSON payload from browser localStorage (web/desktop only; null on native or parse failure). */
export function readStoredJson<T>(key: string): T | null {
  if (!isWeb) return null;
  try {
    const raw = web().localStorage?.getItem(key);
    return raw ? (JSON.parse(raw) as T) : null;
  } catch {
    return null;
  }
}

/** Writes or removes a small JSON payload in browser localStorage (web/desktop only; swallows quota errors). */
export function writeStoredJson(key: string, value: unknown | null): void {
  if (!isWeb) return;
  try {
    if (value === null) web().localStorage?.removeItem(key);
    else web().localStorage?.setItem(key, JSON.stringify(value));
  } catch {
    // Full or unavailable storage only drops optional client review-progress persistence.
  }
}
