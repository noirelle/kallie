import React from 'react';
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import {
  FadeSlideView,
  MonoDivider,
  MonoHeader,
  MonoPressable,
  MonoSectionCard,
  MonoStatusDot,
  MonoSwitch,
} from '../../../components/MonoUi';
import { MONO, RADIUS, TYPE } from '../../../theme/mono';
import { usePermissions } from '../hooks/usePermissions';
import { RestrictedSettingsGuideCard } from './RestrictedSettingsGuideCard';

export type PermissionRedirectReason =
  | 'call_microphone'
  | 'incoming_call'
  | 'revoked'
  | 'settings';

const REASON_BANNER_COPY: Partial<Record<PermissionRedirectReason, string>> = {
  call_microphone: 'Microphone access is required before starting a live voice call.',
  incoming_call:
    'Enable notifications, exact alarms, and full-screen calls so scheduled calls ring reliably.',
  revoked:
    'One or more permissions were turned off in Android Settings. Re-enable them below.',
};

interface PermissionManagerScreenProps {
  reason?: PermissionRedirectReason;
  onClose: () => void;
}

export function PermissionManagerScreen({ reason, onClose }: PermissionManagerScreenProps) {
  const {
    statuses,
    busyKey,
    requiredDescriptors,
    optionalDescriptors,
    allRequiredGranted,
    needsRestrictedSettingsGuide,
    togglePermission,
    openSettings,
    openAppDetailsSettings,
  } = usePermissions({ syncOnResume: true });

  const allItems = [...requiredDescriptors, ...optionalDescriptors];
  const bannerText = reason ? REASON_BANNER_COPY[reason] : undefined;

  return (
    <SafeAreaView style={styles.container} edges={['top', 'bottom']}>
      <MonoHeader title="Access" onBack={onClose} />

      <ScrollView
        contentContainerStyle={styles.scrollContent}
        showsVerticalScrollIndicator={false}
      >
        <FadeSlideView style={styles.stack}>
          {bannerText ? (
            <View style={styles.reasonBanner}>
              <Text style={styles.reasonBannerText}>{bannerText}</Text>
            </View>
          ) : null}

          <MonoSectionCard eyebrow="Permissions">
            {allItems.map((descriptor, idx) => {
              const status = statuses[descriptor.id];
              const granted = status === 'granted';
              const degraded = status === 'degraded';
              const busy = busyKey === descriptor.id;
              return (
                <React.Fragment key={descriptor.id}>
                  {idx > 0 ? <MonoDivider inset={16} /> : null}
                  <View style={styles.row}>
                    <View style={styles.rowLeft}>
                      {degraded ? (
                        <View style={styles.degradedDot} />
                      ) : (
                        <MonoStatusDot active={granted} />
                      )}
                      <View style={styles.rowTextWrap}>
                        <Text style={styles.rowTitle}>{descriptor.title}</Text>
                        <Text
                          style={[styles.rowDesc, degraded && styles.degradedText]}
                          numberOfLines={2}
                        >
                          {degraded
                            ? 'Paused by Android — tap toggle to re-enable service'
                            : descriptor.description}
                        </Text>
                      </View>
                    </View>
                    <MonoSwitch
                      value={granted}
                      disabled={busy}
                      onValueChange={() => void togglePermission(descriptor.id)}
                    />
                  </View>
                </React.Fragment>
              );
            })}
          </MonoSectionCard>

          {needsRestrictedSettingsGuide ? (
            <RestrictedSettingsGuideCard
              onOpenAppInfo={() => void openAppDetailsSettings()}
            />
          ) : null}
        </FadeSlideView>
      </ScrollView>

      <View style={styles.footer}>
        <MonoPressable style={styles.primaryBtn} onPress={onClose}>
          <Text style={styles.primaryBtnText}>
            {allRequiredGranted ? 'Done' : 'Back'}
          </Text>
        </MonoPressable>

        <Pressable
          style={styles.secondaryLink}
          onPress={() => void openSettings()}
          hitSlop={10}
        >
          <Text style={styles.secondaryLinkText}>System Settings</Text>
        </Pressable>
      </View>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: MONO.bg,
  },
  scrollContent: {
    paddingHorizontal: 20,
    paddingTop: 16,
    paddingBottom: 24,
  },
  stack: {
    gap: 16,
  },
  reasonBanner: {
    paddingHorizontal: 14,
    paddingVertical: 12,
    borderRadius: RADIUS.md,
    backgroundColor: MONO.surface,
    borderWidth: 1,
    borderColor: MONO.border,
  },
  reasonBannerText: {
    ...TYPE.caption,
    color: MONO.textPrimary,
    lineHeight: 18,
  },
  degradedDot: {
    width: 8,
    height: 8,
    borderRadius: 4,
    backgroundColor: '#F59E0B',
  },
  degradedText: {
    color: '#F59E0B',
  },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 16,
    paddingVertical: 12,
    gap: 12,
  },
  rowLeft: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
  },
  rowTextWrap: {
    flex: 1,
    gap: 2,
  },
  rowTitle: {
    ...TYPE.bodyMedium,
    color: MONO.textPrimary,
  },
  rowDesc: {
    ...TYPE.caption,
    color: MONO.textMuted,
  },
  footer: {
    paddingHorizontal: 20,
    paddingBottom: 20,
    gap: 12,
  },
  primaryBtn: {
    backgroundColor: MONO.white,
    borderRadius: RADIUS.pill,
    height: 48,
    alignItems: 'center',
    justifyContent: 'center',
  },
  primaryBtnText: {
    ...TYPE.button,
    color: MONO.black,
  },
  secondaryLink: {
    alignItems: 'center',
    paddingVertical: 6,
  },
  secondaryLinkText: {
    ...TYPE.label,
    color: MONO.textMuted,
  },
});
