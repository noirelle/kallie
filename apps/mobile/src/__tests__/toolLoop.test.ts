import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { UnifiedChatMessage } from '../features/ai/lib/providerTypes.ts';
import { compactOlderScreenDumps } from '../features/ai/lib/toolLoop.ts';

describe('compactOlderScreenDumps', () => {
  it('compacts older get_screen_ui and strips older screenAfter while preserving the latest', () => {
    const largeNodes = 'x'.repeat(240);
    const messages: UnifiedChatMessage[] = [
      { role: 'user', content: 'Message John on Messenger' },
      {
        role: 'tool',
        toolName: 'get_screen_ui',
        toolCallId: 'c1',
        content: JSON.stringify({ ok: true, pkg: 'com.facebook.orca', screen: largeNodes }),
      },
      {
        role: 'tool',
        toolName: 'tap_element',
        toolCallId: 'c2',
        content: JSON.stringify({
          ok: true,
          uiChanged: true,
          screenAfter: { pkg: 'com.facebook.orca', snapshotId: 2, screen: largeNodes },
        }),
      },
      {
        role: 'tool',
        toolName: 'type_text',
        toolCallId: 'c3',
        content: JSON.stringify({
          ok: true,
          uiChanged: true,
          screenAfter: { pkg: 'com.facebook.orca', snapshotId: 3, screen: largeNodes },
        }),
      },
    ];

    compactOlderScreenDumps(messages);

    // Old get_screen_ui compacted
    assert.match(messages[1].content, /earlier screen snapshot omitted/);

    // Old tap_element had screenAfter stripped while keeping ok/uiChanged
    const tapPayload = JSON.parse(messages[2].content) as Record<string, unknown>;
    assert.equal(tapPayload.ok, true);
    assert.equal(tapPayload.uiChanged, true);
    assert.equal('screenAfter' in tapPayload, false);

    // Latest type_text retains its full screenAfter payload
    const latestPayload = JSON.parse(messages[3].content) as Record<string, unknown>;
    assert.equal(latestPayload.ok, true);
    assert.ok(latestPayload.screenAfter);
  });
});
