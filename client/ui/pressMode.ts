/** A pointer press selects one row, toggles it with Ctrl or Cmd, or extends a range with Shift. */
export type PressMode = "single" | "toggle" | "range";

export function pressMode(event: unknown): PressMode {
  const holder = event !== null && typeof event === "object" ? (event as { nativeEvent?: unknown }) : null;
  const native = holder && holder.nativeEvent !== null && typeof holder.nativeEvent === "object" ? holder.nativeEvent : holder;
  const flag = (name: string) => native !== null && typeof native === "object" && (native as Record<string, unknown>)[name] === true;
  if (flag("shiftKey")) return "range";
  if (flag("metaKey") || flag("ctrlKey")) return "toggle";
  return "single";
}
