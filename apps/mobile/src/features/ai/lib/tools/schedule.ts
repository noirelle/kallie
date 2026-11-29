import {
  cancelSchedulesByQuery,
  getSchedules,
  saveSchedule,
} from '../../../schedules/lib/reminderRepo';
import type { LocalToolHandler } from '../toolTypes';

function resolveScheduleIso(args: Record<string, unknown>): string | null {
  const delay =
    typeof args.delayMinutes === 'number' ? args.delayMinutes : Number(args.delayMinutes);
  if (Number.isFinite(delay) && delay > 0) {
    return new Date(Date.now() + delay * 60_000).toISOString();
  }
  const isoRaw =
    typeof args.scheduledAt === 'string'
      ? args.scheduledAt
      : typeof args.scheduledAtIso === 'string'
        ? args.scheduledAtIso
        : '';
  if (isoRaw.trim()) {
    const parsed = new Date(isoRaw.trim());
    if (!Number.isNaN(parsed.getTime()) && parsed.getTime() > Date.now() - 60_000) {
      return parsed.toISOString();
    }
  }
  return null;
}

export const scheduleTools: Record<string, LocalToolHandler> = {
  schedule_callback: {
    defaultPolicy: 'allow',
    category: 'schedule',
    definition: {
      name: 'schedule_callback',
      description: 'Schedule a local reminder or callback alarm on Android.',
      parameters: {
        type: 'object',
        properties: {
          title: { type: 'string', description: 'Short reminder title.' },
          reminderNote: { type: 'string', description: 'Reminder detail.' },
          delayMinutes: { type: 'number', description: 'Relative delay in minutes.' },
          scheduledAt: { type: 'string', description: 'Future ISO-8601 datetime string.' },
          recurrence: { type: 'string', enum: ['none', 'daily', 'weekly'] },
        },
        required: ['title'],
      },
    },
    execute: async (args) => {
      const scheduledAt = resolveScheduleIso(args);
      if (!scheduledAt) {
        return { ok: false, error: 'Provide a valid future delayMinutes or scheduledAt ISO time.' };
      }
      const recurrence =
        args.recurrence === 'daily' || args.recurrence === 'weekly' ? args.recurrence : 'none';
      const saved = saveSchedule({
        title: String(args.title || 'Reminder'),
        aiPrompt: String(args.reminderNote || args.title || 'Scheduled check-in'),
        scheduledAt,
        recurrence,
      });
      return {
        ok: true,
        id: saved.id,
        title: saved.title,
        scheduledAt: saved.scheduledAt,
        recurrence: saved.recurrence,
      };
    },
  },

  list_scheduled_calls: {
    defaultPolicy: 'allow',
    category: 'schedule',
    definition: {
      name: 'list_scheduled_calls',
      description: 'List active reminders and scheduled callbacks.',
      parameters: { type: 'object', properties: {} },
    },
    execute: async () => {
      const items = getSchedules().filter((s) => s.status === 'active');
      return {
        ok: true,
        schedules: items.map((s) => ({
          id: s.id,
          title: s.title,
          note: s.aiPrompt,
          scheduledAt: s.nextRunAt || s.scheduledAt,
          recurrence: s.recurrence,
        })),
      };
    },
  },

  cancel_scheduled_call: {
    defaultPolicy: 'allow',
    category: 'schedule',
    definition: {
      name: 'cancel_scheduled_call',
      description: 'Cancel matching local reminders by title keyword or "all".',
      parameters: {
        type: 'object',
        properties: {
          titleQuery: { type: 'string', description: 'Title keyword or "all".' },
        },
        required: ['titleQuery'],
      },
    },
    execute: async (args) => {
      const result = cancelSchedulesByQuery(String(args.titleQuery || ''));
      return { ok: true, ...result };
    },
  },
};
