import React, { useCallback, useEffect, useState } from 'react';
import {
  ActivityIndicator,
  AppState,
  Pressable,
  ScrollView,
  Text,
  TextInput,
  View,
} from 'react-native';
import { CheckIcon, KeyIcon, SparkIcon } from '../../../components/MonoIcons';
import {
  FadeSlideView,
  MonoDisclosure,
  MonoDivider,
  MonoPressable,
  MonoSectionCard,
  MonoStatusDot,
} from '../../../components/MonoUi';
import { maskSecretForDisplay } from '../../../lib/storage/secureVault';
import { MONO } from '../../../theme/mono';
import { AiProviderType } from '../../../types/database';
import {
  checkClipboardForApiKey,
  DetectedClipboardKey,
  openFreeGeminiKeyPage,
  saveDetectedClipboardKey,
} from '../../ai/lib/clipboardKeyDetector';
import { startOpenRouterOAuth } from '../../ai/lib/openRouterClient';
import { PROVIDER_PRESETS } from '../../ai/lib/providerConfig';
import { discoverProviderModels, testProviderConfig } from '../../ai/lib/providerRegistry';
import {
  getActiveProvider,
  getProviders,
  loadProviderApiKey,
  saveProvider,
} from '../../ai/lib/providerRepo';
import { AiModelDescriptor } from '../../ai/lib/providerTypes';
import { settingsStyles as styles } from './sharedStyles';

const PROVIDER_SHORT_LABEL: Record<AiProviderType, string> = {
  gemini: 'Gemini',
  openai: 'OpenAI',
  anthropic: 'Claude',
  openai_compatible: 'Custom',
};

const PROVIDER_ORDER: AiProviderType[] = [
  'gemini',
  'openai',
  'anthropic',
  'openai_compatible',
];

export function ProviderTab() {
  const initialActive = getActiveProvider();
  const [launchingOAuth, setLaunchingOAuth] = useState(false);
  const [clipboardKey, setClipboardKey] = useState<DetectedClipboardKey | null>(null);
  const [savingClipboardKey, setSavingClipboardKey] = useState(false);

  const [providerType, setProviderType] = useState<AiProviderType>(
    initialActive?.providerType || 'gemini',
  );
  const [apiKeyInput, setApiKeyInput] = useState('');
  const [storedKeyMask, setStoredKeyMask] = useState('');
  const [modelId, setModelId] = useState(
    initialActive?.defaultModel || PROVIDER_PRESETS.gemini.defaultModel,
  );
  const [baseUrl, setBaseUrl] = useState(initialActive?.baseUrl || '');
  const [extraHeadersText, setExtraHeadersText] = useState(
    initialActive?.extraHeaders && Object.keys(initialActive.extraHeaders).length > 0
      ? JSON.stringify(initialActive.extraHeaders)
      : '',
  );
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [models, setModels] = useState<AiModelDescriptor[]>(
    PROVIDER_PRESETS[initialActive?.providerType || 'gemini'].suggestedModels,
  );
  const [testingProvider, setTestingProvider] = useState(false);
  const [savingProvider, setSavingProvider] = useState(false);
  const [providerStatus, setProviderStatus] = useState<{
    ok: boolean;
    message: string;
  } | null>(null);

  const loadProviderDraft = useCallback(async (type: AiProviderType) => {
    setProviderType(type);
    setProviderStatus(null);
    const existing = getProviders().find((p) => p.providerType === type) ?? null;
    const preset = PROVIDER_PRESETS[type];
    setModelId(existing?.defaultModel || preset.defaultModel);
    setBaseUrl(
      existing?.baseUrl || (type === 'openai_compatible' ? preset.defaultBaseUrl : ''),
    );
    setExtraHeadersText(
      existing?.extraHeaders && Object.keys(existing.extraHeaders).length > 0
        ? JSON.stringify(existing.extraHeaders)
        : '',
    );
    setModels(preset.suggestedModels);
    setApiKeyInput('');
    const existingKey = existing ? await loadProviderApiKey(existing) : null;
    setStoredKeyMask(maskSecretForDisplay(existingKey));
  }, []);

  useEffect(() => {
    void loadProviderDraft(initialActive?.providerType || 'gemini');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const refreshClipboardKey = useCallback(async () => {
    const found = await checkClipboardForApiKey();
    setClipboardKey(found);
  }, []);

  useEffect(() => {
    void refreshClipboardKey();
    const sub = AppState.addEventListener('change', (state) => {
      if (state === 'active') {
        void refreshClipboardKey();
      }
    });
    return () => sub.remove();
  }, [refreshClipboardKey]);

  const handleConnectClipboardKey = useCallback(async () => {
    if (!clipboardKey || savingClipboardKey) return;
    setSavingClipboardKey(true);
    try {
      const saved = await saveDetectedClipboardKey(clipboardKey, { setActive: true });
      setClipboardKey(null);
      await loadProviderDraft(saved.providerType);
      setProviderStatus({
        ok: true,
        message: `${clipboardKey.label} · ${saved.defaultModel}`,
      });
    } catch (err) {
      setProviderStatus({
        ok: false,
        message: err instanceof Error ? err.message : 'Unable to save key',
      });
    } finally {
      setSavingClipboardKey(false);
    }
  }, [clipboardKey, loadProviderDraft, savingClipboardKey]);

  const parseExtraHeaders = (): Record<string, string> => {
    const trimmed = extraHeadersText.trim();
    if (!trimmed) return {};
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const clean: Record<string, string> = {};
        for (const [k, v] of Object.entries(parsed)) {
          if (k.toLowerCase() === 'host') continue;
          clean[k] = String(v);
        }
        return clean;
      }
    } catch {
      // Ignore malformed JSON until corrected
    }
    return {};
  };

  const resolveEffectiveKey = async (): Promise<string | null> => {
    if (apiKeyInput.trim()) return apiKeyInput.trim();
    const existing = getProviders().find((p) => p.providerType === providerType) ?? null;
    return existing ? loadProviderApiKey(existing) : null;
  };

  const handleTestProvider = async () => {
    setTestingProvider(true);
    setProviderStatus(null);
    try {
      const key = await resolveEffectiveKey();
      const preset = PROVIDER_PRESETS[providerType];
      const tempConfig = {
        id: `provider-${providerType}`,
        providerType,
        displayName: preset.displayName,
        baseUrl: baseUrl.trim() || null,
        defaultModel: modelId.trim() || preset.defaultModel,
        embeddingModel: preset.embeddingModel,
        extraHeaders: parseExtraHeaders(),
        capabilities: preset.capabilities,
        isActive: true,
        secretKeyRef: null,
        createdAt: '',
        updatedAt: '',
      };
      const result = await testProviderConfig(tempConfig, key);
      setProviderStatus({
        ok: result.ok,
        message: result.ok ? `Connected · ${result.latencyMs}ms` : result.message,
      });
      if (result.ok) {
        const discovered = await discoverProviderModels(tempConfig, key);
        if (discovered.length > 0) {
          setModels(discovered);
          if (!modelId.trim()) setModelId(discovered[0].id);
        }
      }
    } finally {
      setTestingProvider(false);
    }
  };

  const handleSaveProvider = async () => {
    setSavingProvider(true);
    try {
      const saved = await saveProvider({
        providerType,
        defaultModel: modelId.trim() || PROVIDER_PRESETS[providerType].defaultModel,
        baseUrl: baseUrl.trim() || null,
        extraHeaders: parseExtraHeaders(),
        apiKey: apiKeyInput.trim() ? apiKeyInput.trim() : undefined,
        setActive: true,
      });
      const storedKey = await loadProviderApiKey(saved);
      setStoredKeyMask(maskSecretForDisplay(storedKey));
      setApiKeyInput('');
      setProviderStatus({ ok: true, message: `Saved · ${saved.defaultModel}` });
    } catch (err) {
      setProviderStatus({
        ok: false,
        message: err instanceof Error ? err.message : 'Save failed',
      });
    } finally {
      setSavingProvider(false);
    }
  };

  const currentPreset = PROVIDER_PRESETS[providerType];

  return (
    <FadeSlideView style={styles.section}>
      {clipboardKey ? (
        <MonoPressable
          style={styles.clipboardBanner}
          onPress={() => void handleConnectClipboardKey()}
          disabled={savingClipboardKey}
        >
          <View style={styles.clipboardBannerLeft}>
            <KeyIcon color={MONO.black} size={16} />
            <View style={styles.clipboardBannerTextWrap}>
              <Text style={styles.clipboardBannerTitle}>Use {clipboardKey.label} Key</Text>
              <Text style={styles.clipboardBannerSub}>{clipboardKey.masked}</Text>
            </View>
          </View>
          {savingClipboardKey ? (
            <ActivityIndicator size="small" color={MONO.black} />
          ) : (
            <CheckIcon color={MONO.black} size={15} />
          )}
        </MonoPressable>
      ) : null}

      <View style={styles.quickStack}>
        <MonoPressable
          style={styles.primaryBtn}
          disabled={launchingOAuth}
          onPress={async () => {
            setLaunchingOAuth(true);
            try {
              await startOpenRouterOAuth();
            } catch (err) {
              setProviderStatus({
                ok: false,
                message: err instanceof Error ? err.message : 'Unable to open browser',
              });
            } finally {
              setLaunchingOAuth(false);
            }
          }}
        >
          {launchingOAuth ? (
            <ActivityIndicator size="small" color={MONO.black} />
          ) : (
            <>
              <SparkIcon color={MONO.black} size={15} />
              <Text style={styles.primaryBtnText}>Quick Connect</Text>
            </>
          )}
        </MonoPressable>

        <MonoPressable
          style={styles.ghostPillBtn}
          onPress={() => void openFreeGeminiKeyPage()}
        >
          <KeyIcon color={MONO.textSecondary} size={14} />
          <Text style={styles.ghostPillText}>Free Gemini Key</Text>
        </MonoPressable>
      </View>

      <MonoSectionCard eyebrow="Provider">
        <View style={styles.cardBlock}>
          <View style={styles.segmentedTrack}>
            {PROVIDER_ORDER.map((type) => {
              const selected = type === providerType;
              return (
                <Pressable
                  key={type}
                  style={[styles.segmentedItem, selected && styles.segmentedItemActive]}
                  onPress={() => void loadProviderDraft(type)}
                >
                  <Text style={[styles.segmentedText, selected && styles.segmentedTextActive]}>
                    {PROVIDER_SHORT_LABEL[type]}
                  </Text>
                </Pressable>
              );
            })}
          </View>
        </View>

        <MonoDivider inset={16} />

        <View style={styles.inlineInputRow}>
          <KeyIcon color={MONO.textMuted} size={15} />
          <TextInput
            style={[styles.inlineInput, storedKeyMask && !apiKeyInput && styles.monoText]}
            value={apiKeyInput}
            onChangeText={setApiKeyInput}
            placeholder={storedKeyMask || 'API Key'}
            placeholderTextColor={storedKeyMask ? MONO.textSecondary : MONO.textMuted}
            secureTextEntry
            autoCapitalize="none"
            autoCorrect={false}
          />
          {storedKeyMask && !apiKeyInput ? <CheckIcon color={MONO.white} size={14} /> : null}
        </View>

        <MonoDivider inset={16} />

        <View style={styles.modelBlock}>
          <Text style={styles.inlineEyebrow}>Model</Text>
          <ScrollView
            horizontal
            showsHorizontalScrollIndicator={false}
            contentContainerStyle={styles.chipStrip}
          >
            {models.slice(0, 8).map((m) => {
              const active = modelId === m.id;
              return (
                <Pressable
                  key={m.id}
                  style={[styles.chip, active && styles.chipActive]}
                  onPress={() => setModelId(m.id)}
                >
                  <Text style={[styles.chipText, active && styles.chipTextActive]}>{m.label}</Text>
                </Pressable>
              );
            })}
          </ScrollView>
        </View>
      </MonoSectionCard>

      <MonoDisclosure
        label="Advanced"
        open={showAdvanced || providerType === 'openai_compatible'}
        onToggle={() => setShowAdvanced((v) => !v)}
      />

      {showAdvanced || providerType === 'openai_compatible' ? (
        <FadeSlideView offsetY={6}>
          <MonoSectionCard>
            <View style={styles.inlineInputRow}>
              <TextInput
                style={[styles.inlineInput, styles.monoText]}
                value={modelId}
                onChangeText={setModelId}
                placeholder={currentPreset.defaultModel}
                placeholderTextColor={MONO.textMuted}
                autoCapitalize="none"
                autoCorrect={false}
              />
            </View>
            <MonoDivider inset={16} />
            <View style={styles.inlineInputRow}>
              <TextInput
                style={[styles.inlineInput, styles.monoText]}
                value={baseUrl}
                onChangeText={setBaseUrl}
                placeholder={currentPreset.defaultBaseUrl}
                placeholderTextColor={MONO.textMuted}
                autoCapitalize="none"
                autoCorrect={false}
              />
            </View>
            <MonoDivider inset={16} />
            <View style={styles.inlineInputRow}>
              <TextInput
                style={[styles.inlineInput, styles.monoText]}
                value={extraHeadersText}
                onChangeText={setExtraHeadersText}
                placeholder="Headers JSON"
                placeholderTextColor={MONO.textMuted}
                autoCapitalize="none"
                autoCorrect={false}
              />
            </View>
          </MonoSectionCard>
        </FadeSlideView>
      ) : null}

      {providerStatus ? (
        <FadeSlideView offsetY={4}>
          <View style={styles.statusRow}>
            <MonoStatusDot active={providerStatus.ok} />
            <Text style={styles.statusText} numberOfLines={2}>
              {providerStatus.message}
            </Text>
          </View>
        </FadeSlideView>
      ) : null}

      <View style={styles.actionRow}>
        <MonoPressable
          style={styles.secondaryBtn}
          onPress={() => void handleTestProvider()}
          disabled={testingProvider}
        >
          {testingProvider ? (
            <ActivityIndicator size="small" color={MONO.white} />
          ) : (
            <Text style={styles.secondaryBtnText}>Test</Text>
          )}
        </MonoPressable>

        <MonoPressable
          style={styles.primaryBtn}
          onPress={() => void handleSaveProvider()}
          disabled={savingProvider}
        >
          {savingProvider ? (
            <ActivityIndicator size="small" color={MONO.black} />
          ) : (
            <Text style={styles.primaryBtnText}>Save</Text>
          )}
        </MonoPressable>
      </View>
    </FadeSlideView>
  );
}
