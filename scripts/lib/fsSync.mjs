import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

/**
 * Copies `src` to `dest` only if `dest` is missing or its byte contents differ.
 * Preserves `dest` mtime when unchanged so Gradle & Ninja incremental checks stay UP-TO-DATE.
 * Returns true if the destination file was written.
 */
export function copyIfChanged(src, dest) {
  if (!fs.existsSync(src)) {
    throw new Error(`Missing source file: ${src}`);
  }
  const srcBuf = fs.readFileSync(src);
  if (fs.existsSync(dest)) {
    const destStat = fs.statSync(dest);
    if (destStat.isFile() && destStat.size === srcBuf.length) {
      const destBuf = fs.readFileSync(dest);
      if (destBuf.equals(srcBuf)) {
        return false;
      }
    }
  }
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.writeFileSync(dest, srcBuf);
  return true;
}

/**
 * Recursively copies a directory using `copyIfChanged`.
 * Returns the count of files that were actually updated.
 */
export function copyDirIfChanged(srcDir, destDir) {
  if (!fs.existsSync(srcDir)) return 0;
  fs.mkdirSync(destDir, { recursive: true });
  let updated = 0;
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    const srcPath = path.join(srcDir, entry.name);
    const destPath = path.join(destDir, entry.name);
    if (entry.isDirectory()) {
      updated += copyDirIfChanged(srcPath, destPath);
    } else if (copyIfChanged(srcPath, destPath)) {
      updated += 1;
    }
  }
  return updated;
}

/**
 * Computes a deterministic SHA-256 fingerprint of Android native project configuration inputs
 * (`app.config.ts`, `package-lock.json`, `plugins/*.ts`, and `EXPO_ANDROID_ARCHS`).
 * Used exclusively to decide whether `expo prebuild` is needed vs sub-second `syncNative`.
 */
export function computePrebuildFingerprint(mobileDir, archs = process.env.EXPO_ANDROID_ARCHS || 'arm64-v8a') {
  const hash = crypto.createHash('sha256');
  hash.update(`archs=${archs}\n`);

  const filesToHash = [
    path.join(mobileDir, 'app.config.ts'),
    path.join(mobileDir, 'package.json'),
    path.join(mobileDir, 'package-lock.json'),
  ];

  const pluginsDir = path.join(mobileDir, 'plugins');
  if (fs.existsSync(pluginsDir)) {
    const pluginFiles = fs
      .readdirSync(pluginsDir, { withFileTypes: true })
      .filter((e) => e.isFile() && /\.(ts|js|mjs|cjs)$/.test(e.name))
      .map((e) => path.join(pluginsDir, e.name))
      .sort();
    filesToHash.push(...pluginFiles);
  }

  for (const filePath of filesToHash) {
    if (!fs.existsSync(filePath)) continue;
    hash.update(`FILE:${path.relative(mobileDir, filePath).replace(/\\/g, '/')}\n`);
    hash.update(fs.readFileSync(filePath));
    hash.update('\n');
  }

  return hash.digest('hex');
}

export function getPrebuildFingerprintPath(mobileDir) {
  return path.join(mobileDir, 'android', '.prebuild-fingerprint');
}

export function readStoredPrebuildFingerprint(mobileDir) {
  const fpPath = getPrebuildFingerprintPath(mobileDir);
  if (!fs.existsSync(fpPath)) return '';
  return fs.readFileSync(fpPath, 'utf8').trim();
}

export function writePrebuildFingerprint(mobileDir, fingerprint) {
  const fpPath = getPrebuildFingerprintPath(mobileDir);
  fs.mkdirSync(path.dirname(fpPath), { recursive: true });
  fs.writeFileSync(fpPath, `${fingerprint}\n`, 'utf8');
}
