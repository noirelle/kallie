#!/usr/bin/env node
// Compatibility shim: delegates to unified root scripts/mobile/androidCli.mjs
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const targetScript = path.resolve(__dirname, '..', '..', '..', 'scripts', 'mobile', 'androidCli.mjs');

const res = spawnSync(process.execPath, [targetScript, ...process.argv.slice(2)], {
  stdio: 'inherit',
});
process.exit(res.status ?? 1);
