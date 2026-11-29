import React, { useState } from 'react';
import { Alert, Share, Text, TextInput, View } from 'react-native';
import { TrashIcon } from '../../../components/MonoIcons';
import { FadeSlideView, MonoDisclosure, MonoPressable } from '../../../components/MonoUi';
import { MONO } from '../../../theme/mono';
import { clearAllAppData, exportBackupJson, importBackupJson } from '../../backup/lib/snapshot';
import { settingsStyles as styles } from './sharedStyles';

interface BackupCardProps {
  onDataCleared: () => void;
}

export function BackupCard({ onDataCleared }: BackupCardProps) {
  const [showDataDrawer, setShowDataDrawer] = useState(false);
  const [showRestoreInput, setShowRestoreInput] = useState(false);
  const [importDraft, setImportDraft] = useState('');

  const handleExportBackup = async () => {
    try {
      const json = exportBackupJson();
      await Share.share({ title: 'Kallie Backup', message: json });
    } catch (err) {
      Alert.alert('Export failed', err instanceof Error ? err.message : 'Error');
    }
  };

  const handleImportBackup = () => {
    try {
      const stats = importBackupJson(importDraft);
      setImportDraft('');
      setShowRestoreInput(false);
      Alert.alert(
        'Restored',
        `${stats.memoriesRestored} memories · ${stats.conversationsRestored} chats`,
      );
    } catch (err) {
      Alert.alert('Restore failed', err instanceof Error ? err.message : 'Invalid JSON');
    }
  };

  const handleWipeAll = () => {
    Alert.alert('Erase all local data?', 'Conversations, memories, and settings will be removed.', [
      { text: 'Cancel', style: 'cancel' },
      {
        text: 'Erase',
        style: 'destructive',
        onPress: () => {
          clearAllAppData();
          onDataCleared();
        },
      },
    ]);
  };

  return (
    <>
      <MonoDisclosure
        label="Backup & Reset"
        open={showDataDrawer}
        onToggle={() => setShowDataDrawer((v) => !v)}
      />

      {showDataDrawer ? (
        <FadeSlideView offsetY={6} style={styles.drawerStack}>
          <View style={styles.actionRow}>
            <MonoPressable
              style={styles.secondaryBtn}
              onPress={() => void handleExportBackup()}
            >
              <Text style={styles.secondaryBtnText}>Export</Text>
            </MonoPressable>
            <MonoPressable
              style={styles.secondaryBtn}
              onPress={() => setShowRestoreInput((v) => !v)}
            >
              <Text style={styles.secondaryBtnText}>Restore</Text>
            </MonoPressable>
          </View>

          {showRestoreInput ? (
            <FadeSlideView offsetY={4} style={styles.drawerStack}>
              <TextInput
                style={[styles.standaloneInput, styles.multilineInput]}
                value={importDraft}
                onChangeText={setImportDraft}
                placeholder="Paste backup JSON"
                placeholderTextColor={MONO.textMuted}
                multiline
              />
              <MonoPressable style={styles.primaryBtn} onPress={handleImportBackup}>
                <Text style={styles.primaryBtnText}>Apply Backup</Text>
              </MonoPressable>
            </FadeSlideView>
          ) : null}

          <MonoPressable style={styles.resetBtn} onPress={handleWipeAll}>
            <TrashIcon color={MONO.textSecondary} size={14} />
            <Text style={styles.resetBtnText}>Erase All</Text>
          </MonoPressable>
        </FadeSlideView>
      ) : null}
    </>
  );
}
