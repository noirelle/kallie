import assert from 'node:assert/strict';
import { beforeEach, describe, it } from 'node:test';
import { screenStateStore } from '../features/phoneControl/lib/screenStateStore.ts';

describe('screenStateStore', () => {
  beforeEach(() => {
    screenStateStore.resetAll();
  });

  it('stores snapshot metadata and cached labels, then clears on invalidate', () => {
    screenStateStore.recordDump({
      ok: true,
      pkg: 'com.facebook.orca',
      snapshotId: 7,
      screenHash: 'h_abc',
      n: 2,
      nodes: [
        { i: 0, t: 'Search', x: 540, y: 200 },
        { i: 1, d: 'Send', id: 'composer_send', x: 980, y: 2100 },
      ],
    });

    assert.equal(screenStateStore.getSnapshotId(), 7);
    assert.equal(screenStateStore.getLatestPkg(), 'com.facebook.orca');
    assert.equal(screenStateStore.getCachedLabel(0), 'Search');
    assert.equal(screenStateStore.getCachedLabel(1), 'Send composer_send');

    screenStateStore.invalidateLabels();
    assert.equal(screenStateStore.getSnapshotId(), -1);
    assert.equal(screenStateStore.getCachedLabel(0), null);
  });

  it('clears cached labels when a compact dump omits nodes[]', () => {
    screenStateStore.recordDump({
      ok: true,
      pkg: 'com.facebook.orca',
      snapshotId: 3,
      nodes: [{ i: 0, t: 'Send', x: 900, y: 2000 }],
    });
    assert.equal(screenStateStore.getCachedLabel(0), 'Send');

    screenStateStore.recordDump({
      ok: true,
      pkg: 'com.facebook.orca',
      snapshotId: 4,
      compact: true,
      screen: 'pkg=com.facebook.orca snap=4\n[0] btn "Send" (900,2000)',
    });
    assert.equal(screenStateStore.getSnapshotId(), 4);
    assert.equal(screenStateStore.getCachedLabel(0), null);
  });

  it('triggers stuck-loop warning after repeated unchanged actions on the same screen', () => {
    const first = screenStateStore.recordActionOutcome(
      'tap:search',
      false,
      'com.facebook.orca',
      'hash1',
    );
    assert.equal(first.stuckWarning, false);

    const second = screenStateStore.recordActionOutcome(
      'tap:search',
      false,
      'com.facebook.orca',
      'hash1',
    );
    assert.equal(second.stuckWarning, true);
    assert.ok(second.stuckHint && second.stuckHint.length > 0);

    // Different action or uiChanged=true does not warn
    const changed = screenStateStore.recordActionOutcome(
      'tap:search',
      true,
      'com.facebook.orca',
      'hash2',
    );
    assert.equal(changed.stuckWarning, false);
  });
});
