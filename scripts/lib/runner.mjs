import { spawn, spawnSync } from 'node:child_process';
import { buildEnv, IS_WIN, prepareSpawn, REPO_ROOT } from './env.mjs';

const COLORS = {
  reset: '\x1b[0m',
  bold: '\x1b[1m',
  dim: '\x1b[2m',
  red: '\x1b[31m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  blue: '\x1b[34m',
  magenta: '\x1b[35m',
  cyan: '\x1b[36m',
};

const PALETTE = [COLORS.cyan, COLORS.magenta, COLORS.blue, COLORS.yellow, COLORS.green];

export function formatDuration(ms) {
  if (ms < 1000) return `${ms}ms`;
  return `${(ms / 1000).toFixed(2)}s`;
}

function prefixStream(stream, prefix, target) {
  let remainder = '';
  stream.on('data', (chunk) => {
    const text = remainder + chunk.toString('utf8');
    const lines = text.split(/\r?\n/);
    remainder = lines.pop() ?? '';
    for (const line of lines) {
      target.write(`${prefix} ${line}\n`);
    }
  });
  stream.on('end', () => {
    if (remainder.length > 0) {
      target.write(`${prefix} ${remainder}\n`);
      remainder = '';
    }
  });
}

function killTree(child) {
  if (!child || !child.pid || child.exitCode !== null) return;
  if (IS_WIN) {
    spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
      stdio: 'ignore',
      windowsHide: true,
    });
  } else {
    try {
      process.kill(-child.pid, 'SIGTERM');
    } catch {
      try {
        child.kill('SIGTERM');
      } catch {
        // ignore
      }
    }
  }
}

/**
 * Runs finite tasks in parallel with optional custom JS function or command definition.
 * Each task: { name, command?, args?, cwd?, env?, run?: async () => number | { ok, skipped?, reason? } }
 */
export async function runParallel(tasks, options = {}) {
  const title = options.title || 'Running tasks in parallel';
  const baseEnv = options.env || buildEnv();
  const startedAll = Date.now();

  console.log(`${COLORS.bold}${title}${COLORS.reset} (${tasks.length} tasks)\n`);

  const promises = tasks.map((task, idx) => {
    const color = PALETTE[idx % PALETTE.length];
    const prefix = `${color}[${task.name}]${COLORS.reset}`;
    const start = Date.now();

    if (typeof task.run === 'function') {
      return Promise.resolve()
        .then(() => task.run({ prefix, env: { ...baseEnv, ...task.env } }))
        .then((res) => {
          const durationMs = Date.now() - start;
          if (typeof res === 'number') {
            return { name: task.name, ok: res === 0, code: res, skipped: false, durationMs };
          }
          return {
            name: task.name,
            ok: Boolean(res?.ok),
            code: res?.ok ? 0 : 1,
            skipped: Boolean(res?.skipped),
            reason: res?.reason || '',
            durationMs,
          };
        })
        .catch((err) => ({
          name: task.name,
          ok: false,
          code: 1,
          skipped: false,
          reason: err?.message || String(err),
          durationMs: Date.now() - start,
        }));
    }

    const env = { ...baseEnv, ...(task.env || {}) };
    const { bin, args: finalArgs } = prepareSpawn(task.command, task.args || [], env);

    return new Promise((resolve) => {
      const child = spawn(bin, finalArgs, {
        cwd: task.cwd || REPO_ROOT,
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
        shell: false,
      });

      const bufferedOut = [];
      const bufferedErr = [];

      if (options.stream !== false) {
        prefixStream(child.stdout, prefix, process.stdout);
        prefixStream(child.stderr, prefix, process.stderr);
      } else {
        child.stdout.on('data', (c) => bufferedOut.push(c.toString('utf8')));
        child.stderr.on('data', (c) => bufferedErr.push(c.toString('utf8')));
      }

      child.on('error', (err) => {
        resolve({
          name: task.name,
          ok: false,
          code: 1,
          skipped: false,
          reason: err.message,
          durationMs: Date.now() - start,
        });
      });

      child.on('exit', (code) => {
        const ok = code === 0;
        if (!ok && options.stream === false) {
          const combined = [...bufferedOut, ...bufferedErr].join('').trim();
          if (combined) {
            for (const line of combined.split(/\r?\n/)) {
              process.stderr.write(`${prefix} ${line}\n`);
            }
          }
        }
        resolve({
          name: task.name,
          ok,
          code: code ?? 1,
          skipped: false,
          durationMs: Date.now() - start,
        });
      });
    });
  });

  const results = await Promise.all(promises);
  const totalMs = Date.now() - startedAll;

  console.log(`\n${COLORS.bold}Summary (${formatDuration(totalMs)} wall time):${COLORS.reset}`);
  let failed = 0;
  for (const r of results) {
    if (r.skipped) {
      console.log(
        `  ${COLORS.yellow}SKIP${COLORS.reset}  ${r.name.padEnd(20)} ${COLORS.dim}${formatDuration(r.durationMs)}${r.reason ? ` (${r.reason})` : ''}${COLORS.reset}`,
      );
    } else if (r.ok) {
      console.log(
        `  ${COLORS.green}PASS${COLORS.reset}  ${r.name.padEnd(20)} ${COLORS.dim}${formatDuration(r.durationMs)}${COLORS.reset}`,
      );
    } else {
      failed += 1;
      console.log(
        `  ${COLORS.red}FAIL${COLORS.reset}  ${r.name.padEnd(20)} ${COLORS.dim}${formatDuration(r.durationMs)}${r.reason ? ` (${r.reason})` : ''}${COLORS.reset}`,
      );
    }
  }

  return { ok: failed === 0, results, totalMs };
}

/**
 * Runs long-lived local dev services concurrently with prefixed logs and graceful Ctrl+C teardown.
 */
export function runConcurrentServices(services, options = {}) {
  const baseEnv = options.env || buildEnv();
  const children = [];
  let shuttingDown = false;

  const shutdown = (exitCode = 0) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`\n${COLORS.dim}Shutting down all services...${COLORS.reset}`);
    for (const child of children) {
      killTree(child);
    }
    setTimeout(() => process.exit(exitCode), 150);
  };

  process.on('SIGINT', () => shutdown(0));
  process.on('SIGTERM', () => shutdown(0));
  process.on('SIGHUP', () => shutdown(0));
  process.on('exit', () => {
    for (const child of children) {
      killTree(child);
    }
  });

  if (IS_WIN && process.stdin.isTTY) {
    process.stdin.setRawMode?.(true);
    process.stdin.resume();
    process.stdin.on('data', (chunk) => {
      // Handle Ctrl+C (0x03) cleanly on Windows interactive terminals
      if (chunk.length === 1 && chunk[0] === 0x03) {
        shutdown(0);
      }
    });
  }

  for (let i = 0; i < services.length; i += 1) {
    const svc = services[i];
    const color = PALETTE[i % PALETTE.length];
    const prefix = `${color}[${svc.name}]${COLORS.reset}`;
    const env = { ...baseEnv, ...(svc.env || {}) };
    const { bin, args: finalArgs } = prepareSpawn(svc.command, svc.args || [], env);

    console.log(`${prefix} Starting: ${svc.command} ${(svc.args || []).join(' ')}`);

    const child = spawn(bin, finalArgs, {
      cwd: svc.cwd || REPO_ROOT,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      shell: false,
      detached: !IS_WIN,
    });
    children.push(child);

    prefixStream(child.stdout, prefix, process.stdout);
    prefixStream(child.stderr, prefix, process.stderr);

    child.on('exit', (code) => {
      if (!shuttingDown) {
        console.log(`${prefix} Exited with code ${code ?? 0}`);
        if (code && code !== 0 && options.killOthersOnFail) {
          shutdown(code);
        }
      }
    });
  }
}
