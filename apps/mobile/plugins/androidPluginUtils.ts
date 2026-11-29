import fs from 'node:fs';
import path from 'node:path';
import type { AndroidManifest, ExportedConfig } from 'expo/config-plugins';

export type ManifestApplication = NonNullable<AndroidManifest['manifest']['application']>[number];
export type ManifestService = NonNullable<ManifestApplication['service']>[number];
export type ManifestMetaData = NonNullable<ManifestApplication['meta-data']>[number];
export type ExtendedManifestService = ManifestService & {
  $: ManifestService['$'] & {
    'android:label'?: string;
    'android:foregroundServiceType'?: string;
    'android:stopWithTask'?: 'true' | 'false';
  };
  'meta-data'?: ManifestMetaData[];
};

const DEFAULT_ANDROID_PACKAGE = 'com.kallie.app';

export function resolveAndroidPackage(config: Pick<ExportedConfig, 'android'>): string {
  return config.android?.package || process.env.KALLIE_ANDROID_PACKAGE || DEFAULT_ANDROID_PACKAGE;
}

export function resolveAndroidPackageDir(
  config: Pick<ExportedConfig, 'android'>,
  sourceSet: 'main' | 'test' = 'main',
): string {
  const pkgSegments = resolveAndroidPackage(config).split('.');
  return path.join('app', 'src', sourceSet, 'java', ...pkgSegments);
}

/**
 * Byte-diff template copy so unchanged native sources preserve mtimes for Gradle & Ninja.
 */
export function copyTemplate(src: string, dest: string): void {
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

export function copyDirRecursive(srcDir: string, destDir: string): void {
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
