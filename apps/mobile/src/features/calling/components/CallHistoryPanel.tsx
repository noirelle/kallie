import { useRouter } from 'expo-router';
import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { ActivityIndicator, Pressable, StyleSheet, Text, View } from 'react-native';
import { PhoneCallIcon, TrashIcon } from '../../../components/MonoIcons';
import {
  MonoDivider,
  MonoPressable,
  MonoSectionCard,
} from '../../../components/MonoUi';
import { MONO, RADIUS, TYPE } from '../../../theme/mono';
import { CallOutcomeStatus, CallSession } from '../../../types/database';
import {
  deleteCallHistoryEntry,
  getCallHistory,
  markMissedCallsSeen,
  reconcileNativeCallEvents,
  subscribeCallHistory,
} from '../lib/historyRepo';
import { useActiveCallActions } from '../context/ActiveCallContext';

type HistoryFilter = 'all' | 'missed' | 'answered';

const STATUS_META: Record<
  CallOutcomeStatus,
  { label: string; dotColor: string; textColor: string }
> = {
  missed: { label: 'Missed', dotColor: '#EF4444', textColor: '#FCA5A5' },
  answered: { label: 'Answered', dotColor: '#10B981', textColor: MONO.textSecondary },
  declined: { label: 'Declined', dotColor: '#71717A', textColor: MONO.textMuted },
  failed: { label: 'Failed', dotColor: '#F59E0B', textColor: '#FCD34D' },
  cancelled: { label: 'Cancelled', dotColor: '#71717A', textColor: MONO.textMuted },
};

function formatCallTime(iso: string | null | undefined): string {
  if (!iso) return '';
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return '';
  const date = new Date(ts);
  const now = new Date();
  const sameDay =
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate();

  const timeStr = date.toLocaleTimeString([], {
    hour: 'numeric',
    minute: '2-digit',
  });
  if (sameDay) return `Today, ${timeStr}`;

  const yesterday = new Date(now.getTime() - 24 * 60 * 60 * 1000);
  const isYesterday =
    date.getFullYear() === yesterday.getFullYear() &&
    date.getMonth() === yesterday.getMonth() &&
    date.getDate() === yesterday.getDate();
  if (isYesterday) return `Yesterday, ${timeStr}`;

  const dateStr = date.toLocaleDateString([], { month: 'short', day: 'numeric' });
  return `${dateStr}, ${timeStr}`;
}

function formatDuration(durationMs?: number | null): string | null {
  if (typeof durationMs !== 'number' || !Number.isFinite(durationMs) || durationMs < 0) {
    return null;
  }
  const totalSec = Math.round(durationMs / 1000);
  if (totalSec < 60) return `${totalSec}s`;
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return secs > 0 ? `${mins}m ${secs}s` : `${mins}m`;
}

function formatFailureReason(reason?: string | null): string | null {
  if (!reason) return null;
  const map: Record<string, string> = {
    network_disconnected: 'No internet',
    microphone_denied: 'Mic permission needed',
    post_notifications_denied: 'Notifications disabled',
    notifications_disabled: 'Notifications off',
    incoming_channel_blocked: 'Call alerts muted',
    delivery_expired: 'Delayed in battery saver',
    busy_in_active_call: 'Busy on another call',
    fgs_start_failed: 'Background audio blocked',
    missing_provider_key: 'Provider not configured',
    provider_ws_error: 'Voice connection error',
    audio_init_error: 'Audio setup error',
    disconnected_after_connect: 'Connection dropped',
    schedule_cancelled: 'Schedule cancelled',
    schedule_deleted: 'Schedule removed',
    device_rebooted: 'Device rebooted',
  };
  return map[reason] || reason.replace(/_/g, ' ');
}

export function CallHistoryPanel() {
  const router = useRouter();
  const { startImmediateCall } = useActiveCallActions();
  const [filter, setFilter] = useState<HistoryFilter>('all');
  const [sessions, setSessions] = useState<CallSession[]>(() => getCallHistory(100));
  const [callingBackId, setCallingBackId] = useState<string | null>(null);

  useEffect(() => {
    void reconcileNativeCallEvents().then(() => {
      markMissedCallsSeen();
      setSessions(getCallHistory(100));
    });
    markMissedCallsSeen();
    return subscribeCallHistory(() => {
      setSessions(getCallHistory(100));
    });
  }, []);

  const filtered = useMemo(() => {
    if (filter === 'all') return sessions;
    return sessions.filter((s) => {
      const normalized = s.status === 'completed' ? 'answered' : s.status;
      return normalized === filter;
    });
  }, [filter, sessions]);

  const handleCallBack = useCallback(
    async (item: CallSession) => {
      if (callingBackId) return;
      setCallingBackId(item.id);
      try {
        const isMissed = item.status === 'missed';
        router.replace('/');
        // Omit sessionId so ActiveCallContext mints a fresh outgoing UUID and preserves history
        await startImmediateCall({
          scheduleId: item.scheduleId,
          title: item.title || 'Voice with Kallie',
          aiPrompt: item.aiPrompt || undefined,
          direction: 'outgoing',
          isScheduledCallback: !isMissed && item.direction === 'incoming',
          isMissedCallback: isMissed,
        });
      } finally {
        setCallingBackId(null);
      }
    },
    [callingBackId, router, startImmediateCall],
  );

  return (
    <View style={styles.section}>
      <View style={styles.filterRow}>
        {(['all', 'missed', 'answered'] as HistoryFilter[]).map((key) => {
          const active = filter === key;
          const label = key === 'all' ? 'All' : key === 'missed' ? 'Missed' : 'Answered';
          return (
            <Pressable
              key={key}
              style={[styles.filterPill, active && styles.filterPillActive]}
              onPress={() => setFilter(key)}
            >
              <Text style={[styles.filterText, active && styles.filterTextActive]}>
                {label}
              </Text>
            </Pressable>
          );
        })}
      </View>

      {filtered.length === 0 ? (
        <Text style={styles.emptyText}>
          {filter === 'missed' ? 'No missed calls from Kallie' : 'No call history yet'}
        </Text>
      ) : (
        <MonoSectionCard eyebrow="Recent Calls">
          {filtered.map((item, idx) => {
            const outcome = (
              item.status === 'completed' ? 'answered' : item.status
            ) as CallOutcomeStatus;
            const meta = STATUS_META[outcome] || STATUS_META.answered;
            const timeLabel = formatCallTime(
              item.rangAt || item.startedAt || item.createdAt,
            );
            const duration = formatDuration(item.durationMs);
            const reason = formatFailureReason(item.failureReason);
            const subtitleParts = [
              meta.label,
              timeLabel,
              duration,
              reason,
              item.transcript?.length
                ? `${item.transcript.length} msg${item.transcript.length === 1 ? '' : 's'}`
                : null,
            ].filter(Boolean);

            return (
              <React.Fragment key={item.id}>
                {idx > 0 ? <MonoDivider inset={16} /> : null}
                <View style={styles.callRow}>
                  <View style={styles.callInfo}>
                    <View style={styles.titleRow}>
                      <View
                        style={[styles.statusDot, { backgroundColor: meta.dotColor }]}
                      />
                      <Text style={styles.callTitle} numberOfLines={1}>
                        {item.title || 'Voice with Kallie'}
                      </Text>
                    </View>
                    <Text
                      style={[
                        styles.callMeta,
                        outcome === 'missed' && { color: meta.textColor },
                      ]}
                      numberOfLines={2}
                    >
                      {subtitleParts.join(' · ')}
                    </Text>
                  </View>

                  <View style={styles.callActions}>
                    <MonoPressable
                      style={[
                        styles.callBackBtn,
                        outcome === 'missed' && styles.callBackBtnPrimary,
                      ]}
                      scaleTo={0.94}
                      disabled={callingBackId !== null}
                      onPress={() => void handleCallBack(item)}
                    >
                      {callingBackId === item.id ? (
                        <ActivityIndicator
                          size="small"
                          color={outcome === 'missed' ? MONO.black : MONO.white}
                        />
                      ) : (
                        <>
                          <PhoneCallIcon
                            color={outcome === 'missed' ? MONO.black : MONO.textPrimary}
                            size={13}
                          />
                          <Text
                            style={[
                              styles.callBackText,
                              outcome === 'missed' && styles.callBackTextPrimary,
                            ]}
                          >
                            {outcome === 'missed' ? 'Call Back' : 'Call'}
                          </Text>
                        </>
                      )}
                    </MonoPressable>
                    <Pressable
                      hitSlop={10}
                      onPress={() => deleteCallHistoryEntry(item.id)}
                      accessibilityLabel="Delete call record"
                    >
                      <TrashIcon color={MONO.textMuted} size={15} />
                    </Pressable>
                  </View>
                </View>
              </React.Fragment>
            );
          })}
        </MonoSectionCard>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  section: {
    gap: 16,
  },
  filterRow: {
    flexDirection: 'row',
    gap: 8,
  },
  filterPill: {
    paddingHorizontal: 14,
    paddingVertical: 8,
    borderRadius: RADIUS.pill,
    backgroundColor: MONO.surface,
    borderWidth: 1,
    borderColor: MONO.border,
  },
  filterPillActive: {
    backgroundColor: MONO.white,
    borderColor: MONO.white,
  },
  filterText: {
    ...TYPE.label,
    color: MONO.textSecondary,
  },
  filterTextActive: {
    color: MONO.black,
  },
  emptyText: {
    ...TYPE.caption,
    color: MONO.textMuted,
    textAlign: 'center',
    paddingVertical: 32,
  },
  callRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 16,
    paddingVertical: 14,
    gap: 12,
  },
  callInfo: {
    flex: 1,
    gap: 4,
  },
  titleRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  statusDot: {
    width: 7,
    height: 7,
    borderRadius: 3.5,
  },
  callTitle: {
    ...TYPE.bodyMedium,
    color: MONO.textPrimary,
    flex: 1,
  },
  callMeta: {
    ...TYPE.caption,
    color: MONO.textMuted,
    paddingLeft: 15,
  },
  callActions: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
  },
  callBackBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    paddingHorizontal: 12,
    paddingVertical: 7,
    borderRadius: RADIUS.pill,
    backgroundColor: MONO.surfaceElevated,
    borderWidth: 1,
    borderColor: MONO.borderStrong,
  },
  callBackBtnPrimary: {
    backgroundColor: '#FFB347',
    borderColor: '#FFD36B',
  },
  callBackText: {
    ...TYPE.label,
    color: MONO.textPrimary,
  },
  callBackTextPrimary: {
    color: MONO.black,
    fontWeight: '600',
  },
});
