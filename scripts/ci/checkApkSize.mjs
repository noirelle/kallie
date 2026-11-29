#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DEFAULT_MAX_MB = Number(process.env.KALLIE_MAX_APK_MB || 18);

export function checkApkSize(apkPath, maxMB = DEFAULT_MAX_MB) {
  if (!apkPath || !fs.existsSync(apkPath)) {
    throw new Error(`APK not found: ${apkPath}`);
  }
  const bytes = fs.statSync(apkPath).size;
  const sizeMB = Number((bytes / (1024 * 1024)).toFixed(2));
  const ok = sizeMB <= maxMB;

  console.log(`APK Size Check: ${path.basename(apkPath)} = ${sizeMB} MB (budget: <= ${maxMB} MB) -> ${ok ? 'OK' : 'EXCEEDED'}`);
  return { ok, bytes, sizeMB, maxMB };
}

const isDirectRun =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isDirectRun) {
  const apkPath = process.argv[2];
  const maxArg = process.argv.find((a) => a.startsWith('--max-mb='));
  const maxMB = maxArg ? Number(maxArg.split('=')[1]) : DEFAULT_MAX_MB;

  if (!apkPath) {
    console.error('Usage: node scripts/ci/checkApkSize.mjs <path-to-apk> [--max-mb=18]');
    process.exit(1);
  }

  try {
    const res = checkApkSize(apkPath, maxMB);
    process.exit(res.ok ? 0 : 1);
  } catch (err) {
    console.error(err.message);
    process.exit(1);
  }
}
