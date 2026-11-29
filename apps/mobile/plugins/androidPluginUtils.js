const fs = require('node:fs');
const path = require('node:path');

const DEFAULT_ANDROID_PACKAGE = 'com.kallie.app';

function resolveAndroidPackage(config) {
  return (config && config.android && config.android.package) || process.env.KALLIE_ANDROID_PACKAGE || DEFAULT_ANDROID_PACKAGE;
}

function resolveAndroidPackageDir(config, sourceSet = 'main') {
  const pkgSegments = resolveAndroidPackage(config).split('.');
  return path.join('app', 'src', sourceSet, 'java', ...pkgSegments);
}

/**
 * Byte-diff template copy so unchanged native sources preserve mtimes for Gradle & Ninja.
 */
function copyTemplate(src, dest) {
  if (!fs.existsSync(src)) {
    throw new Error(`Missing Android plugin template: ${src}`);
  }
  const srcBuf = fs.readFileSync(src);
  if (fs.existsSync(dest)) {
    const stat = fs.statSync(dest);
    if (stat.isFile() && stat.size === srcBuf.length && fs.readFileSync(dest).equals(srcBuf)) {
      return;
    }
  }
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.writeFileSync(dest, srcBuf);
}

function copyDirRecursive(srcDir, destDir) {
  fs.mkdirSync(destDir, { recursive: true });
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    const srcPath = path.join(srcDir, entry.name);
    const destPath = path.join(destDir, entry.name);
    if (entry.isDirectory()) {
      copyDirRecursive(srcPath, destPath);
    } else {
      copyTemplate(srcPath, destPath);
    }
  }
}

module.exports = {
  copyDirRecursive,
  copyTemplate,
  resolveAndroidPackage,
  resolveAndroidPackageDir,
};
