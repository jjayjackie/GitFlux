// Pure optimistic-concurrency draft state helpers for text fields in SettingsScreen.
// Rebases an unsaved draft onto a newer document revision whenever only unrelated settings changed,
// and flags a conflict only when another save modified the same field concurrently.

export interface FieldDraft {
  text: string;
  baseValue: string;
  baseRevision: string;
}

export function updateFieldDraft(
  current: FieldDraft | null,
  text: string,
  currentValue: string,
  currentRevision: string,
): FieldDraft {
  if (current === null) {
    return { text, baseValue: currentValue, baseRevision: currentRevision };
  }
  if (current.baseRevision !== currentRevision && currentValue === current.baseValue) {
    return { text, baseValue: currentValue, baseRevision: currentRevision };
  }
  return { ...current, text };
}

export function resolveFieldDraftState(
  draft: FieldDraft | null,
  currentValue: string,
  currentRevision: string,
): { conflict: boolean; effectiveRevision: string } {
  if (draft === null) {
    return { conflict: false, effectiveRevision: currentRevision };
  }
  if (draft.baseRevision === currentRevision || currentValue === draft.baseValue) {
    return { conflict: false, effectiveRevision: currentRevision };
  }
  return { conflict: true, effectiveRevision: draft.baseRevision };
}
