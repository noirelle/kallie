import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {
  type ConfigPlugin,
  withAndroidManifest,
  withAppBuildGradle,
  withDangerousMod,
  withMainApplication,
} from 'expo/config-plugins';
import {
  copyTemplate,
  type ExtendedManifestService,
  resolveAndroidPackageDir,
} from './androidPluginUtils';

const ASSETS_KWS_DIR = path.join('app', 'src', 'main', 'assets', 'kws');
const JNILIBS_DIR = path.join('app', 'src', 'main', 'jniLibs');
const LIBS_DIR = path.join('app', 'libs');
const PROGUARD_FILE = path.join('app', 'proguard-rules.pro');
const TEMPLATE_DIR = path.join('plugins', 'android', 'wakeWord');

const SHERPA_VERSION = '2.0.3';
const SHERPA_AAR_NAME = `sherpa-onnx-static-link-onnxruntime-${SHERPA_VERSION}.aar`;
const SHERPA_AAR_URL = `https://github.com/k2-fsa/sherpa-onnx/releases/download/v${SHERPA_VERSION}/${SHERPA_AAR_NAME}`;

const KWS_MODEL_DIR_NAME = 'sherpa-onnx-kws-zipformer-gigaspeech-3.3M-2024-01-01';
const KWS_MODEL_ARCHIVE = `${KWS_MODEL_DIR_NAME}.tar.bz2`;
const KWS_MODEL_URL = `https://github.com/k2-fsa/sherpa-onnx/releases/download/kws-models/${KWS_MODEL_ARCHIVE}`;

const KOTLIN_TEMPLATE_FILES = [
  'KallieWakeWordEngine.kt',
  'KallieWakeWordForegroundService.kt',
  'KallieWakeWordModule.kt',
  'KallieWakeWordPackage.kt',
] as const;

const KWS_MODEL_ASSET_MAP: ReadonlyArray<readonly [string, string]> = [
  ['encoder-epoch-12-avg-2-chunk-16-left-64.int8.onnx', 'encoder.int8.onnx'],
  ['decoder-epoch-12-avg-2-chunk-16-left-64.onnx', 'decoder.onnx'],
  ['joiner-epoch-12-avg-2-chunk-16-left-64.int8.onnx', 'joiner.int8.onnx'],
  ['tokens.txt', 'tokens.txt'],
];

async function downloadFileIfMissing(url: string, destPath: string): Promise<void> {
  if (fs.existsSync(destPath) && fs.statSync(destPath).size > 1024) {
    return;
  }
  fs.mkdirSync(path.dirname(destPath), { recursive: true });
  const tmpPath = `${destPath}.part`;
  const res = await fetch(url, {
    redirect: 'follow',
    headers: { 'User-Agent': 'kallie-expo-prebuild' },
  });
  if (!res.ok) {
    throw new Error(`Failed to download ${url} (HTTP ${res.status})`);
  }
  const buf = Buffer.from(await res.arrayBuffer());
  fs.writeFileSync(tmpPath, buf);
  fs.renameSync(tmpPath, destPath);
}

function runTarExtract(args: string[]): void {
  const tarBin = process.platform === 'win32' ? 'tar.exe' : 'tar';
  const result = spawnSync(tarBin, args, { stdio: 'inherit' });
  if (result.status !== 0) {
    throw new Error(`${tarBin} ${args.join(' ')} failed with exit code ${result.status}`);
  }
}

async function ensureWakeWordArtifacts(templatesRoot: string): Promise<{
  aarExtractDir: string;
  kwsModelDir: string;
}> {
  const cacheDir = path.join(templatesRoot, '.cache');
  const aarPath = path.join(cacheDir, SHERPA_AAR_NAME);
  const kwsArchivePath = path.join(cacheDir, KWS_MODEL_ARCHIVE);
  const aarExtractDir = path.join(cacheDir, 'aar');
  const kwsExtractDir = path.join(cacheDir, 'kws');
  const kwsModelDir = path.join(kwsExtractDir, KWS_MODEL_DIR_NAME);

  const jarPath = path.join(aarExtractDir, 'classes.jar');
  if (!fs.existsSync(jarPath)) {
    await downloadFileIfMissing(SHERPA_AAR_URL, aarPath);
    fs.mkdirSync(aarExtractDir, { recursive: true });
    runTarExtract(['-xf', aarPath, '-C', aarExtractDir]);
  }

  const encoderPath = path.join(kwsModelDir, KWS_MODEL_ASSET_MAP[0][0]);
  if (!fs.existsSync(encoderPath)) {
    await downloadFileIfMissing(KWS_MODEL_URL, kwsArchivePath);
    fs.mkdirSync(kwsExtractDir, { recursive: true });
    runTarExtract(['-xjf', kwsArchivePath, '-C', kwsExtractDir]);
  }

  return { aarExtractDir, kwsModelDir };
}

const withWakeWordAndroid: ConfigPlugin = (config) => {
  const archs = (process.env.EXPO_ANDROID_ARCHS || 'arm64-v8a')
    .split(',')
    .map((a: string) => a.trim())
    .filter(Boolean);

  config = withAndroidManifest(config, (modConfig) => {
    const manifest = modConfig.modResults.manifest;
    const permissions = (manifest['uses-permission'] ??= []);
    const needed = [
      'android.permission.RECORD_AUDIO',
      'android.permission.WAKE_LOCK',
      'android.permission.FOREGROUND_SERVICE',
      'android.permission.FOREGROUND_SERVICE_MICROPHONE',
      'android.permission.POST_NOTIFICATIONS',
    ];
    for (const perm of needed) {
      if (!permissions.some((p) => p?.$?.['android:name'] === perm)) {
        permissions.push({ $: { 'android:name': perm } });
      }
    }

    const application = manifest.application?.[0];
    if (!application) return modConfig;
    const services: ExtendedManifestService[] = (application.service ??= []);
    const wakeServiceName = '.KallieWakeWordForegroundService';
    const existing = services.find((s) => s?.$?.['android:name'] === wakeServiceName);
    if (!existing) {
      services.push({
        $: {
          'android:name': wakeServiceName,
          'android:exported': 'false',
          'android:foregroundServiceType': 'microphone',
          'android:stopWithTask': 'false',
        },
      });
    } else if (existing.$) {
      existing.$['android:foregroundServiceType'] = 'microphone';
      existing.$['android:stopWithTask'] = 'false';
    }

    return modConfig;
  });

  config = withDangerousMod(config, [
    'android',
    async (modConfig) => {
      const templatesRoot = path.join(modConfig.modRequest.projectRoot, TEMPLATE_DIR);
      const androidRoot = modConfig.modRequest.platformProjectRoot;

      const { aarExtractDir, kwsModelDir } = await ensureWakeWordArtifacts(templatesRoot);

      const pkgDir = path.join(androidRoot, resolveAndroidPackageDir(modConfig, 'main'));
      const assetsKwsDir = path.join(androidRoot, ASSETS_KWS_DIR);
      const libsDir = path.join(androidRoot, LIBS_DIR);
      fs.mkdirSync(pkgDir, { recursive: true });
      fs.mkdirSync(assetsKwsDir, { recursive: true });
      fs.mkdirSync(libsDir, { recursive: true });

      // 1. Copy Kotlin sources
      for (const fileName of KOTLIN_TEMPLATE_FILES) {
        copyTemplate(path.join(templatesRoot, fileName), path.join(pkgDir, fileName));
      }

      // 2. Copy Sherpa-ONNX Java/Kotlin classes.jar
      copyTemplate(
        path.join(aarExtractDir, 'classes.jar'),
        path.join(libsDir, 'sherpa-onnx-classes.jar'),
      );

      // 3. Copy ONLY the requested ABI native libraries (keeps APK small!)
      const jniSrcRoot = path.join(aarExtractDir, 'jni');
      for (const abi of archs) {
        const abiSrcDir = path.join(jniSrcRoot, abi);
        if (!fs.existsSync(abiSrcDir)) continue;
        const abiDestDir = path.join(androidRoot, JNILIBS_DIR, abi);
        fs.mkdirSync(abiDestDir, { recursive: true });
        for (const entry of fs.readdirSync(abiSrcDir)) {
          if (entry.endsWith('.so')) {
            copyTemplate(path.join(abiSrcDir, entry), path.join(abiDestDir, entry));
          }
        }
      }

      // 4. Copy compact int8 English KWS model files + custom Kallie keywords.txt
      for (const [srcName, destName] of KWS_MODEL_ASSET_MAP) {
        copyTemplate(path.join(kwsModelDir, srcName), path.join(assetsKwsDir, destName));
      }
      copyTemplate(
        path.join(templatesRoot, 'assets', 'keywords.txt'),
        path.join(assetsKwsDir, 'keywords.txt'),
      );

      // 5. Ensure ProGuard/R8 preserves Sherpa-ONNX JNI classes in release builds
      const proguardPath = path.join(androidRoot, PROGUARD_FILE);
      const keepRule = '-keep class com.k2fsa.sherpa.onnx.** { *; }';
      if (fs.existsSync(proguardPath)) {
        const existingRules = fs.readFileSync(proguardPath, 'utf8');
        if (!existingRules.includes(keepRule)) {
          fs.appendFileSync(proguardPath, `\n# Sherpa-ONNX Wake Word JNI\n${keepRule}\n`);
        }
      }

      return modConfig;
    },
  ]);

  config = withAppBuildGradle(config, (modConfig) => {
    let contents = modConfig.modResults.contents;
    if (!contents.includes('sherpa-onnx-classes.jar')) {
      contents = contents.replace(
        /dependencies\s*\{/,
        'dependencies {\n    implementation(files("libs/sherpa-onnx-classes.jar"))',
      );
    }
    modConfig.modResults.contents = contents;
    return modConfig;
  });

  config = withMainApplication(config, (modConfig) => {
    let contents = modConfig.modResults.contents;
    if (!contents.includes('KallieWakeWordPackage()')) {
      contents = contents.replace(
        /PackageList\(this\)\.packages\.apply\s*\{/,
        'PackageList(this).packages.apply {\n              add(KallieWakeWordPackage())',
      );
    }
    modConfig.modResults.contents = contents;
    return modConfig;
  });

  return config;
};

export default withWakeWordAndroid;
