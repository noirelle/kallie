import React, { useEffect, useMemo, useState } from 'react';
import { ActivityIndicator, Pressable, Text, TextInput, View } from 'react-native';
import {
  BrainIcon,
  PinIcon,
  RefreshIcon,
  SearchIcon,
  TrashIcon,
} from '../../../components/MonoIcons';
import {
  FadeSlideView,
  MonoDivider,
  MonoPressable,
  MonoSectionCard,
  MonoSwitch,
} from '../../../components/MonoUi';
import { MONO } from '../../../theme/mono';
import { MemoryRecord } from '../../../types/database';
import {
  isAutoLearnEnabled,
  localMemoryEngine,
  setAutoLearnEnabled,
  subscribeMemories,
} from '../../memory/lib/entryRepo';
import { BackupCard } from './BackupCard';
import { settingsStyles as styles } from './sharedStyles';

export function MemoryTab() {
  const [autoLearn, setAutoLearn] = useState(() => isAutoLearnEnabled());
  const [memories, setMemories] = useState<MemoryRecord[]>(() => localMemoryEngine.listAll(100));
  const [memorySearch, setMemorySearch] = useState('');
  const [reindexing, setReindexing] = useState(false);

  useEffect(() => {
    return subscribeMemories(() => {
      setMemories(localMemoryEngine.listAll(100));
    });
  }, []);

  const filteredMemories = useMemo(
    () =>
      memorySearch.trim()
        ? memories.filter((m) =>
            m.content.toLowerCase().includes(memorySearch.trim().toLowerCase()),
          )
        : memories,
    [memories, memorySearch],
  );

  return (
    <FadeSlideView style={styles.section}>
      <MonoSectionCard>
        <View style={styles.groupedRow}>
          <View style={styles.rowLeft}>
            <BrainIcon color={MONO.white} size={17} />
            <Text style={styles.rowTitle}>Auto-learn</Text>
          </View>
          <MonoSwitch
            value={autoLearn}
            onValueChange={(v) => {
              setAutoLearn(v);
              setAutoLearnEnabled(v);
            }}
          />
        </View>
      </MonoSectionCard>

      <View style={styles.searchRow}>
        <View style={styles.searchWrap}>
          <SearchIcon color={MONO.textMuted} size={15} />
          <TextInput
            style={styles.searchInput}
            value={memorySearch}
            onChangeText={setMemorySearch}
            placeholder="Search"
            placeholderTextColor={MONO.textMuted}
          />
        </View>
        <MonoPressable
          style={styles.iconActionBtn}
          scaleTo={0.92}
          disabled={reindexing}
          onPress={async () => {
            setReindexing(true);
            try {
              await localMemoryEngine.reindexEmbeddings();
            } finally {
              setReindexing(false);
            }
          }}
          accessibilityLabel="Re-index memory"
        >
          {reindexing ? (
            <ActivityIndicator size="small" color={MONO.white} />
          ) : (
            <RefreshIcon color={MONO.white} size={16} />
          )}
        </MonoPressable>
      </View>

      {filteredMemories.length === 0 ? (
        <Text style={styles.emptyText}>No memories</Text>
      ) : (
        <MonoSectionCard eyebrow="Saved">
          {filteredMemories.map((mem, idx) => (
            <React.Fragment key={mem.id}>
              {idx > 0 ? <MonoDivider inset={16} /> : null}
              <View style={styles.memoryRow}>
                <Text style={styles.memoryContent}>{mem.content}</Text>
                <View style={styles.memoryActions}>
                  <Pressable
                    hitSlop={10}
                    onPress={() =>
                      localMemoryEngine.updateMemory(mem.id, { pinned: !mem.pinned })
                    }
                    accessibilityLabel={mem.pinned ? 'Unpin' : 'Pin'}
                  >
                    <PinIcon
                      color={mem.pinned ? MONO.white : MONO.textMuted}
                      filled={mem.pinned}
                      size={15}
                    />
                  </Pressable>
                  <Pressable
                    hitSlop={10}
                    onPress={() => localMemoryEngine.deleteMemory(mem.id)}
                    accessibilityLabel="Delete memory"
                  >
                    <TrashIcon color={MONO.textMuted} size={15} />
                  </Pressable>
                </View>
              </View>
            </React.Fragment>
          ))}
        </MonoSectionCard>
      )}

      <BackupCard onDataCleared={() => setMemories([])} />
    </FadeSlideView>
  );
}
