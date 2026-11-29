import React, { useCallback, useState } from 'react';
import { Alert, Pressable, StyleSheet, Text, View } from 'react-native';
import { MONO, RADIUS, SPACE, TYPE } from '../theme/mono';

interface DbRecoveryViewProps {
  fromVersion: number;
  failedVersion: number;
  errorMessage: string;
  onRetry: () => void;
  onResetDatabase: () => void;
}

/**
 * Fail-safe recovery screen displayed when SQLite startup or schema migration fails.
 * Prevents the app from running on a half-migrated database and requires explicit
 * confirmation before resetting local storage.
 */
export function DbRecoveryView({
  fromVersion,
  failedVersion,
  errorMessage,
  onRetry,
  onResetDatabase,
}: DbRecoveryViewProps) {
  const [busy, setBusy] = useState(false);

  const handleRetry = useCallback(() => {
    setBusy(true);
    try {
      onRetry();
    } finally {
      setBusy(false);
    }
  }, [onRetry]);

  const handleResetPrompt = useCallback(() => {
    Alert.alert(
      'Reset local database?',
      'This deletes local chat history, memories, and schedules on this device so Kallie can rebuild a clean database. Your API keys in Android Keystore are not deleted.',
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Reset Database',
          style: 'destructive',
          onPress: () => {
            setBusy(true);
            try {
              onResetDatabase();
            } finally {
              setBusy(false);
            }
          },
        },
      ],
    );
  }, [onResetDatabase]);

  const versionLabel =
    failedVersion > 0 ? `Migration v${fromVersion} → v${failedVersion}` : 'Database startup';

  return (
    <View style={styles.container}>
      <View style={styles.card}>
        <Text style={styles.eyebrow}>STORAGE RECOVERY</Text>
        <Text style={styles.title}>Local database needs recovery</Text>
        <Text style={styles.subtitle}>
          Kallie paused startup to protect your data from running on an incomplete schema.
        </Text>

        <View style={styles.detailBox}>
          <Text style={styles.detailLabel}>{versionLabel}</Text>
          <Text style={styles.detailText}>{errorMessage}</Text>
        </View>

        <Pressable
          style={[styles.primaryBtn, busy && styles.disabledBtn]}
          disabled={busy}
          onPress={handleRetry}
        >
          <Text style={styles.primaryBtnText}>Retry Startup</Text>
        </Pressable>

        <Pressable
          style={[styles.secondaryBtn, busy && styles.disabledBtn]}
          disabled={busy}
          onPress={handleResetPrompt}
        >
          <Text style={styles.secondaryBtnText}>Reset Local Database</Text>
        </Pressable>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: MONO.bg,
    justifyContent: 'center',
    alignItems: 'center',
    padding: SPACE.lg,
  },
  card: {
    width: '100%',
    maxWidth: 400,
    backgroundColor: MONO.surface,
    borderWidth: 1,
    borderColor: MONO.border,
    borderRadius: RADIUS.lg,
    padding: SPACE.lg,
    gap: SPACE.md,
  },
  eyebrow: {
    ...TYPE.eyebrow,
    color: MONO.textMuted,
  },
  title: {
    ...TYPE.title,
    color: MONO.textPrimary,
  },
  subtitle: {
    ...TYPE.body,
    color: MONO.textSecondary,
  },
  detailBox: {
    backgroundColor: MONO.surfaceElevated,
    borderWidth: 1,
    borderColor: MONO.borderSubtle,
    borderRadius: RADIUS.sm,
    padding: SPACE.sm,
    gap: 4,
  },
  detailLabel: {
    ...TYPE.label,
    color: MONO.textPrimary,
  },
  detailText: {
    ...TYPE.mono,
    color: MONO.textSecondary,
  },
  primaryBtn: {
    backgroundColor: MONO.white,
    borderRadius: RADIUS.pill,
    paddingVertical: 13,
    alignItems: 'center',
  },
  primaryBtnText: {
    ...TYPE.button,
    color: MONO.black,
  },
  secondaryBtn: {
    backgroundColor: 'transparent',
    borderWidth: 1,
    borderColor: MONO.dangerBorder,
    borderRadius: RADIUS.pill,
    paddingVertical: 12,
    alignItems: 'center',
  },
  secondaryBtnText: {
    ...TYPE.button,
    color: MONO.textPrimary,
  },
  disabledBtn: {
    opacity: 0.5,
  },
});
