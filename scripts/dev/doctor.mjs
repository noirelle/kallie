#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  BRIDGE_DIR,
  buildEnv,
  findAndroidHome,
  findJavaHome,
  IS_WIN,
  MOBILE_DIR,
  probe,
  REPO_ROOT,
  WEB_DIR,
} from '../lib/env.mjs';

const args = new Set(process.argv.slice(2));
const env = buildEnv();

const totalRamGB = Math.round((os.totalmem() / (1024 ** 3)) * 10) / 10;
const cpuCount = os.cpus().length;
const javaHome = findJavaHome();
const androidHome = findAndroidHome();
const userGradleDir = path.join(os.homedir(), '.gradle');
const userGradleProps = path.join(userGradleDir, 'gradle.properties');

if (args.has('--fix-gradle')) {
  const recommendedHeap = totalRamGB >= 32 ? '6144m' : totalRamGB >= 16 ? '4096m' : '3072m';
  const lines = [
    '# Managed by Kallie scripts/dev/doctor.mjs --fix-gradle',
    `org.gradle.jvmargs=-Xmx${recommendedHeap} -XX:MaxMetaspaceSize=1024m -XX:+HeapDumpOnOutOfMemoryError`,
    'org.gradle.daemon=true',
    'org.gradle.parallel=true',
    'org.gradle.caching=true',
    'org.gradle.vfs.watch=true',
    'kotlin.incremental=true',
  ];
  fs.mkdirSync(userGradleDir, { recursive: true });
  fs.writeFileSync(userGradleProps, `${lines.join('\n')}\n`, 'utf8');
  console.log(`Wrote optimized user Gradle config to ${userGradleProps} (heap: ${recommendedHeap}).\n`);
}

console.log('=== Kallie Workspace & Build Doctor ===\n');
console.log(`OS / Hardware: ${process.platform} (${os.arch()}), ${cpuCount} CPUs, ${totalRamGB} GB RAM`);
console.log(`Node.js:       ${process.version}`);
console.log(`JAVA_HOME:     ${javaHome || 'NOT FOUND'}`);
console.log(`ANDROID_HOME:  ${androidHome || 'NOT FOUND'}\n`);

const checks = [
  ['npm', 'npm', ['-v'], true],
  ['JDK 17 (java)', 'java', ['-version'], true],
  ['ADB', 'adb', ['version'], true],
  ['GitHub CLI (gh)', 'gh', ['--version'], false],
  ['scrcpy', 'scrcpy', ['--version'], false],
  ['sccache / ccache', 'sccache', ['--version'], false],
];

let requiredOk = Boolean(javaHome && androidHome);
for (const [label, bin, checkArgs, required] of checks) {
  let res = probe(bin, checkArgs, { env });
  if (!res.ok && bin === 'sccache') {
    res = probe('ccache', ['--version'], { env });
  }
  const firstLine = res.output.split(/\r?\n/).find((l) => l.trim()) || 'not found';
  const tag = res.ok ? 'OK' : required ? 'MISSING' : 'OPTIONAL';
  console.log(`[${tag.padEnd(8)}] ${label.padEnd(18)} ${firstLine}`);
  if (!res.ok && required) requiredOk = false;
}

console.log('\n--- Build Acceleration Checks ---');
const hasUserGradle = fs.existsSync(userGradleProps);
console.log(
  `[${hasUserGradle ? 'OK      ' : 'TIP     '}] User Gradle props  ${
    hasUserGradle
      ? userGradleProps
      : `Not configured. Run "npm run doctor -- --fix-gradle" to tune heap for ${totalRamGB} GB RAM.`
  }`,
);

const androidGradleProps = path.join(MOBILE_DIR, 'android', 'gradle.properties');
if (fs.existsSync(androidGradleProps)) {
  const gpText = fs.readFileSync(androidGradleProps, 'utf8');
  const hasCaching = /org\.gradle\.caching\s*=\s*true/.test(gpText);
  console.log(
    `[${hasCaching ? 'OK      ' : 'WARN    '}] Project Gradle     org.gradle.caching=${hasCaching ? 'true' : 'missing'}`,
  );
} else {
  console.log('[INFO    ] Project Gradle     apps/mobile/android not generated yet (will optimize on first prebuild)');
}

// Lockfile drift check
const driftFiles = [
  path.join(WEB_DIR, 'pnpm-lock.yaml'),
  path.join(WEB_DIR, 'yarn.lock'),
  path.join(BRIDGE_DIR, 'pnpm-lock.yaml'),
  path.join(BRIDGE_DIR, 'yarn.lock'),
  path.join(MOBILE_DIR, 'pnpm-lock.yaml'),
  path.join(MOBILE_DIR, 'yarn.lock'),
].filter((p) => fs.existsSync(p));
console.log(
  `[${driftFiles.length === 0 ? 'OK      ' : 'WARN    '}] Lockfile Hygiene   ${
    driftFiles.length === 0 ? 'Clean (package-lock.json only)' : driftFiles.join(', ')
  }`,
);

if (IS_WIN) {
  const excludePaths = [REPO_ROOT, 'C:\\k_cxx', userGradleDir];
  const psCheck = probe(
    'powershell',
    [
      '-NoProfile',
      '-Command',
      '(Get-MpPreference).ExclusionPath -join ";"',
    ],
    { env },
  );
  const exclusions = (psCheck.stdout || '').toLowerCase();
  const missingExclusions = excludePaths.filter((p) => !exclusions.includes(p.toLowerCase()));

  if (!psCheck.ok || !psCheck.stdout) {
    console.log('[INFO    ] Windows Defender   Unable to read exclusions (requires elevated PowerShell to query).');
  } else if (missingExclusions.length === 0) {
    console.log('[OK      ] Windows Defender   Repo, C:\\k_cxx, and .gradle are excluded.');
  } else {
    console.log('[TIP     ] Windows Defender   Real-time scanning slows Gradle/Node builds by 30-50%.');
  }

  if (missingExclusions.length > 0 || !psCheck.ok) {
    const quoted = excludePaths.map((p) => `'${p}'`).join(', ');
    console.log(`           Admin PowerShell command to exclude build directories:`);
    console.log(`           Add-MpPreference -ExclusionPath ${quoted}`);
  }
}

console.log('\n--- Connected Android Devices ---');
const devRes = probe('adb', ['devices', '-l'], { env });
console.log(devRes.output || 'Unable to query adb devices');

if (!requiredOk) {
  console.log('\nSome required tools are missing.');
  process.exit(1);
}
