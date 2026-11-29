#!/usr/bin/env node
import path from 'node:path';
import { MOBILE_DIR, REPO_ROOT, WEB_DIR } from '../lib/env.mjs';
import { runParallel } from '../lib/runner.mjs';

const extraTestArgs = process.argv.slice(2).filter((a) => a === '--skip-native' || a === '--require-native');

const tasks = [
  {
    name: 'web-build',
    command: 'npm',
    args: ['run', 'build'],
    cwd: WEB_DIR,
  },
  {
    name: 'mobile-tsc',
    command: 'npm',
    args: ['run', 'typecheck'],
    cwd: MOBILE_DIR,
  },
  {
    name: 'lint:all',
    command: process.execPath,
    args: [path.join(REPO_ROOT, 'scripts', 'build', 'lintAll.mjs')],
    cwd: REPO_ROOT,
  },
  {
    name: 'test:all',
    command: process.execPath,
    args: [path.join(REPO_ROOT, 'scripts', 'build', 'testAll.mjs'), ...extraTestArgs],
    cwd: REPO_ROOT,
  },
];

const { ok } = await runParallel(tasks, {
  title: 'Running full verification suite in parallel (build + typecheck + lint + test)',
});

process.exit(ok ? 0 : 1);
