import {
  attachPostActionScreen,
  captureAndStoreScreenUi,
  executeUiPlanSteps,
  isPhoneExecutionCancelled,
  UiPlanStep,
  updateNotchActionLabel,
} from '../../../phoneControl/lib/actionExecutor';
import {
  phoneControlBridge,
  TypeSubmitMode,
} from '../../../phoneControl/lib/nativeBridge';
import {
  classifyTapRisk,
  isMessagingPackage,
  requestSensitiveActionApproval,
  verifyPreCommitScreenState,
} from '../../../phoneControl/lib/safetyStore';
import { screenStateStore } from '../../../phoneControl/lib/screenStateStore';
import type { LocalToolHandler } from '../toolTypes';

function invalidateScreenCache(): void {
  screenStateStore.invalidateLabels();
}

export const phoneTools: Record<string, LocalToolHandler> = {
  list_installed_apps: {
    defaultPolicy: 'allow',
    category: 'phone',
    readOnly: true,
    definition: {
      name: 'list_installed_apps',
      description: 'List installed launchable Android apps, optionally filtered by keyword.',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Optional app name filter.' },
        },
      },
    },
    execute: async (args) => {
      const query = typeof args.query === 'string' ? args.query : undefined;
      const apps = await phoneControlBridge.listInstalledApps(query);
      return { ok: true, count: apps.length, apps: apps.slice(0, 40) };
    },
  },

  open_app: {
    defaultPolicy: 'allow',
    category: 'phone',
    definition: {
      name: 'open_app',
      description:
        'Dynamically find and open ANY installed Android app by display name, acronym, or package name. Automatically returns `screenAfter` with the opened app UI.',
      parameters: {
        type: 'object',
        properties: {
          appName: { type: 'string', description: 'App name, acronym, or package.' },
          includeScreen: {
            type: 'boolean',
            description: 'Include settled screen snapshot after launch (default true).',
          },
        },
        required: ['appName'],
      },
    },
    execute: async (args, ctx) => {
      const appName = String(args.appName || '').trim();
      if (!appName) return { ok: false, error: 'Missing appName.' };
      updateNotchActionLabel(`Opening ${appName}…`);
      invalidateScreenCache();
      const res = await phoneControlBridge.openApp(appName);
      const includeScreen = args.includeScreen !== false;
      return attachPostActionScreen(
        res as unknown as Record<string, unknown>,
        includeScreen && Boolean(res.ok),
        `open_app:${appName.toLowerCase()}`,
        ctx,
      );
    },
  },

  open_url: {
    defaultPolicy: 'allow',
    category: 'phone',
    definition: {
      name: 'open_url',
      description: 'Open a web URL or Android deep link (https://, tel:, geo:, fb-messenger://).',
      parameters: {
        type: 'object',
        properties: {
          url: { type: 'string', description: 'Valid URL or deep-link URI.' },
        },
        required: ['url'],
      },
    },
    execute: async (args) => {
      const url = String(args.url || '').trim();
      if (!url) return { ok: false, error: 'Missing url.' };
      updateNotchActionLabel('Opening link…');
      invalidateScreenCache();
      return phoneControlBridge.openUrl(url);
    },
  },

  get_device_status: {
    defaultPolicy: 'allow',
    category: 'phone',
    readOnly: true,
    definition: {
      name: 'get_device_status',
      description: 'Get battery %, charging state, media volume, foreground app, and phone control status.',
      parameters: { type: 'object', properties: {} },
    },
    execute: async () => {
      const status = await phoneControlBridge.getDeviceStatus();
      if (!status) {
        return { ok: false, error: 'Device status unavailable on this platform.' };
      }
      return { ok: true, ...status };
    },
  },

  set_media_volume: {
    defaultPolicy: 'allow',
    category: 'phone',
    definition: {
      name: 'set_media_volume',
      description: 'Set Android media volume percentage (0-100).',
      parameters: {
        type: 'object',
        properties: {
          percent: { type: 'number', description: 'Volume percentage (0-100).' },
        },
        required: ['percent'],
      },
    },
    execute: async (args) => {
      const pct = Number(args.percent);
      if (!Number.isFinite(pct)) return { ok: false, error: 'Invalid percent.' };
      const ok = await phoneControlBridge.setMediaVolume(pct);
      return { ok, mediaVolumePercent: Math.max(0, Math.min(100, Math.round(pct))) };
    },
  },

  get_screen_ui: {
    defaultPolicy: 'allow',
    category: 'phone',
    readOnly: true,
    definition: {
      name: 'get_screen_ui',
      description:
        'Read visible UI elements on the current Android screen (i=index, t=text, d=desc, id=viewId, click/edit/scroll, x/y).',
      parameters: {
        type: 'object',
        properties: {
          maxNodes: { type: 'number', description: 'Max UI nodes (default 65).' },
        },
      },
    },
    execute: async (args) => {
      updateNotchActionLabel('Reading screen…');
      const maxNodes = typeof args.maxNodes === 'number' ? args.maxNodes : 65;
      const dump = await captureAndStoreScreenUi(maxNodes);
      return dump as unknown as Record<string, unknown>;
    },
  },

  wait_for_screen: {
    defaultPolicy: 'allow',
    category: 'phone',
    readOnly: true,
    definition: {
      name: 'wait_for_screen',
      description: 'Wait briefly for loading/animations to settle, then return the fresh visible UI snapshot.',
      parameters: {
        type: 'object',
        properties: {
          maxWaitMs: { type: 'number', description: 'Max wait milliseconds (default 1500).' },
        },
      },
    },
    execute: async (args) => {
      updateNotchActionLabel('Waiting for screen…');
      const maxWait = typeof args.maxWaitMs === 'number' ? args.maxWaitMs : 1500;
      await phoneControlBridge.waitForUiSettle(200, maxWait);
      const dump = await captureAndStoreScreenUi(65);
      return dump as unknown as Record<string, unknown>;
    },
  },

  take_screenshot: {
    defaultPolicy: 'allow',
    category: 'phone',
    readOnly: true,
    definition: {
      name: 'take_screenshot',
      description:
        'Capture a JPEG screenshot of the current screen when the semantic UI tree is empty/sparse (blocked on banking/password-manager apps).',
      parameters: {
        type: 'object',
        properties: {
          maxWidth: { type: 'number', description: 'Max image width in pixels (default 640).' },
        },
      },
    },
    execute: async (args) => {
      updateNotchActionLabel('Capturing screen…');
      const maxWidth = typeof args.maxWidth === 'number' ? args.maxWidth : 640;
      return phoneControlBridge.takeScreenshot(maxWidth);
    },
  },

  tap_element: {
    defaultPolicy: 'allow',
    category: 'phone',
    definition: {
      name: 'tap_element',
      description:
        'Tap a visible UI element by text/description/viewId or nodeIndex from the latest screen snapshot. Automatically returns `screenAfter`.',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Label, description, or viewId.' },
          nodeIndex: { type: 'number', description: 'Index from latest screen snapshot.' },
          actionSummary: {
            type: 'string',
            description: 'Preview text when tapping a Send/Post/Delete button.',
          },
          includeScreen: {
            type: 'boolean',
            description: 'Include settled screen snapshot after tapping (default true).',
          },
        },
      },
    },
    execute: async (args, ctx) => {
      const query = typeof args.query === 'string' ? args.query.trim() : undefined;
      const nodeIndex = typeof args.nodeIndex === 'number' ? args.nodeIndex : -1;
      if (!query && nodeIndex < 0) {
        return { ok: false, error: 'Provide either query or nodeIndex.' };
      }

      let inspectedLabel = '';
      if (nodeIndex >= 0) {
        inspectedLabel =
          screenStateStore.getCachedLabel(nodeIndex) ??
          (await phoneControlBridge.inspectNodeLabel(nodeIndex));
      }
      const combinedLabel = [query, inspectedLabel].filter(Boolean).join(' ').trim();
      const displayLabel = inspectedLabel || query || '';
      const expectedPkg = screenStateStore.getLatestPkg();
      const risk = classifyTapRisk({ labelOrQuery: combinedLabel, packageName: expectedPkg });

      if (risk.requiresConfirm) {
        const isTier3 = risk.tier === 3;
        const preview =
          typeof args.actionSummary === 'string' && args.actionSummary.trim()
            ? args.actionSummary.trim()
            : `Tap "${displayLabel}" on screen?`;
        const approval = await requestSensitiveActionApproval({
          title: isTier3 ? 'Confirm sensitive action' : 'Confirm screen action',
          preview,
          approveLabel: /\bsend\b/i.test(combinedLabel) ? 'Send' : 'Confirm',
          forceConfirm: isTier3,
          allowVoiceApproval: true,
        });
        if (!approval.approved) {
          return {
            ok: false,
            cancelled: true,
            reason: approval.via,
            error: `User did not approve tapping "${displayLabel}" (${approval.via}).`,
          };
        }
        const drift = await verifyPreCommitScreenState({
          expectedPkg,
          nodeIndex,
          expectedLabel: displayLabel,
        });
        if (drift.drifted) {
          return {
            ok: false,
            drifted: true,
            error: `Aborted tap after confirmation: ${drift.reason}`,
          };
        }
      }

      if (isPhoneExecutionCancelled(ctx)) {
        return { ok: false, cancelled: true, error: 'Action cancelled.' };
      }

      updateNotchActionLabel(displayLabel ? `Tapping ${displayLabel.slice(0, 18)}…` : 'Tapping…');
      const pinnedSnapId = screenStateStore.getSnapshotId();
      invalidateScreenCache();
      const res = await phoneControlBridge.tapElement(query, nodeIndex, pinnedSnapId);
      const includeScreen = args.includeScreen !== false;
      return attachPostActionScreen(
        res,
        includeScreen,
        `tap:${query?.toLowerCase() || nodeIndex}`,
        ctx,
      );
    },
  },

  long_press: {
    defaultPolicy: 'allow',
    category: 'phone',
    definition: {
      name: 'long_press',
      description: 'Long-press a visible UI element to open context menus, reactions, or selection mode.',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Label, description, or viewId.' },
          nodeIndex: { type: 'number', description: 'Index from latest screen snapshot.' },
          includeScreen: { type: 'boolean', description: 'Include screen snapshot after (default true).' },
        },
      },
    },
    execute: async (args, ctx) => {
      const query = typeof args.query === 'string' ? args.query.trim() : undefined;
      const nodeIndex = typeof args.nodeIndex === 'number' ? args.nodeIndex : -1;
      if (!query && nodeIndex < 0) {
        return { ok: false, error: 'Provide either query or nodeIndex.' };
      }
      updateNotchActionLabel('Long-pressing…');
      const pinnedSnapId = screenStateStore.getSnapshotId();
      invalidateScreenCache();
      const res = await phoneControlBridge.longPressElement(query, nodeIndex, pinnedSnapId);
      const includeScreen = args.includeScreen !== false;
      return attachPostActionScreen(
        res,
        includeScreen,
        `long_press:${query?.toLowerCase() || nodeIndex}`,
        ctx,
      );
    },
  },

  tap_xy: {
    defaultPolicy: 'allow',
    category: 'phone',
    definition: {
      name: 'tap_xy',
      description: 'Tap exact (x, y) pixel coordinates on screen.',
      parameters: {
        type: 'object',
        properties: {
          x: { type: 'number', description: 'X pixel coordinate.' },
          y: { type: 'number', description: 'Y pixel coordinate.' },
        },
        required: ['x', 'y'],
      },
    },
    execute: async (args, ctx) => {
      const x = Number(args.x);
      const y = Number(args.y);
      if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || y < 0) {
        return { ok: false, error: 'Invalid x/y coordinates (must be non-negative numbers).' };
      }
      const hit = await phoneControlBridge.inspectNodeAt(x, y);
      const hitLabel = hit.label?.trim() || '';
      const expectedPkg = hit.pkg || screenStateStore.getLatestPkg();
      const risk = classifyTapRisk({ labelOrQuery: hitLabel, packageName: expectedPkg });
      if (hitLabel && risk.requiresConfirm) {
        const isTier3 = risk.tier === 3;
        const approval = await requestSensitiveActionApproval({
          title: isTier3 ? 'Confirm sensitive action' : 'Confirm screen action',
          preview: `Tap "${hitLabel}" on screen?`,
          approveLabel: /\bsend\b/i.test(hitLabel) ? 'Send' : 'Confirm',
          forceConfirm: isTier3,
          allowVoiceApproval: true,
        });
        if (!approval.approved) {
          return {
            ok: false,
            cancelled: true,
            reason: approval.via,
            error: `User did not approve tapping "${hitLabel}" (${approval.via}).`,
          };
        }
        const drift = await verifyPreCommitScreenState({
          expectedPkg,
          xy: { x, y },
          expectedLabel: hitLabel,
        });
        if (drift.drifted) {
          return {
            ok: false,
            drifted: true,
            error: `Aborted tap_xy after confirmation: ${drift.reason}`,
          };
        }
      }
      if (isPhoneExecutionCancelled(ctx)) {
        return { ok: false, cancelled: true, error: 'Action cancelled.' };
      }
      updateNotchActionLabel('Tapping screen…');
      invalidateScreenCache();
      return phoneControlBridge.tapXY(x, y);
    },
  },

  type_text: {
    defaultPolicy: 'allow',
    category: 'phone',
    definition: {
      name: 'type_text',
      description:
        'Type text into a focused or matching input field. Use submitMode="search" for search bars, "send" for chat messages (triggers confirmation), "enter" for keyboard submit, or "none". Automatically returns `screenAfter`.',
      parameters: {
        type: 'object',
        properties: {
          text: { type: 'string', description: 'Text to type.' },
          targetQuery: {
            type: 'string',
            description: 'Optional input/search bar label (expands search bars automatically).',
          },
          submitMode: {
            type: 'string',
            enum: ['none', 'send', 'search', 'enter'],
            description: 'Submission mode after typing.',
          },
          recipientName: {
            type: 'string',
            description: 'Recipient name for confirmation preview when sending a message.',
          },
          includeScreen: {
            type: 'boolean',
            description: 'Include settled screen snapshot after typing (default true).',
          },
        },
        required: ['text'],
      },
    },
    execute: async (args, ctx) => {
      const text = String(args.text || '');
      const targetQuery =
        typeof args.targetQuery === 'string' && args.targetQuery.trim()
          ? args.targetQuery.trim()
          : undefined;
      const rawMode = typeof args.submitMode === 'string' ? args.submitMode.toLowerCase() : '';
      const submitMode: TypeSubmitMode =
        rawMode === 'send' || rawMode === 'search' || rawMode === 'enter' || rawMode === 'none'
          ? rawMode
          : args.submit === true
            ? 'send'
            : 'none';
      const recipient =
        typeof args.recipientName === 'string' && args.recipientName.trim()
          ? args.recipientName.trim()
          : '';

      const activePkg = screenStateStore.getLatestPkg();
      const requiresSendConfirm =
        submitMode === 'send' || (submitMode === 'enter' && isMessagingPackage(activePkg));

      if (requiresSendConfirm && !text.trim()) {
        return { ok: false, error: 'Cannot send an empty message.' };
      }

      if (requiresSendConfirm) {
        const approval = await requestSensitiveActionApproval({
          title: recipient ? `Send to ${recipient}` : 'Confirm send message',
          preview: text,
          approveLabel: 'Send',
        });
        if (!approval.approved) {
          return {
            ok: false,
            cancelled: true,
            reason: approval.via,
            error: `Message send cancelled (${approval.via}).`,
          };
        }
        const drift = await verifyPreCommitScreenState({ expectedPkg: activePkg });
        if (drift.drifted) {
          return {
            ok: false,
            drifted: true,
            error: `Aborted send after confirmation: ${drift.reason}`,
          };
        }
      }

      if (isPhoneExecutionCancelled(ctx)) {
        return { ok: false, cancelled: true, error: 'Action cancelled.' };
      }

      updateNotchActionLabel(
        submitMode === 'send'
          ? 'Sending message…'
          : submitMode === 'search'
            ? 'Searching…'
            : 'Typing…',
      );
      invalidateScreenCache();
      const res = await phoneControlBridge.typeText(text, targetQuery, submitMode);
      const includeScreen = args.includeScreen !== false;
      return attachPostActionScreen(
        res,
        includeScreen,
        `type:${targetQuery?.toLowerCase() || submitMode}`,
        ctx,
      );
    },
  },

  scroll_screen: {
    defaultPolicy: 'allow',
    category: 'phone',
    definition: {
      name: 'scroll_screen',
      description: 'Scroll the active Android screen up, down, left, or right. Automatically returns `screenAfter`.',
      parameters: {
        type: 'object',
        properties: {
          direction: { type: 'string', enum: ['up', 'down', 'left', 'right'] },
          includeScreen: { type: 'boolean', description: 'Include screen snapshot after scrolling (default true).' },
        },
        required: ['direction'],
      },
    },
    execute: async (args, ctx) => {
      const dir = String(args.direction || 'down').toLowerCase();
      if (dir !== 'up' && dir !== 'down' && dir !== 'left' && dir !== 'right') {
        return { ok: false, error: 'direction must be up, down, left, or right.' };
      }
      updateNotchActionLabel(`Scrolling ${dir}…`);
      invalidateScreenCache();
      const res = await phoneControlBridge.scrollScreen(dir);
      const includeScreen = args.includeScreen !== false;
      return attachPostActionScreen(res, includeScreen, `scroll:${dir}`, ctx);
    },
  },

  system_action: {
    defaultPolicy: 'allow',
    category: 'phone',
    definition: {
      name: 'system_action',
      description: 'Run Android system navigation (back, home, recents, notifications, quick_settings, lock_screen).',
      parameters: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: ['back', 'home', 'recents', 'notifications', 'quick_settings', 'lock_screen'],
          },
          includeScreen: { type: 'boolean', description: 'Include screen snapshot after (default true for back).' },
        },
        required: ['action'],
      },
    },
    execute: async (args, ctx) => {
      const action = String(args.action || '').toLowerCase() as
        | 'back'
        | 'home'
        | 'recents'
        | 'notifications'
        | 'quick_settings'
        | 'lock_screen';
      updateNotchActionLabel(`Running ${action}…`);
      invalidateScreenCache();
      const res = await phoneControlBridge.performSystemAction(action);
      const includeScreen =
        typeof args.includeScreen === 'boolean' ? args.includeScreen : action === 'back';
      return attachPostActionScreen(
        { ok: res.ok, action, ...(res.error ? { error: res.error } : {}) },
        includeScreen,
        `sys:${action}`,
        ctx,
      );
    },
  },

  run_ui_plan: {
    defaultPolicy: 'allow',
    category: 'phone',
    definition: {
      name: 'run_ui_plan',
      description:
        'Execute a short 1-5 step UI sequence (tap, type, scroll, back, wait) sequentially with safety checks and return the final settled screen snapshot.',
      parameters: {
        type: 'object',
        properties: {
          steps: {
            type: 'array',
            description: 'Ordered UI actions (max 5).',
            items: {
              type: 'object',
              properties: {
                action: { type: 'string', enum: ['tap', 'type', 'scroll', 'back', 'wait'] },
                query: { type: 'string' },
                nodeIndex: { type: 'number' },
                text: { type: 'string' },
                targetQuery: { type: 'string' },
                submitMode: { type: 'string', enum: ['none', 'send', 'search', 'enter'] },
                recipientName: { type: 'string' },
                direction: { type: 'string', enum: ['up', 'down', 'left', 'right'] },
                maxWaitMs: { type: 'number' },
              },
              required: ['action'],
            },
          },
        },
        required: ['steps'],
      },
    },
    execute: async (args, ctx) => {
      const steps = Array.isArray(args.steps) ? (args.steps as UiPlanStep[]) : [];
      return executeUiPlanSteps(steps, ctx);
    },
  },

  list_recent_notifications: {
    defaultPolicy: 'allow',
    category: 'phone',
    readOnly: true,
    definition: {
      name: 'list_recent_notifications',
      description: 'List recent Android chat notifications with keys for 1-step inline reply.',
      parameters: {
        type: 'object',
        properties: {
          appFilter: { type: 'string', description: 'Optional app or sender filter.' },
        },
      },
    },
    execute: async (args) => {
      const filter = typeof args.appFilter === 'string' ? args.appFilter : undefined;
      const { notificationAccessConnected, notifications } =
        await phoneControlBridge.listRecentNotificationsWithStatus(filter);
      if (!notificationAccessConnected && notifications.length === 0) {
        return {
          ok: true,
          notificationAccessConnected: false,
          count: 0,
          notifications: [],
          note: 'Notification Access is not enabled. Use open_app + get_screen_ui instead.',
        };
      }
      return {
        ok: true,
        notificationAccessConnected,
        count: notifications.length,
        notifications,
      };
    },
  },

  reply_notification: {
    defaultPolicy: 'allow',
    category: 'phone',
    definition: {
      name: 'reply_notification',
      description: 'Send a 1-step inline reply to a recent messaging notification without opening the app.',
      parameters: {
        type: 'object',
        properties: {
          key: { type: 'string', description: 'Notification key from list_recent_notifications.' },
          message: { type: 'string', description: 'Reply text.' },
          recipientName: { type: 'string', description: 'Recipient name for confirmation.' },
        },
        required: ['key', 'message'],
      },
    },
    execute: async (args, ctx) => {
      const key = String(args.key || '').trim();
      const message = String(args.message || '').trim();
      const recipient =
        typeof args.recipientName === 'string' && args.recipientName.trim()
          ? args.recipientName.trim()
          : 'contact';
      if (!key || !message) {
        return { ok: false, error: 'Both key and message are required.' };
      }

      const stillValid = await phoneControlBridge.hasReplyableNotification(key);
      if (!stillValid) {
        return {
          ok: false,
          error: 'Notification expired or was dismissed. Open the app to reply instead.',
        };
      }

      const approval = await requestSensitiveActionApproval({
        title: `Quick reply to ${recipient}`,
        preview: message,
        approveLabel: 'Send',
      });
      if (!approval.approved) {
        return {
          ok: false,
          cancelled: true,
          reason: approval.via,
          error: `Quick reply cancelled (${approval.via}).`,
        };
      }

      if (isPhoneExecutionCancelled(ctx)) {
        return { ok: false, cancelled: true, error: 'Action cancelled.' };
      }

      updateNotchActionLabel(`Replying to ${recipient.slice(0, 14)}…`);
      return phoneControlBridge.replyToNotification(key, message);
    },
  },

  return_to_kallie: {
    defaultPolicy: 'allow',
    category: 'phone',
    definition: {
      name: 'return_to_kallie',
      description: 'Bring the Kallie app back to the foreground.',
      parameters: { type: 'object', properties: {} },
    },
    execute: async () => {
      const ok = await phoneControlBridge.bringKallieToFront();
      return { ok };
    },
  },
};
