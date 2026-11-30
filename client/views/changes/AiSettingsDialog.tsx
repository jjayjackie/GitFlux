// Quick configuration dialog for AI commit message generation, opened directly from CommitComposer's AI bar.
// Lets users pick a Paseo provider, choose a catalog model or enter a custom model ID (including slash-separated IDs),
// select thinking effort, choose default diff scope/style/language, and edit the prompt injection without leaving the panel.

import { useEffect, useMemo, useState } from "react";
import { Pressable, View } from "react-native";
import { AI_PROMPT_MAX } from "../../../shared/limits.ts";
import { aiCatalogRpc, aiModelsRpc } from "../../../shared/rpc/ai.ts";
import type { AiModelEntry } from "../../../shared/rpc/ai.ts";
import type { AiCommitLanguage, AiCommitScope, AiCommitSettings, AiCommitStyle, AiModelSource } from "../../../shared/settings.ts";
import { useT } from "../../i18n/messages.ts";
import { useAiSettings } from "../../state/aiPrefs.ts";
import { useGitQuery } from "../../state/rpc.ts";
import { Banner } from "../../ui/Banner.tsx";
import { Button } from "../../ui/Button.tsx";
import { Checkbox } from "../../ui/Checkbox.tsx";
import { FormDialog } from "../../ui/Dialog.tsx";
import type { DialogProps } from "../../ui/Dialog.tsx";
import { Segmented } from "../../ui/Segmented.tsx";
import { T } from "../../ui/Text.tsx";
import { TextField } from "../../ui/TextField.tsx";
import { useTheme } from "../../ui/theme.ts";

export interface AiSettingsDialogProps {
  cwd: string;
}

export function AiSettingsDialog({ open, onClose, cwd }: DialogProps & AiSettingsDialogProps) {
  const th = useTheme();
  const { t, tx } = useT();
  const { ai, ready, revision, saveError, saveAll } = useAiSettings();
  const [draft, setDraft] = useState<AiCommitSettings>(ai);
  const [baseRevision, setBaseRevision] = useState<string | null>(ready ? revision : null);
  const [initialized, setInitialized] = useState(ready);

  useEffect(() => {
    if (ready && !initialized) {
      setDraft(ai);
      setBaseRevision(revision);
      setInitialized(true);
    }
  }, [ready, initialized, ai, revision]);

  const externalConflict = initialized && ready && baseRevision !== null && revision !== null && revision !== baseRevision;

  const catalog = useGitQuery(aiCatalogRpc, { cwd }, { staleTime: 30_000 });
  const providers = useMemo(() => catalog.data?.providers ?? [], [catalog.data]);
  const normalizedProviderId = draft.providerId.trim();
  const selectedProvider = useMemo(
    () => providers.find((entry) => entry.id === normalizedProviderId) ?? null,
    [providers, normalizedProviderId],
  );
  const needLiveModels = Boolean(catalog.data?.available && normalizedProviderId !== "" && (selectedProvider?.models.length ?? 0) === 0);
  const liveModels = useGitQuery(
    aiModelsRpc,
    needLiveModels ? { cwd, providerId: normalizedProviderId } : null,
    { staleTime: 30_000 },
  );
  const models: readonly AiModelEntry[] = useMemo(() => {
    if (selectedProvider && selectedProvider.models.length > 0) return selectedProvider.models;
    return liveModels.data?.models ?? [];
  }, [selectedProvider, liveModels.data]);

  const selectedModel = useMemo(
    () => models.find((entry) => entry.id === draft.modelId) ?? null,
    [models, draft.modelId],
  );
  const thinkingOptions = selectedModel?.thinkingOptions ?? [];

  const update = <Key extends keyof AiCommitSettings>(key: Key, value: AiCommitSettings[Key]) =>
    setDraft((current) => ({ ...current, [key]: value }));

  const selectProvider = (providerId: string) => {
    setDraft((current) => {
      if (current.providerId === providerId) return current;
      const entry = providers.find((item) => item.id === providerId);
      const nextModel = current.modelSource === "catalog" ? (entry?.models.find((item) => item.isDefault)?.id ?? entry?.models[0]?.id ?? "") : current.modelId;
      return { ...current, providerId, modelId: nextModel, thinkingOptionId: "" };
    });
  };

  const selectModel = (modelId: string) => {
    const model = models.find((item) => item.id === modelId);
    setDraft((current) => ({
      ...current,
      modelId,
      modelSource: "catalog",
      thinkingOptionId: model?.thinkingOptions.some((opt) => opt.id === current.thinkingOptionId) ? current.thinkingOptionId : "",
    }));
  };

  const promptTooLong = draft.customPrompt.length > AI_PROMPT_MAX;
  const knownBuiltinIneligibleCode =
    normalizedProviderId.toLowerCase() === "opencode"
      ? "opencode_auto_title"
      : normalizedProviderId.toLowerCase() === "codex"
        ? "codex_no_tool_denial"
        : null;
  const selectedIneligible =
    (selectedProvider !== null && !selectedProvider.commitEligible) ||
    (selectedProvider === null && knownBuiltinIneligibleCode !== null);
  const selectedIneligibleText = selectedIneligible
    ? selectedProvider?.ineligibleCode
      ? tx(`settings.ai.providerId.ineligibleReason.${selectedProvider.ineligibleCode}`, { name: selectedProvider.label })
      : knownBuiltinIneligibleCode
        ? tx(`settings.ai.providerId.ineligibleReason.${knownBuiltinIneligibleCode}`, { name: normalizedProviderId })
        : (selectedProvider?.ineligibleReason ?? t("settings.ai.providerId.ineligibleHint"))
    : null;
  const hasIneligibleProviders = providers.some((provider) => !provider.commitEligible);

  return (
    <FormDialog
      open={open}
      onClose={onClose}
      title={t("commit.ai.dialog.title")}
      icon="Sparkles"
      submitLabel={t("commit.ai.dialog.save")}
      canSubmit={ready && initialized && !promptTooLong && !selectedIneligible}
      onSubmit={async () => {
        const ok = await saveAll(
          {
            ...draft,
            providerId: draft.providerId.trim(),
            modelId: draft.modelId.trim(),
            thinkingOptionId: draft.thinkingOptionId.trim(),
          },
          baseRevision,
        );
        return ok;
      }}
      testID="ag-ai-settings-dialog"
    >
      {externalConflict && (
        <Banner
          tone="warning"
          text={t("commit.ai.dialog.conflict")}
          actions={
            <Button
              small
              label={t("commit.ai.dialog.reload")}
              onPress={() => {
                setDraft(ai);
                setBaseRevision(revision);
              }}
              testID="ag-ai-dialog-reload"
            />
          }
          testID="ag-ai-dialog-conflict"
        />
      )}
      {saveError !== null && <Banner tone="danger" text={saveError} testID="ag-ai-dialog-save-error" />}
      {catalog.data && !catalog.data.available && (
        <Banner tone="info" text={t("commit.ai.dialog.unavailable")} testID="ag-ai-dialog-unavailable" />
      )}

      {/* Provider selector */}
      <View style={{ gap: th.space.xs }}>
        <T size={th.small + 1} weight="500">
          {t("settings.ai.providerId.label")}
        </T>
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: th.space.xs }} testID="ag-ai-dialog-providers">
          <Chip
            label={t("settings.ai.providerId.auto")}
            selected={normalizedProviderId === ""}
            onPress={() => selectProvider("")}
            testID="ag-ai-dialog-provider-auto"
          />
          {providers.map((provider) => {
            const baseLabel = provider.source === "custom" ? t("settings.ai.providerId.customBadge", { name: provider.label }) : provider.label;
            return (
              <Chip
                key={provider.id}
                label={provider.commitEligible ? baseLabel : t("settings.ai.providerId.unsupportedBadge", { name: provider.label })}
                selected={normalizedProviderId === provider.id}
                disabled={!provider.enabled || !provider.commitEligible}
                onPress={() => selectProvider(provider.id)}
                testID={`ag-ai-dialog-provider-${provider.id}`}
              />
            );
          })}
        </View>
        {selectedIneligible && selectedIneligibleText && (
          <Banner tone="warning" text={selectedIneligibleText} testID="ag-ai-dialog-provider-ineligible" />
        )}
        {hasIneligibleProviders && (
          <T size={th.small} tone="muted" testID="ag-ai-dialog-eligibility-note">
            {t("settings.ai.providerId.ineligibleHint")}
          </T>
        )}
        <TextField
          label={t("settings.ai.providerId.customInput")}
          value={draft.providerId}
          onChange={(providerId) => update("providerId", providerId)}
          placeholder={t("settings.ai.providerId.placeholder")}
          mono
          testID="ag-ai-dialog-provider-input"
        />
      </View>

      {/* Model source & model picker */}
      <View style={{ gap: th.space.sm }}>
        <Segmented<AiModelSource>
          label={t("settings.ai.modelSource.label")}
          value={draft.modelSource}
          options={[
            { value: "catalog", label: t("settings.ai.modelSource.catalog") },
            { value: "custom", label: t("settings.ai.modelSource.custom") },
          ]}
          onChange={(source) => update("modelSource", source)}
          testID="ag-ai-dialog-model-source"
        />
        {draft.modelSource === "catalog" && models.length > 0 ? (
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: th.space.xs }} testID="ag-ai-dialog-models">
            <Chip
              label={t("settings.ai.modelId.default")}
              selected={draft.modelId === ""}
              onPress={() => selectModel("")}
              testID="ag-ai-dialog-model-default"
            />
            {models.map((model) => (
              <Chip
                key={model.id}
                label={model.label}
                selected={draft.modelId === model.id}
                onPress={() => selectModel(model.id)}
                testID={`ag-ai-dialog-model-${model.id}`}
              />
            ))}
          </View>
        ) : (
          <TextField
            label={t("settings.ai.modelId.label")}
            value={draft.modelId}
            onChange={(modelId) => update("modelId", modelId)}
            placeholder={t("settings.ai.modelId.placeholder")}
            hint={t("settings.ai.modelId.hint")}
            mono
            testID="ag-ai-dialog-model-input"
          />
        )}
      </View>

      {/* Thinking effort (when catalog model declares options or custom model is in use) */}
      {(thinkingOptions.length > 0 || draft.modelSource === "custom") && (
        <View style={{ gap: th.space.xs }}>
          <T size={th.small + 1} weight="500">
            {t("settings.ai.thinkingOptionId.label")}
          </T>
          {thinkingOptions.length > 0 ? (
            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: th.space.xs }} testID="ag-ai-dialog-thinking">
              <Chip
                label={t("settings.ai.thinkingOptionId.default")}
                selected={draft.thinkingOptionId === ""}
                onPress={() => update("thinkingOptionId", "")}
                testID="ag-ai-dialog-thinking-default"
              />
              {thinkingOptions.map((option) => (
                <Chip
                  key={option.id}
                  label={option.label}
                  selected={draft.thinkingOptionId === option.id}
                  onPress={() => update("thinkingOptionId", option.id)}
                  testID={`ag-ai-dialog-thinking-${option.id}`}
                />
              ))}
            </View>
          ) : (
            <TextField
              label={t("settings.ai.thinkingOptionId.label")}
              hideLabel
              value={draft.thinkingOptionId}
              onChange={(value) => update("thinkingOptionId", value)}
              placeholder={t("settings.ai.thinkingOptionId.placeholder")}
              mono
              testID="ag-ai-dialog-thinking-input"
            />
          )}
        </View>
      )}

      {/* Default scope, style, language */}
      <View style={{ gap: th.space.sm }}>
        <T size={th.small + 1} weight="500">
          {t("settings.ai.defaultScope.label")}
        </T>
        <Segmented<AiCommitScope>
          label={t("settings.ai.defaultScope.label")}
          value={draft.defaultScope}
          options={[
            { value: "auto", label: t("settings.ai.defaultScope.auto") },
            { value: "staged", label: t("settings.ai.defaultScope.staged") },
            { value: "all", label: t("settings.ai.defaultScope.all") },
            { value: "unstaged", label: t("settings.ai.defaultScope.unstaged") },
          ]}
          onChange={(scope) => update("defaultScope", scope)}
          testID="ag-ai-dialog-scope"
        />
      </View>

      <View style={{ gap: th.space.sm }}>
        <T size={th.small + 1} weight="500">
          {t("settings.ai.style.label")}
        </T>
        <Segmented<AiCommitStyle>
          label={t("settings.ai.style.label")}
          value={draft.style}
          options={[
            { value: "conventional", label: t("settings.ai.style.conventional") },
            { value: "concise", label: t("settings.ai.style.concise") },
            { value: "detailed", label: t("settings.ai.style.detailed") },
          ]}
          onChange={(style) => update("style", style)}
          testID="ag-ai-dialog-style"
        />
      </View>

      <View style={{ gap: th.space.sm }}>
        <T size={th.small + 1} weight="500">
          {t("settings.ai.language.label")}
        </T>
        <Segmented<AiCommitLanguage>
          label={t("settings.ai.language.label")}
          value={draft.language}
          options={[
            { value: "follow-ui", label: t("settings.ai.language.followUi") },
            { value: "en", label: t("settings.ai.language.en") },
            { value: "zh-CN", label: t("settings.ai.language.zhCN") },
          ]}
          onChange={(language) => update("language", language)}
          testID="ag-ai-dialog-language"
        />
      </View>

      {/* Custom prompt injection */}
      <TextField
        label={t("settings.ai.customPrompt.label")}
        value={draft.customPrompt}
        onChange={(customPrompt) => update("customPrompt", customPrompt)}
        placeholder={t("settings.ai.customPrompt.placeholder")}
        hint={t("settings.ai.customPrompt.hint")}
        error={promptTooLong ? t("settings.ai.customPrompt.tooLong", { count: AI_PROMPT_MAX }) : null}
        multiline
        minLines={3}
        maxLines={6}
        plain={false}
        testID="ag-ai-dialog-prompt"
      />

      <Checkbox
        label={t("settings.ai.includeUntrackedContent.label")}
        value={draft.includeUntrackedContent}
        onChange={(on) => update("includeUntrackedContent", on)}
        testID="ag-ai-dialog-untracked"
      />
    </FormDialog>
  );
}

function Chip({
  label,
  selected,
  disabled,
  onPress,
  testID,
}: {
  label: string;
  selected: boolean;
  disabled?: boolean;
  onPress: () => void;
  testID?: string;
}) {
  const th = useTheme();
  return (
    <Pressable
      accessibilityRole="radio"
      accessibilityLabel={label}
      accessibilityState={{ checked: selected, disabled: disabled === true }}
      disabled={disabled}
      onPress={onPress}
      testID={testID}
      style={({ pressed }) => ({
        paddingHorizontal: th.space.sm + 2,
        paddingVertical: th.space.xs + 1,
        borderRadius: th.radius.sm,
        borderWidth: 1,
        borderColor: selected ? th.c.accent : th.c.border,
        backgroundColor: selected ? th.c.accent : th.c.surface2,
        opacity: disabled ? 0.45 : pressed ? 0.75 : 1,
      })}
    >
      <T size={th.small + 1} color={selected ? th.c.accentForeground : th.c.foreground} weight={selected ? "600" : "400"} lines={1}>
        {label}
      </T>
    </Pressable>
  );
}
