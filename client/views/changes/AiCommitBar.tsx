// AI commit message bar and non-destructive preview card inside CommitComposer.
//
// Shows:
//   - Scope selector pill (`Auto` / `Staged` / `All` / `Unstaged`) with live file count so the user always knows
//     whether generation reads staged changes or working-tree changes
//   - Generate / Cancel button backed by Paseo 0.18.1's streaming `useSubscription` (`git.ai.generate-commit`)
//   - Quick settings button opening AiSettingsDialog (Paseo provider/model, custom model ID, prompt injection)
//   - Preview card showing the generated subject/body, model tag, truncation/sensitive-omitted badges, stale indicator
//     if the working tree changed since generation, and explicit Apply / Regenerate / Dismiss actions.

import { useRpc, useSubscription } from "@getpaseo/plugin/client";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ActivityIndicator, Pressable, ScrollView, View } from "react-native";
import type { PressableStateCallbackType } from "react-native";
import { gitErrorFrom } from "../../../shared/errors.ts";
import { aiCommitContextRpc, aiGenerateCommitSub } from "../../../shared/rpc/ai.ts";
import type { AiGenerateEvent, AiGenerateProgressPhase, AiResolvedScope } from "../../../shared/rpc/ai.ts";
import type { Status } from "../../../shared/schemas.ts";
import type { AiCommitScope } from "../../../shared/settings.ts";
import { useT } from "../../i18n/messages.ts";
import { chordFor, formatChord } from "../../shortcuts.ts";
import { useAiSettings } from "../../state/aiPrefs.ts";
import { useHost } from "../../state/host.ts";
import { useGitQuery, useInvalidateRepo } from "../../state/rpc.ts";
import { useScope } from "../../state/selection.ts";
import { useViewExtra } from "../../state/view.ts";
import { Badge } from "../../ui/Badge.tsx";
import { Button } from "../../ui/Button.tsx";
import * as codicon from "../../ui/codicons.ts";
import { useDialogs } from "../../ui/Dialog.tsx";
import { ErrorNotice } from "../../ui/ErrorNotice.tsx";
import { separator, useMenu } from "../../ui/floating/Menu.tsx";
import type { MenuItem } from "../../ui/floating/Menu.tsx";
import { useHint } from "../../ui/floating/Tooltip.tsx";
import { Glyph } from "../../ui/Glyph.tsx";
import { IconButton } from "../../ui/IconButton.tsx";
import { T } from "../../ui/Text.tsx";
import { useTheme } from "../../ui/theme.ts";
import { isMac, isWeb } from "../../web.ts";
import { buildRefineOverrides, pushCandidate, resolveToggleLanguage, stepCandidateIndex } from "./aiRefine.ts";
import type { AiRefineAction } from "./aiRefine.ts";
import { resolveUiScope, scopeFileCount, shortModelLabel, statusChangeSignature } from "./aiScope.ts";
import type { EffectiveUiScope } from "./aiScope.ts";
import { AiSettingsDialog } from "./AiSettingsDialog.tsx";
import { registerAiGenerator } from "./commitRequests.ts";
import { getDraft, getDraftRevision } from "./drafts.ts";
import { PreCommitReviewDialog } from "./PreCommitReviewDialog.tsx";

type GenerateInput = {
  cwd: string;
  requestId: string;
  workspaceId?: string;
  scope: AiCommitScope;
  expectedResolvedScope?: EffectiveUiScope;
  amend: boolean;
  providerId?: string;
  modelId?: string;
  thinkingOptionId?: string;
  style?: "conventional" | "concise" | "detailed";
  language?: "follow-ui" | "en" | "zh-CN";
  uiLocale?: string;
  customPrompt?: string;
  draftMessage?: string;
  includeUntrackedContent?: boolean;
};

type AiSuggestion = Extract<AiGenerateEvent, { type: "result" }> & {
  statusSignature: string;
  receivedAt: number;
};

type UiScopeChoice = AiCommitScope | "amend";
const SCOPE_CHOICES: readonly UiScopeChoice[] = ["auto", "staged", "all", "unstaged", "amend"];

function newRequestId(): string {
  const uuid = globalThis.crypto?.randomUUID?.();
  if (uuid) return uuid;
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

export interface AiCommitBarProps {
  cwd: string;
  status: Status;
  draft: string;
  onApplyMessage: (message: string, expectedDraftRevision?: number) => void;
  busy?: boolean;
}

export function AiCommitBar({ cwd, status, draft, onApplyMessage, busy = false }: AiCommitBarProps) {
  const th = useTheme();
  const { t, tx, locale } = useT();
  const host = useHost();
  const invalidateRepo = useInvalidateRepo();
  const { workspaceId } = useScope();
  const dialogs = useDialogs();
  const menu = useMenu();
  const { ai, ready } = useAiSettings();
  const scopeAnchor = useRef<View>(null);

  const [scopeOverride, setScopeOverride] = useViewExtra<UiScopeChoice | "default">("ai.scope", "default", ["default", ...SCOPE_CHOICES]);
  const activeScopeChoice: UiScopeChoice = scopeOverride === "default" ? ai.defaultScope : scopeOverride;
  const isAmendScope = activeScopeChoice === "amend";
  const activeScope: AiCommitScope = isAmendScope ? "auto" : activeScopeChoice;

  const [activeRequest, setActiveRequest] = useState<GenerateInput | null>(null);
  const [phase, setPhase] = useState<AiGenerateProgressPhase>("collecting");
  const [liveModel, setLiveModel] = useState<string>("");
  const [history, setHistory] = useState<{ items: AiSuggestion[]; index: number }>({ items: [], index: 0 });
  const candidates = history.items;
  const candidateIndex = history.index;
  const suggestion = candidates[candidateIndex] ?? null;
  const [verifiedStale, setVerifiedStale] = useState(false);
  const [aiError, setAiError] = useState<unknown>(null);
  const [checkingApply, setCheckingApply] = useState(false);
  const callCommitContext = useRpc(aiCommitContextRpc);
  const lastApplied = useRef<string | null>(null);
  const mountedRef = useRef(true);
  const applyTokenRef = useRef(0);
  const latestDraftRef = useRef(draft);
  latestDraftRef.current = draft;
  const latestTemplateRef = useRef(status.template);
  latestTemplateRef.current = status.template;
  const activeSuggestionRef = useRef(suggestion);
  activeSuggestionRef.current = suggestion;
  const currentCwdRef = useRef(cwd);
  currentCwdRef.current = cwd;

  const clearCandidates = useCallback(() => {
    setHistory({ items: [], index: 0 });
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      applyTokenRef.current += 1;
    };
  }, []);

  // Clear stale error/suggestion and invalidate any in-flight Apply when switching repository.
  useEffect(() => {
    applyTokenRef.current += 1;
    setActiveRequest(null);
    clearCandidates();
    setVerifiedStale(false);
    setAiError(null);
    lastApplied.current = null;
  }, [cwd, clearCandidates]);

  // When AI is enabled and git status was truncated at STATUS_LIMIT with no staged files in the prefix, perform a
  // lightweight scope-only index/count probe (`scopeOnly: true`, no diff collection or file hashing). Never run
  // background probes when AI is disabled, never trust cached probe data while refetching or after an error, and
  // always send both requested & displayed scopes so the daemon rejects any index drift with STALE_STATE.
  const needsTruncatedProbe =
    ai.enabled && !isAmendScope && (activeScope === "auto" || activeScope === "staged") && status.cutAt !== null && status.staged.length === 0;

  const truncatedProbe = useGitQuery(
    aiCommitContextRpc,
    ai.enabled && needsTruncatedProbe && ready
      ? {
          cwd,
          scope: activeScope,
          amend: false,
          includeUntrackedContent: ai.includeUntrackedContent,
          scopeOnly: true,
        }
      : null,
    { staleTime: 5_000 },
  );

  const probeFresh = !needsTruncatedProbe || (truncatedProbe.data !== undefined && !truncatedProbe.isError && !truncatedProbe.isFetching);
  const probeScope: EffectiveUiScope | null = useMemo(() => {
    if (!needsTruncatedProbe || !probeFresh || !truncatedProbe.data) return null;
    return truncatedProbe.data.resolvedScope === "amend" ? "staged" : truncatedProbe.data.resolvedScope;
  }, [needsTruncatedProbe, probeFresh, truncatedProbe.data]);

  const checkingScope = host.online && ready && needsTruncatedProbe && truncatedProbe.isFetching;
  const probeFailed = needsTruncatedProbe && !truncatedProbe.isFetching && (truncatedProbe.isError || !truncatedProbe.data);

  const resolvedUiScope = useMemo(
    () => probeScope ?? resolveUiScope(activeScope, status),
    [probeScope, activeScope, status],
  );
  const targetCount = useMemo(
    () => (needsTruncatedProbe && probeFresh && truncatedProbe.data ? truncatedProbe.data.totalFiles : scopeFileCount(resolvedUiScope, status)),
    [needsTruncatedProbe, probeFresh, truncatedProbe.data, resolvedUiScope, status],
  );
  const currentSignature = useMemo(() => statusChangeSignature(status), [status]);
  const currentSignatureRef = useRef(currentSignature);
  currentSignatureRef.current = currentSignature;

  const liveContext = useGitQuery(
    aiCommitContextRpc,
    ai.enabled && suggestion !== null && ready
      ? {
          cwd,
          scope: suggestion.resolvedScope === "amend" ? "staged" : suggestion.resolvedScope,
          amend: suggestion.resolvedScope === "amend",
          includeUntrackedContent: ai.includeUntrackedContent,
          scopeOnly: false,
        }
      : null,
    { staleTime: 5_000 },
  );

  const stagedCount = status.staged.length;
  const unstagedCount = status.changes.length;
  const allCount = useMemo(() => scopeFileCount("all", status), [status]);

  const running = activeRequest !== null;
  const disabledReason = !host.online
    ? t("host.offlineAction", { host: host.label })
    : !ready
      ? t("commit.ai.loadingSettings")
      : busy
        ? t("host.busyOther")
        : isAmendScope
          ? status.head === null
            ? t("commit.ai.emptyScope.amend")
            : null
          : checkingScope
            ? t("commit.ai.checkingScope")
            : !probeFailed && targetCount === 0
              ? tx(`commit.ai.emptyScope.${resolvedUiScope}`)
              : null;
  const canGenerate = !running && disabledReason === null;

  const startGenerate = useCallback(() => {
    if (!canGenerate) return;
    setAiError(null);
    setPhase("collecting");
    setLiveModel(shortModelLabel(ai.providerId, ai.modelId));
    setActiveRequest({
      cwd,
      requestId: newRequestId(),
      workspaceId,
      // Send both the requested scope (`auto`/`staged`/`all`/`unstaged`) and the displayed effective scope (when fresh)
      // so the daemon enforces Auto's staged-first rule and rejects any index drift with STALE_STATE before collecting
      // outbound diffs or calling a model.
      scope: activeScope,
      ...(!isAmendScope && !probeFailed ? { expectedResolvedScope: resolvedUiScope } : {}),
      amend: isAmendScope,
      providerId: ai.providerId || undefined,
      modelId: ai.modelId || undefined,
      thinkingOptionId: ai.thinkingOptionId || undefined,
      style: ai.style,
      language: ai.language,
      uiLocale: locale,
      customPrompt: ai.customPrompt || undefined,
      draftMessage: draft.trim() ? draft : undefined,
      includeUntrackedContent: ai.includeUntrackedContent,
    });
  }, [canGenerate, cwd, workspaceId, activeScope, isAmendScope, probeFailed, resolvedUiScope, ai, locale, draft]);

  const startRefine = useCallback(
    (action: AiRefineAction) => {
      const current = activeSuggestionRef.current;
      if (!current || running || !host.online || !ready || busy) return;
      const resolved = current.resolvedScope;
      const refineAmend = resolved === "amend";
      if (refineAmend && status.head === null) return;
      const overrides = buildRefineOverrides(action, {
        currentMessage: current.message,
        baseCustomPrompt: ai.customPrompt,
        configuredStyle: ai.style,
        configuredLanguage: ai.language,
        uiLocale: locale,
      });
      setAiError(null);
      setPhase("collecting");
      setLiveModel(shortModelLabel(ai.providerId, ai.modelId));
      setActiveRequest({
        cwd,
        requestId: newRequestId(),
        workspaceId,
        scope: resolved === "amend" ? "auto" : resolved,
        ...(resolved === "amend" ? {} : { expectedResolvedScope: resolved }),
        amend: refineAmend,
        providerId: ai.providerId || undefined,
        modelId: ai.modelId || undefined,
        thinkingOptionId: ai.thinkingOptionId || undefined,
        style: overrides.style,
        language: overrides.language,
        uiLocale: locale,
        customPrompt: overrides.customPrompt || undefined,
        draftMessage: overrides.draftMessage,
        includeUntrackedContent: ai.includeUntrackedContent,
      });
    },
    [running, host.online, ready, busy, status.head, ai, locale, cwd, workspaceId],
  );

  const cancelGenerate = useCallback(() => {
    setActiveRequest(null);
  }, []);

  const triggerRef = useRef<() => void>(() => {});
  triggerRef.current = () => {
    if (!ai.enabled) return;
    if (running) cancelGenerate();
    else startGenerate();
  };
  useEffect(() => {
    if (!ai.enabled || !ready) return;
    return registerAiGenerator(host.id, cwd, () => triggerRef.current());
  }, [ai.enabled, ready, host.id, cwd]);

  const handleEvent = useCallback(
    (event: AiGenerateEvent) => {
      if (event.type === "progress") {
        setPhase(event.phase);
        if (event.provider || event.model) {
          setLiveModel(shortModelLabel(event.provider ?? "", event.model ?? ""));
        }
      } else {
        applyTokenRef.current += 1;
        const nextItem: AiSuggestion = { ...event, statusSignature: currentSignature, receivedAt: Date.now() };
        setHistory((prev) => pushCandidate(prev.items, nextItem));
        setVerifiedStale(false);
        setActiveRequest(null);
        setAiError(null);
      }
    },
    [currentSignature],
  );

  const handleError = useCallback(
    (error: Error) => {
      setAiError(error);
      setActiveRequest(null);
      if (gitErrorFrom(error).code === "STALE_STATE") {
        void invalidateRepo(cwd);
      }
    },
    [cwd, invalidateRepo],
  );

  const handleClosed = useCallback(() => {
    setActiveRequest(null);
  }, []);

  const applySuggestion = async () => {
    const target = activeSuggestionRef.current;
    const targetCwd = currentCwdRef.current;
    if (!target || checkingApply) return;
    const token = ++applyTokenRef.current;
    const isStillValid = () =>
      mountedRef.current &&
      applyTokenRef.current === token &&
      activeSuggestionRef.current === target &&
      currentCwdRef.current === targetCwd;

    setCheckingApply(true);
    let stale = target.statusSignature !== currentSignatureRef.current;
    let verifyFailed = false;
    try {
      if (!stale) {
        if (!host.online || !ready) {
          verifyFailed = true;
        } else {
          // Always issue a distinct post-click RPC rather than `liveContext.refetch()`, which TanStack Query can
          // satisfy with an earlier in-flight promise started before the user clicked Apply.
          const latest = await callCommitContext({
            cwd: targetCwd,
            scope: target.resolvedScope === "amend" ? "staged" : target.resolvedScope,
            amend: target.resolvedScope === "amend",
            includeUntrackedContent: ai.includeUntrackedContent,
            scopeOnly: false,
          });
          if (!isStillValid()) return;
          if (!latest.fingerprint || !target.fingerprint) {
            verifyFailed = true;
          } else if (latest.fingerprint !== target.fingerprint || target.statusSignature !== currentSignatureRef.current) {
            stale = true;
            setVerifiedStale(true);
          }
        }
      }
    } catch {
      if (!isStillValid()) return;
      verifyFailed = true;
    } finally {
      if (mountedRef.current) setCheckingApply(false);
    }
    if (!isStillValid()) return;
    if (verifyFailed || stale) {
      const ok = await dialogs.confirm({
        title: verifyFailed ? t("commit.ai.staleUnknown.title") : t("commit.ai.staleApply.title"),
        body: verifyFailed ? t("commit.ai.staleUnknown.body") : t("commit.ai.staleApply.body"),
        confirmLabel: verifyFailed ? t("commit.ai.staleUnknown.confirm") : t("commit.ai.staleApply.confirm"),
        testID: "ag-ai-stale-confirm",
      });
      if (!ok || !isStillValid()) return;
    }
    // Read the live shared draft store and revision after every async validation/dialog await so text typed while
    // checks were in flight or after navigating away and returning is never silently overwritten.
    const draftRevBeforeReplace = getDraftRevision(host.id, targetCwd);
    const liveDraft = getDraft(host.id, targetCwd) ?? latestDraftRef.current;
    const currentDraft = liveDraft.trim();
    const currentTemplate = latestTemplateRef.current.trim();
    const isUntouched =
      currentDraft === "" ||
      currentDraft === currentTemplate ||
      (lastApplied.current !== null && currentDraft === lastApplied.current.trim());
    if (!isUntouched) {
      const ok = await dialogs.confirm({
        title: t("commit.ai.replace.title"),
        body: t("commit.ai.replace.body"),
        confirmLabel: t("commit.ai.replace.confirm"),
        testID: "ag-ai-replace-confirm",
      });
      if (!ok || !isStillValid()) return;
    }
    if (getDraftRevision(host.id, targetCwd) !== draftRevBeforeReplace) return;
    lastApplied.current = target.message;
    onApplyMessage(target.message, draftRevBeforeReplace);
    clearCandidates();
    setVerifiedStale(false);
  };

  const effectiveStagedCount = needsTruncatedProbe && probeFresh && truncatedProbe.data ? truncatedProbe.data.stagedCount : stagedCount;
  const effectiveAutoCount =
    needsTruncatedProbe && probeFresh && truncatedProbe.data ? truncatedProbe.data.totalFiles : stagedCount > 0 ? stagedCount : allCount;

  const scopeMenuItems = (): MenuItem[] => [
    {
      id: "auto",
      label: t("commit.ai.scopeMenu.auto", { count: effectiveAutoCount }),
      checked: activeScopeChoice === "auto",
      onPress: () => setScopeOverride("auto"),
      testID: "ag-ai-scope-auto",
    },
    {
      id: "staged",
      label: t("commit.ai.scopeMenu.staged", { count: effectiveStagedCount }),
      checked: activeScopeChoice === "staged",
      onPress: () => setScopeOverride("staged"),
      testID: "ag-ai-scope-staged",
    },
    {
      id: "all",
      label: t("commit.ai.scopeMenu.all", { count: allCount }),
      checked: activeScopeChoice === "all",
      onPress: () => setScopeOverride("all"),
      testID: "ag-ai-scope-all",
    },
    {
      id: "unstaged",
      label: t("commit.ai.scopeMenu.unstaged", { count: unstagedCount }),
      checked: activeScopeChoice === "unstaged",
      onPress: () => setScopeOverride("unstaged"),
      testID: "ag-ai-scope-unstaged",
    },
    separator("amend-sep"),
    {
      id: "amend",
      label: t("commit.ai.scopeMenu.amend"),
      checked: activeScopeChoice === "amend",
      disabled: status.head === null,
      reason: status.head === null ? t("commit.ai.emptyScope.amend") : null,
      onPress: () => setScopeOverride("amend"),
      testID: "ag-ai-scope-amend",
    },
  ];

  const configuredTag = shortModelLabel(ai.providerId, ai.modelId);
  const shortcutChord = chordFor("generate-commit-message");
  const chordText = isWeb && shortcutChord ? formatChord(shortcutChord, isMac()) : null;
  const generateHint = disabledReason
    ? disabledReason
    : configuredTag
      ? chordText
        ? t("commit.ai.generateHintModelChord", { model: configuredTag, chord: chordText })
        : t("commit.ai.generateHintModel", { model: configuredTag })
      : chordText
        ? t("commit.ai.generateHintChord", { chord: chordText })
        : t("commit.ai.generateHint");

  const scopePillText = isAmendScope
    ? t("commit.ai.scopePill.amend")
    : checkingScope
      ? t("commit.ai.scopePill.checking")
      : probeFailed || (needsTruncatedProbe && !probeFresh)
        ? activeScope === "staged"
          ? t("commit.ai.scopePill.stagedUnknown")
          : t("commit.ai.scopePill.auto")
        : tx(`commit.ai.scopePill.${resolvedUiScope}`, { count: targetCount });
  const scopeHint = useHint(t("commit.ai.scopeHint"));

  if (!ai.enabled) return null;

  const fingerprintStale =
    suggestion !== null &&
    liveContext.data !== undefined &&
    liveContext.dataUpdatedAt >= suggestion.receivedAt &&
    liveContext.data.fingerprint !== suggestion.fingerprint;
  const isStale = suggestion !== null && (verifiedStale || suggestion.statusSignature !== currentSignature || fingerprintStale);

  return (
    <View style={{ gap: th.space.xs }} testID="ag-ai-bar">
      {activeRequest !== null && (
        <AiGenerateRunner
          input={activeRequest}
          onEvent={handleEvent}
          onError={handleError}
          onClosed={handleClosed}
        />
      )}

      {/* Low-profile AI utility strip docked beneath the primary commit button */}
      <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 4 }}>
        <View ref={scopeAnchor}>
          <Pressable
            {...scopeHint}
            accessibilityRole="button"
            accessibilityLabel={scopePillText}
            disabled={running}
            onPress={() => menu.open(scopeAnchor.current, scopeMenuItems)}
            testID="ag-ai-scope"
            style={({ pressed, hovered }: PressableStateCallbackType & { hovered?: boolean }) => ({
              flexDirection: "row",
              alignItems: "center",
              gap: 3,
              height: th.compact ? 28 : 22,
              paddingHorizontal: 6,
              borderRadius: th.radius.sm,
              backgroundColor: !running && hovered ? th.hover : th.c.surface1,
              opacity: running ? 0.55 : pressed ? 0.72 : 1,
            })}
          >
            <T size={th.small} tone="muted" lines={1}>
              {scopePillText}
            </T>
            <Glyph icon={codicon.chevronDown} size={th.icon - 5} color={th.c.foregroundMuted} />
          </Pressable>
        </View>

        <View style={{ flex: 1, minWidth: 0 }} />

        {running ? (
          <View
            testID="ag-ai-progress"
            style={{
              flexDirection: "row",
              alignItems: "center",
              gap: th.space.xs,
              height: th.compact ? 28 : 22,
              paddingLeft: 8,
              paddingRight: 2,
              borderRadius: th.radius.sm,
              borderWidth: 1,
              borderColor: th.c.accent,
              backgroundColor: th.c.surface1,
              flexShrink: 1,
              minWidth: 0,
            }}
          >
            <ActivityIndicator size="small" color={th.c.accent} />
            <T size={th.small} color={th.c.accent} lines={1} style={{ flexShrink: 1, minWidth: 0 }}>
              {liveModel ? t("commit.ai.phaseWithModel", { phase: tx(`commit.ai.phase.${phase}`), model: liveModel }) : tx(`commit.ai.phase.${phase}`)}
            </T>
            <IconButton
              icon="X"
              label={t("commit.ai.cancel")}
              size={th.icon - 4}
              onPress={cancelGenerate}
              testID="ag-ai-cancel"
            />
          </View>
        ) : (
          <Button
            small
            variant="ghost"
            icon="Sparkles"
            label={t("commit.ai.generate")}
            hint={generateHint}
            disabled={!canGenerate}
            reason={disabledReason}
            onPress={startGenerate}
            style={{ height: th.compact ? 28 : 22, paddingHorizontal: 6 }}
            testID="ag-ai-generate"
          />
        )}

        <IconButton
          icon="Lock"
          label={t("commit.ai.review.openHint")}
          size={th.icon - 3}
          disabled={!host.online || busy}
          onPress={() => dialogs.open(PreCommitReviewDialog, { cwd, status, initialScope: activeScope })}
          testID="ag-ai-review-open"
        />

        <IconButton
          icon="Settings"
          label={t("commit.ai.settings")}
          size={th.icon - 3}
          disabled={running}
          onPress={() => dialogs.open(AiSettingsDialog, { cwd })}
          testID="ag-ai-settings"
        />
      </View>

      {/* Compact single-surface AI suggestion card (bounded height so changed files remain reachable) */}
      {suggestion !== null && (
        <View
          testID="ag-ai-suggestion"
          style={{
            padding: 8,
            gap: 6,
            borderRadius: th.radius.sm,
            borderTopWidth: 1,
            borderRightWidth: 1,
            borderBottomWidth: 1,
            borderLeftWidth: 2,
            borderTopColor: th.c.border,
            borderRightColor: th.c.border,
            borderBottomColor: th.c.border,
            borderLeftColor: th.c.accent,
            backgroundColor: th.c.surface1,
          }}
        >
          <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 4 }}>
            <Glyph icon="Sparkles" size={th.icon - 4} color={th.c.accent} />
            <Badge
              text={shortModelLabel(suggestion.provider, suggestion.model)}
              tone="accent"
              testID="ag-ai-suggestion-model"
            />
            <Badge
              text={scopeBadgeText(tx, suggestion.resolvedScope, suggestion.totalFiles)}
              tone="muted"
              testID="ag-ai-suggestion-scope"
            />
            {suggestion.truncated && <Badge text={t("commit.ai.truncated")} tone="warning" />}
            {suggestion.sensitiveSkipped > 0 && (
              <Badge text={t("commit.ai.sensitiveSkipped", { count: suggestion.sensitiveSkipped })} tone="warning" />
            )}
            <View style={{ flex: 1 }} />
            {candidates.length > 1 && (
              <View style={{ flexDirection: "row", alignItems: "center", gap: 2 }}>
                <IconButton
                  icon="ChevronLeft"
                  label={t("commit.ai.candidatePrev")}
                  size={th.icon - 4}
                  disabled={candidateIndex <= 0}
                  onPress={() => {
                    applyTokenRef.current += 1;
                    setVerifiedStale(false);
                    setHistory((prev) => ({ ...prev, index: stepCandidateIndex(prev.index, prev.items.length, -1) }));
                  }}
                  testID="ag-ai-candidate-prev"
                />
                <T size={th.small} tone="muted" testID="ag-ai-candidate-count">
                  {t("commit.ai.candidateCounter", { current: candidateIndex + 1, total: candidates.length })}
                </T>
                <IconButton
                  icon="ChevronRight"
                  label={t("commit.ai.candidateNext")}
                  size={th.icon - 4}
                  disabled={candidateIndex >= candidates.length - 1}
                  onPress={() => {
                    applyTokenRef.current += 1;
                    setVerifiedStale(false);
                    setHistory((prev) => ({ ...prev, index: stepCandidateIndex(prev.index, prev.items.length, 1) }));
                  }}
                  testID="ag-ai-candidate-next"
                />
              </View>
            )}
            <IconButton
              icon="X"
              label={t("common.dismiss")}
              size={th.icon - 4}
              onPress={() => {
                applyTokenRef.current += 1;
                clearCandidates();
              }}
              testID="ag-ai-dismiss"
            />
          </View>

          <ScrollView style={{ maxHeight: 112 }} contentContainerStyle={{ gap: 3 }}>
            <T size={th.small + 1} weight="600" selectable testID="ag-ai-suggestion-subject">
              {suggestion.subject}
            </T>
            {suggestion.body !== "" && (
              <T size={th.small} tone="muted" selectable testID="ag-ai-suggestion-body">
                {suggestion.body}
              </T>
            )}
          </ScrollView>

          {isStale && (
            <T size={th.small} tone="warning" testID="ag-ai-suggestion-stale">
              {t("commit.ai.staleWarning")}
            </T>
          )}

          {/* Quick-refine chips: re-run against the current suggestion without altering saved settings */}
          <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 4 }}>
            {(
              [
                { action: "shorter", label: t("commit.ai.refine.shorter"), testID: "ag-ai-refine-shorter" },
                { action: "add-body", label: t("commit.ai.refine.addBody"), testID: "ag-ai-refine-body" },
                { action: "conventional", label: t("commit.ai.refine.conventional"), testID: "ag-ai-refine-conventional" },
                {
                  action: "toggle-lang",
                  label:
                    resolveToggleLanguage(suggestion.message, ai.language, locale) === "zh-CN"
                      ? t("commit.ai.refine.toZh")
                      : t("commit.ai.refine.toEn"),
                  testID: "ag-ai-refine-lang",
                },
              ] as const
            ).map((chip) => {
              const chipDisabled = running || !host.online || !ready || busy || (suggestion.resolvedScope === "amend" && status.head === null);
              return (
                <Pressable
                  key={chip.action}
                  accessibilityRole="button"
                  accessibilityLabel={chip.label}
                  disabled={chipDisabled}
                  onPress={() => startRefine(chip.action)}
                  testID={chip.testID}
                  style={({ pressed, hovered }: PressableStateCallbackType & { hovered?: boolean }) => ({
                    paddingHorizontal: 6,
                    height: th.compact ? 24 : 20,
                    justifyContent: "center",
                    borderRadius: th.radius.sm,
                    borderWidth: 1,
                    borderColor: th.c.border,
                    backgroundColor: !chipDisabled && hovered ? th.hover : th.c.surface0,
                    opacity: chipDisabled ? 0.5 : pressed ? 0.72 : 1,
                  })}
                >
                  <T size={th.small - 1} tone="muted" lines={1}>
                    {chip.label}
                  </T>
                </Pressable>
              );
            })}
          </View>

          <View style={{ flexDirection: "row", alignItems: "center", gap: 6, justifyContent: "flex-end" }}>
            <Button
              small
              variant="ghost"
              icon="RefreshCw"
              label={t("commit.ai.regenerate")}
              disabled={!canGenerate}
              reason={disabledReason}
              onPress={startGenerate}
              testID="ag-ai-regenerate"
            />
            <Button
              small
              variant="primary"
              icon={codicon.check}
              label={t("commit.ai.apply")}
              busy={checkingApply}
              disabled={checkingApply}
              onPress={() => void applySuggestion()}
              testID="ag-ai-apply"
            />
          </View>
        </View>
      )}

      {/* Inline AI error */}
      {aiError !== null && (
        <View
          style={{
            flexDirection: "row",
            alignItems: "flex-start",
            borderWidth: 1,
            borderColor: th.c.statusDanger,
            borderRadius: th.radius.sm,
          }}
        >
          <View style={{ flex: 1, minWidth: 0 }}>
            <ErrorNotice error={aiError} compact testID="ag-ai-error" />
          </View>
          <IconButton icon="X" label={t("common.dismiss")} onPress={() => setAiError(null)} testID="ag-ai-error-dismiss" />
        </View>
      )}
    </View>
  );
}

function scopeBadgeText(tx: (key: string, options?: Record<string, unknown>) => string, scope: AiResolvedScope, count: number): string {
  return tx(`commit.ai.scopeBadge.${scope}`, { count });
}

/** Mounted only while an AI generation is active; unmounting immediately cancels the Paseo subscription. */
function AiGenerateRunner({
  input,
  onEvent,
  onError,
  onClosed,
}: {
  input: GenerateInput;
  onEvent: (event: AiGenerateEvent) => void;
  onError: (error: Error) => void;
  onClosed: () => void;
}) {
  const receivedResult = useRef(false);
  const state = useSubscription(aiGenerateCommitSub, input, (event) => {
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
