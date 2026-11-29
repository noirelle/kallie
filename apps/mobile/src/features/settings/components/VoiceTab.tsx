import React, { useCallback, useEffect, useState } from 'react';
import { AppState, Pressable, Text, View } from 'react-native';
import {
  FadeSlideView,
  MonoDivider,
  MonoPressable,
  MonoSectionCard,
  MonoStatusDot,
  MonoSwitch,
} from '../../../components/MonoUi';
import { MONO } from '../../../theme/mono';
import { MicIcon, SpeakerIcon } from '../../calling/components/CallIcons';
import {
  AVAILABLE_VOICES,
  getVoiceSettings,
  updateVoiceSettings,
} from '../../calling/lib/voiceSettingsStore';
import { wakeWordBridge, WakeWordStatus } from '../../calling/lib/wakeWordBridge';
import type { usePermissions } from '../../permissions/hooks/usePermissions';
import { settingsStyles as styles } from './sharedStyles';

interface VoiceTabProps {
  permissions: ReturnType<typeof usePermissions>;
}

export function VoiceTab({ permissions }: VoiceTabProps) {
  const [voiceSettings, setVoiceSettings] = useState(() => getVoiceSettings());
  const [wakeWordStatus, setWakeWordStatus] = useState<WakeWordStatus | null>(null);
  const [togglingWakeWord, setTogglingWakeWord] = useState(false);

  const refreshWakeWordStatus = useCallback(async () => {
    if (!wakeWordBridge.isAvailable()) {
      setWakeWordStatus(null);
      return;
    }
    const status = await wakeWordBridge.getStatus();
    setWakeWordStatus(status);
  }, []);

  useEffect(() => {
    void refreshWakeWordStatus();
    const unsubWakeState = wakeWordBridge.onWakeState(() => {
      void refreshWakeWordStatus();
    });
    const appSub = AppState.addEventListener('change', (state) => {
      if (state === 'active') {
        void refreshWakeWordStatus();
      }
    });
    return () => {
      unsubWakeState();
      appSub.remove();
    };
  }, [refreshWakeWordStatus]);

  const handleToggleWakeWord = useCallback(
    async (enabled: boolean) => {
      if (togglingWakeWord) return;
      setTogglingWakeWord(true);
      try {
        if (enabled) {
          const micStatus =
            permissions.statuses.microphone === 'granted'
              ? 'granted'
              : await permissions.togglePermission('microphone');
          if (micStatus !== 'granted') {
            return;
          }
          const screenOff = voiceSettings.wakeWordScreenOffEnabled !== false;
          const next = updateVoiceSettings({ wakeWordEnabled: true });
          setVoiceSettings(next);
          if (wakeWordBridge.isAvailable()) {
            await wakeWordBridge.startListening(screenOff);
          }
        } else {
          const next = updateVoiceSettings({ wakeWordEnabled: false });
          setVoiceSettings(next);
          if (wakeWordBridge.isAvailable()) {
            await wakeWordBridge.stopListening();
          }
        }
      } finally {
        setTogglingWakeWord(false);
        void refreshWakeWordStatus();
      }
    },
    [
      permissions,
      refreshWakeWordStatus,
      togglingWakeWord,
      voiceSettings.wakeWordScreenOffEnabled,
    ],
  );

  const handleToggleWakeScreenOff = useCallback(
    (enabled: boolean) => {
      const next = updateVoiceSettings({ wakeWordScreenOffEnabled: enabled });
      setVoiceSettings(next);
      wakeWordBridge.setScreenOffEnabled(enabled);
      void refreshWakeWordStatus();
    },
    [refreshWakeWordStatus],
  );

  return (
    <FadeSlideView style={styles.section}>
      <MonoSectionCard eyebrow="Audio">
        <View style={styles.groupedRow}>
          <View style={styles.rowLeft}>
            <MicIcon color={MONO.white} size={18} />
            <Text style={styles.rowTitle}>Direct Voice</Text>
          </View>
          <MonoSwitch
            value={voiceSettings.liveVoiceEnabled}
            onValueChange={(v) => setVoiceSettings(updateVoiceSettings({ liveVoiceEnabled: v }))}
          />
        </View>

        <MonoDivider inset={16} />

        <View style={styles.groupedRow}>
          <View style={styles.rowLeft}>
            <SpeakerIcon
              color={MONO.white}
              size={18}
              active={voiceSettings.preferredAudioOutput !== 'earpiece'}
            />
            <Text style={styles.rowTitle}>Speaker</Text>
          </View>
          <MonoSwitch
            value={voiceSettings.preferredAudioOutput !== 'earpiece'}
            onValueChange={(v) =>
              setVoiceSettings(
                updateVoiceSettings({
                  preferredAudioOutput: v ? 'speaker' : 'earpiece',
                }),
              )
            }
          />
        </View>
      </MonoSectionCard>

      <MonoSectionCard eyebrow="Hands-Free Wake Word">
        <View style={styles.permissionRow}>
          <View style={styles.permissionLeft}>
            <MonoStatusDot
              active={Boolean(
                voiceSettings.wakeWordEnabled !== false &&
                  (wakeWordStatus?.running || !wakeWordBridge.isAvailable()),
              )}
            />
            <View style={styles.permissionTextWrap}>
              <Text style={styles.rowTitle}>&quot;Hello Kallie&quot; &amp; &quot;Hey Kallie&quot;</Text>
              <Text style={styles.permissionDesc} numberOfLines={2}>
                {!wakeWordBridge.isAvailable()
                  ? 'Available in the Android native APK build (100% offline).'
                  : wakeWordStatus?.running
                    ? wakeWordStatus.pausedForCall
                      ? 'Paused during active call · resumes automatically'
                      : 'Listening on-device — pops up Floating Orb when you speak.'
                    : permissions.statuses.microphone !== 'granted'
                      ? 'Grant Microphone access to listen offline for "Hello Kallie".'
                      : 'Off — toggle on to summon Kallie hands-free.'}
              </Text>
            </View>
          </View>
          <MonoSwitch
            value={voiceSettings.wakeWordEnabled !== false}
            disabled={togglingWakeWord}
            onValueChange={(v) => void handleToggleWakeWord(v)}
          />
        </View>

        <MonoDivider inset={16} />

        <View style={styles.permissionRow}>
          <View style={styles.permissionLeft}>
            <View style={styles.permissionTextWrap}>
              <Text style={styles.rowTitle}>Wake while screen is off</Text>
              <Text style={styles.permissionDesc} numberOfLines={2}>
                Keeps offline listener active when locked and wakes the screen. Uses ~2–5% battery/hr.
              </Text>
            </View>
          </View>
          <MonoSwitch
            value={voiceSettings.wakeWordScreenOffEnabled !== false}
            disabled={voiceSettings.wakeWordEnabled === false}
            onValueChange={handleToggleWakeScreenOff}
          />
        </View>

        {voiceSettings.wakeWordEnabled !== false &&
        voiceSettings.wakeWordScreenOffEnabled !== false &&
        permissions.statuses.batteryOptimization !== 'granted' ? (
          <>
            <MonoDivider inset={16} />
            <View style={styles.permissionRow}>
              <View style={styles.permissionLeft}>
                <View style={styles.permissionTextWrap}>
                  <Text style={styles.rowTitle}>Allow unrestricted battery</Text>
                  <Text style={styles.permissionDesc} numberOfLines={2}>
                    Recommended so Android does not pause &quot;Hello Kallie&quot; while locked.
                  </Text>
                </View>
              </View>
              <MonoPressable
                style={styles.compactActionBtn}
                onPress={() => void permissions.togglePermission('batteryOptimization')}
              >
                <Text style={styles.compactActionBtnText}>Allow</Text>
              </MonoPressable>
            </View>
          </>
        ) : null}
      </MonoSectionCard>

      <MonoSectionCard eyebrow="Listening & Recognition">
        <View style={styles.modelBlock}>
          <Text style={styles.inlineEyebrow}>Response Speed</Text>
          <View style={styles.segmentedTrack}>
            {(
              [
                { id: 'snappy', label: 'Snappy' },
                { id: 'balanced', label: 'Balanced' },
                { id: 'patient', label: 'Patient' },
              ] as const
            ).map((opt) => {
              const active = (voiceSettings.listeningSpeed ?? 'balanced') === opt.id;
              return (
                <Pressable
                  key={opt.id}
                  style={[styles.segmentedItem, active && styles.segmentedItemActive]}
                  onPress={() => setVoiceSettings(updateVoiceSettings({ listeningSpeed: opt.id }))}
                >
                  <Text style={[styles.segmentedText, active && styles.segmentedTextActive]}>
                    {opt.label}
                  </Text>
                </Pressable>
              );
            })}
          </View>
        </View>

        <MonoDivider inset={16} />

        <View style={styles.modelBlock}>
          <Text style={styles.inlineEyebrow}>Speech Language</Text>
          <View style={styles.segmentedTrack}>
            {(
              [
                { id: 'auto', label: 'Auto' },
                { id: 'en-PH', label: 'EN-PH' },
                { id: 'fil-PH', label: 'Filipino' },
                { id: 'en-US', label: 'EN-US' },
              ] as const
            ).map((opt) => {
              const active = (voiceSettings.languageMode ?? 'auto') === opt.id;
              return (
                <Pressable
                  key={opt.id}
                  style={[styles.segmentedItem, active && styles.segmentedItemActive]}
                  onPress={() => setVoiceSettings(updateVoiceSettings({ languageMode: opt.id }))}
                >
                  <Text style={[styles.segmentedText, active && styles.segmentedTextActive]}>
                    {opt.label}
                  </Text>
                </Pressable>
              );
            })}
          </View>
        </View>
      </MonoSectionCard>

      <View style={styles.voiceBlock}>
        <Text style={styles.sectionEyebrow}>Voice</Text>
        <View style={styles.voiceGrid}>
          {AVAILABLE_VOICES.map((voice) => {
            const selected = voiceSettings.voiceName === voice;
            return (
              <MonoPressable
                key={voice}
                scaleTo={0.96}
                style={[styles.voiceTile, selected && styles.voiceTileActive]}
                onPress={() => setVoiceSettings(updateVoiceSettings({ voiceName: voice }))}
              >
                <Text style={[styles.voiceTileText, selected && styles.voiceTileTextActive]}>
                  {voice}
                </Text>
              </MonoPressable>
            );
          })}
        </View>
      </View>
    </FadeSlideView>
  );
}
