// On-demand AI history dialogs opened from CommitDetailView and CompareView:
//   - AiExplainDialog: structured explanation (summary, highlights, risks, references) for one commit or a compare range.
//   - AiDraftNotesDialog: editable PR Description and Changelog Markdown drafts for a compare range, with copy actions.

import { useSubscription } from "@getpaseo/plugin/client";
import { useCallback, useEffect, useRef, useState } from "react";
import { ActivityIndicator, View } from "react-native";
import { aiDraftNotesSub, aiExplainSub } from "../../../shared/rpc/ai.ts";
import type {
  AiDraftKind,
  AiDraftNotesEvent,
  AiExplainEvent,
  AiExplainTarget,
  AiGenerateProgressPhase,
} from "../../../shared/rpc/ai.ts";
import type { CompareMode } from "../../../shared/rpc/history.ts";
import { useT } from "../../i18n/messages.ts";
import { useAiSettings } from "../../state/aiPrefs.ts";
import { useHost } from "../../state/host.ts";
import { useScope } from "../../state/selection.ts";
import { Badge } from "../../ui/Badge.tsx";
import { Button } from "../../ui/Button.tsx";
import * as codicon from "../../ui/codicons.ts";
import { DialogFrame } from "../../ui/Dialog.tsx";
import type { DialogProps } from "../../ui/Dialog.tsx";
import { ErrorNotice } from "../../ui/ErrorNotice.tsx";
import { Glyph } from "../../ui/Glyph.tsx";
import { IconButton } from "../../ui/IconButton.tsx";
import { Segmented } from "../../ui/Segmented.tsx";
import { T } from "../../ui/Text.tsx";
import { TextField } from "../../ui/TextField.tsx";
import { useTheme } from "../../ui/theme.ts";
import { shortModelLabel } from "../changes/aiScope.ts";
import { useCopy } from "../graph/commitActions.ts";
import { shortHash } from "../graph/model.ts";
import { formatExplainMarkdown } from "./aiExplainFormat.ts";

function newRequestId(): string {
  const uuid = globalThis.crypto?.randomUUID?.();
  if (uuid) return uuid;
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

// --- AiExplainDialog ------------------------------------------------------------------------------

type ExplainRequest = {
  cwd: string;
  requestId: string;
  workspaceId?: string;
  target: AiExplainTarget;
  providerId?: string;
  modelId?: string;
  thinkingOptionId?: string;
  language?: "follow-ui" | "en" | "zh-CN";
  uiLocale?: string;
};

type ExplainResult = Extract<AiExplainEvent, { type: "result" }>;

export interface AiExplainDialogProps {
  cwd: string;
  target: AiExplainTarget;
}

export function AiExplainDialog({ open, onClose, cwd, target }: DialogProps & AiExplainDialogProps) {
  const th = useTheme();
  const { t, tx, locale } = useT();
  const host = useHost();
  const copy = useCopy();
  const { workspaceId } = useScope();
  const { ai, ready } = useAiSettings();

  const [request, setRequest] = useState<ExplainRequest | null>(null);
  const [phase, setPhase] = useState<AiGenerateProgressPhase>("collecting");
  const [liveModel, setLiveModel] = useState("");
  const [result, setResult] = useState<ExplainResult | null>(null);
  const [error, setError] = useState<unknown>(null);
  const autoStartedRef = useRef(false);

  const running = request !== null;
  const disabledReason = !host.online
    ? t("host.offlineAction", { host: host.label })
    : !ready
      ? t("commit.ai.loadingSettings")
      : !ai.enabled
        ? t("detail.ai.disabled")
        : null;

  const start = useCallback(() => {
    if (!host.online || !ready || !ai.enabled) return;
    setError(null);
    setPhase("collecting");
    setLiveModel(shortModelLabel(ai.providerId, ai.modelId));
    setRequest({
      cwd,
      requestId: newRequestId(),
      workspaceId,
      target,
      providerId: ai.providerId || undefined,
      modelId: ai.modelId || undefined,
      thinkingOptionId: ai.thinkingOptionId || undefined,
      language: ai.language,
      uiLocale: locale,
    });
  }, [host.online, ready, ai, cwd, workspaceId, target, locale]);

  useEffect(() => {
    if (open && ready && ai.enabled && host.online && !autoStartedRef.current) {
      autoStartedRef.current = true;
      start();
    }
  }, [open, ready, ai.enabled, host.online, start]);

  const handleEvent = useCallback((event: AiExplainEvent) => {
    if (event.type === "progress") {
      setPhase(event.phase);
      if (event.provider || event.model) {
        setLiveModel(shortModelLabel(event.provider ?? "", event.model ?? ""));
      }
    } else {
      setResult(event);
      setRequest(null);
      setError(null);
    }
  }, []);

  const handleError = useCallback((err: Error) => {
    setError(err);
    setRequest(null);
  }, []);

  const handleClosed = useCallback(() => {
    setRequest(null);
  }, []);

  const title =
    target.kind === "commit"
      ? t("detail.ai.explainCommitTitle", { hash: shortHash(target.hash) })
      : t("detail.ai.explainCompareTitle", { from: shortHash(target.from), to: shortHash(target.to) });

  const copyResult = () => {
    if (!result) return;
    const md = formatExplainMarkdown(result, {
      highlights: t("detail.ai.highlights"),
      risks: t("detail.ai.risks"),
      references: t("detail.ai.references"),
    });
    copy(md, t("detail.ai.copied"));
  };

  return (
    <DialogFrame
      open={open}
      onClose={() => {
        setRequest(null);
        onClose();
      }}
      title={title}
      icon="Sparkles"
      testID="ag-explain-dialog"
      footer={
        <>
          {running ? (
            <Button
              variant="secondary"
              icon="X"
              label={t("commit.ai.cancel")}
              onPress={() => setRequest(null)}
              testID="ag-explain-cancel"
            />
          ) : (
            <Button
              variant="ghost"
              icon="RefreshCw"
              label={t("detail.ai.rerun")}
              disabled={disabledReason !== null}
              reason={disabledReason}
              onPress={start}
              testID="ag-explain-rerun"
            />
          )}
          {result !== null && (
            <Button
              variant="primary"
              icon={codicon.copy}
              label={t("detail.ai.copyMarkdown")}
              onPress={copyResult}
              testID="ag-explain-copy"
            />
          )}
          <Button
            variant="secondary"
            label={t("common.close")}
            onPress={() => {
              setRequest(null);
              onClose();
            }}
            testID="ag-explain-close"
          />
        </>
      }
    >
      {request !== null && (
        <ExplainRunner input={request} onEvent={handleEvent} onError={handleError} onClosed={handleClosed} />
      )}

      <T size={th.small} tone="muted">
        {t("detail.ai.explainCaption")}
      </T>

      {running && (
        <View
          testID="ag-explain-progress"
          style={{
            flexDirection: "row",
            alignItems: "center",
            gap: th.space.sm,
            padding: th.space.md,
            borderRadius: th.radius.md,
            borderWidth: 1,
            borderColor: th.c.border,
            backgroundColor: th.c.surface1,
          }}
        >
          <ActivityIndicator size="small" color={th.c.accent} />
          <T size={th.small} tone="accent">
            {liveModel
              ? t("commit.ai.phaseWithModel", { phase: tx(`commit.ai.phase.${phase}`), model: liveModel })
              : tx(`commit.ai.phase.${phase}`)}
          </T>
        </View>
      )}

      {error !== null && <ErrorNotice error={error} compact onRetry={disabledReason === null ? start : undefined} testID="ag-explain-error" />}

      {result !== null && (
        <View style={{ gap: th.space.md }} testID="ag-explain-result">
          <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: th.space.xs }}>
            <Badge text={shortModelLabel(result.provider, result.model)} tone="accent" testID="ag-explain-model" />
            <Badge text={t("detail.ai.commits", { count: result.commitCount })} tone="muted" />
            <Badge text={t("detail.ai.files", { count: result.totalFiles })} tone="muted" />
            {result.base && <Badge text={t("detail.comparePane.baseAt", { hash: shortHash(result.base) })} tone="muted" />}
            {result.truncated && <Badge text={t("commit.ai.truncated")} tone="warning" />}
            {result.sensitiveSkipped > 0 && (
              <Badge text={t("commit.ai.sensitiveSkipped", { count: result.sensitiveSkipped })} tone="warning" />
            )}
          </View>

          <View
            style={{
              padding: th.space.md,
              gap: th.space.xs,
              borderRadius: th.radius.md,
              borderTopWidth: 1,
              borderRightWidth: 1,
              borderBottomWidth: 1,
              borderLeftWidth: 3,
              borderTopColor: th.c.border,
              borderRightColor: th.c.border,
              borderBottomColor: th.c.border,
              borderLeftColor: th.c.accent,
              backgroundColor: th.c.surface1,
            }}
          >
            <T weight="600" size={th.title} selectable testID="ag-explain-title">
              {result.title}
            </T>
            <T selectable testID="ag-explain-summary">
              {result.summary}
            </T>
          </View>

          {result.highlights.length > 0 && (
            <View style={{ gap: th.space.xs }} testID="ag-explain-highlights">
              <T weight="600" size={th.small + 1}>
                {t("detail.ai.highlights")}
              </T>
              {result.highlights.map((item, idx) => (
                <View key={`hl-${idx}`} style={{ flexDirection: "row", alignItems: "flex-start", gap: th.space.xs }}>
                  <Glyph icon={codicon.check} size={th.icon - 3} color={th.c.statusSuccess} />
                  <T size={th.small + 1} selectable style={{ flex: 1 }}>
                    {item}
                  </T>
                </View>
              ))}
            </View>
          )}

          {result.risks.length > 0 && (
            <View
              testID="ag-explain-risks"
              style={{
                padding: th.space.sm,
                gap: th.space.xs,
                borderRadius: th.radius.sm,
                borderTopWidth: 1,
                borderRightWidth: 1,
                borderBottomWidth: 1,
                borderLeftWidth: 3,
                borderTopColor: th.c.border,
                borderRightColor: th.c.border,
                borderBottomColor: th.c.border,
                borderLeftColor: th.c.statusWarning,
                backgroundColor: th.c.surface1,
              }}
            >
              <View style={{ flexDirection: "row", alignItems: "center", gap: th.space.xs }}>
                <Glyph icon="TriangleAlert" size={th.icon - 3} color={th.c.statusWarning} />
                <T weight="600" size={th.small + 1} tone="warning">
                  {t("detail.ai.risks")}
                </T>
              </View>
              {result.risks.map((item, idx) => (
                <T key={`risk-${idx}`} size={th.small} tone="muted" selectable>
                  {item}
                </T>
              ))}
            </View>
          )}

          {result.references.length > 0 && (
            <View style={{ gap: th.space.xs }}>
              <T weight="600" size={th.small + 1}>
                {t("detail.ai.references")}
              </T>
              <View style={{ flexDirection: "row", flexWrap: "wrap", gap: th.space.xs }}>
                {result.references.map((ref, idx) => {
                  const text = ref.hash && ref.path ? `${ref.label} (${shortHash(ref.hash)} · ${ref.path})` : ref.path || ref.label;
                  return <Badge key={`ref-${idx}`} text={text} tone="muted" />;
                })}
              </View>
            </View>
          )}
        </View>
      )}
    </DialogFrame>
  );
}

function ExplainRunner({
  input,
  onEvent,
  onError,
  onClosed,
}: {
  input: ExplainRequest;
  onEvent: (event: AiExplainEvent) => void;
  onError: (error: Error) => void;
  onClosed: () => void;
}) {
  const gotResult = useRef(false);
  const state = useSubscription(aiExplainSub, input, (event) => {
    if (event.type === "result") gotResult.current = true;
    onEvent(event);
  });

  useEffect(() => {
    if (state.status === "error") onError(state.error);
    else if (state.status === "closed" && !gotResult.current) onClosed();
  }, [state, onError, onClosed]);

  return null;
}

// --- AiDraftNotesDialog ---------------------------------------------------------------------------

type DraftRequest = {
  cwd: string;
  requestId: string;
  workspaceId?: string;
  kind: AiDraftKind;
  from: string;
  to: string;
  mode: CompareMode;
  providerId?: string;
  modelId?: string;
  thinkingOptionId?: string;
  language?: "follow-ui" | "en" | "zh-CN";
  uiLocale?: string;
};

type DraftResult = Extract<AiDraftNotesEvent, { type: "result" }>;

export interface AiDraftNotesDialogProps {
  cwd: string;
  from: string;
  to: string;
  mode: CompareMode;
  initialKind?: AiDraftKind;
}

export function AiDraftNotesDialog({
  open,
  onClose,
  cwd,
  from,
  to,
  mode,
  initialKind = "pr",
}: DialogProps & AiDraftNotesDialogProps) {
  const th = useTheme();
  const { t, tx, locale } = useT();
  const host = useHost();
  const copy = useCopy();
  const { workspaceId } = useScope();
  const { ai, ready } = useAiSettings();

  const [kind, setKind] = useState<AiDraftKind>(initialKind);
  const [request, setRequest] = useState<DraftRequest | null>(null);
  const [phase, setPhase] = useState<AiGenerateProgressPhase>("collecting");
  const [liveModel, setLiveModel] = useState("");
  const [results, setResults] = useState<Partial<Record<AiDraftKind, DraftResult>>>({});
  const [titles, setTitles] = useState<Partial<Record<AiDraftKind, string>>>({});
  const [markdowns, setMarkdowns] = useState<Partial<Record<AiDraftKind, string>>>({});
  const [error, setError] = useState<unknown>(null);
  const requestedKindsRef = useRef(new Set<AiDraftKind>());

  const activeResult = results[kind] ?? null;
  const activeTitle = titles[kind] ?? activeResult?.title ?? "";
  const activeMarkdown = markdowns[kind] ?? activeResult?.markdown ?? "";
  const running = request !== null;

  const disabledReason = !host.online
    ? t("host.offlineAction", { host: host.label })
    : !ready
      ? t("commit.ai.loadingSettings")
      : !ai.enabled
        ? t("detail.ai.disabled")
        : null;

  const startForKind = useCallback(
    (targetKind: AiDraftKind) => {
      if (!host.online || !ready || !ai.enabled) return;
      requestedKindsRef.current.add(targetKind);
      setError(null);
      setPhase("collecting");
      setLiveModel(shortModelLabel(ai.providerId, ai.modelId));
      setRequest({
        cwd,
        requestId: newRequestId(),
        workspaceId,
        kind: targetKind,
        from,
        to,
        mode,
        providerId: ai.providerId || undefined,
        modelId: ai.modelId || undefined,
        thinkingOptionId: ai.thinkingOptionId || undefined,
        language: ai.language,
        uiLocale: locale,
      });
    },
    [host.online, ready, ai, cwd, workspaceId, from, to, mode, locale],
  );

  useEffect(() => {
    if (open && ready && ai.enabled && host.online && !requestedKindsRef.current.has(kind) && !running) {
      startForKind(kind);
    }
  }, [open, ready, ai.enabled, host.online, kind, running, startForKind]);

  const handleEvent = useCallback((event: AiDraftNotesEvent) => {
    if (event.type === "progress") {
      setPhase(event.phase);
      if (event.provider || event.model) {
        setLiveModel(shortModelLabel(event.provider ?? "", event.model ?? ""));
      }
    } else {
      setResults((prev) => ({ ...prev, [event.kind]: event }));
      setTitles((prev) => ({ ...prev, [event.kind]: event.title }));
      setMarkdowns((prev) => ({ ...prev, [event.kind]: event.markdown }));
      setRequest(null);
      setError(null);
    }
  }, []);

  const handleError = useCallback((err: Error) => {
    setError(err);
    setRequest(null);
  }, []);

  const handleClosed = useCallback(() => {
    setRequest(null);
  }, []);

  const switchKind = (next: AiDraftKind) => {
    if (next === kind) return;
    if (request && request.kind !== next) setRequest(null);
    setError(null);
    setKind(next);
  };

  return (
    <DialogFrame
      open={open}
      onClose={() => {
        setRequest(null);
        onClose();
      }}
      title={t("detail.ai.draftTitle", { from: shortHash(from), to: shortHash(to) })}
      icon="Sparkles"
      testID="ag-draft-dialog"
      footer={
        <>
          {running ? (
            <Button
              variant="secondary"
              icon="X"
              label={t("commit.ai.cancel")}
              onPress={() => setRequest(null)}
              testID="ag-draft-cancel"
            />
          ) : (
            <Button
              variant="ghost"
              icon="RefreshCw"
              label={t("detail.ai.rerun")}
              disabled={disabledReason !== null}
              reason={disabledReason}
              onPress={() => startForKind(kind)}
              testID="ag-draft-rerun"
            />
          )}
          {activeMarkdown.trim() !== "" && (
            <Button
              variant="primary"
              icon={codicon.copy}
              label={t("detail.ai.copyMarkdown")}
              onPress={() => copy(activeMarkdown, t("detail.ai.copied"))}
              testID="ag-draft-copy"
            />
          )}
          <Button
            variant="secondary"
            label={t("common.close")}
            onPress={() => {
              setRequest(null);
              onClose();
            }}
            testID="ag-draft-close"
          />
        </>
      }
    >
      {request !== null && (
        <DraftRunner input={request} onEvent={handleEvent} onError={handleError} onClosed={handleClosed} />
      )}

      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: th.space.sm }}>
        <Segmented<AiDraftKind>
          label={t("detail.ai.draftKindLabel")}
          value={kind}
          options={[
            { value: "pr", label: t("detail.ai.draftKind.pr") },
            { value: "changelog", label: t("detail.ai.draftKind.changelog") },
          ]}
          onChange={switchKind}
          testID="ag-draft-kind"
        />
        {activeResult && (
          <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: th.space.xs }}>
            <Badge text={shortModelLabel(activeResult.provider, activeResult.model)} tone="accent" testID="ag-draft-model" />
            <Badge text={t("detail.ai.commits", { count: activeResult.commitCount })} tone="muted" />
            <Badge text={t("detail.ai.files", { count: activeResult.totalFiles })} tone="muted" />
          </View>
        )}
      </View>

      <T size={th.small} tone="muted">
        {t("detail.ai.draftCaption")}
      </T>

      {running && (
        <View
          testID="ag-draft-progress"
          style={{
            flexDirection: "row",
            alignItems: "center",
            gap: th.space.sm,
            padding: th.space.md,
            borderRadius: th.radius.md,
            borderWidth: 1,
            borderColor: th.c.border,
            backgroundColor: th.c.surface1,
          }}
        >
          <ActivityIndicator size="small" color={th.c.accent} />
          <T size={th.small} tone="accent">
            {liveModel
              ? t("commit.ai.phaseWithModel", { phase: tx(`commit.ai.phase.${phase}`), model: liveModel })
              : tx(`commit.ai.phase.${phase}`)}
          </T>
        </View>
      )}

      {error !== null && (
        <ErrorNotice error={error} compact onRetry={disabledReason === null ? () => startForKind(kind) : undefined} testID="ag-draft-error" />
      )}

      {activeResult !== null && (
        <View style={{ gap: th.space.sm }} testID="ag-draft-result">
          {(activeResult.truncated || activeResult.sensitiveSkipped > 0 || activeResult.base) && (
            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: th.space.xs }}>
              {activeResult.base && (
                <Badge text={t("detail.comparePane.baseAt", { hash: shortHash(activeResult.base) })} tone="muted" />
              )}
              {activeResult.truncated && <Badge text={t("commit.ai.truncated")} tone="warning" />}
              {activeResult.sensitiveSkipped > 0 && (
                <Badge text={t("commit.ai.sensitiveSkipped", { count: activeResult.sensitiveSkipped })} tone="warning" />
              )}
            </View>
          )}

          <View style={{ flexDirection: "row", alignItems: "flex-end", gap: th.space.xs }}>
            <View style={{ flex: 1, minWidth: 0 }}>
              <TextField
                label={t("detail.ai.draftTitleLabel")}
                value={activeTitle}
                onChange={(next) => setTitles((prev) => ({ ...prev, [kind]: next }))}
                plain={false}
                testID="ag-draft-title"
              />
            </View>
            <IconButton
              icon={codicon.copy}
              label={t("detail.ai.copyTitle")}
              onPress={() => copy(activeTitle, t("detail.ai.copiedTitle"))}
              testID="ag-draft-copy-title"
            />
          </View>

          <TextField
            label={t("detail.ai.draftMarkdownLabel")}
            value={activeMarkdown}
            onChange={(next) => setMarkdowns((prev) => ({ ...prev, [kind]: next }))}
            multiline
            minLines={8}
            maxLines={16}
            plain={false}
            testID="ag-draft-markdown"
          />
        </View>
      )}
    </DialogFrame>
  );
}

function DraftRunner({
  input,
  onEvent,
  onError,
  onClosed,
}: {
  input: DraftRequest;
  onEvent: (event: AiDraftNotesEvent) => void;
  onError: (error: Error) => void;
  onClosed: () => void;
}) {
  const gotResult = useRef(false);
  const state = useSubscription(aiDraftNotesSub, input, (event) => {
    if (event.type === "result") gotResult.current = true;
    onEvent(event);
  });

  useEffect(() => {
    if (state.status === "error") onError(state.error);
    else if (state.status === "closed" && !gotResult.current) onClosed();
  }, [state, onError, onClosed]);

  return null;
}
