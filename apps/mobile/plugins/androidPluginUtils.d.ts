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

export function resolveAndroidPackage(config: Pick<ExportedConfig, 'android'>): string;
export function resolveAndroidPackageDir(
  config: Pick<ExportedConfig, 'android'>,
  sourceSet?: 'main' | 'test',
): string;
export function copyTemplate(src: string, dest: string): void;
export function copyDirRecursive(srcDir: string, destDir: string): void;
