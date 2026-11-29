#!/usr/bin/env bash
set +e

APK_PATH="${1:-app-test.apk}"
PKG="com.kallie.app"
A11Y_SERVICE="${PKG}/${PKG}.KallieAccessibilityService"
NOTIF_LISTENER="${PKG}/${PKG}.KallieNotificationListener"

dismiss_system_dialogs() {
  for i in 1 2 3; do
    adb shell uiautomator dump /sdcard/sys_dump.xml >/dev/null 2>&1 || true
    adb pull /sdcard/sys_dump.xml sys_dump.xml >/dev/null 2>&1 || true
    python3 - <<'PYEOF'
import re, subprocess, xml.etree.ElementTree as ET
try:
    root = ET.parse('sys_dump.xml').getroot()
    for node in root.iter('node'):
        txt = node.attrib.get('text', '').strip().lower()
        rid = node.attrib.get('resource-id', '')
        if txt in ('close app', 'wait', 'allow', 'while using the app', 'only this time') or 'permission_allow' in rid or 'aerr_close' in rid:
            m = re.match(r'\[(\d+),(\d+)\]\[(\d+),(\d+)\]', node.attrib.get('bounds', ''))
            if m:
                x1, y1, x2, y2 = map(int, m.groups())
                print(f"Dismissing/allowing dialog button '{txt}' ({rid}) at {(x1+x2)//2},{(y1+y2)//2}")
                subprocess.run(['adb', 'shell', 'input', 'tap', str((x1+x2)//2), str((y1+y2)//2)])
                raise SystemExit(0)
    raise SystemExit(1)
except SystemExit as e:
    raise e
except Exception:
    raise SystemExit(1)
PYEOF
    if [ $? -ne 0 ]; then
      break
    fi
    sleep 2
  done
}

grant_phone_control_permissions() {
  echo "=== Pre-granting runtime, overlay, accessibility & notification listener permissions ==="
  adb shell pm grant "${PKG}" android.permission.RECORD_AUDIO >/dev/null 2>&1 || true
  adb shell pm grant "${PKG}" android.permission.POST_NOTIFICATIONS >/dev/null 2>&1 || true
  adb shell appops set "${PKG}" SYSTEM_ALERT_WINDOW allow >/dev/null 2>&1 || true
  adb shell appops set "${PKG}" ACCESS_RESTRICTED_SETTINGS allow >/dev/null 2>&1 || true

  # Register AccessibilityService & NotificationListenerService for automated phone control verification
  EXISTING_A11Y=$(adb shell settings get secure enabled_accessibility_services 2>/dev/null | tr -d '\r')
  if [ -z "${EXISTING_A11Y}" ] || [ "${EXISTING_A11Y}" = "null" ]; then
    adb shell settings put secure enabled_accessibility_services "${A11Y_SERVICE}" >/dev/null 2>&1 || true
  elif [[ "${EXISTING_A11Y}" != *"${A11Y_SERVICE}"* ]]; then
    adb shell settings put secure enabled_accessibility_services "${EXISTING_A11Y}:${A11Y_SERVICE}" >/dev/null 2>&1 || true
  fi
  adb shell settings put secure accessibility_enabled 1 >/dev/null 2>&1 || true
  adb shell cmd notification allow_listener "${NOTIF_LISTENER}" >/dev/null 2>&1 || true
}

echo "=== Device ABI & Android Version ==="
adb shell getprop ro.product.cpu.abilist
adb shell getprop ro.build.version.release
adb shell getprop ro.build.version.sdk

echo "=== Installing APK: ${APK_PATH} ==="
adb install -r "${APK_PATH}"
INSTALL_CODE=$?
echo "INSTALL_EXIT_CODE=${INSTALL_CODE}"
if [ "${INSTALL_CODE}" -ne 0 ]; then
  echo "RESULT: FAILED_TO_INSTALL"
  exit 1
fi

grant_phone_control_permissions

echo "=== Clearing logcat and launching ${PKG} (Serverless Local-First v0.2.0) ==="
adb logcat -c
adb shell monkey -p "${PKG}" -c android.intent.category.LAUNCHER 1
sleep 10
dismiss_system_dialogs

PID=$(adb shell pidof "${PKG}" | tr -d '\r')
echo "PID_AFTER_LAUNCH='${PID}'"
adb exec-out screencap -p > emulator-screen-launch.png || true

if [ -n "${PID}" ]; then
  echo "=== Verifying AccessibilityService & Overlay Binding ==="
  adb shell dumpsys accessibility | grep -E "KallieAccessibilityService|enabledServices|boundServices" | head -n 12 || true
  adb shell appops get "${PKG}" SYSTEM_ALERT_WINDOW || true

  echo "=== Testing backgrounded transition & cold relaunch ==="
  adb shell input keyevent KEYCODE_HOME
  sleep 2
  adb shell am force-stop "${PKG}"
  sleep 2
  adb shell monkey -p "${PKG}" -c android.intent.category.LAUNCHER 1
  sleep 8
  dismiss_system_dialogs
  sleep 4
  PID_RELAUNCH=$(adb shell pidof "${PKG}" | tr -d '\r')
  echo "PID_AFTER_RELAUNCH='${PID_RELAUNCH}'"
  adb exec-out screencap -p > emulator-screen-relaunch.png || true

  if [ -n "${PID_RELAUNCH}" ]; then
    echo "=== Verifying native WorkManager & AlarmManager registration ==="
    adb shell dumpsys alarm | grep -E "${PKG}|FIRE_LOCAL_REMINDER" | head -n 10 || true
  fi
fi

echo "=== Process & Focused Window Check ==="
FINAL_PID=$(adb shell pidof "${PKG}" | tr -d '\r')
echo "FINAL_PID='${FINAL_PID}'"
adb shell dumpsys window | grep -E "mCurrentFocus|mFocusedApp" || true

echo "=== Full Crash / Fatal / Runtime / Calling / PhoneControl Logcat ==="
adb logcat -d -v time > full-logcat.txt
grep -E "(FATAL EXCEPTION|AndroidRuntime|ReactNativeJS|com\.kallie\.app|KallieIncomingCall|KallieScheduleAlarmReceiver|KallieCallForegroundService|KallieCallStateStore|KallieDirectAudio|KalliePhoneControl|KallieAccessibility|KallieNotch|KallieHeadlessKeepAlive|KallieAutomationFgs|SoLoader|UnsatisfiedLinkError|ExpoUpdates|ErrorRecovery|libc|SecurityException|IllegalArgumentException|ActivityNotFoundException|MissingForegroundServiceTypeException|ForegroundServiceDidNotStartInTimeException|Process ${PKG}|WIN DEATH|Force finishing activity|Caused by:|^\s+at com\.kallie)" full-logcat.txt | grep -vE "(AiAiAutofill|AppOps|RuntimeInit|uiautomator|monkey|Access denied finding property)" | tail -n 250

if [ -z "${FINAL_PID}" ]; then
  echo "RESULT: CRASHED (process ${PKG} died)"
  exit 1
fi

if grep -q "FATAL EXCEPTION" full-logcat.txt; then
  echo "RESULT: FATAL_EXCEPTION_IN_LOGCAT"
  exit 1
fi

echo "RESULT: APP_RUNNING_OK (PID=${FINAL_PID})"
exit 0
