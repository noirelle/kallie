#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { checkApkSize } from '../ci/checkApkSize.mjs';
import {
  ANDROID_PACKAGE,
  buildEnv,
  findAndroidHome,
  findJavaHome,
  IS_WIN,
  MOBILE_DIR,
  probe,
  REPO_ROOT,
  runCommand,
} from '../lib/env.mjs';
import {
  computePrebuildFingerprint,
  readStoredPrebuildFingerprint,
  writePrebuildFingerprint,
} from '../lib/fsSync.mjs';
import { formatDuration } from '../lib/runner.mjs';
import { syncNativeTemplates } from './syncNative.mjs';

const ANDROID_DIR = path.join(MOBILE_DIR, 'android');
const GRADLEW = IS_WIN ? 'gradlew.bat' : './gradlew';

function hasConnectedDevice(env) {
  const res = probe('adb', ['devices'], { env });
  if (!res.ok) return false;
  return res.stdout
    .split(/\r?\n/)
    .slice(1)
    .some((line) => /\tdevice\b/.test(line));
}

async function ensureAndroidReady(env, options = {}) {
  const forceClean = Boolean(options.clean);
  const archs = options.archs || process.env.EXPO_ANDROID_ARCHS || 'arm64-v8a';
  const currentFp = computePrebuildFingerprint(MOBILE_DIR, archs);
  const storedFp = readStoredPrebuildFingerprint(MOBILE_DIR);
  const androidExists = fs.existsSync(ANDROID_DIR);

  if (forceClean) {
    console.log('Running clean expo prebuild (--clean requested)...');
    const code = await runCommand('npx', ['expo', 'prebuild', '--platform', 'android', '--clean', '--no-install'], {
      cwd: MOBILE_DIR,
      env: { ...env, EXPO_ANDROID_ARCHS: archs },
    });
    if (code !== 0) return code;
    writePrebuildFingerprint(MOBILE_DIR, currentFp);
    return 0;
  }

  if (!androidExists) {
    console.log('android/ directory not found; running initial expo prebuild...');
    const code = await runCommand('npx', ['expo', 'prebuild', '--platform', 'android', '--no-install'], {
      cwd: MOBILE_DIR,
      env: { ...env, EXPO_ANDROID_ARCHS: archs },
    });
    if (code !== 0) return code;
    writePrebuildFingerprint(MOBILE_DIR, currentFp);
    return 0;
  }

  if (storedFp !== currentFp) {
    console.log('Native config/dependencies changed; running incremental expo prebuild (preserving Gradle & CMake caches)...');
    const code = await runCommand('npx', ['expo', 'prebuild', '--platform', 'android', '--no-install'], {
      cwd: MOBILE_DIR,
      env: { ...env, EXPO_ANDROID_ARCHS: archs },
    });
    if (code !== 0) return code;
    writePrebuildFingerprint(MOBILE_DIR, currentFp);
    return 0;
  }

  syncNativeTemplates();
  return 0;
}

async function cmdDoctor() {
  const env = buildEnv();
  const javaHome = findJavaHome();
  const androidHome = findAndroidHome();

  console.log('=== Kallie Mobile Android Dev Doctor ===\n');
  console.log(`OS:           ${process.platform} (${os.arch()})`);
  console.log(`JAVA_HOME:    ${javaHome || 'NOT FOUND'}`);
  console.log(`ANDROID_HOME: ${androidHome || 'NOT FOUND'}\n`);

  const checks = [
    ['JDK 17 (java)', 'java', ['-version']],
    ['ADB', 'adb', ['version']],
    ['scrcpy', 'scrcpy', ['--version']],
  ];

  let allOk = Boolean(javaHome && androidHome);
  for (const [label, bin, args] of checks) {
    const res = probe(bin, args, { env });
    const firstLine = res.output.split(/\r?\n/).find((l) => l.trim()) || 'not found';
    console.log(`[${res.ok ? 'OK' : 'MISSING'}] ${label}: ${firstLine}`);
    if (!res.ok) allOk = false;
  }

  console.log('\nConnected Android Devices (adb devices):');
  const devRes = probe('adb', ['devices', '-l'], { env });
  console.log(devRes.output || 'Unable to query adb devices');

  if (!allOk) {
    console.log('\nSome tools are missing. Reopen your terminal if they were just installed.');
    process.exit(1);
  }
}

async function cmdSyncNative() {
  const { skipped } = syncNativeTemplates();
  process.exit(skipped ? 1 : 0);
}

async function cmdBuild(flags) {
  const env = buildEnv();
  const prepCode = await ensureAndroidReady(env, { clean: flags.has('--clean') });
  if (prepCode !== 0) process.exit(prepCode);

  probe('adb', ['reverse', 'tcp:8081', 'tcp:8081'], { env });
  const code = await runCommand('npx', ['expo', 'run:android'], { cwd: MOBILE_DIR, env });
  process.exit(code);
}

async function cmdApkFast(flags) {
  const started = Date.now();
  const env = buildEnv();
  const archs = process.env.EXPO_ANDROID_ARCHS || 'arm64-v8a';
  const noInstall = flags.has('--no-install');

  const prepCode = await ensureAndroidReady(env, { clean: flags.has('--clean'), archs });
  if (prepCode !== 0) process.exit(prepCode);

  console.log('\nCompiling fast incremental debug APK (no R8, Gradle build cache enabled)...');
  const gradleArgs = [
    'app:assembleDebug',
    '-x',
    'lint',
    '-x',
    'test',
    '--build-cache',
    `-PreactNativeArchitectures=${archs}`,
  ];
  let code = await runCommand(GRADLEW, gradleArgs, { cwd: ANDROID_DIR, env });
  if (code !== 0) process.exit(code);

  const apkPath = path.join(ANDROID_DIR, 'app', 'build', 'outputs', 'apk', 'debug', 'app-debug.apk');
  if (!fs.existsSync(apkPath)) {
    console.error('Debug APK not found at:', apkPath);
    process.exit(1);
  }

  const sizeMB = (fs.statSync(apkPath).size / (1024 * 1024)).toFixed(2);
  console.log(`\nBuilt Debug APK: ${apkPath} (${sizeMB} MB) in ${formatDuration(Date.now() - started)}`);

  if (!noInstall) {
    if (hasConnectedDevice(env)) {
      console.log('Installing Debug APK onto connected Android device...');
      code = await runCommand('adb', ['install', '-r', apkPath], { cwd: MOBILE_DIR, env });
      if (code !== 0) process.exit(code);
      probe('adb', ['reverse', 'tcp:8081', 'tcp:8081'], { env });
      console.log('Installed & Metro port reversed (tcp:8081). Run "npm run mobile:dev" for instant HMR.');
    } else {
      console.log('No connected ADB device detected — skipping install.');
    }
  }
  process.exit(0);
}

async function cmdReleaseLocal(flags) {
  const started = Date.now();
  const env = buildEnv();
  const archs = process.env.EXPO_ANDROID_ARCHS || 'arm64-v8a';
  const noInstall = flags.has('--no-install');

  console.log('1/3 Preparing Android project (incremental by default; pass --clean for cold rebuild)...');
  const prepCode = await ensureAndroidReady(env, { clean: flags.has('--clean'), archs });
  if (prepCode !== 0) process.exit(prepCode);

  console.log('\n2/3 Compiling optimized release APK (R8 + Gradle build cache)...');
  let code = await runCommand(
    GRADLEW,
    ['app:assembleRelease', '-x', 'lint', '-x', 'test', '--build-cache', `-PreactNativeArchitectures=${archs}`],
    { cwd: ANDROID_DIR, env },
  );
  if (code !== 0) process.exit(code);

  const apkPath = path.join(ANDROID_DIR, 'app', 'build', 'outputs', 'apk', 'release', 'app-release.apk');
  if (!fs.existsSync(apkPath)) {
    console.error('Release APK was not found at:', apkPath);
    process.exit(1);
  }

  const sizeCheck = checkApkSize(apkPath);
  console.log(`Built Release APK in ${formatDuration(Date.now() - started)}`);
  if (!sizeCheck.ok) {
    console.warn(`WARNING: Release APK exceeds budget (${sizeCheck.sizeMB} MB > ${sizeCheck.maxMB} MB)`);
  }

  if (!noInstall) {
    if (hasConnectedDevice(env)) {
      console.log('\n3/3 Installing onto connected Android device...');
      code = await runCommand('adb', ['install', '-r', apkPath], { cwd: MOBILE_DIR, env });
      process.exit(code);
    } else {
      console.log('\n3/3 No connected ADB device detected — skipping install.');
    }
  }
  process.exit(0);
}

async function cmdTestNative(flags) {
  const env = buildEnv();
  const prepCode = await ensureAndroidReady(env, { clean: flags.has('--clean') });
  if (prepCode !== 0) process.exit(prepCode);

  console.log('Running Android Kotlin unit tests (:app:testDebugUnitTest)...');
  const code = await runCommand(GRADLEW, [':app:testDebugUnitTest', '--build-cache'], {
    cwd: ANDROID_DIR,
    env,
  });
  process.exit(code);
}

async function waitForMetroAndLaunch(env, signal) {
  const deadline = Date.now() + 30_000;
  while (!signal.aborted && Date.now() < deadline) {
    try {
      const res = await fetch('http://127.0.0.1:8081/status');
      if (res.ok) {
        probe('adb', ['reverse', 'tcp:8081', 'tcp:8081'], { env });
        probe('adb', ['shell', 'monkey', '-p', ANDROID_PACKAGE, '-c', 'android.intent.category.LAUNCHER', '1'], {
          env,
        });
        return;
      }
    } catch {
      // Metro not listening yet
    }
    await new Promise((resolve) => setTimeout(resolve, 400));
  }
}

async function cmdDev() {
  const env = buildEnv();
  probe('adb', ['reverse', 'tcp:8081', 'tcp:8081'], { env });
  const abortController = new AbortController();
  void waitForMetroAndLaunch(env, abortController.signal);
  const code = await runCommand('npx', ['expo', 'start', '--localhost'], { cwd: MOBILE_DIR, env });
  abortController.abort();
  process.exit(code);
}

async function cmdInstallDebug() {
  const env = buildEnv();
  const tmpDir = path.join(os.tmpdir(), 'kallie-debug-apk');
  fs.rmSync(tmpDir, { recursive: true, force: true });
  fs.mkdirSync(tmpDir, { recursive: true });

  console.log('1/3 Downloading latest kallie-debug-apk artifact from GitHub Actions...');
  let code = await runCommand(
    'gh',
    ['run', 'download', '--name', 'kallie-debug-apk', '--dir', tmpDir],
    { cwd: REPO_ROOT, env },
  );
  if (code !== 0) {
    console.error('Could not download kallie-debug-apk. Trigger the workflow first: gh workflow run android-dev-apk.yml');
    process.exit(code);
  }

  const apkPath = path.join(tmpDir, 'kallie-debug.apk');
  console.log('\n2/3 Installing Debug APK onto connected Android phone...');
  probe('adb', ['uninstall', ANDROID_PACKAGE], { env });
  code = await runCommand('adb', ['install', '-r', apkPath], { cwd: MOBILE_DIR, env });
  if (code !== 0) process.exit(code);

  console.log('\n3/3 Forwarding Metro port (tcp:8081)...');
  probe('adb', ['reverse', 'tcp:8081', 'tcp:8081'], { env });
  console.log('Done! Run "npm run mobile:dev" for instant hot reload.');
  process.exit(0);
}

async function cmdLogs() {
  const env = buildEnv();
  probe('adb', ['logcat', '-c'], { env });
  console.log('Streaming Kallie Android logs (Ctrl+C to stop)...\n');
  const code = await runCommand(
    'adb',
    [
      'logcat',
      '-v',
      'time',
      '*:S',
      'ReactNativeJS:V',
      'AndroidRuntime:E',
      'KallieDirectAudio:D',
      'KallieWakeWord:D',
      'KalliePhoneControl:D',
      'KallieAccessibility:D',
      'KallieIncomingCall:D',
      'dev.expo.updates:I',
    ],
    { cwd: MOBILE_DIR, env },
  );
  process.exit(code);
}

async function cmdMirror() {
  const env = buildEnv();
  const code = await runCommand('scrcpy', ['--window-title', 'Kallie Android'], { cwd: MOBILE_DIR, env });
  process.exit(code);
}

const args = process.argv.slice(2);
const cmd = args.find((a) => !a.startsWith('-')) || 'doctor';
const flags = new Set(args.filter((a) => a.startsWith('-')));

const commands = {
  doctor: cmdDoctor,
  'sync-native': cmdSyncNative,
  build: cmdBuild,
  'apk-fast': cmdApkFast,
  dev: cmdDev,
  'install-debug': cmdInstallDebug,
  logs: cmdLogs,
  mirror: cmdMirror,
  'release-local': cmdReleaseLocal,
  'test-native': cmdTestNative,
};

if (!commands[cmd]) {
  console.error(`Unknown command "${cmd}". Available: ${Object.keys(commands).join(', ')}`);
  process.exit(1);
}

await commands[cmd](flags);
