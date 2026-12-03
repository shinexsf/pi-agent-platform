/**
 * Daemon management for pi-server.
 *
 * Spawns the server as a detached child process and tracks it via pidfile.
 * Cross-platform kill: POSIX uses SIGTERM→SIGKILL, Windows uses `taskkill /F`.
 *
 * The CLI injects 8 environment variables into the server child process to
 * enable packaged-mode path resolution (see proposal/design for details):
 *   - PI_SERVER_CLI=1              (marker — server checks this)
 *   - NODE_ENV=production          (suppresses debug routes)
 *   - WORKER_DIST_DIR              (where worker dist lives)
 *   - PI_DATA_DIR                  (sqlite dir)
 *   - PI_ATTACHMENTS_ROOT          (user uploads dir)
 *   - PUBLIC_DIR                   (bundled SPA dir)
 */

import { spawn, exec } from 'node:child_process';
import { existsSync, readFileSync, unlinkSync, writeFileSync, openSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import process from 'node:process';
import {
  consoleLogFile,
  dataRoot,
  logFile,
  pidFile,
  publicDir,
  serverEntry,
  workerEntry,
} from './paths.js';
import { getUserConfig } from './env.js';

/** 本 CLI 的 npm 包版本（打包态 server 的"运行版本"就是它）。 */
const CLI_VERSION: string = (() => {
  try {
    return (createRequire(import.meta.url)('../package.json') as { version?: string }).version ?? 'unknown';
  } catch {
    return 'unknown';
  }
})();

/** Default port for the packaged daemon. Dev mode is unrelated (dev.mjs pins 3000). */
export const DEFAULT_PORT = 9006;

/**
 * Port for the packaged server: `<dataRoot>/config.env` PORT > 9006.
 * The shell PORT is deliberately ignored (agent/CI shells may carry an
 * unrelated PORT), matching dev mode where dev.mjs pins 3000 explicitly.
 */
export function resolveServerPort(): number {
  const raw = getUserConfig().PORT;
  if (raw === undefined) return DEFAULT_PORT;
  const n = Number.parseInt(raw, 10);
  if (!Number.isInteger(n) || n < 1 || n > 65535) {
    throw new Error(
      `invalid PORT in ${configFileLabel()}: "${raw}" (expected integer 1-65535)`,
    );
  }
  return n;
}

function configFileLabel(): string {
  return process.platform === 'win32'
    ? '%USERPROFILE%\\.pi\\server\\config.env'
    : '~/.pi/server/config.env';
}

/** Returns true if `pid` is a live process. `process.kill(pid, 0)` is the cross-platform probe. */
export function isProcessAlive(pid: number): boolean {
  if (!Number.isFinite(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // ESRCH = no such process. EPERM = exists but no permission (still alive).
    const code = (err as NodeJS.ErrnoException).code;
    return code === 'EPERM';
  }
}

/** Read pid from pidfile, or null if missing/malformed. */
export function readPid(): number | null {
  const file = pidFile();
  if (!existsSync(file)) return null;
  const raw = readFileSync(file, 'utf8').trim();
  const pid = Number.parseInt(raw, 10);
  return Number.isFinite(pid) && pid > 0 ? pid : null;
}

/** True if the server is currently running (pidfile + process alive). */
export function isRunning(): boolean {
  const pid = readPid();
  if (pid === null) return false;
  if (!isProcessAlive(pid)) {
    // Stale pidfile — clean it up so subsequent start works without manual intervention.
    try { unlinkSync(pidFile()); } catch { /* best effort */ }
    return false;
  }
  return true;
}

export interface StartResult {
  pid: number;
}

/**
 * Spawn the server as a detached child. Returns immediately.
 * - Server stdout/stderr → consoleLogFile() (raw fallback; the server logs to PI_LOG_FILE itself)
 * - Process is detached (POSIX: setsid + unref; Windows: windowsHide)
 * - pidfile is written before returning
 */
export function startServer(): StartResult {
  const entry = serverEntry();
  if (!existsSync(entry)) {
    throw new Error(
      `server entry not found at ${entry}\n` +
      `The package may be corrupted. Try reinstalling: npm uninstall -g pi-server && npm install -g ./pi-server-0.0.1-alpha.tgz`
    );
  }

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    // `<dataRoot>/config.env` 的显式配置覆盖 shell 环境变量（如 WORKSPACE_ROOT）。
    // 必须排在下面的固定注入项之前：PI_SERVER_CLI / PI_DATA_DIR 等打包态不变量
    // 不接受 config.env 覆盖（改了会把数据目录指到别处）。
    ...getUserConfig(),
    // Never inherit the shell PORT (it may be set to an unrelated value by the
    // agent/CI environment). Priority: ~/.pi/server/config.env PORT > 9006.
    PORT: String(resolveServerPort()),
    NODE_ENV: 'production',
    PI_SERVER_CLI: '1',
    // 运行版本（`admin_server_status` / 状态页用）：打包态由 npm 包版本决定，
    // 不靠读 package.json 的相对层级（dist 布局与 dev 布局不同层）。
    PI_SERVER_VERSION: CLI_VERSION,
    PI_LOG_FILE: logFile(),
    WORKER_DIST_DIR: path.dirname(workerEntry()),
    PI_DATA_DIR: path.join(dataRoot(), 'data'),
    PI_ATTACHMENTS_ROOT: path.join(dataRoot(), 'attachments'),
    PUBLIC_DIR: publicDir(),
  };

  // The server writes its own rotating structured log (pino-roll) to PI_LOG_FILE.
  // stdout/stderr are captured to a raw fallback file so pre-logger crashes
  // (module-load failures etc.) stay diagnosable — kept OUT of server.log so
  // pino-roll can rotate without fighting an inherited file handle.
  const rawFd = openSync(consoleLogFile(), 'a');

  const child = spawn(process.execPath, [entry], {
    detached: true,
    stdio: ['ignore', rawFd, rawFd],
    env,
    windowsHide: true,
  });

  // POSIX: detach from controlling terminal. Windows: detached flag is enough.
  child.unref();

  const pid = child.pid;
  if (typeof pid !== 'number') {
    throw new Error('failed to spawn server: no pid returned');
  }

  writeFileSync(pidFile(), String(pid), 'utf8');
  return { pid };
}

/**
 * Stop the server. Returns true if a process was signalled, false if nothing was running.
 * - POSIX: SIGTERM, wait up to 5s, then SIGKILL.
 * - Windows: `taskkill /F /PID <pid>` (no SIGTERM equivalent).
 */
export async function stopServer(timeoutMs = 5_000): Promise<boolean> {
  const pid = readPid();
  if (pid === null) return false;

  if (!isProcessAlive(pid)) {
    try { unlinkSync(pidFile()); } catch { /* best effort */ }
    return false;
  }

  if (process.platform === 'win32') {
    await new Promise<void>((resolve) => {
      exec(`taskkill /F /PID ${pid}`, () => resolve());
    });
  } else {
    try { process.kill(pid, 'SIGTERM'); } catch { /* may already be exiting */ }
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline && isProcessAlive(pid)) {
      await new Promise((r) => setTimeout(r, 100));
    }
    if (isProcessAlive(pid)) {
      try { process.kill(pid, 'SIGKILL'); } catch { /* give up */ }
    }
  }

  try { unlinkSync(pidFile()); } catch { /* best effort */ }
  return true;
}