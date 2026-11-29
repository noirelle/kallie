#!/usr/bin/env node
import { BRIDGE_DIR, buildEnv, MOBILE_DIR, probe, WEB_DIR } from '../lib/env.mjs';
import { runConcurrentServices } from '../lib/runner.mjs';

const args = new Set(process.argv.slice(2));
const includeWeb = !args.has('--no-web');
const includeBridge = !args.has('--no-bridge');
const includeMobile = !args.has('--no-mobile');

const env = buildEnv();
const services = [];

if (includeWeb) {
  services.push({
    name: 'web',
    command: 'npm',
    args: ['run', 'dev'],
    cwd: WEB_DIR,
  });
}

if (includeBridge) {
  services.push({
    name: 'bridge',
    command: 'npm',
    args: ['run', 'dev'],
    cwd: BRIDGE_DIR,
  });
}

if (includeMobile) {
  // Best-effort ADB reverse so physical/emulator device connects cleanly to localhost Metro
  probe('adb', ['reverse', 'tcp:8081', 'tcp:8081'], { env });
  services.push({
    name: 'mobile',
    command: 'npx',
    args: ['expo', 'start', '--localhost'],
    cwd: MOBILE_DIR,
  });
}

if (services.length === 0) {
  console.error('No services selected. Remove one of --no-web, --no-bridge, --no-mobile.');
  process.exit(1);
}

console.log(`Starting ${services.map((s) => s.name).join(' + ')} (Ctrl+C to stop all)...\n`);
runConcurrentServices(services, { env });
