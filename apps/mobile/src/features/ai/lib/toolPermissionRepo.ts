import { getDb, RETENTION_LIMITS } from '../../../lib/db';
import {
  AutomationRunRecord,
  ToolPermissionPolicy,
  ToolPermissionRecord,
} from '../../../types/database';
import type { LocalToolHandler } from './toolTypes';

let toolPolicyCache: Map<string, ToolPermissionPolicy> | null = null;
let automationLogCounter = 0;

function ensureToolPolicyCache(): Map<string, ToolPermissionPolicy> {
  if (toolPolicyCache) return toolPolicyCache;
  const map = new Map<string, ToolPermissionPolicy>();
  const db = getDb();
  if (db) {
    try {
      const rows = db.getAllSync<{ tool_id: string; policy: ToolPermissionPolicy }>(
        'SELECT tool_id, policy FROM tool_permissions',
      );
      for (const row of rows) {
        if (row?.tool_id && row?.policy) {
          map.set(row.tool_id, row.policy);
        }
      }
    } catch {
      // Fallback to defaults
    }
  }
  toolPolicyCache = map;
  return map;
}

export function getToolPermissionFromRepo(
  toolId: string,
  tools: Record<string, LocalToolHandler>,
): ToolPermissionPolicy {
  const cached = ensureToolPolicyCache().get(toolId);
  if (cached) return cached;
  return tools[toolId]?.defaultPolicy ?? 'allow';
}

export function setToolPermissionInRepo(toolId: string, policy: ToolPermissionPolicy): void {
  ensureToolPolicyCache().set(toolId, policy);
  const db = getDb();
  if (!db) return;
  try {
    db.runSync(
      `INSERT INTO tool_permissions (tool_id, policy, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT(tool_id) DO UPDATE SET policy = excluded.policy, updated_at = excluded.updated_at`,
      [toolId, policy, new Date().toISOString()],
    );
  } catch {
    // Ignore persistence errors
  }
}

export function getToolPermissionsFromRepo(
  tools: Record<string, LocalToolHandler>,
): ToolPermissionRecord[] {
  const cache = ensureToolPolicyCache();
  const nowIso = new Date().toISOString();
  return Object.keys(tools).map((toolId) => ({
    toolId,
    policy: cache.get(toolId) ?? tools[toolId].defaultPolicy ?? 'allow',
    updatedAt: nowIso,
  }));
}

export function clearToolPermissionCache(): void {
  toolPolicyCache = null;
}

export function logAutomationRunAsync(record: AutomationRunRecord): void {
  // Defer SQLite audit logging off the tool-return critical path
  setTimeout(() => {
    const db = getDb();
    if (!db) return;
    try {
      const inputTrimmed = record.inputJson.slice(0, 512);
      const outputTrimmed = record.outputJson ? record.outputJson.slice(0, 512) : null;
      db.runSync(
        `INSERT INTO automation_runs (id, tool_id, conversation_id, input_json, output_json, status, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [
          record.id,
          record.toolId,
          record.conversationId,
          inputTrimmed,
          outputTrimmed,
          record.status,
          record.createdAt,
        ],
      );
      automationLogCounter += 1;
      if (automationLogCounter % RETENTION_LIMITS.automationPruneInterval === 0) {
        db.runSync(
          `DELETE FROM automation_runs WHERE id NOT IN (
             SELECT id FROM automation_runs ORDER BY created_at DESC LIMIT ?
           )`,
          [RETENTION_LIMITS.maxAutomationRuns],
        );
      }
    } catch {
      // Ignore logging error
    }
  }, 0);
}
