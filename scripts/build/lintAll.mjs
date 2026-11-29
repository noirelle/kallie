#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { BRIDGE_DIR, MOBILE_DIR, REPO_ROOT, WEB_DIR } from '../lib/env.mjs';
import { runParallel } from '../lib/runner.mjs';

function readJson(filePath) {
  return JSON.parse(fs.readFileSync(filePath, 'utf8'));
}

function readAppConfigVersion() {
  const cfgPath = path.join(MOBILE_DIR, 'app.config.ts');
  const text = fs.readFileSync(cfgPath, 'utf8');
  const match = text.match(/version:\s*['"]([^'"]+)['"]/);
  return match ? match[1] : null;
}

function checkRepoHygiene({ prefix }) {
  const issues = [];

  // 1. Version consistency across root, apps/*, and app.config.ts
  const versionSources = [
    ['package.json', readJson(path.join(REPO_ROOT, 'package.json')).version],
    ['apps/web/package.json', readJson(path.join(WEB_DIR, 'package.json')).version],
    ['apps/bridge/package.json', readJson(path.join(BRIDGE_DIR, 'package.json')).version],
    ['apps/mobile/package.json', readJson(path.join(MOBILE_DIR, 'package.json')).version],
    ['apps/mobile/app.config.ts', readAppConfigVersion()],
  ];

  const expectedVersion = versionSources[0][1];
  for (const [label, ver] of versionSources) {
    if (ver !== expectedVersion) {
      issues.push(`Version mismatch: ${label} has "${ver}" (expected "${expectedVersion}")`);
    }
  }

  // 2. Lockfile drift check (standardize on package-lock.json per app)
  const forbiddenLockfiles = [
    path.join(WEB_DIR, 'pnpm-lock.yaml'),
    path.join(WEB_DIR, 'yarn.lock'),
    path.join(BRIDGE_DIR, 'pnpm-lock.yaml'),
    path.join(BRIDGE_DIR, 'yarn.lock'),
    path.join(MOBILE_DIR, 'pnpm-lock.yaml'),
    path.join(MOBILE_DIR, 'yarn.lock'),
  ];
  for (const lockPath of forbiddenLockfiles) {
    if (fs.existsSync(lockPath)) {
      issues.push(`Conflicting lockfile detected: ${path.relative(REPO_ROOT, lockPath)}`);
    }
  }

  if (issues.length > 0) {
    for (const msg of issues) {
      console.error(`${prefix} ERROR: ${msg}`);
    }
    return { ok: false, reason: `${issues.length} hygiene issue(s)` };
  }

  console.log(`${prefix} Versions synced (${expectedVersion}) and lockfiles clean.`);
  return { ok: true };
}

const tasks = [
  {
    name: 'web-lint',
    command: 'npm',
    args: ['run', 'lint'],
    cwd: WEB_DIR,
  },
  {
    name: 'repo-hygiene',
    run: checkRepoHygiene,
  },
];

// Automatically include mobile / bridge lint if a lint script is configured in their package.json
const mobilePkg = readJson(path.join(MOBILE_DIR, 'package.json'));
if (mobilePkg.scripts?.lint) {
  tasks.push({ name: 'mobile-lint', command: 'npm', args: ['run', 'lint'], cwd: MOBILE_DIR });
}

const bridgePkg = readJson(path.join(BRIDGE_DIR, 'package.json'));
if (bridgePkg.scripts?.lint) {
  tasks.push({ name: 'bridge-lint', command: 'npm', args: ['run', 'lint'], cwd: BRIDGE_DIR });
}

const { ok } = await runParallel(tasks, { title: 'Running linters & repo hygiene checks' });
process.exit(ok ? 0 : 1);
