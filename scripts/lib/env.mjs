import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const REPO_ROOT = path.resolve(__dirname, '..', '..');
export const APPS_DIR = path.join(REPO_ROOT, 'apps');
export const WEB_DIR = path.join(APPS_DIR, 'web');
export const BRIDGE_DIR = path.join(APPS_DIR, 'bridge');
export const MOBILE_DIR = path.join(APPS_DIR, 'mobile');
export const ANDROID_PACKAGE = process.env.KALLIE_ANDROID_PACKAGE || 'com.kallie.app';
export const ANDROID_PACKAGE_SEGMENTS = ANDROID_PACKAGE.split('.');
export const IS_WIN = process.platform === 'win32';
export const PATH_SEP = IS_WIN ? ';' : ':';

export function findJavaHome() {
  if (process.env.JAVA_HOME && fs.existsSync(process.env.JAVA_HOME)) {
    return process.env.JAVA_HOME;
  }
  if (IS_WIN) {
    const roots = [
      path.join(process.env.LOCALAPPDATA || '', 'Programs'),
      'C:\\Program Files\\Eclipse Adoptium',
      'C:\\Program Files\\Microsoft',
      'C:\\Program Files\\Java',
    ];
    for (const root of roots) {
      if (!root || !fs.existsSync(root)) continue;
      const dirs = fs
        .readdirSync(root)
        .filter((d) => /^jdk-?17/i.test(d))
        .sort()
        .reverse();
      if (dirs.length > 0) return path.join(root, dirs[0]);
    }
  } else {
    const linuxPaths = [
      '/usr/lib/jvm/java-17-openjdk-amd64',
      '/usr/lib/jvm/temurin-17-jdk-amd64',
      '/usr/lib/jvm/java-17-openjdk',
      '/Library/Java/JavaVirtualMachines/temurin-17.jdk/Contents/Home',
    ];
    for (const p of linuxPaths) {
      if (fs.existsSync(p)) return p;
    }
  }
  return '';
}

export function findAndroidHome() {
  for (const candidate of [
    process.env.ANDROID_HOME,
    process.env.ANDROID_SDK_ROOT,
    IS_WIN
      ? path.join(process.env.LOCALAPPDATA || '', 'Android', 'Sdk')
      : path.join(os.homedir(), 'Android', 'Sdk'),
    path.join(os.homedir(), 'Library', 'Android', 'sdk'),
  ]) {
    if (candidate && fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return '';
}

export function findScrcpyDir() {
  if (!IS_WIN || !process.env.LOCALAPPDATA) return '';
  const pkgRoot = path.join(process.env.LOCALAPPDATA, 'Microsoft', 'WinGet', 'Packages');
  if (!fs.existsSync(pkgRoot)) return '';
  const scrcpyPkgs = fs.readdirSync(pkgRoot).filter((d) => d.startsWith('Genymobile.scrcpy'));
  for (const pkg of scrcpyPkgs) {
    const pkgPath = path.join(pkgRoot, pkg);
    if (fs.existsSync(path.join(pkgPath, 'scrcpy.exe'))) return pkgPath;
    for (const child of fs.readdirSync(pkgPath)) {
      const candidate = path.join(pkgPath, child);
      if (fs.existsSync(path.join(candidate, 'scrcpy.exe'))) return candidate;
    }
  }
  return '';
}

export function buildEnv(extraEnv = {}) {
  const javaHome = findJavaHome();
  const androidHome = findAndroidHome();
  const scrcpyDir = findScrcpyDir();
  const extraPaths = [];

  if (javaHome) extraPaths.push(path.join(javaHome, 'bin'));
  if (androidHome) {
    extraPaths.push(path.join(androidHome, 'platform-tools'));
    extraPaths.push(path.join(androidHome, 'cmdline-tools', 'latest', 'bin'));
    extraPaths.push(path.join(androidHome, 'emulator'));
  }
  if (scrcpyDir) extraPaths.push(scrcpyDir);
  if (IS_WIN && process.env.LOCALAPPDATA) {
    extraPaths.push(path.join(process.env.LOCALAPPDATA, 'Microsoft', 'WinGet', 'Links'));
  }

  const mergedPath = [...extraPaths, process.env.PATH || ''].filter(Boolean).join(PATH_SEP);

  return {
    ...process.env,
    ...(javaHome ? { JAVA_HOME: javaHome } : {}),
    ...(androidHome ? { ANDROID_HOME: androidHome, ANDROID_SDK_ROOT: androidHome } : {}),
    PATH: mergedPath,
    ...extraEnv,
  };
}

export function resolveBin(command, env = process.env) {
  if (!IS_WIN) return command;
  if (command === 'npm') return 'npm.cmd';
  if (command === 'npx') return 'npx.cmd';
  if (command === 'gradlew.bat' || path.isAbsolute(command)) return command;
  const exts = ['.exe', '.cmd', '.bat'];
  const dirs = (env.PATH || '').split(PATH_SEP).filter(Boolean);
  for (const dir of dirs) {
    for (const ext of exts) {
      const full = path.join(dir, command.endsWith(ext) ? command : `${command}${ext}`);
      if (fs.existsSync(full)) return full;
    }
  }
  return command;
}

export function needsShellFor(resolvedBin) {
  return IS_WIN && /\.(cmd|bat)$/i.test(resolvedBin);
}

/**
 * Formats a command + args for spawning without Node 24 DEP0190 warnings on Windows .cmd/.bat shims.
 */
export function prepareSpawn(command, args = [], env = process.env) {
  const resolved = resolveBin(command, env);
  if (needsShellFor(resolved)) {
    const comspec = process.env.ComSpec || 'cmd.exe';
    return {
      bin: comspec,
      args: ['/d', '/s', '/c', resolved, ...args],
    };
  }
  return { bin: resolved, args };
}

export function resolveLocalBin(appDir, binName) {
  const ext = IS_WIN ? '.cmd' : '';
  const candidate = path.join(appDir, 'node_modules', '.bin', `${binName}${ext}`);
  if (fs.existsSync(candidate)) return candidate;
  return binName;
}

export function runCommand(command, args = [], options = {}) {
  const env = options.env || buildEnv();
  const { bin, args: finalArgs } = prepareSpawn(command, args, env);

  return new Promise((resolve) => {
    const child = spawn(bin, finalArgs, {
      cwd: options.cwd || REPO_ROOT,
      env,
      stdio: options.stdio || 'inherit',
      shell: false,
    });
    child.on('exit', (code) => resolve(code ?? 1));
    child.on('error', (err) => {
      console.error(`Failed to start "${command}": ${err.message}`);
      resolve(1);
    });
  });
}

export function probe(command, args = [], options = {}) {
  const env = options.env || buildEnv();
  const { bin, args: finalArgs } = prepareSpawn(command, args, env);
  const res = spawnSync(bin, finalArgs, {
    cwd: options.cwd || REPO_ROOT,
    env,
    encoding: 'utf8',
    shell: false,
  });
  return {
    ok: res.status === 0,
    status: res.status ?? 1,
    stdout: (res.stdout || '').trim(),
    stderr: (res.stderr || '').trim(),
    output: `${res.stdout || ''}\n${res.stderr || ''}`.trim(),
  };
}
