import {
  classifyTapRisk,
  getPhoneAutomationEpoch,
  getPhoneControlSettings,
  isMessagingPackage,
  requestSensitiveActionApproval,
  verifyPreCommitScreenState,
} from './safetyStore';
import {
  phoneControlBridge,
  ScreenUiDump,
  TypeSubmitMode,
} from './nativeBridge';
import { getPhoneControlFlags } from './flagsStore';
import { screenStateStore } from './screenStateStore';

export interface PhoneActionExecutionContext {
  signal?: AbortSignal;
  epoch?: number;
}

export interface UiPlanStep {
  action: 'tap' | 'type' | 'scroll' | 'back' | 'wait';
  query?: string;
  nodeIndex?: number;
  text?: string;
  targetQuery?: string;
  submitMode?: TypeSubmitMode;
  recipientName?: string;
  direction?: 'up' | 'down' | 'left' | 'right';
  maxWaitMs?: number;
}

// FIFO serializer ONLY for UI-mutating phone tools (read-only tools bypass this lane)
let mutatingPhoneQueue: Promise<unknown> = Promise.resolve();
let activeMutatingToolCount = 0;

export function isPhoneToolRunning(): boolean {
  return activeMutatingToolCount > 0;
}

export function enqueueMutatingPhoneAction<T>(fn: () => Promise<T>): Promise<T> {
  const next = mutatingPhoneQueue.then(async () => {
    activeMutatingToolCount += 1;
    try {
      return await fn();
    } finally {
      activeMutatingToolCount = Math.max(0, activeMutatingToolCount - 1);
    }
  });
  mutatingPhoneQueue = next.then(
    () => undefined,
    () => undefined,
  );
  return next;
}

export function isPhoneExecutionCancelled(ctx?: PhoneActionExecutionContext): boolean {
  if (ctx?.signal?.aborted) return true;
  if (typeof ctx?.epoch === 'number' && getPhoneAutomationEpoch() !== ctx.epoch) {
    return true;
  }
  return false;
}

export function updateNotchActionLabel(label: string): void {
  if (!getPhoneControlSettings().dynamicNotchEnabled) return;
  phoneControlBridge.updateNotch('acting', label, 0.35);
}

export async function captureAndStoreScreenUi(
  maxNodes = 65,
  compactOverride?: boolean,
): Promise<ScreenUiDump> {
  const compact =
    typeof compactOverride === 'boolean'
      ? compactOverride
      : getPhoneControlFlags().useCompactSnapshot;
  const dump = await phoneControlBridge.getScreenUi(maxNodes, compact);
  if (dump.ok) {
    screenStateStore.recordDump(dump);
  }
  return dump;
}

/**
 * Piggybacks a settled screen snapshot onto mutating phone tool results so the LLM
 * can plan the next step without burning an extra get_screen_ui roundtrip.
 */
export async function attachPostActionScreen(
  baseResult: Record<string, unknown>,
  includeScreen: boolean,
  actionKey: string,
  ctx?: PhoneActionExecutionContext,
): Promise<Record<string, unknown>> {
  if (!includeScreen || baseResult.ok === false || isPhoneExecutionCancelled(ctx)) {
    return baseResult;
  }

  const dump = await captureAndStoreScreenUi(65);
  if (!dump.ok) {
    return baseResult;
  }

  const uiChanged =
    typeof baseResult.uiChanged === 'boolean' ? baseResult.uiChanged : undefined;
  const { stuckWarning, stuckHint } = screenStateStore.recordActionOutcome(
    actionKey,
    uiChanged,
    dump.pkg,
    dump.screenHash,
  );

  const screenPayload: Record<string, unknown> = {
    pkg: dump.pkg,
    snapshotId: dump.snapshotId,
    imeOpen: dump.imeOpen,
    ...(dump.interruptDialog ? { interruptDialog: true } : {}),
    ...(dump.compact && dump.screen
      ? { screen: dump.screen }
      : { n: dump.n, nodes: dump.nodes }),
  };

  return {
    ...baseResult,
    screenAfter: screenPayload,
    ...(stuckWarning ? { stuckWarning: true, stuckHint } : {}),
  };
}

/**
 * Executes a bounded 1..5 step UI macro sequentially with native settle + safety gating.
 * Stops immediately on any failure, interrupt dialog, cancellation, or safety denial,
 * always returning the latest screen snapshot so the LLM can adapt.
 */
export async function executeUiPlanSteps(
  steps: UiPlanStep[],
  ctx?: PhoneActionExecutionContext,
): Promise<Record<string, unknown>> {
  if (!getPhoneControlFlags().enableUiPlanMacro) {
    return {
      ok: false,
      error:
        'run_ui_plan macro is currently disabled by feature flag (enableUiPlanMacro=false). Execute individual UI tools step by step instead.',
    };
  }

  if (!Array.isArray(steps) || steps.length === 0) {
    return { ok: false, error: 'Provide at least one step in steps[].' };
  }

  const boundedSteps = steps.slice(0, 5);
  const completed: Array<Record<string, unknown>> = [];

  for (let i = 0; i < boundedSteps.length; i++) {
    if (isPhoneExecutionCancelled(ctx)) {
      return {
        ok: false,
        cancelled: true,
        completedSteps: completed,
        error: 'UI plan cancelled before step ' + (i + 1),
      };
    }

    const step = boundedSteps[i];
    if (!step || typeof step.action !== 'string') {
      return {
        ok: false,
        completedSteps: completed,
        error: `Invalid step at index ${i}.`,
      };
    }

    if (step.action === 'wait') {
      updateNotchActionLabel('Waiting for screen…');
      await phoneControlBridge.waitForUiSettle(180, step.maxWaitMs ?? 1200);
      completed.push({ step: i + 1, action: 'wait', ok: true });
      continue;
    }

    if (step.action === 'back') {
      updateNotchActionLabel('Going back…');
      screenStateStore.invalidateLabels();
      const res = await phoneControlBridge.performSystemAction('back');
      completed.push({ step: i + 1, action: 'back', ...res });
      if (!res.ok) {
        return attachPostActionScreen(
          { ok: false, completedSteps: completed, error: res.error || 'Back failed.' },
          true,
          'plan:back',
          ctx,
        );
      }
      continue;
    }

    if (step.action === 'scroll') {
      const dir = step.direction || 'down';
      updateNotchActionLabel(`Scrolling ${dir}…`);
      screenStateStore.invalidateLabels();
      const res = await phoneControlBridge.scrollScreen(dir);
      completed.push({ step: i + 1, action: 'scroll', direction: dir, ...res });
      if (!res.ok) {
        return attachPostActionScreen(
          { ok: false, completedSteps: completed, error: res.error || 'Scroll failed.' },
          true,
          `plan:scroll:${dir}`,
          ctx,
        );
      }
      continue;
    }

    if (step.action === 'tap') {
      const query = step.query?.trim() || undefined;
      const nodeIndex = typeof step.nodeIndex === 'number' ? step.nodeIndex : -1;
      if (!query && nodeIndex < 0) {
        return {
          ok: false,
          completedSteps: completed,
          error: `Step ${i + 1} (tap) requires query or nodeIndex.`,
        };
      }
      let inspectedLabel = '';
      if (nodeIndex >= 0) {
        inspectedLabel =
          screenStateStore.getCachedLabel(nodeIndex) ??
          (await phoneControlBridge.inspectNodeLabel(nodeIndex));
      }
      const combined = [query, inspectedLabel].filter(Boolean).join(' ').trim();
      const expectedPkg = screenStateStore.getLatestPkg();
      const risk = classifyTapRisk({ labelOrQuery: combined, packageName: expectedPkg });
      if (risk.requiresConfirm) {
        const isTier3 = risk.tier === 3;
        const approval = await requestSensitiveActionApproval({
          title: isTier3 ? 'Confirm sensitive action' : 'Confirm screen action',
          preview: `Tap "${inspectedLabel || query}" on screen?`,
          approveLabel: /\bsend\b/i.test(combined) ? 'Send' : 'Confirm',
          forceConfirm: isTier3,
          allowVoiceApproval: true,
        });
        if (!approval.approved) {
          return {
            ok: false,
            cancelled: true,
            completedSteps: completed,
            error: `Step ${i + 1} cancelled (${approval.via}).`,
          };
        }
        const drift = await verifyPreCommitScreenState({
          expectedPkg,
          nodeIndex,
          expectedLabel: inspectedLabel || query,
        });
        if (drift.drifted) {
          return {
            ok: false,
            drifted: true,
            completedSteps: completed,
            error: `Aborted step ${i + 1}: ${drift.reason}`,
          };
        }
      }
      if (isPhoneExecutionCancelled(ctx)) {
        return { ok: false, cancelled: true, completedSteps: completed, error: 'Cancelled.' };
      }
      updateNotchActionLabel(query ? `Tapping ${query.slice(0, 16)}…` : 'Tapping…');
      const snapId = screenStateStore.getSnapshotId();
      screenStateStore.invalidateLabels();
      const res = await phoneControlBridge.tapElement(query, nodeIndex, snapId);
      completed.push({ step: i + 1, action: 'tap', ...res });
      if (!res.ok) {
        return attachPostActionScreen(
          { ok: false, completedSteps: completed, error: res.error || 'Tap failed.' },
          true,
          `plan:tap:${query || nodeIndex}`,
          ctx,
        );
      }
      continue;
    }

    if (step.action === 'type') {
      const text = String(step.text || '');
      const targetQuery = step.targetQuery?.trim() || undefined;
      const submitMode: TypeSubmitMode = step.submitMode || 'none';
      const activePkg = screenStateStore.getLatestPkg();
      const requiresSendConfirm =
        submitMode === 'send' || (submitMode === 'enter' && isMessagingPackage(activePkg));
      if (requiresSendConfirm) {
        if (!text.trim()) {
          return {
            ok: false,
            completedSteps: completed,
            error: `Step ${i + 1} cannot send an empty message.`,
          };
        }
        const approval = await requestSensitiveActionApproval({
          title: step.recipientName ? `Send to ${step.recipientName}` : 'Confirm send message',
          preview: text,
          approveLabel: 'Send',
        });
        if (!approval.approved) {
          return {
            ok: false,
            cancelled: true,
            completedSteps: completed,
            error: `Step ${i + 1} send cancelled (${approval.via}).`,
          };
        }
        const drift = await verifyPreCommitScreenState({ expectedPkg: activePkg });
        if (drift.drifted) {
          return {
            ok: false,
            drifted: true,
            completedSteps: completed,
            error: `Aborted step ${i + 1}: ${drift.reason}`,
          };
        }
      }
      if (isPhoneExecutionCancelled(ctx)) {
        return { ok: false, cancelled: true, completedSteps: completed, error: 'Cancelled.' };
      }
      updateNotchActionLabel(
        submitMode === 'send' ? 'Sending message…' : submitMode === 'search' ? 'Searching…' : 'Typing…',
      );
      screenStateStore.invalidateLabels();
      const res = await phoneControlBridge.typeText(text, targetQuery, submitMode);
      completed.push({ step: i + 1, action: 'type', ...res });
      if (!res.ok) {
        return attachPostActionScreen(
          { ok: false, completedSteps: completed, error: res.error || 'Type failed.' },
          true,
          `plan:type:${targetQuery || submitMode}`,
          ctx,
        );
      }
    }
  }

  return attachPostActionScreen(
    { ok: true, completedSteps: completed },
    true,
    `plan:${boundedSteps.map((s) => s.action).join('>')}`,
    ctx,
  );
}
