import type { ScreenUiDump } from './nativeBridge';

interface ActionHistoryEntry {
  pkg: string;
  actionKey: string;
  uiChanged: boolean;
  screenHash: string;
  timestampMs: number;
}

const MAX_HISTORY = 6;
const STUCK_WINDOW_MS = 20_000;

let latestDump: ScreenUiDump | null = null;
let latestLabels = new Map<number, string>();
let latestLabelsAtMs = 0;
let latestSnapshotId = -1;
let latestPkg = '';
let latestScreenHash = '';
const actionHistory: ActionHistoryEntry[] = [];

export const screenStateStore = {
  recordDump(dump: ScreenUiDump): void {
    if (!dump.ok) return;
    latestDump = dump;
    latestSnapshotId = typeof dump.snapshotId === 'number' ? dump.snapshotId : -1;
    latestPkg = dump.pkg || latestPkg;
    latestScreenHash = dump.screenHash || latestScreenHash;

    if (Array.isArray(dump.nodes)) {
      const nextMap = new Map<number, string>();
      for (const node of dump.nodes) {
        const label = [node.t, node.hint, node.d, node.id].filter(Boolean).join(' ').trim();
        if (label) nextMap.set(node.i, label);
      }
      latestLabels = nextMap;
      latestLabelsAtMs = Date.now();
    } else {
      // Compact mode omits nodes[] array; force native inspectNodeLabel when needed
      latestLabels = new Map<number, string>();
      latestLabelsAtMs = 0;
    }
  },

  invalidateLabels(): void {
    latestLabels = new Map<number, string>();
    latestLabelsAtMs = 0;
    latestSnapshotId = -1;
  },

  resetAll(): void {
    latestDump = null;
    latestLabels = new Map<number, string>();
    latestLabelsAtMs = 0;
    latestSnapshotId = -1;
    latestPkg = '';
    latestScreenHash = '';
    actionHistory.length = 0;
  },

  getSnapshotId(): number {
    return latestSnapshotId;
  },

  getLatestPkg(): string {
    return latestPkg;
  },

  getLatestDump(): ScreenUiDump | null {
    return latestDump;
  },

  getCachedLabel(nodeIndex: number, maxAgeMs = 12_000): string | null {
    if (nodeIndex < 0) return null;
    if (Date.now() - latestLabelsAtMs >= maxAgeMs) return null;
    return latestLabels.get(nodeIndex) ?? null;
  },

  /**
   * Detects stuck UI loops where the identical action repeats on the same screen
   * with uiChanged === false.
   */
  recordActionOutcome(
    actionKey: string,
    uiChanged: boolean | undefined,
    pkgOverride?: string,
    screenHashOverride?: string,
  ): { stuckWarning: boolean; stuckHint?: string } {
    const now = Date.now();
    const pkg = pkgOverride || latestPkg;
    const screenHash = screenHashOverride || latestScreenHash;
    const changed = uiChanged !== false;

    actionHistory.push({
      pkg,
      actionKey,
      uiChanged: changed,
      screenHash,
      timestampMs: now,
    });
    if (actionHistory.length > MAX_HISTORY) {
      actionHistory.splice(0, actionHistory.length - MAX_HISTORY);
    }

    if (changed) {
      return { stuckWarning: false };
    }

    const recentSame = actionHistory.filter(
      (entry) =>
        now - entry.timestampMs <= STUCK_WINDOW_MS &&
        entry.pkg === pkg &&
        entry.actionKey === actionKey &&
        !entry.uiChanged,
    );

    if (recentSame.length >= 2) {
      return {
        stuckWarning: true,
        stuckHint:
          'Screen did not change after repeating this action. Try scrolling, pressing back, targeting a different element, or calling take_screenshot.',
      };
    }

    return { stuckWarning: false };
  },
};
