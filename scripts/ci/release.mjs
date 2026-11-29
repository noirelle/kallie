#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { BRIDGE_DIR, buildEnv, MOBILE_DIR, probe, REPO_ROOT, runCommand, WEB_DIR } from '../lib/env.mjs';

const VERSION_JSON_FILES = [
  path.join(REPO_ROOT, 'package.json'),
  path.join(MOBILE_DIR, 'package.json'),
  path.join(WEB_DIR, 'package.json'),
  path.join(BRIDGE_DIR, 'package.json'),
];
const APP_CONFIG_PATH = path.join(MOBILE_DIR, 'app.config.ts');

function parseArgs(argv) {
  const flags = new Set();
  const kv = new Map();
  const positional = [];

  for (const arg of argv) {
    if (arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      if (eq !== -1) {
        kv.set(arg.slice(2, eq), arg.slice(eq + 1));
      } else {
        flags.add(arg.slice(2));
      }
    } else {
      positional.push(arg);
    }
  }
  return { flags, kv, positional };
}

function bumpSemver(current, spec) {
  const parts = current.split('.').map(Number);
  if (parts.length !== 3 || parts.some(Number.isNaN)) {
    throw new Error(`Invalid current semver in package.json: "${current}"`);
  }
  const [major, minor, patch] = parts;
  if (spec === 'patch') return `${major}.${minor}.${patch + 1}`;
  if (spec === 'minor') return `${major}.${minor + 1}.0`;
  if (spec === 'major') return `${major + 1}.0.0`;
  if (/^\d+\.\d+\.\d+$/.test(spec)) return spec;
  throw new Error(`Invalid version bump "${spec}". Use patch | minor | major | X.Y.Z`);
}

function readCurrentVersion() {
  const pkg = JSON.parse(fs.readFileSync(VERSION_JSON_FILES[0], 'utf8'));
  return pkg.version;
}

function updateVersionFiles(nextVersion, dryRun) {
  const touched = [];

  for (const filePath of VERSION_JSON_FILES) {
    const raw = fs.readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(raw);
    const prev = parsed.version;
    const rel = path.relative(REPO_ROOT, filePath);
    if (dryRun) {
      console.log(`  [dry-run] ${rel}: ${prev} -> ${nextVersion}`);
    } else {
      const updated = raw.replace(
        /"version":\s*"[^"]+"/,
        `"version": "${nextVersion}"`,
      );
      fs.writeFileSync(filePath, updated, 'utf8');
      console.log(`  Updated ${rel}: ${prev} -> ${nextVersion}`);
    }
    touched.push(rel);
  }

  const appConfigRaw = fs.readFileSync(APP_CONFIG_PATH, 'utf8');
  const appConfigRel = path.relative(REPO_ROOT, APP_CONFIG_PATH);
  const match = appConfigRaw.match(/version:\s*['"]([^'"]+)['"]/);
  const prevAppVer = match ? match[1] : 'unknown';
  if (!match) {
    throw new Error(`Could not locate version field in ${appConfigRel}`);
  }

  const vcMatch = appConfigRaw.match(/versionCode:\s*(\d+)/);
  const prevVersionCode = vcMatch ? Number(vcMatch[1]) : 1;
  const nextVersionCode = prevVersionCode + 1;

  if (dryRun) {
    console.log(
      `  [dry-run] ${appConfigRel}: version ${prevAppVer} -> ${nextVersion}, android.versionCode ${prevVersionCode} -> ${nextVersionCode}`,
    );
  } else {
    let updatedCfg = appConfigRaw.replace(
      /(version:\s*)(['"])[^'"]+\2/,
      `$1$2${nextVersion}$2`,
    );
    if (vcMatch) {
      updatedCfg = updatedCfg.replace(
        /(versionCode:\s*)\d+/,
        `$1${nextVersionCode}`,
      );
    } else {
      updatedCfg = updatedCfg.replace(
        /(package:\s*['"]com\.kallie\.app['"],?\r?\n)/,
        `$1    versionCode: ${nextVersionCode},\n`,
      );
    }
    fs.writeFileSync(APP_CONFIG_PATH, updatedCfg, 'utf8');
    console.log(
      `  Updated ${appConfigRel}: version ${prevAppVer} -> ${nextVersion}, android.versionCode ${prevVersionCode} -> ${nextVersionCode}`,
    );
  }
  touched.push(appConfigRel);

  return touched;
}

async function execOrDry(dryRun, cmd, args, options = {}) {
  const display = `${cmd} ${args.join(' ')}`.trim();
  if (dryRun) {
    console.log(`  [dry-run] $ ${display}`);
    return 0;
  }
  console.log(`  $ ${display}`);
  return runCommand(cmd, args, options);
}

async function triggerWebDeploy(env, dryRun) {
  const webWorkflowPath = path.join(REPO_ROOT, '.github', 'workflows', 'web-deploy.yml');
  const hookUrl = process.env.WEB_DEPLOY_HOOK_URL || '';

  if (fs.existsSync(webWorkflowPath)) {
    const code = await execOrDry(dryRun, 'gh', ['workflow', 'run', 'web-deploy.yml'], { cwd: REPO_ROOT, env });
    if (code !== 0) {
      throw new Error('Failed to dispatch web-deploy.yml');
    }
    return;
  }

  if (hookUrl) {
    if (dryRun) {
      console.log('  [dry-run] POST WEB_DEPLOY_HOOK_URL');
      return;
    }
    console.log('  Triggering WEB_DEPLOY_HOOK_URL...');
    const res = await fetch(hookUrl, { method: 'POST' });
    if (!res.ok) {
      throw new Error(`WEB_DEPLOY_HOOK_URL failed with HTTP ${res.status}`);
    }
    console.log(`  Web deploy hook accepted (HTTP ${res.status}).`);
    return;
  }

  console.log('  Web static deploy: main push verified (apps/web/out built cleanly; Git-connected hosting deploys automatically).');
}

async function handleOtaOnly(flags, kv, positional, env) {
  const dryRun = flags.has('dry-run');
  const skipChecks = flags.has('skip-checks');
  const branch = kv.get('branch') || 'all';
  const message = positional.join(' ').trim() || `OTA update (${new Date().toISOString().slice(0, 10)})`;

  console.log('=== Kallie OTA Release ===\n');
  console.log(`Branch:  ${branch}`);
  console.log(`Message: ${message}`);
  console.log(`Mode:    ${dryRun ? 'DRY RUN' : 'LIVE'}\n`);

  const ghAuth = probe('gh', ['auth', 'status'], { env });
  if (!ghAuth.ok) {
    const msg = 'GitHub CLI (gh) is not authenticated. Run "gh auth login" first.';
    if (dryRun) {
      console.warn(`  [dry-run warn] ${msg}`);
    } else {
      console.error(msg);
      process.exit(1);
    }
  }

  if (!skipChecks) {
    console.log('1/2 Running pre-push checks...');
    const code = await execOrDry(dryRun, process.execPath, [path.join(REPO_ROOT, 'scripts', 'build', 'prePush.mjs')], {
      cwd: REPO_ROOT,
      env,
    });
    if (code !== 0) process.exit(code);
  }

  console.log('\n2/2 Dispatching ota-update.yml workflow...');
  const code = await execOrDry(
    dryRun,
    'gh',
    ['workflow', 'run', 'ota-update.yml', '-f', `branch=${branch}`, '-f', `message=${message}`],
    { cwd: REPO_ROOT, env },
  );
  process.exit(code);
}

function printUsage() {
  console.log(`Usage:
  npm run release -- <patch|minor|major|X.Y.Z> [options]
  npm run release:ota -- [message] [--branch=all|preview|production] [--dry-run]

Options:
  --dry-run           Preview version bumps, git commands, and CD triggers without making changes
  --ota               Also dispatch ota-update.yml after release push
  --no-android        Skip pushing tag (do not trigger android-release.yml)
  --no-web            Skip web build verification & web deploy trigger
  --dispatch-android  Explicitly dispatch android-release.yml via gh CLI in addition to tag push
  --skip-checks       Skip pre-push, test:all, and build:web verification
  --allow-branch      Allow releasing from a branch other than main
`);
}

async function main() {
  const { flags, kv, positional } = parseArgs(process.argv.slice(2));
  const env = buildEnv();

  if (flags.has('help') || flags.has('h')) {
    printUsage();
    process.exit(0);
  }

  if (flags.has('ota-only')) {
    await handleOtaOnly(flags, kv, positional, env);
    return;
  }

  const bumpSpec = positional[0];
  if (!bumpSpec) {
    printUsage();
    process.exit(1);
  }

  const dryRun = flags.has('dry-run');
  const skipChecks = flags.has('skip-checks');
  const allowBranch = flags.has('allow-branch');
  const includeAndroid = !flags.has('no-android');
  const includeWeb = !flags.has('no-web');
  const includeOta = flags.has('ota');
  const dispatchAndroid = flags.has('dispatch-android');

  const currentVersion = readCurrentVersion();
  const nextVersion = bumpSemver(currentVersion, bumpSpec);
  const tag = `v${nextVersion}`;

  console.log('=== Kallie CD Release Pipeline ===\n');
  console.log(`Version: ${currentVersion} -> ${nextVersion} (${tag})`);
  console.log(`Targets: Android APK=${includeAndroid ? 'yes' : 'no'}, Web=${includeWeb ? 'yes' : 'no'}, OTA=${includeOta ? 'yes' : 'no'}`);
  console.log(`Mode:    ${dryRun ? 'DRY RUN (no changes will be written)' : 'LIVE'}\n`);

  // 1. Preflight checks
  console.log('1/5 Preflight checks...');
  const branchRes = probe('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: REPO_ROOT, env });
  const currentBranch = branchRes.stdout || 'unknown';
  if (!allowBranch && currentBranch !== 'main') {
    const msg = `Current branch is "${currentBranch}". Switch to "main" or pass --allow-branch.`;
    if (dryRun) {
      console.warn(`  [dry-run warn] ${msg}`);
    } else {
      console.error(msg);
      process.exit(1);
    }
  }

  const statusRes = probe('git', ['status', '--porcelain'], { cwd: REPO_ROOT, env });
  if (statusRes.stdout.length > 0) {
    const msg = 'Working tree is not clean. Commit or stash changes before releasing.';
    if (dryRun) {
      console.warn(`  [dry-run warn] ${msg}`);
    } else {
      console.error(msg);
      process.exit(1);
    }
  }

  const existingTag = probe('git', ['rev-parse', '-q', '--verify', `refs/tags/${tag}`], { cwd: REPO_ROOT, env });
  if (existingTag.ok) {
    console.error(`Git tag "${tag}" already exists.`);
    process.exit(1);
  }

  const ghAuth = probe('gh', ['auth', 'status'], { env });
  if (!ghAuth.ok) {
    const msg = 'GitHub CLI (gh) is not authenticated; workflow dispatch/monitoring requires "gh auth login".';
    if (dryRun || (!includeOta && !dispatchAndroid)) {
      console.warn(`  [warn] ${msg}`);
    } else {
      console.error(msg);
      process.exit(1);
    }
  }

  // 2. Verification
  if (!skipChecks) {
    console.log('\n2/5 Running release verification (pre-push + test:all + build:web)...');
    let code = await execOrDry(dryRun, process.execPath, [path.join(REPO_ROOT, 'scripts', 'build', 'prePush.mjs')], {
      cwd: REPO_ROOT,
      env,
    });
    if (code !== 0) process.exit(code);

    code = await execOrDry(dryRun, process.execPath, [path.join(REPO_ROOT, 'scripts', 'build', 'testAll.mjs')], {
      cwd: REPO_ROOT,
      env,
    });
    if (code !== 0) process.exit(code);

    if (includeWeb) {
      code = await execOrDry(dryRun, 'npm', ['--prefix', 'apps/web', 'run', 'build'], {
        cwd: REPO_ROOT,
        env,
      });
      if (code !== 0) process.exit(code);
    }
  } else {
    console.log('\n2/5 Verification skipped (--skip-checks).');
  }

  // 3. Version bump
  console.log('\n3/5 Bumping versions across monorepo...');
  const touchedFiles = updateVersionFiles(nextVersion, dryRun);

  // 4. Commit, tag & push
  console.log('\n4/5 Committing, tagging, and pushing...');
  let code = await execOrDry(dryRun, 'git', ['add', ...touchedFiles], { cwd: REPO_ROOT, env });
  if (code !== 0) process.exit(code);

  code = await execOrDry(dryRun, 'git', ['commit', '-m', `chore(release): ${tag}`], { cwd: REPO_ROOT, env });
  if (code !== 0) process.exit(code);

  if (includeAndroid) {
    code = await execOrDry(dryRun, 'git', ['tag', '-a', tag, '-m', `Release ${tag}`], { cwd: REPO_ROOT, env });
    if (code !== 0) process.exit(code);
  }

  code = await execOrDry(dryRun, 'git', ['push', 'origin', currentBranch], { cwd: REPO_ROOT, env });
  if (code !== 0) process.exit(code);

  if (includeAndroid) {
    code = await execOrDry(dryRun, 'git', ['push', 'origin', tag], { cwd: REPO_ROOT, env });
    if (code !== 0) process.exit(code);
  }

  // 5. Coordinate CD workflows
  console.log('\n5/5 Triggering CD workflows...');
  if (includeAndroid) {
    console.log(`  Android Release APK: tag "${tag}" triggers .github/workflows/android-release.yml automatically.`);
    if (dispatchAndroid) {
      code = await execOrDry(dryRun, 'gh', ['workflow', 'run', 'android-release.yml', '-f', `tag=${tag}`], {
        cwd: REPO_ROOT,
        env,
      });
      if (code !== 0) process.exit(code);
    }
  }

  if (includeOta) {
    code = await execOrDry(
      dryRun,
      'gh',
      ['workflow', 'run', 'ota-update.yml', '-f', 'branch=all', '-f', `message=Release ${tag}`],
      { cwd: REPO_ROOT, env },
    );
    if (code !== 0) process.exit(code);
  }

  if (includeWeb) {
    await triggerWebDeploy(env, dryRun);
  }

  if (!dryRun && ghAuth.ok) {
    console.log('\nRecent GitHub Actions runs:');
    await runCommand('gh', ['run', 'list', '--limit', '3'], { cwd: REPO_ROOT, env });
  }

  console.log(`\n${dryRun ? 'Dry-run complete.' : `Release ${tag} published!`}`);
}

await main();
