import { AppRegistry, DeviceEventEmitter, Platform } from 'react-native';

const HEADLESS_TASK_KEY = 'KallieBackgroundKeepAlive';
const HEADLESS_STOP_EVENT = 'KallieBackgroundKeepAliveStop';

let registered = false;

/**
 * Registers the lightweight HeadlessJS task invoked by native KallieHeadlessKeepAlive.kt
 * so React Native's JavaTimerManager keeps JS timers running while Kallie is backgrounded
 * during an active voice call or cross-app automation.
 *
 * Each task instance stays pending until native emits KallieBackgroundKeepAliveStop
 * for its sessionToken, preventing premature HeadlessJsTask finish and promise leaks.
 */
export function registerKallieHeadlessKeepAliveTask(): void {
  if (registered || Platform.OS !== 'android') return;
  registered = true;

  AppRegistry.registerHeadlessTask(HEADLESS_TASK_KEY, () => {
    return (taskData?: { sessionToken?: number }) => {
      const targetToken =
        typeof taskData?.sessionToken === 'number' ? taskData.sessionToken : null;

      return new Promise<void>((resolve) => {
        let settled = false;
        const finish = () => {
          if (settled) return;
          settled = true;
          sub.remove();
          resolve();
        };

        const sub = DeviceEventEmitter.addListener(
          HEADLESS_STOP_EVENT,
          (payload?: { sessionToken?: number }) => {
            if (
              targetToken === null ||
              typeof payload?.sessionToken !== 'number' ||
              payload.sessionToken >= targetToken
            ) {
              finish();
            }
          },
        );
      });
    };
  });
}

registerKallieHeadlessKeepAliveTask();
