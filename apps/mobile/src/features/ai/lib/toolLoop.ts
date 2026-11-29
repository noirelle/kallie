import type { UnifiedChatMessage } from './providerTypes';

const SCREEN_BEARING_TOOLS = new Set([
  'get_screen_ui',
  'open_app',
  'open_url',
  'tap_element',
  'long_press',
  'tap_xy',
  'type_text',
  'scroll_screen',
  'system_action',
  'wait_for_screen',
  'run_ui_plan',
]);

/**
 * Compacts older screen dumps and piggybacked `screenAfter` snapshots in a multi-step
 * conversation history so subsequent LLM rounds only carry the latest screen state (~60% fewer tokens).
 */
export function compactOlderScreenDumps(messages: UnifiedChatMessage[]): void {
  let latestScreenIdx = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (
      m.role === 'tool' &&
      m.toolName &&
      SCREEN_BEARING_TOOLS.has(m.toolName) &&
      (m.toolName === 'get_screen_ui' || m.content.includes('"screenAfter"'))
    ) {
      latestScreenIdx = i;
      break;
    }
  }
  if (latestScreenIdx <= 0) return;

  for (let i = 0; i < latestScreenIdx; i++) {
    const m = messages[i];
    if (m.role !== 'tool' || !m.toolName || m.content.length <= 160) continue;

    if (m.toolName === 'get_screen_ui' || m.toolName === 'wait_for_screen') {
      messages[i] = {
        ...m,
        content: '{"ok":true,"note":"earlier screen snapshot omitted for speed"}',
      };
    } else if (m.content.includes('"screenAfter"')) {
      try {
        const parsed = JSON.parse(m.content) as Record<string, unknown>;
        if ('screenAfter' in parsed) {
          delete parsed.screenAfter;
          messages[i] = { ...m, content: JSON.stringify(parsed) };
        }
      } catch {
        // Leave unparseable payloads untouched
      }
    }
  }
}
