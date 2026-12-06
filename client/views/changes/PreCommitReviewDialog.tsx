// Pre-commit review dialog combining:
//   1. Instant local daemon secret scan (`git.ai.scan-secrets`, zero LLM calls, works even when AI is disabled,
//      returns strictly masked snippets so raw credentials never leave the daemon).
//   2. On-demand pre-commit AI diff review (`git.ai.review-diff`, streaming via an isolated tool-free Paseo agent).

import { useSubscription } from "@getpaseo/plugin/client";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ActivityIndicator, Pressable, View } from "react-native";
import type { PressableStateCallbackType } from "react-native";
import { aiReviewDiffSub, aiScanSecretsRpc } from "../../../shared/rpc/ai.ts";
import type {
  AiGenerateProgressPhase,
  AiReviewEvent,
  AiReviewRisk,
  AiReviewSeverity,
  AiSecretFinding,
} from "../../../shared/rpc/ai.ts";
import type { DiffSource, FileChange, Status } from "../../../shared/schemas.ts";
import type { AiCommitScope } from "../../../shared/settings.ts";
import { useT } from "../../i18n/messages.ts";
import { useAiSettings } from "../../state/aiPrefs.ts";
import { useOpenViewer } from "../../state/diffTab.ts";
import { buildFileSiblings } from "../../state/diffTabStore.ts";
import { useHost } from "../../state/host.ts";
import { useGitQuery } from "../../state/rpc.ts";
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
import type { Tone } from "../../ui/Text.tsx";
import { useTheme } from "../../ui/theme.ts";
import { resolveUiScope, scopeFileCount, shortModelLabel } from "./aiScope.ts";

type ReviewInput = {
  cwd: string;
  requestId: string;
  workspaceId?: string;
  scope: AiCommitScope;
  amend: boolean;
  providerId?: string;
  modelId?: string;
  thinkingOptionId?: string;
  language?: "follow-ui" | "en" | "zh-CN";
  uiLocale?: string;
  includeUntrackedContent?: boolean;
};

type ReviewResult = Extract<AiReviewEvent, { type: "result" }>;

function newRequestId(): string {
  const uuid = globalThis.crypto?.randomUUID?.();
  if (uuid) return uuid;
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function riskTone(risk: AiReviewRisk): Tone {
  if (risk === "high") return "danger";
  if (risk === "medium") return "warning";
  return "success";
}

function severityTone(severity: AiReviewSeverity): Tone {
  if (severity === "error") return "danger";
  if (severity === "warning") return "warning";
  return "accent";
}

export interface PreCommitReviewDialogProps {
  cwd: string;
  status: Status;
  initialScope?: AiCommitScope;
}

export function PreCommitReviewDialog({
  open,
  onClose,
  cwd,
  status,
  initialScope = "auto",
}: DialogProps & PreCommitReviewDialogProps) {
  const th = useTheme();
  const { t, tx, locale } = useT();
  const host = useHost();
  const { workspaceId } = useScope();
  const { ai, ready } = useAiSettings();
  const { openFileDiff } = useOpenViewer();

  const [scope, setScope] = useState<AiCommitScope>(initialScope);
  const [activeRequest, setActiveRequest] = useState<ReviewInput | null>(null);
  const [phase, setPhase] = useState<AiGenerateProgressPhase>("collecting");
  const [liveModel, setLiveModel] = useState("");
  const [reviewResult, setReviewResult] = useState<ReviewResult | null>(null);
  const [reviewError, setReviewError] = useState<unknown>(null);

  const effectiveScope = useMemo(() => resolveUiScope(scope, status), [scope, status]);
  const changeCount = useMemo(() => scopeFileCount(effectiveScope, status), [effectiveScope, status]);

  const secretScan = useGitQuery(
    aiScanSecretsRpc,
    open && host.online ? { cwd, scope, includeUntracked: true } : null,
    { staleTime: 0 },
  );

  useEffect(() => {
    setActiveRequest(null);
    setReviewResult(null);
    setReviewError(null);
  }, [cwd, scope]);

  const running = activeRequest !== null;
  const aiDisabledReason = !host.online
    ? t("host.offlineAction", { host: host.label })
    : !ready
      ? t("commit.ai.loadingSettings")
      : !ai.enabled
        ? t("commit.ai.review.aiDisabled")
        : changeCount === 0
          ? tx(`commit.ai.emptyScope.${effectiveScope}`)
          : null;
  const canRunAi = !running && aiDisabledReason === null;

  const startReview = useCallback(() => {
    if (!canRunAi) return;
    setReviewError(null);
    setPhase("collecting");
    setLiveModel(shortModelLabel(ai.providerId, ai.modelId));
    setActiveRequest({
      cwd,
      requestId: newRequestId(),
      workspaceId,
      scope,
      amend: false,
      providerId: ai.providerId || undefined,
      modelId: ai.modelId || undefined,
      thinkingOptionId: ai.thinkingOptionId || undefined,
      language: ai.language,
      uiLocale: locale,
      includeUntrackedContent: ai.includeUntrackedContent,
    });
  }, [canRunAi, cwd, workspaceId, scope, ai, locale]);

  const cancelReview = useCallback(() => {
    setActiveRequest(null);
  }, []);

  const handleEvent = useCallback((event: AiReviewEvent) => {
    if (event.type === "progress") {
      setPhase(event.phase);
      if (event.provider || event.model) {
        setLiveModel(shortModelLabel(event.provider ?? "", event.model ?? ""));
      }
    } else {
      setReviewResult(event);
      setActiveRequest(null);
      setReviewError(null);
    }
  }, []);

  const handleError = useCallback((error: Error) => {
    setReviewError(error);
    setActiveRequest(null);
  }, []);

  const handleClosed = useCallback(() => {
    setActiveRequest(null);
  }, []);

  const jumpToFile = useCallback(
    (path: string, preferredSource?: "staged" | "changes") => {
      if (!path) return;
      const tryStaged = () => status.staged.find((item) => item.path === path);
      const tryChanges = () => status.changes.find((item) => item.path === path);
      let file: FileChange | undefined;
      let list: readonly FileChange[];
      let source: DiffSource;
      if (preferredSource === "staged") {
        file = tryStaged() ?? tryChanges();
        const inStaged = file !== undefined && status.staged.includes(file);
        source = { kind: inStaged ? "staged" : "changes" };
        list = inStaged ? status.staged : status.changes;
      } else if (preferredSource === "changes") {
        file = tryChanges() ?? tryStaged();
        const inChanges = file !== undefined && status.changes.includes(file);
        source = { kind: inChanges ? "changes" : "staged" };
        list = inChanges ? status.changes : status.staged;
      } else {
        file = (effectiveScope === "staged" ? tryStaged() : tryChanges()) ?? tryStaged() ?? tryChanges();
        const inStaged = file !== undefined && status.staged.includes(file);
        source = { kind: inStaged ? "staged" : "changes" };
        list = inStaged ? status.staged : status.changes;
      }
      if (!file) return;
      openFileDiff(cwd, source, file, buildFileSiblings(cwd, source, list, file.path));
      onClose();
    },
    [cwd, effectiveScope, onClose, openFileDiff, status.changes, status.staged],
  );

  const secretData = secretScan.data;
  const secretFindings: readonly AiSecretFinding[] = secretData?.findings ?? [];
  const highSecretCount = secretFindings.filter((item) => item.severity === "high").length;

  return (
    <DialogFrame
      open={open}
      onClose={() => {
        setActiveRequest(null);
        onClose();
      }}
      title={t("commit.ai.review.title")}
      icon="Lock"
      testID="ag-review-dialog"
      footer={
        <Button
          variant="secondary"
          label={t("common.close")}
          onPress={() => {
            setActiveRequest(null);
            onClose();
          }}
          testID="ag-review-close"
        />
      }
    >
      {activeRequest !== null && (
        <AiReviewRunner
          input={activeRequest}
          onEvent={handleEvent}
          onError={handleError}
          onClosed={handleClosed}
        />
      )}

      {/* Scope picker shared by both local secret scan and AI diff review */}
      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: th.space.sm }}>
        <Segmented<AiCommitScope>
          label={t("commit.ai.review.scopeLabel")}
          value={scope}
          options={[
            { value: "auto", label: t("commit.ai.review.scope.auto") },
            { value: "staged", label: t("commit.ai.review.scope.staged") },
            { value: "all", label: t("commit.ai.review.scope.all") },
            { value: "unstaged", label: t("commit.ai.review.scope.unstaged") },
          ]}
          onChange={setScope}
          testID="ag-review-scope"
        />
        <Badge
          text={tx(`commit.ai.scopeBadge.${effectiveScope}`, { count: changeCount })}
          tone="muted"
          testID="ag-review-scope-badge"
        />
      </View>

      {/* Section 1: Local daemon secret scan (always available, zero LLM call) */}
      <View
        testID="ag-secret-section"
        style={{
          padding: th.space.md,
          gap: th.space.sm,
          borderRadius: th.radius.md,
          borderWidth: 1,
          borderColor: th.c.border,
          backgroundColor: th.c.surface1,
        }}
      >
        <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: th.space.xs }}>
          <Glyph icon="Lock" size={th.icon - 2} color={highSecretCount > 0 ? th.c.statusDanger : th.c.foregroundMuted} />
          <T weight="600">{t("commit.ai.secrets.heading")}</T>
          {secretScan.isFetching ? (
            <ActivityIndicator size="small" color={th.c.accent} />
          ) : secretData ? (
            <Badge
              text={
                secretFindings.length === 0
                  ? t("commit.ai.secrets.clean")
                  : t("commit.ai.secrets.found", { count: secretFindings.length })
              }
              tone={secretFindings.length === 0 ? "success" : highSecretCount > 0 ? "danger" : "warning"}
              testID="ag-secret-status"
            />
          ) : null}
          {secretData?.truncated && <Badge text={t("commit.ai.secrets.truncated")} tone="warning" />}
          <View style={{ flex: 1 }} />
          <IconButton
            icon={codicon.refresh}
            label={t("commit.ai.secrets.rescan")}
            size={th.icon - 2}
            disabled={!host.online || secretScan.isFetching}
            onPress={() => void secretScan.refetch()}
            testID="ag-secret-rescan"
          />
        </View>

        <T size={th.small} tone="muted">
          {t("commit.ai.secrets.caption")}
        </T>

        {secretScan.error && !secretData && (
          <ErrorNotice error={secretScan.error} compact onRetry={() => void secretScan.refetch()} testID="ag-secret-error" />
        )}

        {secretData && secretFindings.length === 0 && (
          <View style={{ flexDirection: "row", alignItems: "center", gap: th.space.xs }}>
            <Glyph icon={codicon.check} size={th.icon - 3} color={th.c.statusSuccess} />
            <T size={th.small} tone="success" testID="ag-secret-empty">
              {t("commit.ai.secrets.noneFound", { count: secretData.filesScanned })}
            </T>
          </View>
        )}

        {secretFindings.length > 0 && (
          <View style={{ gap: th.space.xs }}>
            {secretFindings.map((finding, index) => {
              const accentColor = finding.severity === "high" ? th.c.statusDanger : th.c.statusWarning;
              const loc = finding.line !== null ? `${finding.path}:${finding.line}` : finding.path;
              const canJump =
                status.staged.some((item) => item.path === finding.path) ||
                status.changes.some((item) => item.path === finding.path);
              return (
                <View
                  key={`${finding.source}:${finding.path}:${finding.line ?? "file"}:${finding.kind}:${index}`}
                  testID={`ag-secret-finding-${index}`}
                  style={{
                    padding: th.space.sm,
                    gap: 4,
                    borderRadius: th.radius.sm,
                    borderTopWidth: 1,
                    borderRightWidth: 1,
                    borderBottomWidth: 1,
                    borderLeftWidth: 3,
                    borderTopColor: th.c.border,
                    borderRightColor: th.c.border,
                    borderBottomColor: th.c.border,
                    borderLeftColor: accentColor,
                    backgroundColor: th.c.background,
                  }}
                >
                  <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: th.space.xs }}>
                    <Badge
                      text={tx(`commit.ai.secrets.severity.${finding.severity}`)}
                      tone={finding.severity === "high" ? "danger" : "warning"}
                    />
                    <Badge text={tx(`commit.ai.secrets.kind.${finding.kind}`)} tone="muted" />
                    <Badge text={tx(`commit.ai.secrets.source.${finding.source}`)} tone="muted" />
                    {canJump ? (
                      <Pressable
                        accessibilityRole="button"
                        onPress={() => jumpToFile(finding.path, finding.source)}
                        style={({ hovered }: PressableStateCallbackType & { hovered?: boolean }) => ({
                          opacity: hovered ? 0.78 : 1,
                        })}
                      >
                        <T mono size={th.small} tone="accent" lines={1}>
                          {loc}
                        </T>
                      </Pressable>
                    ) : (
                      <T mono size={th.small} tone="muted" lines={1}>
                        {loc}
                      </T>
                    )}
                  </View>
                  <T mono size={th.small} tone="muted" selectable>
                    {finding.snippet}
                  </T>
                </View>
              );
            })}
          </View>
        )}
      </View>

      {/* Section 2: On-demand pre-commit AI diff review */}
      <View
        testID="ag-ai-review-section"
        style={{
          padding: th.space.md,
          gap: th.space.sm,
          borderRadius: th.radius.md,
          borderWidth: 1,
          borderColor: th.c.border,
          backgroundColor: th.c.surface1,
        }}
      >
        <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: th.space.xs }}>
          <Glyph icon="Sparkles" size={th.icon - 2} color={th.c.accent} />
          <T weight="600">{t("commit.ai.review.heading")}</T>
          {reviewResult && (
            <Badge
              text={tx(`commit.ai.review.risk.${reviewResult.risk}`)}
              tone={riskTone(reviewResult.risk)}
              testID="ag-review-risk"
            />
          )}
          <View style={{ flex: 1 }} />
          {running ? (
            <Button
              small
              variant="secondary"
              icon="X"
              label={t("commit.ai.cancel")}
              onPress={cancelReview}
              testID="ag-review-cancel"
            />
          ) : (
            <Button
              small
              variant="primary"
              icon="Sparkles"
              label={reviewResult ? t("commit.ai.review.rerun") : t("commit.ai.review.run")}
              disabled={!canRunAi}
              reason={aiDisabledReason}
              onPress={startReview}
              testID="ag-review-run"
            />
          )}
        </View>

        <T size={th.small} tone="muted">
          {ai.enabled ? t("commit.ai.review.caption") : t("commit.ai.review.aiDisabledHint")}
        </T>

        {running && (
          <View style={{ flexDirection: "row", alignItems: "center", gap: th.space.sm }} testID="ag-review-progress">
            <ActivityIndicator size="small" color={th.c.accent} />
            <T size={th.small} tone="accent">
              {liveModel
                ? t("commit.ai.phaseWithModel", { phase: tx(`commit.ai.phase.${phase}`), model: liveModel })
                : tx(`commit.ai.phase.${phase}`)}
            </T>
          </View>
        )}

        {reviewError !== null && (
          <ErrorNotice error={reviewError} compact testID="ag-review-error" />
        )}

        {reviewResult !== null && (
          <View style={{ gap: th.space.sm }} testID="ag-review-result">
            <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: th.space.xs }}>
              <Badge text={shortModelLabel(reviewResult.provider, reviewResult.model)} tone="accent" testID="ag-review-model" />
              <Badge
                text={tx(`commit.ai.scopeBadge.${reviewResult.resolvedScope}`, { count: reviewResult.totalFiles })}
                tone="muted"
              />
              {reviewResult.truncated && <Badge text={t("commit.ai.truncated")} tone="warning" />}
              {reviewResult.sensitiveSkipped > 0 && (
                <Badge text={t("commit.ai.sensitiveSkipped", { count: reviewResult.sensitiveSkipped })} tone="warning" />
              )}
            </View>

            <T selectable testID="ag-review-summary">
              {reviewResult.summary}
            </T>

            {reviewResult.findings.length === 0 ? (
              <View style={{ flexDirection: "row", alignItems: "center", gap: th.space.xs }}>
                <Glyph icon={codicon.check} size={th.icon - 3} color={th.c.statusSuccess} />
                <T size={th.small} tone="success" testID="ag-review-clean">
                  {t("commit.ai.review.noFindings")}
                </T>
              </View>
            ) : (
              <View style={{ gap: th.space.xs }}>
                {reviewResult.findings.map((finding, index) => {
                  const borderAccent =
                    finding.severity === "error"
                      ? th.c.statusDanger
                      : finding.severity === "warning"
                        ? th.c.statusWarning
                        : th.c.accent;
                  const canJump =
                    finding.path !== "" &&
                    (status.staged.some((item) => item.path === finding.path) ||
                      status.changes.some((item) => item.path === finding.path));
                  const loc = finding.line !== null ? `${finding.path}:${finding.line}` : finding.path;
                  return (
                    <View
                      key={`${finding.path}:${finding.line ?? "none"}:${finding.title}:${index}`}
                      testID={`ag-review-finding-${index}`}
                      style={{
                        padding: th.space.sm,
                        gap: 4,
                        borderRadius: th.radius.sm,
                        borderTopWidth: 1,
                        borderRightWidth: 1,
                        borderBottomWidth: 1,
                        borderLeftWidth: 3,
                        borderTopColor: th.c.border,
                        borderRightColor: th.c.border,
                        borderBottomColor: th.c.border,
                        borderLeftColor: borderAccent,
                        backgroundColor: th.c.background,
                      }}
                    >
                      <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: th.space.xs }}>
                        <Badge
                          text={tx(`commit.ai.review.severity.${finding.severity}`)}
                          tone={severityTone(finding.severity)}
                        />
                        {finding.category !== "" && <Badge text={finding.category} tone="muted" />}
                        {finding.path !== "" &&
                          (canJump ? (
                            <Pressable
                              accessibilityRole="button"
                              onPress={() => jumpToFile(finding.path)}
                              style={({ hovered }: PressableStateCallbackType & { hovered?: boolean }) => ({
                                opacity: hovered ? 0.78 : 1,
                              })}
                            >
                              <T mono size={th.small} tone="accent" lines={1}>
                                {loc}
                              </T>
                            </Pressable>
                          ) : (
                            <T mono size={th.small} tone="muted" lines={1}>
                              {loc}
                            </T>
                          ))}
                      </View>
                      <T weight="600" size={th.small + 1} selectable>
                        {finding.title}
                      </T>
                      <T size={th.small} tone="muted" selectable>
                        {finding.detail}
                      </T>
                      {finding.suggestion !== "" && (
                        <T size={th.small} tone="accent" selectable>
                          {t("commit.ai.review.suggestion", { text: finding.suggestion })}
                        </T>
                      )}
                    </View>
                  );
                })}
              </View>
            )}
          </View>
        )}
      </View>
    </DialogFrame>
  );
}

/** Mounted only while an AI diff review subscription is running; unmounting cancels it immediately. */
function AiReviewRunner({
  input,
  onEvent,
  onError,
  onClosed,
}: {
  input: ReviewInput;
  onEvent: (event: AiReviewEvent) => void;
  onError: (error: Error) => void;
  onClosed: () => void;
}) {
  const receivedResult = useRef(false);
  const state = useSubscription(aiReviewDiffSub, input, (event) => {
    if (event.type === "result") receivedResult.current = true;
    onEvent(event);
  });

  useEffect(() => {
    if (state.status === "error") {
      onError(state.error);
    } else if (state.status === "closed" && !receivedResult.current) {
      onClosed();
    }
  }, [state, onError, onClosed]);

  return null;
}
