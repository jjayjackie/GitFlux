// Memoized file-type and folder icons, colored by extension / filename for dark and light themes.

import { memo } from "react";
import { resolveFileIcon, resolveFolderIcon } from "./fileIcons.ts";
import { Glyph } from "./Glyph.tsx";
import { useTheme } from "./theme.ts";

export interface FileIconProps {
  path: string;
  size?: number;
}

export const FileIcon = memo(function FileIcon({ path, size }: FileIconProps) {
  const th = useTheme();
  const spec = resolveFileIcon(path, th.dark);
  return <Glyph icon={spec.icon} size={size ?? th.small + 5} color={spec.color} />;
});

export interface FolderIconProps {
  name: string;
  expanded: boolean;
  size?: number;
}

export const FolderIcon = memo(function FolderIcon({ name, expanded, size }: FolderIconProps) {
  const th = useTheme();
  const spec = resolveFolderIcon(name, expanded, th.dark);
  return <Glyph icon={spec.icon} size={size ?? th.small + 5} color={spec.color} />;
});
