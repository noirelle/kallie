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
  copyDirRecursive,
  copyTemplate,
  resolveAndroidPackageDir,
} from './androidPluginUtils';

const CPP_DIR = path.join('app', 'src', 'main', 'cpp');
const ASSETS_DIR = path.join('app', 'src', 'main', 'assets');
const TEMPLATE_DIR = path.join('plugins', 'android', 'directAudio');
const TEMPLATE_FILES = [
  'KallieAudioPreprocessor.kt',
  'KallieRnnoiseEngine.kt',
  'KallieRealtimeTransport.kt',
  'KallieDirectAudioModule.kt',
  'KallieDirectAudioPackage.kt',
] as const;

const withDirectPcmAudioAndroid: ConfigPlugin = (config) => {
  const PACKAGE_DIR = resolveAndroidPackageDir(config, 'main');
  const TEST_PACKAGE_DIR = resolveAndroidPackageDir(config, 'test');
  config = withAndroidManifest(config, (modConfig) => {
    const manifest = modConfig.modResults.manifest;
    manifest.queries = manifest.queries || [{}];
    const queriesBlock = manifest.queries[0] || (manifest.queries[0] = {});
    queriesBlock.intent = queriesBlock.intent || [];

    const requiredActions = [
      'android.speech.RecognitionService',
      'android.intent.action.TTS_SERVICE',
    ];
    for (const actionName of requiredActions) {
      const exists = queriesBlock.intent.some((item) =>
        (item.action || []).some((a) => a?.$?.['android:name'] === actionName),
      );
      if (!exists) {
        queriesBlock.intent.push({
          action: [{ $: { 'android:name': actionName } }],
        });
      }
    }

    return modConfig;
  });

  config = withDangerousMod(config, [
    'android',
    async (modConfig) => {
      const templatesRoot = path.join(modConfig.modRequest.projectRoot, TEMPLATE_DIR);
      const targetDir = path.join(modConfig.modRequest.platformProjectRoot, PACKAGE_DIR);
      const testTargetDir = path.join(modConfig.modRequest.platformProjectRoot, TEST_PACKAGE_DIR);
      fs.mkdirSync(targetDir, { recursive: true });
      fs.mkdirSync(testTargetDir, { recursive: true });

      for (const fileName of TEMPLATE_FILES) {
        copyTemplate(path.join(templatesRoot, fileName), path.join(targetDir, fileName));
      }

      const unitTestSrc = path.join(templatesRoot, 'test', 'KallieAudioPreprocessorTest.kt');
      if (fs.existsSync(unitTestSrc)) {
        copyTemplate(unitTestSrc, path.join(testTargetDir, 'KallieAudioPreprocessorTest.kt'));
      }

      const cppSrc = path.join(templatesRoot, 'cpp');
      if (fs.existsSync(cppSrc)) {
        copyDirRecursive(cppSrc, path.join(modConfig.modRequest.platformProjectRoot, CPP_DIR));
      }

      const weightsSrc = path.join(templatesRoot, 'assets', 'rnnoise_weights.bin');
      if (fs.existsSync(weightsSrc)) {
        const assetsDest = path.join(modConfig.modRequest.platformProjectRoot, ASSETS_DIR);
        fs.mkdirSync(assetsDest, { recursive: true });
        copyTemplate(weightsSrc, path.join(assetsDest, 'rnnoise_weights.bin'));
      }

      return modConfig;
    },
  ]);

  config = withAppBuildGradle(config, (modConfig) => {
    let contents = modConfig.modResults.contents;
    if (!contents.includes('src/main/cpp/CMakeLists.txt')) {
      contents = contents.replace(
        /android\s*\{/,
        `android {\n    externalNativeBuild {\n        cmake {\n            path file("src/main/cpp/CMakeLists.txt")\n        }\n    }`,
      );
    }
    modConfig.modResults.contents = contents;
    return modConfig;
  });

  config = withMainApplication(config, (modConfig) => {
    let contents = modConfig.modResults.contents;
    if (!contents.includes('KallieDirectAudioPackage()')) {
      contents = contents.replace(
        /PackageList\(this\)\.packages\.apply\s*\{/,
        'PackageList(this).packages.apply {\n              add(KallieDirectAudioPackage())',
      );
    }
    modConfig.modResults.contents = contents;
    return modConfig;
  });

  return config;
};

export default withDirectPcmAudioAndroid;
