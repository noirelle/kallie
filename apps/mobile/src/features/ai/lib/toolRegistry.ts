import { formatSafeError } from '../../../lib/errors';
import { generatePrefixedId } from '../../../lib/id';
import { ToolPermissionPolicy, ToolPermissionRecord } from '../../../types/database';
import {
  enqueueMutatingPhoneAction,
  isPhoneExecutionCancelled,
  isPhoneToolRunning as isMutatingPhoneToolRunning,
} from '../../phoneControl/lib/actionExecutor';
import { getPhoneControlFlags } from '../../phoneControl/lib/flagsStore';
import { phoneControlBridge } from '../../phoneControl/lib/nativeBridge';
import {
  getPhoneAutomationEpoch,
  requestSensitiveActionApproval,
} from '../../phoneControl/lib/safetyStore';
import { UnifiedToolDefinition } from './providerTypes';
import {
  getToolPermissionFromRepo,
  getToolPermissionsFromRepo,
  logAutomationRunAsync,
  setToolPermissionInRepo,
} from './toolPermissionRepo';
import { memoryTools } from './tools/memory';
import { phoneTools } from './tools/phone';
import { scheduleTools } from './tools/schedule';
import { utilityTools } from './tools/utility';
import type { LocalToolHandler, ToolExecutionContext } from './toolTypes';

export type { LocalToolHandler, ToolExecutionContext };

export const LOCAL_TOOLS: Record<string, LocalToolHandler> = {
  ...utilityTools,
  ...scheduleTools,
  ...memoryTools,
  ...phoneTools,
};

const ALL_TOOL_DEFINITIONS: UnifiedToolDefinition[] = Object.values(LOCAL_TOOLS).map(
  (t) => t.definition,
);

const VOICE_END_CALL_TOOL: UnifiedToolDefinition = {
  name: 'end_call',
  description: 'End the voice call cleanly after saying goodbye.',
  parameters: {
    type: 'object',
    properties: {
      reason: { type: 'string' },
    },
  },
};

const VOICE_TOOL_DEFINITIONS: UnifiedToolDefinition[] = [
  ...ALL_TOOL_DEFINITIONS,
  VOICE_END_CALL_TOOL,
];

export function isPhoneToolRunning(): boolean {
  return isMutatingPhoneToolRunning();
}

export function isPhoneControlTool(toolName: string): boolean {
  return LOCAL_TOOLS[toolName]?.category === 'phone';
}

export function getAutomationEpochSnapshot(): number {
  return getPhoneAutomationEpoch();
}

export function getAllToolDefinitions(): UnifiedToolDefinition[] {
  const allowMacro = getPhoneControlFlags().enableUiPlanMacro;
  return allowMacro
    ? ALL_TOOL_DEFINITIONS
    : ALL_TOOL_DEFINITIONS.filter((t) => t.name !== 'run_ui_plan');
}

export function getVoiceToolDefinitions(): UnifiedToolDefinition[] {
  const allowMacro = getPhoneControlFlags().enableUiPlanMacro;
  return allowMacro
    ? VOICE_TOOL_DEFINITIONS
    : VOICE_TOOL_DEFINITIONS.filter((t) => t.name !== 'run_ui_plan');
}

export function getToolPermission(toolId: string): ToolPermissionPolicy {
  return getToolPermissionFromRepo(toolId, LOCAL_TOOLS);
}

export function setToolPermission(toolId: string, policy: ToolPermissionPolicy): void {
  setToolPermissionInRepo(toolId, policy);
}

export function getToolPermissions(): ToolPermissionRecord[] {
  return getToolPermissionsFromRepo(LOCAL_TOOLS);
}

export async function executeLocalTool(
  toolName: string,
  args: Record<string, unknown>,
  conversationId: string | null = null,
  ctx?: ToolExecutionContext,
): Promise<Record<string, unknown>> {
  const handler = LOCAL_TOOLS[toolName];
  if (!handler) {
    return { ok: false, error: `Unknown local tool "${toolName}".` };
  }

  const runTool = async (): Promise<Record<string, unknown>> => {
    if (isPhoneExecutionCancelled(ctx)) {
      return { ok: false, cancelled: true, error: 'Automation was stopped by user.' };
    }

    const policy = getToolPermission(toolName);
    const nowIso = new Date().toISOString();
    if (policy === 'deny') {
      logAutomationRunAsync({
        id: generatePrefixedId('run'),
        toolId: toolName,
        conversationId,
        inputJson: JSON.stringify(args),
        outputJson: JSON.stringify({ ok: false, error: 'Denied by tool permission policy' }),
        status: 'denied',
        createdAt: nowIso,
      });
      return { ok: false, error: `Tool "${toolName}" is disabled in Settings → Access.` };
    }

    if (policy === 'ask') {
      const approval = await requestSensitiveActionApproval({
        title: `Allow ${toolName}?`,
        preview: JSON.stringify(args).slice(0, 140),
        approveLabel: 'Allow',
        forceConfirm: true,
      });
      if (!approval.approved) {
        return { ok: false, cancelled: true, error: `Permission denied for "${toolName}".` };
      }
    }

    try {
      const result = await handler.execute(args, ctx);
      logAutomationRunAsync({
        id: generatePrefixedId('run'),
        toolId: toolName,
        conversationId,
        inputJson: JSON.stringify(args),
        outputJson: JSON.stringify({ ok: result.ok !== false, error: result.error }),
        status: result.ok === false ? 'failed' : 'executed',
        createdAt: nowIso,
      });
      return result;
    } catch (err) {
      const message = formatSafeError(err, 'Tool execution error');
      logAutomationRunAsync({
        id: generatePrefixedId('run'),
        toolId: toolName,
        conversationId,
        inputJson: JSON.stringify(args),
        outputJson: JSON.stringify({ ok: false, error: message }),
        status: 'failed',
        createdAt: nowIso,
      });
      return { ok: false, error: message };
    } finally {
      if (handler.category === 'phone' && !handler.readOnly) {
        phoneControlBridge.clearNotchAction();
      }
    }
  };

  // Read-only phone tools run immediately without head-of-line blocking behind mutating actions / confirm cards
  if (handler.category === 'phone' && !handler.readOnly) {
    return enqueueMutatingPhoneAction(runTool);
  }
  return runTool();
}
