#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import {
  BRIDGE_DIR,
  buildEnv,
  findAndroidHome,
  findJavaHome,
  MOBILE_DIR,
  REPO_ROOT,
} from '../lib/env.mjs';
import { runParallel } from '../lib/runner.mjs';

const flags = new Set(process.argv.slice(2));
const skipNative = flags.has('--skip-native');
const requireNative = flags.has('--require-native');

const env = buildEnv();
const hasNativeToolchain = Boolean(findJavaHome() && findAndroidHome());
const androidDirExists = fs.existsSync(path.join(MOBILE_DIR, 'android'));

const tasks = [
  {
    name: 'mobile-js',
    command: 'npm',
    args: ['test'],
    cwd: MOBILE_DIR,
  },
  {
    name: 'bridge',
    command: 'npm',
    args: ['test'],
    cwd: BRIDGE_DIR,
  },
];

if (skipNative) {
  tasks.push({
    name: 'mobile-kotlin',
    run: async () => ({ ok: true, skipped: true, reason: '--skip-native flag set' }),
  });
} else if (!hasNativeToolchain || !androidDirExists) {
  const reason = !hasNativeToolchain
    ? 'JDK 17 / Android SDK not detected'
    : 'apps/mobile/android not generated yet (run mobile:apk-fast first)';
  tasks.push({
    name: 'mobile-kotlin',
    run: async () => ({ ok: !requireNative, skipped: !requireNative, reason }),
  });
} else {
  tasks.push({
    name: 'mobile-kotlin',
    command: process.execPath,
    args: [path.join(REPO_ROOT, 'scripts', 'mobile', 'androidCli.mjs'), 'test-native'],
    cwd: REPO_ROOT,
  });
}

const { ok } = await runParallel(tasks, {
  title: 'Running all test suites in parallel',
  env,
});

process.exit(ok ? 0 : 1);
