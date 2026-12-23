// The plugin's settings screen, built from the host's Settings* components: a Safety section bound to `safetySettings`
// (each dangerous switch with its warning, the protected-branch patterns, safety snapshots) and a View section bound to
// `viewSettings`. Both documents belong to the host (shared/settings.ts). Each section handles its document's
// loading, invalid and error states, and a save that fails (a conflict with another client's save, an invalid value)
// keeps what is shown and says why, as the SDK's "Persisted values" asks.

import type { PluginSurfaceProps } from "@getpaseo/plugin/client";
import { useSettings } from "@getpaseo/plugin/client";
import type { SettingsState } from "@getpaseo/plugin/client";
import { ProviderIcon, SettingsAction, SettingsCard, SettingsInput, SettingsRow, SettingsSection, SettingsSelect, SettingsSwitch } from "@getpaseo/plugin/client/ui";
import { useMemo, useState } from "react";
import { View } from "react-native";
import { AI_PROMPT_MAX, PROTECTED_BRANCHES_MAX } from "../../shared/limits.ts";
import { aiCatalogRpc, aiModelsRpc } from "../../shared/rpc/ai.ts";
import type { AiModelEntry } from "../../shared/rpc/ai.ts";
import { aiSettings, SAFETY_SWITCHES, safetySettings, viewSettings } from "../../shared/settings.ts";
import type { AiCommitLanguage, AiCommitScope, AiCommitSettings, AiCommitStyle, AiModelSource, SafetyPolicy, SafetySwitch, ViewPreferences } from "../../shared/settings.ts";
import { useT } from "../i18n/messages.ts";
import { HostProvider } from "../state/host.ts";
import { useGitQuery } from "../state/rpc.ts";
import { T } from "../ui/Text.tsx";
import { useTheme } from "../ui/theme.ts";
import { resolveFieldDraftState, updateFieldDraft } from "./draftState.ts";
import type { FieldDraft } from "./draftState.ts";

export function SettingsScreen({ theme, layout, host }: PluginSurfaceProps) {
  const value = useMemo(() => ({ theme, layout, host: { id: host.id, label: host.label } }), [theme, layout, host.id, host.label]);
  return (
    <HostProvider value={value}>
      <SettingsBody hostLabel={host.label} hostId={host.id} />
    </HostProvider>
  );
}

function SettingsBody({ hostLabel, hostId }: { hostLabel: string; hostId: string }) {
  const th = useTheme();
  const { t } = useT();
  return (
    <View testID="ag-settings" key={hostId} style={{ gap: th.space.md }}>
      <View style={{ paddingHorizontal: th.space.xs, paddingBottom: th.space.xs }}>
        <T size={th.small + 1} tone="muted">
          {t("settings.hostScope", { host: hostLabel })}
        </T>
      </View>
      <SafetySection />
      <AiSection />
      <ViewSection />
    </View>
  );
}

type Loaded<Values> = { status: "ready"; values: Values; revision: string; saving: boolean; saveError: string | null; save(values: Values, revision: string): Promise<boolean> };

/** A document that is not ready: loading, unreadable, or invalid (with a way to reset it). */
function NotReady({
  state,
  title,
  testID,
}: {
  state: SettingsState<typeof safetySettings.schema> | SettingsState<typeof viewSettings.schema> | SettingsState<typeof aiSettings.schema>;
  title: string;
  testID: string;
}) {
  const { t } = useT();
  if (state.status === "loading") {
    return (
      <SettingsSection title={title} testID={testID}>
        <SettingsCard>
          <SettingsRow label={t("settings.loading")} />
        </SettingsCard>
      </SettingsSection>
    );
  }
  if (state.status === "ready") return null;
  return (
    <SettingsSection title={title} testID={testID}>
      <SettingsCard>
        <SettingsRow label={state.status === "invalid" ? t("settings.invalid") : t("settings.loadFailed")} error={state.error} />
        <SettingsAction label={t("settings.reloadLabel")} actionLabel={t("settings.reload")} onPress={() => void state.reload()} testID={`${testID}-reload`} />
        {state.status === "invalid" && <SettingsAction label={t("settings.resetLabel")} actionLabel={t("settings.reset")} onPress={() => void state.reset()} testID={`${testID}-reset`} />}
      </SettingsCard>
    </SettingsSection>
  );
}

// --- safety ---------------------------------------------------------------------------------------------------------

function SafetySection() {
  const { t } = useT();
  const settings = useSettings(safetySettings);
  if (settings.status !== "ready") return <NotReady state={settings} title={t("settings.safety.title")} testID="ag-settings-safety" />;
  return <SafetyControls settings={settings} />;
}

/** Protected-branch patterns as typed: commas or new lines between them. */
export function parsePatterns(text: string): string[] {
  return [
    ...new Set(
      text
        .split(/[,\n]/)
        .map((pattern) => pattern.trim())
        .filter((pattern) => pattern !== ""),
    ),
  ];
}

function SafetyControls({ settings }: { settings: Loaded<SafetyPolicy> }) {
  const th = useTheme();
  const { t, tx } = useT();
  const values = settings.values;
  const storedPatternsText = values.protectedBranches.join(", ");
  // Rebase the draft onto newer revisions when other switches change; flag a conflict only if protectedBranches changed elsewhere.
  const [draft, setDraft] = useState<FieldDraft | null>(null);
  const [patternsInputKey, setPatternsInputKey] = useState(0);
  const [saved, setSaved] = useState(false);
  const patternsState = resolveFieldDraftState(draft, storedPatternsText, settings.revision);
  const patterns = draft === null ? values.protectedBranches : parsePatterns(draft.text);
  const tooMany = patterns.length > PROTECTED_BRANCHES_MAX;
  const change = <Key extends keyof SafetyPolicy>(key: Key, value: SafetyPolicy[Key]) => {
    setSaved(false);
    void settings.save({ ...values, [key]: value }, settings.revision);
  };
  const savePatterns = async () => {
    if (draft === null || tooMany || patternsState.conflict) return;
    const ok = await settings.save({ ...values, protectedBranches: parsePatterns(draft.text) }, patternsState.effectiveRevision);
    if (ok) {
      setDraft(null);
      setSaved(true);
    }
  };
  return (
    <SettingsSection title={t("settings.safety.title")} info={t("settings.safety.info")} testID="ag-settings-safety">
      <SettingsCard>
        {SAFETY_SWITCHES.map((name: SafetySwitch) => (
          <SettingsSwitch
            key={name}
            label={tx(`settings.safety.${name}.label`)}
            hint={tx(`settings.safety.${name}.hint`)}
            error={values[name] ? tx(`settings.safety.${name}.warning`) : null}
            value={values[name]}
            disabled={settings.saving}
            onValueChange={(on) => change(name, on)}
            testID={`ag-setting-${name}`}
          />
        ))}
        <SettingsSwitch
          label={t("settings.safety.safetySnapshots.label")}
          hint={t("settings.safety.safetySnapshots.hint")}
          value={values.safetySnapshots}
          disabled={settings.saving}
          onValueChange={(on) => change("safetySnapshots", on)}
          testID="ag-setting-safetySnapshots"
        />
      </SettingsCard>
      <SettingsCard>
        <SettingsInput
          key={`patterns-${patternsInputKey}-${draft === null ? storedPatternsText : draft.baseValue}`}
          label={t("settings.safety.protectedBranches.label")}
          hint={t("settings.safety.protectedBranches.hint")}
          error={tooMany ? t("settings.safety.protectedBranches.tooMany", { count: PROTECTED_BRANCHES_MAX }) : patternsState.conflict ? t("commit.ai.dialog.conflict") : null}
          initialValue={draft !== null ? draft.text : storedPatternsText}
          placeholder={t("settings.safety.protectedBranches.placeholder")}
          disabled={settings.saving}
          onChangeText={(text) => {
            setSaved(false);
            setDraft((current) => updateFieldDraft(current, text, storedPatternsText, settings.revision));
          }}
          testID="ag-setting-protectedBranches"
        />
        {patternsState.conflict && (
          <SettingsAction
            label={t("settings.reloadLabel")}
            actionLabel={t("commit.ai.dialog.reload")}
            disabled={settings.saving}
            onPress={() => {
              setDraft(null);
              setPatternsInputKey((count) => count + 1);
            }}
            testID="ag-setting-protectedBranches-reload"
          />
        )}
        <SettingsAction
          label={saved ? t("settings.safety.protectedBranches.saved") : t("settings.safety.protectedBranches.saveLabel")}
          actionLabel={t("settings.safety.protectedBranches.save")}
          disabled={settings.saving || draft === null || tooMany || patternsState.conflict}
          onPress={() => void savePatterns()}
          testID="ag-setting-protectedBranches-save"
        />
      </SettingsCard>
      {settings.saveError !== null && (
        <View style={{ paddingTop: th.space.sm }}>
          <T tone="danger" accessibilityRole="alert">
            {t("settings.saveFailed")}
          </T>
          <T tone="muted" size={th.small} selectable>
            {settings.saveError}
          </T>
        </View>
      )}
    </SettingsSection>
  );
}

// --- AI commit message ----------------------------------------------------------------------------------------------

function AiSection() {
  const { t } = useT();
  const settings = useSettings(aiSettings);
  if (settings.status !== "ready") return <NotReady state={settings} title={t("settings.ai.title")} testID="ag-settings-ai" />;
  return <AiControls settings={settings} />;
}

function AiControls({ settings }: { settings: Loaded<AiCommitSettings> }) {
  const th = useTheme();
  const { t, tx } = useT();
  const values = settings.values;
  const normalizedProviderId = values.providerId.trim();
  const catalog = useGitQuery(aiCatalogRpc, {}, { staleTime: 30_000 });
  const providers = useMemo(() => catalog.data?.providers ?? [], [catalog.data]);
  const selectedProvider = useMemo(
    () => providers.find((entry) => entry.id === normalizedProviderId) ?? null,
    [providers, normalizedProviderId],
  );
  const needLiveModels = Boolean(catalog.data?.available && normalizedProviderId !== "" && (selectedProvider?.models.length ?? 0) === 0);
  const liveModels = useGitQuery(
    aiModelsRpc,
    needLiveModels ? { providerId: normalizedProviderId } : null,
    { staleTime: 30_000 },
  );
  const models: readonly AiModelEntry[] = useMemo(() => {
    if (selectedProvider && selectedProvider.models.length > 0) return selectedProvider.models;
    return liveModels.data?.models ?? [];
  }, [selectedProvider, liveModels.data]);
  const selectedModel = useMemo(
    () => models.find((entry) => entry.id === values.modelId) ?? null,
    [models, values.modelId],
  );

  const [customModelDraft, setCustomModelDraft] = useState<FieldDraft | null>(null);
  const [customModelInputKey, setCustomModelInputKey] = useState(0);
  const [customModelSaved, setCustomModelSaved] = useState(false);
  const [promptDraft, setPromptDraft] = useState<FieldDraft | null>(null);
  const [promptInputKey, setPromptInputKey] = useState(0);
  const [promptSaved, setPromptSaved] = useState(false);
  const disabled = settings.saving;
  const customModelState = resolveFieldDraftState(customModelDraft, values.modelId, settings.revision);
  const promptState = resolveFieldDraftState(promptDraft, values.customPrompt, settings.revision);

  const change = <Key extends keyof AiCommitSettings>(key: Key, value: AiCommitSettings[Key]) => {
    setPromptSaved(false);
    setCustomModelSaved(false);
    void settings.save({ ...values, [key]: value }, settings.revision);
  };

  const changeProvider = (providerId: string) => {
    const entry = providers.find((item) => item.id === providerId);
    const nextModel =
      values.modelSource === "catalog"
        ? (entry?.models.find((item) => item.isDefault)?.id ?? entry?.models[0]?.id ?? "")
        : values.modelId;
    void settings.save({ ...values, providerId, modelId: nextModel, thinkingOptionId: "" }, settings.revision);
  };

  const providerOptions = useMemo(() => {
    const list: Array<{ value: string; label: string }> = [{ value: "", label: t("settings.ai.providerId.auto") }];
    for (const provider of providers) {
      if ((!provider.enabled || !provider.commitEligible) && provider.id !== values.providerId) continue;
      list.push({
        value: provider.id,
        label: !provider.commitEligible
          ? t("settings.ai.providerId.unsupportedBadge", { name: provider.label })
          : provider.source === "custom"
            ? t("settings.ai.providerId.customBadge", { name: provider.label })
            : provider.label,
      });
    }
    if (values.providerId !== "" && !list.some((opt) => opt.value === values.providerId)) {
      list.push({ value: values.providerId, label: values.providerId });
    }
    return list;
  }, [providers, values.providerId, t]);

  const modelOptions = useMemo(() => {
    const list: Array<{ value: string; label: string }> = [{ value: "", label: t("settings.ai.modelId.default") }];
    for (const model of models) {
      list.push({ value: model.id, label: model.label });
    }
    if (values.modelId !== "" && !list.some((opt) => opt.value === values.modelId)) {
      list.push({ value: values.modelId, label: values.modelId });
    }
    return list;
  }, [models, values.modelId, t]);

  const thinkingOptions = useMemo(() => {
    const base = selectedModel?.thinkingOptions ?? [];
    if (base.length === 0) return [];
    const list: Array<{ value: string; label: string }> = [{ value: "", label: t("settings.ai.thinkingOptionId.default") }];
    for (const option of base) list.push({ value: option.id, label: option.label });
    if (values.thinkingOptionId !== "" && !list.some((opt) => opt.value === values.thinkingOptionId)) {
      list.push({ value: values.thinkingOptionId, label: values.thinkingOptionId });
    }
    return list;
  }, [selectedModel, values.thinkingOptionId, t]);

  const promptText = promptDraft === null ? values.customPrompt : promptDraft.text;
  const promptTooLong = promptText.length > AI_PROMPT_MAX;

  const saveCustomModel = async () => {
    if (customModelDraft === null || customModelState.conflict) return;
    const ok = await settings.save(
      { ...values, modelId: customModelDraft.text.trim(), modelSource: "custom" },
      customModelState.effectiveRevision,
    );
    if (ok) {
      setCustomModelDraft(null);
      setCustomModelSaved(true);
    }
  };

  const savePrompt = async () => {
    if (promptDraft === null || promptTooLong || promptState.conflict) return;
    const ok = await settings.save({ ...values, customPrompt: promptDraft.text }, promptState.effectiveRevision);
    if (ok) {
      setPromptDraft(null);
      setPromptSaved(true);
    }
  };

  return (
    <SettingsSection title={t("settings.ai.title")} info={t("settings.ai.info")} testID="ag-settings-ai">
      <SettingsCard>
        <SettingsSwitch
          label={t("settings.ai.enabled.label")}
          hint={t("settings.ai.enabled.hint")}
          value={values.enabled}
          disabled={disabled}
          onValueChange={(on) => change("enabled", on)}
          testID="ag-setting-ai-enabled"
        />
        {catalog.data && !catalog.data.available && (
          <SettingsRow label={t("settings.ai.unavailable.label")} hint={t("settings.ai.unavailable.hint")} testID="ag-setting-ai-unavailable" />
        )}
        <SettingsSelect
          label={t("settings.ai.providerId.label")}
          hint={t("settings.ai.providerId.hint")}
          value={values.providerId}
          options={providerOptions}
          disabled={disabled || !values.enabled}
          onValueChange={changeProvider}
          testID="ag-setting-ai-providerId"
        />
        {selectedProvider && <SettingsRow label={selectedProvider.label} testID="ag-setting-ai-provider-icon"><ProviderIcon provider={selectedProvider.id} size={18} /></SettingsRow>}
        {selectedProvider && !selectedProvider.commitEligible && (
          <SettingsRow
            label={t("settings.ai.providerId.unsupportedBadge", { name: selectedProvider.label })}
            hint={
              selectedProvider.ineligibleCode
                ? tx(`settings.ai.providerId.ineligibleReason.${selectedProvider.ineligibleCode}`, { name: selectedProvider.label })
                : (selectedProvider.ineligibleReason ?? t("settings.ai.providerId.ineligibleHint"))
            }
            testID="ag-setting-ai-provider-ineligible"
          />
        )}
        <SettingsSelect<AiModelSource>
          label={t("settings.ai.modelSource.label")}
          hint={t("settings.ai.modelSource.hint")}
          value={values.modelSource}
          options={[
            { value: "catalog", label: t("settings.ai.modelSource.catalog") },
            { value: "custom", label: t("settings.ai.modelSource.custom") },
          ]}
          disabled={disabled || !values.enabled}
          onValueChange={(source) => {
            setPromptSaved(false);
            setCustomModelSaved(false);
            void settings.save({ ...values, modelSource: source }, settings.revision).then((ok) => {
              if (ok) {
                setCustomModelDraft(null);
                setCustomModelInputKey((count) => count + 1);
              }
            });
          }}
          testID="ag-setting-ai-modelSource"
        />
        {values.modelSource === "catalog" && models.length > 0 ? (
          <SettingsSelect
            label={t("settings.ai.modelId.label")}
            hint={t("settings.ai.modelId.hint")}
            value={values.modelId}
            options={modelOptions}
            disabled={disabled || !values.enabled}
            onValueChange={(modelId) => {
              setCustomModelDraft(null);
              void settings.save({ ...values, modelId, thinkingOptionId: "" }, settings.revision);
            }}
            testID="ag-setting-ai-modelId"
          />
        ) : (
          <>
            <SettingsInput
              key={`model-${customModelInputKey}-${customModelDraft === null ? values.modelId : customModelDraft.baseValue}`}
              label={t("settings.ai.modelId.label")}
              hint={t("settings.ai.modelId.hint")}
              error={customModelState.conflict ? t("commit.ai.dialog.conflict") : null}
              initialValue={customModelDraft !== null ? customModelDraft.text : values.modelId}
              placeholder={t("settings.ai.modelId.placeholder")}
              disabled={disabled || !values.enabled}
              onChangeText={(text) => {
                setCustomModelSaved(false);
                setCustomModelDraft((current) => updateFieldDraft(current, text, values.modelId, settings.revision));
              }}
              testID="ag-setting-ai-modelId-input"
            />
            {customModelState.conflict && (
              <SettingsAction
                label={t("settings.reloadLabel")}
                actionLabel={t("commit.ai.dialog.reload")}
                disabled={disabled}
                onPress={() => {
                  setCustomModelDraft(null);
                  setCustomModelInputKey((count) => count + 1);
                }}
                testID="ag-setting-ai-modelId-reload"
              />
            )}
            <SettingsAction
              label={customModelSaved ? t("settings.ai.modelId.saved") : t("settings.ai.modelId.saveLabel")}
              actionLabel={t("settings.ai.modelId.save")}
              disabled={disabled || !values.enabled || customModelDraft === null || customModelState.conflict}
              onPress={() => void saveCustomModel()}
              testID="ag-setting-ai-modelId-save"
            />
          </>
        )}
        {thinkingOptions.length > 0 && (
          <SettingsSelect
            label={t("settings.ai.thinkingOptionId.label")}
            hint={t("settings.ai.thinkingOptionId.hint")}
            value={values.thinkingOptionId}
            options={thinkingOptions}
            disabled={disabled || !values.enabled}
            onValueChange={(option) => change("thinkingOptionId", option)}
            testID="ag-setting-ai-thinkingOptionId"
          />
        )}
        <SettingsAction
          label={t("settings.ai.refresh.label")}
          hint={t("settings.ai.refresh.hint")}
          actionLabel={t("settings.ai.refresh.action")}
          disabled={catalog.isFetching}
          onPress={() => void catalog.refetch()}
          testID="ag-setting-ai-refresh"
        />
      </SettingsCard>

      <SettingsCard>
        <SettingsSelect<AiCommitScope>
          label={t("settings.ai.defaultScope.label")}
          hint={t("settings.ai.defaultScope.hint")}
          value={values.defaultScope}
          options={[
            { value: "auto", label: t("settings.ai.defaultScope.auto") },
            { value: "staged", label: t("settings.ai.defaultScope.staged") },
            { value: "all", label: t("settings.ai.defaultScope.all") },
            { value: "unstaged", label: t("settings.ai.defaultScope.unstaged") },
          ]}
          disabled={disabled || !values.enabled}
          onValueChange={(scope) => change("defaultScope", scope)}
          testID="ag-setting-ai-defaultScope"
        />
        <SettingsSelect<AiCommitStyle>
          label={t("settings.ai.style.label")}
          hint={t("settings.ai.style.hint")}
          value={values.style}
          options={[
            { value: "conventional", label: t("settings.ai.style.conventional") },
            { value: "concise", label: t("settings.ai.style.concise") },
            { value: "detailed", label: t("settings.ai.style.detailed") },
          ]}
          disabled={disabled || !values.enabled}
          onValueChange={(style) => change("style", style)}
          testID="ag-setting-ai-style"
        />
        <SettingsSelect<AiCommitLanguage>
          label={t("settings.ai.language.label")}
          hint={t("settings.ai.language.hint")}
          value={values.language}
          options={[
            { value: "follow-ui", label: t("settings.ai.language.followUi") },
            { value: "en", label: t("settings.ai.language.en") },
            { value: "zh-CN", label: t("settings.ai.language.zhCN") },
          ]}
          disabled={disabled || !values.enabled}
          onValueChange={(language) => change("language", language)}
          testID="ag-setting-ai-language"
        />
        <SettingsSwitch
          label={t("settings.ai.includeUntrackedContent.label")}
          hint={t("settings.ai.includeUntrackedContent.hint")}
          value={values.includeUntrackedContent}
          disabled={disabled || !values.enabled}
          onValueChange={(on) => change("includeUntrackedContent", on)}
          testID="ag-setting-ai-includeUntrackedContent"
        />
      </SettingsCard>

      <SettingsCard>
        <SettingsInput
          key={`prompt-${promptInputKey}-${promptDraft === null ? values.customPrompt : promptDraft.baseValue}`}
          label={t("settings.ai.customPrompt.label")}
          hint={t("settings.ai.customPrompt.hint")}
          error={promptTooLong ? t("settings.ai.customPrompt.tooLong", { count: AI_PROMPT_MAX }) : promptState.conflict ? t("commit.ai.dialog.conflict") : null}
          initialValue={promptDraft !== null ? promptDraft.text : values.customPrompt}
          placeholder={t("settings.ai.customPrompt.placeholder")}
          disabled={disabled || !values.enabled}
          onChangeText={(text) => {
            setPromptSaved(false);
            setPromptDraft((current) => updateFieldDraft(current, text, values.customPrompt, settings.revision));
          }}
          testID="ag-setting-ai-customPrompt"
        />
        {promptState.conflict && (
          <SettingsAction
            label={t("settings.reloadLabel")}
            actionLabel={t("commit.ai.dialog.reload")}
            disabled={disabled}
            onPress={() => {
              setPromptDraft(null);
              setPromptInputKey((count) => count + 1);
            }}
            testID="ag-setting-ai-customPrompt-reload"
          />
        )}
        <SettingsAction
          label={promptSaved ? t("settings.ai.customPrompt.saved") : t("settings.ai.customPrompt.saveLabel")}
          actionLabel={t("settings.ai.customPrompt.save")}
          disabled={disabled || !values.enabled || promptDraft === null || promptTooLong || promptState.conflict}
          onPress={() => void savePrompt()}
          testID="ag-setting-ai-customPrompt-save"
        />
      </SettingsCard>

      {settings.saveError !== null && (
        <View style={{ paddingTop: th.space.sm }}>
          <T tone="danger" accessibilityRole="alert">
            {t("settings.saveFailed")}
          </T>
          <T tone="muted" size={th.small} selectable>
            {settings.saveError}
          </T>
        </View>
      )}
    </SettingsSection>
  );
}

// --- view -----------------------------------------------------------------------------------------------------------

function ViewSection() {
  const { t } = useT();
  const settings = useSettings(viewSettings);
  if (settings.status !== "ready") return <NotReady state={settings} title={t("settings.view.title")} testID="ag-settings-view" />;
  return <ViewControls settings={settings} />;
}

const FONT_SIZES = [11, 12, 13, 14, 16, 18] as const;
const FETCH_MINUTES = [1, 3, 5, 10, 15, 30, 60] as const;

function ViewControls({ settings }: { settings: Loaded<ViewPreferences> }) {
  const th = useTheme();
  const { t } = useT();
  const values = settings.values;
  const change = <Key extends keyof ViewPreferences>(key: Key, value: ViewPreferences[Key]) => void settings.save({ ...values, [key]: value }, settings.revision);
  const disabled = settings.saving;
  // A select's options are strings; numbers are kept as their digits. A stored size outside the list is offered too.
  const fontSizes: number[] = FONT_SIZES.includes(values.codeFontSize as (typeof FONT_SIZES)[number]) ? [...FONT_SIZES] : [...FONT_SIZES, values.codeFontSize].sort((a, b) => a - b);
  const minutes: number[] = FETCH_MINUTES.includes(values.autoFetchMinutes as (typeof FETCH_MINUTES)[number]) ? [...FETCH_MINUTES] : [...FETCH_MINUTES, values.autoFetchMinutes].sort((a, b) => a - b);
  return (
    <SettingsSection title={t("settings.view.title")} info={t("settings.view.info")} testID="ag-settings-view">
      <SettingsCard>
        <SettingsSelect
          label={t("settings.view.diffPlacement.label")}
          hint={t("settings.view.diffPlacement.hint")}
          value={values.diffPlacement}
          options={[
            { value: "workspace", label: t("settings.view.diffPlacement.workspace") },
            { value: "panel", label: t("settings.view.diffPlacement.panel") },
          ]}
          disabled={disabled}
          onValueChange={(placement) => change("diffPlacement", placement)}
          testID="ag-setting-diffPlacement"
        />
        <SettingsSelect
          label={t("settings.view.diffMode.label")}
          hint={t("settings.view.diffMode.hint")}
          value={values.diffMode}
          options={[
            { value: "split", label: t("settings.view.diffMode.split") },
            { value: "unified", label: t("settings.view.diffMode.unified") },
          ]}
          disabled={disabled}
          onValueChange={(mode) => change("diffMode", mode)}
          testID="ag-setting-diffMode"
        />
        <SettingsSwitch
          label={t("settings.view.diffWrap.label")}
          hint={t("settings.view.diffWrap.hint")}
          value={values.diffWrap}
          disabled={disabled}
          onValueChange={(on) => change("diffWrap", on)}
          testID="ag-setting-diffWrap"
        />
        <SettingsSwitch
          label={t("settings.view.diffHideUnchanged.label")}
          hint={t("settings.view.diffHideUnchanged.hint")}
          value={values.diffHideUnchanged}
          disabled={disabled}
          onValueChange={(on) => change("diffHideUnchanged", on)}
          testID="ag-setting-diffHideUnchanged"
        />
        <SettingsSelect
          label={t("settings.view.diffWhitespace.label")}
          hint={t("settings.view.diffWhitespace.hint")}
          value={values.diffWhitespace}
          options={[
            { value: "ignore-trim", label: t("settings.view.diffWhitespace.ignoreTrim") },
            { value: "show", label: t("settings.view.diffWhitespace.show") },
          ]}
          disabled={disabled}
          onValueChange={(mode) => change("diffWhitespace", mode)}
          testID="ag-setting-diffWhitespace"
        />
        <SettingsSwitch
          label={t("settings.view.syntaxHighlight.label")}
          hint={t("settings.view.syntaxHighlight.hint")}
          value={values.syntaxHighlight}
          disabled={disabled}
          onValueChange={(on) => change("syntaxHighlight", on)}
          testID="ag-setting-syntaxHighlight"
        />
        <SettingsSelect
          label={t("settings.view.codeFontSize.label")}
          hint={t("settings.view.codeFontSize.hint")}
          value={String(values.codeFontSize)}
          options={fontSizes.map((size) => ({ value: String(size), label: t("settings.view.codeFontSize.value", { size }) }))}
          disabled={disabled}
          onValueChange={(size) => change("codeFontSize", Number(size))}
          testID="ag-setting-codeFontSize"
        />
      </SettingsCard>
      <SettingsCard>
        <SettingsSelect
          label={t("settings.view.graphScope.label")}
          hint={t("settings.view.graphScope.hint")}
          value={values.graphScope}
          options={[
            { value: "all", label: t("settings.view.graphScope.all") },
            { value: "current", label: t("settings.view.graphScope.current") },
          ]}
          disabled={disabled}
          onValueChange={(scope) => change("graphScope", scope)}
          testID="ag-setting-graphScope"
        />
        <SettingsSwitch
          label={t("settings.view.showCiStatus.label")}
          hint={t("settings.view.showCiStatus.hint")}
          value={values.showCiStatus}
          disabled={disabled}
          onValueChange={(on) => change("showCiStatus", on)}
          testID="ag-setting-showCiStatus"
        />
        <SettingsSelect
          label={t("settings.view.dateStyle.label")}
          hint={t("settings.view.dateStyle.hint")}
          value={values.dateStyle}
          options={[
            { value: "relative", label: t("settings.view.dateStyle.relative") },
            { value: "absolute", label: t("settings.view.dateStyle.absolute") },
          ]}
          disabled={disabled}
          onValueChange={(style) => change("dateStyle", style)}
          testID="ag-setting-dateStyle"
        />
        <SettingsSwitch
          label={t("settings.view.autoFetch.label")}
          hint={t("settings.view.autoFetch.hint")}
          value={values.autoFetch}
          disabled={disabled}
          onValueChange={(on) => change("autoFetch", on)}
          testID="ag-setting-autoFetch"
        />
        <SettingsSelect
          label={t("settings.view.autoFetchMinutes.label")}
          hint={t("settings.view.autoFetchMinutes.hint")}
          value={String(values.autoFetchMinutes)}
          options={minutes.map((count) => ({ value: String(count), label: t("settings.view.autoFetchMinutes.value", { count }) }))}
          disabled={disabled || !values.autoFetch}
          onValueChange={(count) => change("autoFetchMinutes", Number(count))}
          testID="ag-setting-autoFetchMinutes"
        />
        <SettingsSwitch
          label={t("settings.view.confirmDiscard.label")}
          hint={t("settings.view.confirmDiscard.hint")}
          value={values.confirmDiscard}
          disabled={disabled}
          onValueChange={(on) => change("confirmDiscard", on)}
          testID="ag-setting-confirmDiscard"
        />
      </SettingsCard>
      {settings.saveError !== null && (
        <View style={{ paddingTop: th.space.sm }}>
          <T tone="danger" accessibilityRole="alert">
            {t("settings.saveFailed")}
          </T>
          <T tone="muted" size={th.small} selectable>
            {settings.saveError}
          </T>
        </View>
      )}
    </SettingsSection>
  );
}
