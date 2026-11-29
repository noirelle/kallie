import { useLocalSearchParams, useRouter } from 'expo-router';
import React, { useEffect, useMemo, useState } from 'react';
import { ScrollView, StyleSheet, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import {
  BrainIcon,
  MonitorIcon,
  PhoneHistoryIcon,
  ShieldIcon,
  SparkIcon,
} from '../src/components/MonoIcons';
import {
  FadeSlideView,
  MonoHeader,
  MonoSegmentedDock,
  SegmentedDockItem,
} from '../src/components/MonoUi';
import { DesktopPanel } from '../src/features/bridge/components/DesktopPanel';
import { CallHistoryPanel } from '../src/features/calling/components/CallHistoryPanel';
import { MicIcon } from '../src/features/calling/components/CallIcons';
import {
  getUnseenMissedCallCount,
  subscribeCallHistory,
} from '../src/features/calling/lib/historyRepo';
import { usePermissions } from '../src/features/permissions/hooks/usePermissions';
import { AccessTab } from '../src/features/settings/components/AccessTab';
import { MemoryTab } from '../src/features/settings/components/MemoryTab';
import { ProviderTab } from '../src/features/settings/components/ProviderTab';
import { VoiceTab } from '../src/features/settings/components/VoiceTab';
import { MONO } from '../src/theme/mono';

type SettingsTab = 'provider' | 'desktop' | 'voice' | 'history' | 'access' | 'memory';

const TAB_TITLES: Record<SettingsTab, string> = {
  provider: 'AI',
  desktop: 'PC',
  voice: 'Voice',
  history: 'Calls',
  access: 'Access',
  memory: 'Memory',
};

function resolveTab(raw?: string): SettingsTab {
  return raw === 'desktop' ||
    raw === 'voice' ||
    raw === 'history' ||
    raw === 'access' ||
    raw === 'memory'
    ? raw
    : 'provider';
}

export default function SettingsScreen() {
  const router = useRouter();
  const params = useLocalSearchParams<{ tab?: string | string[] }>();
  const requestedTab = Array.isArray(params.tab) ? params.tab[0] : params.tab;

  const [activeTab, setActiveTab] = useState<SettingsTab>(() => resolveTab(requestedTab));
  const [unseenMissedCount, setUnseenMissedCount] = useState(() => getUnseenMissedCallCount());
  const permissions = usePermissions({ syncOnResume: true });

  useEffect(() => {
    if (requestedTab) {
      setActiveTab(resolveTab(requestedTab));
    }
  }, [requestedTab]);

  useEffect(() => {
    return subscribeCallHistory(() => {
      setUnseenMissedCount(getUnseenMissedCallCount());
    });
  }, []);

  const dockItems = useMemo<Array<SegmentedDockItem<SettingsTab>>>(
    () => [
      {
        id: 'provider',
        label: 'AI',
        renderIcon: (active) => (
          <SparkIcon color={active ? MONO.black : MONO.textSecondary} size={17} />
        ),
      },
      {
        id: 'desktop',
        label: 'PC',
        renderIcon: (active) => (
          <MonitorIcon color={active ? MONO.black : MONO.textSecondary} size={17} />
        ),
      },
      {
        id: 'voice',
        label: 'Voice',
        renderIcon: (active) => (
          <MicIcon color={active ? MONO.black : MONO.textSecondary} size={17} />
        ),
      },
      {
        id: 'history',
        label: 'Calls',
        renderIcon: (active) => (
          <View>
            <PhoneHistoryIcon color={active ? MONO.black : MONO.textSecondary} size={17} />
            {unseenMissedCount > 0 && !active ? <View style={styles.dockMissedDot} /> : null}
          </View>
        ),
      },
      {
        id: 'access',
        label: 'Access',
        renderIcon: (active) => (
          <ShieldIcon color={active ? MONO.black : MONO.textSecondary} size={17} />
        ),
      },
      {
        id: 'memory',
        label: 'Memory',
        renderIcon: (active) => (
          <BrainIcon color={active ? MONO.black : MONO.textSecondary} size={17} />
        ),
      },
    ],
    [unseenMissedCount],
  );

  return (
    <SafeAreaView style={styles.container} edges={['top', 'bottom']}>
      <MonoHeader
        title={TAB_TITLES[activeTab]}
        onBack={() => (router.canGoBack() ? router.back() : router.replace('/'))}
      />

      <MonoSegmentedDock items={dockItems} activeId={activeTab} onSelect={setActiveTab} />

      <ScrollView
        style={styles.scroll}
        contentContainerStyle={styles.scrollContent}
        keyboardShouldPersistTaps="handled"
        showsVerticalScrollIndicator={false}
      >
        {activeTab === 'provider' ? <ProviderTab key="provider" /> : null}

        {activeTab === 'desktop' ? (
          <FadeSlideView key="desktop">
            <DesktopPanel />
          </FadeSlideView>
        ) : null}

        {activeTab === 'voice' ? <VoiceTab key="voice" permissions={permissions} /> : null}

        {activeTab === 'history' ? (
          <FadeSlideView key="history">
            <CallHistoryPanel />
          </FadeSlideView>
        ) : null}

        {activeTab === 'access' ? <AccessTab key="access" permissions={permissions} /> : null}

        {activeTab === 'memory' ? <MemoryTab key="memory" /> : null}
      </ScrollView>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: MONO.bg },
  dockMissedDot: {
    position: 'absolute',
    top: -1,
    right: -2,
    width: 6,
    height: 6,
    borderRadius: 3,
    backgroundColor: '#EF4444',
  },
  scroll: { flex: 1 },
  scrollContent: {
    paddingHorizontal: 20,
    paddingTop: 14,
    paddingBottom: 44,
  },
});
