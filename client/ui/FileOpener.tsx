// Opens a file in Paseo's own file tab, the one its file tree opens. Adapted from upstream's paseo-source-control: client/openFile.tsx.
//
// Paseo 0.22 provides a native workspace layout file panel. The Markdown link remains a bounded fallback for preview
// hosts and older clients that do not expose `paseo/file`, so `useOpenFile()` has the same behavior on every platform.
//
// Usage:
//   const openFile = useOpenFile();          // layout/Panel.tsx mounts the FileOpener
//   {openFile && <IconButton icon={codicon.goToFile} label={t(…)} onPress={() => openFile(`${cwd}/${file.path}`)} />}

import { useWorkspaceLayout } from "@getpaseo/plugin/client";
import { Markdown, useToast } from "@getpaseo/plugin/client/ui";
import { createContext, useCallback, useContext, useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import { View } from "react-native";
import { useT } from "../i18n/messages.ts";
import { useScope } from "../state/selection.ts";
import { clickFirstLink } from "../web.ts";
import { fileLink } from "./fileLink.ts";
import { useTheme } from "./theme.ts";

const OpenContext = createContext<((path: string) => void) | null>(null);
const PATIENCE_MS = 2000; // how long Paseo may take to draw the link


/** Holds the hidden link. Put it around everything that opens files. */
export function FileOpener({ children }: { children: ReactNode }) {
  const { platform } = useTheme();
  const { workspaceId } = useScope();
  const layout = useWorkspaceLayout(workspaceId);
  const { t } = useT();
  const toast = useToast();
  const fail = useRef<(path: string) => void>(() => {});
  fail.current = (path) => toast.error(t("common.openFileFailed", { path }));
  const box = useRef<View>(null);
  // Each request is drawn afresh, so that the link pressed is never the one before it.
  const [asked, ask] = useState<{ path: string; n: number } | null>(null);
  useEffect(() => {
    if (!asked) return;
    const started = Date.now();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const press = () => {
      // Paseo draws Markdown a moment after it is given it.
      if (clickFirstLink(box.current)) return;
      if (Date.now() - started > PATIENCE_MS) fail.current(asked.path);
      else timer = setTimeout(press, 50);
    };
    press();
    return () => clearTimeout(timer);
  }, [asked]);
  const open = useCallback((path: string) => {
    try {
      layout.open({ panelId: "paseo/file", params: { path } });
      return;
    } catch {
      // Preview and older hosts may not expose the native file panel. Keep the web Markdown bridge as a fallback.
    }
    if (platform === "web") ask((last) => ({ path, n: (last?.n ?? 0) + 1 }));
    else fail.current(path);
  }, [layout, platform]);
  return (
    <OpenContext.Provider value={open}>
      {children}
      {asked && (
        <View key={asked.n} ref={box} style={{ position: "absolute", width: 1, height: 1, overflow: "hidden", opacity: 0, pointerEvents: "none" }}>
          <Markdown>{fileLink(asked.path)}</Markdown>
        </View>
      )}
    </OpenContext.Provider>
  );
}

/** Opens a file, by its absolute path, in Paseo's file tab. Null where that cannot be done. */
export function useOpenFile(): ((path: string) => void) | null {
  return useContext(OpenContext);
}
