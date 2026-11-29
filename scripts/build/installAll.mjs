#!/usr/bin/env node
import { BRIDGE_DIR, MOBILE_DIR, WEB_DIR } from '../lib/env.mjs';
import { runParallel } from '../lib/runner.mjs';

const useCi = process.argv.includes('--ci');
const installCmd = useCi ? 'ci' : 'install';

const { ok } = await runParallel(
  [
    { name: 'web', command: 'npm', args: [installCmd], cwd: WEB_DIR },
    { name: 'bridge', command: 'npm', args: [installCmd], cwd: BRIDGE_DIR },
    { name: 'mobile', command: 'npm', args: [installCmd, '--legacy-peer-deps'], cwd: MOBILE_DIR },
  ],
  { title: `Installing dependencies across all apps (npm ${installCmd})` },
);

process.exit(ok ? 0 : 1);
