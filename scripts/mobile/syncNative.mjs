#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ANDROID_PACKAGE_SEGMENTS, MOBILE_DIR } from '../lib/env.mjs';
import { copyDirIfChanged, copyIfChanged } from '../lib/fsSync.mjs';

const ANDROID_DIR = path.join(MOBILE_DIR, 'android');
const PLUGINS_ANDROID_DIR = path.join(MOBILE_DIR, 'plugins', 'android');

const PACKAGE_DIR = path.join(ANDROID_DIR, 'app', 'src', 'main', 'java', ...ANDROID_PACKAGE_SEGMENTS);
const TEST_PACKAGE_DIR = path.join(ANDROID_DIR, 'app', 'src', 'test', 'java', ...ANDROID_PACKAGE_SEGMENTS);
const CPP_DIR = path.join(ANDROID_DIR, 'app', 'src', 'main', 'cpp');
const ASSETS_DIR = path.join(ANDROID_DIR, 'app', 'src', 'main', 'assets');
const ASSETS_KWS_DIR = path.join(ASSETS_DIR, 'kws');
const DRAWABLE_DIR = path.join(ANDROID_DIR, 'app', 'src', 'main', 'res', 'drawable');
const RES_DIR = path.join(ANDROID_DIR, 'app', 'src', 'main', 'res');

/**
 * Syncs modified native plugin templates (.kt, test .kt, C/C++, XML, assets) into
 * apps/mobile/android/ using byte-diff copies (preserving mtimes for Gradle & Ninja).
 * Returns { syncedCount, skipped: boolean }.
 */
export function syncNativeTemplates(options = {}) {
  const quiet = Boolean(options.quiet);
  if (!fs.existsSync(ANDROID_DIR)) {
    if (!quiet) {
      console.error('apps/mobile/android/ does not exist yet. Run prebuild or mobile:apk-fast first.');
    }
    return { syncedCount: 0, skipped: true };
  }

  const start = Date.now();
  let updated = 0;

  const pluginDirs = ['directAudio', 'incomingCall', 'phoneControl', 'wakeWord'];

  for (const dirName of pluginDirs) {
    const srcRoot = path.join(PLUGINS_ANDROID_DIR, dirName);
    if (!fs.existsSync(srcRoot)) continue;

    for (const entry of fs.readdirSync(srcRoot, { withFileTypes: true })) {
      if (entry.isFile() && entry.name.endsWith('.kt')) {
        if (copyIfChanged(path.join(srcRoot, entry.name), path.join(PACKAGE_DIR, entry.name))) {
          updated += 1;
        }
      } else if (entry.isFile() && entry.name.endsWith('.xml') && dirName === 'incomingCall') {
        if (copyIfChanged(path.join(srcRoot, entry.name), path.join(DRAWABLE_DIR, entry.name))) {
          updated += 1;
        }
      }
    }

    const testDir = path.join(srcRoot, 'test');
    if (fs.existsSync(testDir)) {
      for (const entry of fs.readdirSync(testDir, { withFileTypes: true })) {
        if (entry.isFile() && entry.name.endsWith('.kt')) {
          if (copyIfChanged(path.join(testDir, entry.name), path.join(TEST_PACKAGE_DIR, entry.name))) {
            updated += 1;
          }
        }
      }
    }

    const resSrc = path.join(srcRoot, 'res');
    if (fs.existsSync(resSrc)) {
      updated += copyDirIfChanged(resSrc, RES_DIR);
    }

    const cppSrc = path.join(srcRoot, 'cpp');
    if (fs.existsSync(cppSrc)) {
      updated += copyDirIfChanged(cppSrc, CPP_DIR);
    }
  }

  const rnnoiseWeights = path.join(PLUGINS_ANDROID_DIR, 'directAudio', 'assets', 'rnnoise_weights.bin');
  if (fs.existsSync(rnnoiseWeights)) {
    if (copyIfChanged(rnnoiseWeights, path.join(ASSETS_DIR, 'rnnoise_weights.bin'))) {
      updated += 1;
    }
  }

  const kwsKeywords = path.join(PLUGINS_ANDROID_DIR, 'wakeWord', 'assets', 'keywords.txt');
  if (fs.existsSync(kwsKeywords)) {
    if (copyIfChanged(kwsKeywords, path.join(ASSETS_KWS_DIR, 'keywords.txt'))) {
      updated += 1;
    }
  }

  const elapsed = Date.now() - start;
  if (!quiet) {
    console.log(
      updated > 0
        ? `Synced ${updated} changed native file(s) into apps/mobile/android (${elapsed}ms).`
        : `Native templates already up-to-date (${elapsed}ms).`,
    );
  }

  return { syncedCount: updated, skipped: false };
}

const isDirectRun =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isDirectRun) {
  const { skipped } = syncNativeTemplates();
  process.exit(skipped ? 1 : 0);
}
