import { localMemoryEngine } from '../../../memory/lib/entryRepo';
import type { LocalToolHandler } from '../toolTypes';

export const memoryTools: Record<string, LocalToolHandler> = {
  save_memory: {
    defaultPolicy: 'allow',
    category: 'memory',
    definition: {
      name: 'save_memory',
      description: 'Save a long-term preference or personal fact locally.',
      parameters: {
        type: 'object',
        properties: {
          content: { type: 'string', description: 'Fact or preference to remember.' },
          memoryType: {
            type: 'string',
            enum: ['preference', 'fact', 'episodic', 'procedural'],
          },
        },
        required: ['content'],
      },
    },
    execute: async (args) => {
      const content = String(args.content || '').trim();
      if (!content) return { ok: false, error: 'Memory content cannot be empty.' };
      const memoryType =
        args.memoryType === 'preference' ||
        args.memoryType === 'episodic' ||
        args.memoryType === 'procedural'
          ? args.memoryType
          : 'fact';
      const { memory, action } = await localMemoryEngine.ingest({ content, memoryType });
      return { ok: true, id: memory.id, action, content: memory.content };
    },
  },

  search_memory: {
    defaultPolicy: 'allow',
    category: 'memory',
    definition: {
      name: 'search_memory',
      description: 'Search local long-term memories.',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Search topic or keywords.' },
        },
        required: ['query'],
      },
    },
    execute: async (args) => {
      const hits = await localMemoryEngine.retrieve(String(args.query || ''), { limit: 6 });
      return {
        ok: true,
        memories: hits.map((h) => ({
          id: h.memory.id,
          type: h.memory.memoryType,
          content: h.memory.content,
          confidence: h.memory.confidence,
        })),
      };
    },
  },
};
