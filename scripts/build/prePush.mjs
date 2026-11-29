#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { BRIDGE_DIR, MOBILE_DIR, REPO_ROOT, resolveLocalBin, WEB_DIR } from '../lib/env.mjs';
import { runParallel } from '../lib/runner.mjs';

const args = new Set(process.argv.slice(2));

if (args.has('--install-hook')) {
  const hookPath = path.join(REPO_ROOT, '.git', 'hooks', 'pre-push');
  const hookContent = `#!/usr/bin/env sh\nnode scripts/build/prePush.mjs\n`;
  fs.mkdirSync(path.dirname(hookPath), { recursive: true });
  fs.writeFileSync(hookPath, hookContent, { encoding: 'utf8', mode: 0o755 });
  console.log(`Installed lightweight pre-push hook at ${hookPath}`);
  process.exit(0);
}

const typecheckOnly = args.has('--typecheck-only');

const tasks = [
  {
    name: 'web-tsc',
    command: resolveLocalBin(WEB_DIR, 'tsc'),
    args: ['--noEmit'],
    cwd: WEB_DIR,
  },
  {
    name: 'bridge-tsc',
    command: resolveLocalBin(BRIDGE_DIR, 'tsc'),
    args: ['--noEmit'],
    cwd: BRIDGE_DIR,
  },
  {
    name: 'mobile-tsc',
    command: resolveLocalBin(MOBILE_DIR, 'tsc'),
    args: ['--noEmit'],
    cwd: MOBILE_DIR,
  },
];

if (!typecheckOnly) {
  tasks.push({
    name: 'lint:all',
    command: process.execPath,
    args: [path.join(REPO_ROOT, 'scripts', 'build', 'lintAll.mjs')],
    cwd: REPO_ROOT,
  });
}

const { ok } = await runParallel(tasks, {
  title: typecheckOnly
    ? 'Running incremental typechecks in parallel'
    : 'Running lightweight pre-push checks (incremental typecheck + lint)',
});

process.exit(ok ? 0 : 1);
