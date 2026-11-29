import React from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { MonoPressable, MonoSectionCard } from '../../../components/MonoUi';
import { MONO, RADIUS, TYPE } from '../../../theme/mono';

interface RestrictedSettingsGuideCardProps {
  onOpenAppInfo: () => void;
}

/**
 * Android 13–15 blocks Accessibility & Notification Listener toggles for sideloaded APKs
 * until the user unlocks "Allow restricted settings" from App Info.
 */
export function RestrictedSettingsGuideCard({
  onOpenAppInfo,
}: RestrictedSettingsGuideCardProps) {
  return (
    <MonoSectionCard eyebrow="Android 13+ Sideload Unlock">
      <View style={styles.body}>
        <Text style={styles.lead}>
          If Phone Control or Quick Reply is greyed out in Android Settings, unlock restricted
          settings once:
        </Text>
        <View style={styles.steps}>
          <Text style={styles.step}>1. Tap Open App Info below.</Text>
          <Text style={styles.step}>
            2. Tap the ⋮ menu (top right) → Allow restricted settings.
          </Text>
          <Text style={styles.step}>
            3. Return here and switch on Phone Control & Notch.
          </Text>
        </View>
        <MonoPressable style={styles.actionBtn} onPress={onOpenAppInfo}>
          <Text style={styles.actionBtnText}>Open App Info</Text>
        </MonoPressable>
      </View>
    </MonoSectionCard>
  );
}

const styles = StyleSheet.create({
  body: {
    paddingHorizontal: 16,
    paddingVertical: 14,
    gap: 10,
  },
  lead: {
    ...TYPE.caption,
    color: MONO.textSecondary,
    lineHeight: 18,
  },
  steps: {
    gap: 4,
  },
  step: {
    ...TYPE.caption,
    color: MONO.textPrimary,
    lineHeight: 18,
  },
  actionBtn: {
    marginTop: 4,
    height: 40,
    borderRadius: RADIUS.pill,
    backgroundColor: MONO.white,
    alignItems: 'center',
    justifyContent: 'center',
  },
  actionBtnText: {
    ...TYPE.label,
    color: MONO.black,
  },
});
