// The host's AI commit message settings (shared/settings.ts `aiSettings`): enabled flag, chosen Paseo provider/model
// (catalog or custom model ID), thinking option, default diff scope, language, style, custom prompt injection, and
// whether to include untracked file contents.

import { useSettings } from "@getpaseo/plugin/client";
import { useCallback } from "react";
import { aiSettings, DEFAULT_AI_COMMIT_SETTINGS } from "../../shared/settings.ts";
import type { AiCommitSettings } from "../../shared/settings.ts";

export interface AiPrefs {
  ai: AiCommitSettings;
  ready: boolean;
  saving: boolean;
  saveError: string | null;
  revision: string | null;
  saveAll(next: AiCommitSettings, expectedRevision?: string | null): Promise<boolean>;
  setAiPref<Key extends keyof AiCommitSettings>(key: Key, value: AiCommitSettings[Key]): Promise<boolean>;
}

export function useAiSettings(): AiPrefs {
  const settings = useSettings(aiSettings);
  const ready = settings.status === "ready";
  const ai = settings.status === "ready" ? settings.values : DEFAULT_AI_COMMIT_SETTINGS;
  const revision = settings.status === "ready" ? settings.revision : null;
  const save = settings.save;
  const saveAll = useCallback(
    async (next: AiCommitSettings, expectedRevision?: string | null) => {
      const targetRevision = expectedRevision !== undefined ? expectedRevision : revision;
      if (targetRevision === null) return false;
      return save(next, targetRevision);
    },
    [revision, save],
  );
  const setAiPref = useCallback(
    async <Key extends keyof AiCommitSettings>(key: Key, value: AiCommitSettings[Key]) => {
      if (revision === null) return false;
      return save({ ...ai, [key]: value }, revision);
    },
    [ai, revision, save],
  );
  return { ai, ready, saving: settings.saving, saveError: settings.saveError, revision, saveAll, setAiPref };
}
