import { getDeviceTimezone } from '../../../schedules/lib/recurrenceEngine';
import type { LocalToolHandler } from '../toolTypes';

export const utilityTools: Record<string, LocalToolHandler> = {
  get_current_time: {
    defaultPolicy: 'allow',
    category: 'utility',
    definition: {
      name: 'get_current_time',
      description: 'Get the current local date, time, and timezone.',
      parameters: { type: 'object', properties: {} },
    },
    execute: async () => ({
      ok: true,
      iso: new Date().toISOString(),
      localString: new Date().toLocaleString(),
      timezone: getDeviceTimezone(),
    }),
  },
};
