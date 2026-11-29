#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { BRIDGE_DIR, MOBILE_DIR, REPO_ROOT, WEB_DIR } from '../lib/env.mjs';

const args = new Set(process.argv.slice(2));
const cleanAll = args.has('--all') || args.size === 0;
const cleanWeb = cleanAll || args.has('--web');
const cleanBridge = cleanAll || args.has('--bridge');
const cleanAndroid = args.has('--android') || args.has('--all');
const cleanAndroidBuildOnly = !cleanAndroid && (args.has('--android-build') || cleanAll);

const targets = [];

if (cleanWeb) {
  targets.push(
    path.join(WEB_DIR, '.next'),
    path.join(WEB_DIR, 'out'),
    path.join(WEB_DIR, 'tsconfig.tsbuildinfo'),
    path.join(WEB_DIR, '.tsbuildinfo'),
  );
}

if (cleanBridge) {
  targets.push(
    path.join(BRIDGE_DIR, 'dist'),
    path.join(BRIDGE_DIR, '.tsbuildinfo'),
  );
}

if (cleanAndroid) {
  targets.push(
    path.join(MOBILE_DIR, 'android'),
    path.join(MOBILE_DIR, '.expo'),
    path.join(MOBILE_DIR, '.tsbuildinfo'),
  );
} else if (cleanAndroidBuildOnly) {
  targets.push(
    path.join(MOBILE_DIR, 'android', 'app', 'build'),
    path.join(MOBILE_DIR, 'android', 'build'),
    path.join(MOBILE_DIR, '.tsbuildinfo'),
  );
}

let removed = 0;
for (const target of targets) {
  if (fs.existsSync(target)) {
    fs.rmSync(target, { recursive: true, force: true });
    console.log(`Removed ${path.relative(REPO_ROOT, target)}`);
    removed += 1;
  }
}

if (removed === 0) {
  console.log('Nothing to clean.');
} else {
  console.log(`\nCleaned ${removed} path(s).`);
}
