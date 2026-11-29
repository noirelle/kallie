import type { UnifiedChatMessage } from '../providerTypes';

/**
 * Formats UnifiedChatMessage[] into Anthropic Messages API payload,
 * grouping consecutive `role: "tool"` messages into a single `role: "user"` turn
 * so Anthropic never rejects adjacent user turns with HTTP 400.
 */
export function buildAnthropicMessages(
  messages: UnifiedChatMessage[],
): Array<Record<string, unknown>> {
  const anthropicMessages: Array<Record<string, unknown>> = [];
  for (const msg of messages) {
    if (msg.role === 'system') continue;
    if (msg.role === 'tool' && msg.toolCallId) {
      const block = {
        type: 'tool_result',
        tool_use_id: msg.toolCallId,
        content: msg.content,
      };
      const prev = anthropicMessages[anthropicMessages.length - 1];
      if (prev && prev.role === 'user' && Array.isArray(prev.content)) {
        (prev.content as Array<Record<string, unknown>>).push(block);
      } else {
        anthropicMessages.push({
          role: 'user',
          content: [block],
        });
      }
    } else if (msg.role === 'assistant' && msg.toolCalls?.length) {
      const blocks: Array<Record<string, unknown>> = [];
      if (msg.content.trim()) {
        blocks.push({ type: 'text', text: msg.content });
      }
      for (const call of msg.toolCalls) {
        blocks.push({
          type: 'tool_use',
          id: call.id,
          name: call.name,
          input: call.arguments,
        });
      }
      anthropicMessages.push({ role: 'assistant', content: blocks });
    } else {
      anthropicMessages.push({
        role: msg.role === 'assistant' ? 'assistant' : 'user',
        content: msg.content,
      });
    }
  }
  return anthropicMessages;
}

/**
 * Formats UnifiedChatMessage[] into Gemini generateContent `contents[]`,
 * grouping consecutive `functionResponse` parts into a single `role: "user"` turn
 * and preserving `thoughtSignature` across function-call replays.
 */
export function buildGeminiContents(
  messages: UnifiedChatMessage[],
): Array<Record<string, unknown>> {
  const contents: Array<Record<string, unknown>> = [];
  for (const msg of messages) {
    if (msg.role === 'system') continue;
    if (msg.role === 'tool' && msg.toolName) {
      let parsedResp: Record<string, unknown>;
      try {
        parsedResp = JSON.parse(msg.content);
      } catch {
        parsedResp = { result: msg.content };
      }
      const fnPart: Record<string, unknown> = {
        functionResponse: {
          name: msg.toolName,
          response: parsedResp,
        },
      };
      const prev = contents[contents.length - 1];
      if (
        prev &&
        prev.role === 'user' &&
        Array.isArray(prev.parts) &&
        (prev.parts as Array<Record<string, unknown>>).every((p) => 'functionResponse' in p)
      ) {
        (prev.parts as Array<Record<string, unknown>>).push(fnPart);
      } else {
        contents.push({
          role: 'user',
          parts: [fnPart],
        });
      }
    } else if (msg.role === 'assistant' && msg.toolCalls?.length) {
      const parts: Array<Record<string, unknown>> = [];
      if (msg.content.trim()) parts.push({ text: msg.content });
      for (const call of msg.toolCalls) {
        parts.push({
          functionCall: {
            name: call.name,
            args: call.arguments,
          },
          ...(call.thoughtSignature ? { thoughtSignature: call.thoughtSignature } : {}),
        });
      }
      contents.push({ role: 'model', parts });
    } else {
      contents.push({
        role: msg.role === 'assistant' ? 'model' : 'user',
        parts: [{ text: msg.content }],
      });
    }
  }
  return contents;
}
