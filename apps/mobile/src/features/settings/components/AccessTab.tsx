import React, { useEffect, useMemo, useState } from 'react';
import { Text, View } from 'react-native';
import {
  FadeSlideView,
  MonoDisclosure,
  MonoDivider,
  MonoPressable,
  MonoSectionCard,
  MonoStatusDot,
  MonoSwitch,
} from '../../../components/MonoUi';
import { RestrictedSettingsGuideCard } from '../../permissions/components/RestrictedSettingsGuideCard';
import type { usePermissions } from '../../permissions/hooks/usePermissions';
import {
  getPhoneControlFlags,
  subscribePhoneControlFlags,
  updatePhoneControlFlags,
} from '../../phoneControl/lib/flagsStore';
import {
  getPhoneControlSettings,
  subscribePhoneControlSettings,
  updatePhoneControlSettings,
} from '../../phoneControl/lib/safetyStore';
import { settingsStyles as styles } from './sharedStyles';

interface AccessTabProps {
  permissions: ReturnType<typeof usePermissions>;
}

export function AccessTab({ permissions }: AccessTabProps) {
  const [phoneControlSettings, setPhoneControlSettings] = useState(() =>
    getPhoneControlSettings(),
  );
  const [phoneControlFlags, setPhoneControlFlags] = useState(() => getPhoneControlFlags());
  const [showAutomationFlags, setShowAutomationFlags] = useState(false);

  useEffect(() => {
    const unsubSettings = subscribePhoneControlSettings(setPhoneControlSettings);
    const unsubFlags = subscribePhoneControlFlags(setPhoneControlFlags);
    return () => {
      unsubSettings();
      unsubFlags();
    };
  }, []);

  const allPermissionItems = useMemo(
    () => [...permissions.requiredDescriptors, ...permissions.optionalDescriptors],
    [permissions.optionalDescriptors, permissions.requiredDescriptors],
  );

  return (
    <FadeSlideView style={styles.section}>
      <MonoSectionCard eyebrow="Permissions & Reliability">
        {allPermissionItems.map((item, idx) => {
          const status = permissions.statuses[item.id];
          const granted = status === 'granted';
          const degraded = status === 'degraded';
          const busy = permissions.busyKey === item.id;
          return (
            <React.Fragment key={item.id}>
              {idx > 0 ? <MonoDivider inset={16} /> : null}
              <View style={styles.permissionRow}>
                <View style={styles.permissionLeft}>
                  {degraded ? (
                    <View style={styles.degradedDot} />
                  ) : (
                    <MonoStatusDot active={granted} />
                  )}
                  <View style={styles.permissionTextWrap}>
                    <Text style={styles.rowTitle}>{item.title}</Text>
                    <Text
                      style={[styles.permissionDesc, degraded && styles.degradedText]}
                      numberOfLines={2}
                    >
                      {degraded
                        ? 'Paused by Android — tap toggle to re-enable service'
                        : item.description}
                    </Text>
                  </View>
                </View>
                <MonoSwitch
                  value={granted}
                  disabled={busy}
                  onValueChange={() => void permissions.togglePermission(item.id)}
                />
              </View>
            </React.Fragment>
          );
        })}
      </MonoSectionCard>

      {permissions.needsRestrictedSettingsGuide ? (
        <RestrictedSettingsGuideCard
          onOpenAppInfo={() => void permissions.openAppDetailsSettings()}
        />
      ) : null}

      <MonoSectionCard eyebrow="Phone Control & Safety">
        <View style={styles.permissionRow}>
          <View style={styles.permissionLeft}>
            <View style={styles.permissionTextWrap}>
              <Text style={styles.rowTitle}>Floating Orb &amp; Notch</Text>
              <Text style={styles.permissionDesc} numberOfLines={2}>
                Show live orb and status pill over other apps during voice calls and actions.
              </Text>
            </View>
          </View>
          <MonoSwitch
            value={phoneControlSettings.dynamicNotchEnabled}
            onValueChange={(v) =>
              setPhoneControlSettings(updatePhoneControlSettings({ dynamicNotchEnabled: v }))
            }
          />
        </View>

        <MonoDivider inset={16} />

        <View style={styles.permissionRow}>
          <View style={styles.permissionLeft}>
            <View style={styles.permissionTextWrap}>
              <Text style={styles.rowTitle}>Confirm before sending</Text>
              <Text style={styles.permissionDesc} numberOfLines={2}>
                Ask by voice during calls before sending messages or posting. Payments, deletes, and permissions always ask by voice.
              </Text>
            </View>
          </View>
          <MonoSwitch
            value={phoneControlSettings.confirmBeforeSending}
            onValueChange={(v) =>
              setPhoneControlSettings(updatePhoneControlSettings({ confirmBeforeSending: v }))
            }
          />
        </View>
      </MonoSectionCard>

      <MonoDisclosure
        label="Automation Flags"
        open={showAutomationFlags}
        onToggle={() => setShowAutomationFlags((v) => !v)}
      />

      {showAutomationFlags ? (
        <FadeSlideView offsetY={6}>
          <MonoSectionCard>
            <View style={styles.permissionRow}>
              <View style={styles.permissionLeft}>
                <View style={styles.permissionTextWrap}>
                  <Text style={styles.rowTitle}>Compact UI snapshots</Text>
                  <Text style={styles.permissionDesc} numberOfLines={2}>
                    Use token-efficient compact screen trees for faster multi-step actions.
                  </Text>
                </View>
              </View>
              <MonoSwitch
                value={phoneControlFlags.useCompactSnapshot}
                onValueChange={(v) =>
                  setPhoneControlFlags(updatePhoneControlFlags({ useCompactSnapshot: v }))
                }
              />
            </View>

            <MonoDivider inset={16} />

            <View style={styles.permissionRow}>
              <View style={styles.permissionLeft}>
                <View style={styles.permissionTextWrap}>
                  <Text style={styles.rowTitle}>Multi-step UI macros</Text>
                  <Text style={styles.permissionDesc} numberOfLines={2}>
                    Enable compound run_ui_plan sequences across multiple UI steps.
                  </Text>
                </View>
              </View>
              <MonoSwitch
                value={phoneControlFlags.enableUiPlanMacro}
                onValueChange={(v) =>
                  setPhoneControlFlags(updatePhoneControlFlags({ enableUiPlanMacro: v }))
                }
              />
            </View>

            <MonoDivider inset={16} />

            <View style={styles.permissionRow}>
              <View style={styles.permissionLeft}>
                <View style={styles.permissionTextWrap}>
                  <Text style={styles.rowTitle}>Background chat service</Text>
                  <Text style={styles.permissionDesc} numberOfLines={2}>
                    Keep Text Chat cross-app automation alive via a short foreground service.
                  </Text>
                </View>
              </View>
              <MonoSwitch
                value={phoneControlFlags.enableShortServiceChatAutomation}
                onValueChange={(v) =>
                  setPhoneControlFlags(
                    updatePhoneControlFlags({
                      enableShortServiceChatAutomation: v,
                    }),
                  )
                }
              />
            </View>
          </MonoSectionCard>
        </FadeSlideView>
      ) : null}

      <MonoPressable style={styles.secondaryBtn} onPress={() => void permissions.openSettings()}>
        <Text style={styles.secondaryBtnText}>System Settings</Text>
      </MonoPressable>
    </FadeSlideView>
  );
}
