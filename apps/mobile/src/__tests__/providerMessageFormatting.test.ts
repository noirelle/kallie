import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  buildAnthropicMessages,
  buildGeminiContents,
} from '../features/ai/lib/providers/messageFormatting.ts';
import type { UnifiedChatMessage } from '../features/ai/lib/providerTypes.ts';

describe('providerMessageFormatting', () => {
  const sampleConversation: UnifiedChatMessage[] = [
    { role: 'system', content: 'System prompt ignored here' },
    { role: 'user', content: 'Check battery and active app' },
    {
      role: 'assistant',
      content: 'Checking now.',
      toolCalls: [
        {
          id: 'tc_1',
          name: 'get_device_status',
          arguments: {},
          thoughtSignature: 'sig_abc123',
        },
        {
          id: 'tc_2',
          name: 'get_active_app',
          arguments: {},
        },
      ],
    },
    {
      role: 'tool',
      toolCallId: 'tc_1',
      toolName: 'get_device_status',
      content: '{"batteryPercent":82}',
    },
    {
      role: 'tool',
      toolCallId: 'tc_2',
      toolName: 'get_active_app',
      content: '{"pkg":"com.facebook.orca"}',
    },
  ];

  it('groups consecutive tool results into one user turn for Anthropic', () => {
    const out = buildAnthropicMessages(sampleConversation);
    assert.equal(out.length, 3);
    assert.equal(out[0].role, 'user');
    assert.equal(out[1].role, 'assistant');
    assert.equal(out[2].role, 'user');

    const toolBlocks = out[2].content as Array<Record<string, unknown>>;
    assert.equal(toolBlocks.length, 2);
    assert.equal(toolBlocks[0].type, 'tool_result');
    assert.equal(toolBlocks[0].tool_use_id, 'tc_1');
    assert.equal(toolBlocks[1].type, 'tool_result');
    assert.equal(toolBlocks[1].tool_use_id, 'tc_2');
  });

  it('groups consecutive functionResponse parts and preserves thoughtSignature for Gemini', () => {
    const out = buildGeminiContents(sampleConversation);
    assert.equal(out.length, 3);
    assert.equal(out[1].role, 'model');

    const modelParts = out[1].parts as Array<Record<string, unknown>>;
    assert.equal(modelParts.length, 3);
    assert.equal(modelParts[1].thoughtSignature, 'sig_abc123');
    assert.equal('thoughtSignature' in modelParts[2], false);

    assert.equal(out[2].role, 'user');
    const respParts = out[2].parts as Array<Record<string, unknown>>;
    assert.equal(respParts.length, 2);
    assert.deepEqual(respParts[0].functionResponse, {
      name: 'get_device_status',
      response: { batteryPercent: 82 },
    });
    assert.deepEqual(respParts[1].functionResponse, {
      name: 'get_active_app',
      response: { pkg: 'com.facebook.orca' },
    });
  });
});
