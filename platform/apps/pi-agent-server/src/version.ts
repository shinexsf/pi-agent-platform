/**
 * 构建版本信息（`--version` / `/api/health` 的可读版本来源）。
 *
 * `dist/build-info.json` 由 `scripts/build-cli.mjs` 写在 cli 包的 `dist/` 根，
 * 打包后 server 代码位于 `dist/server/`，所以相对路径是 `../build-info.json`。
 * dev（tsx 直跑源码）与容器内 self-check 场景没有这个文件 → 回落到 `dev`。
 */
import { readFileSync } from 'node:fs';

export interface BuildInfo {
  version: string;
  commit: string;
  dirty: boolean;
  builtAt: string;
  buildId: string;
}

function readBuildInfo(): BuildInfo | null {
  try {
    const raw = readFileSync(new URL('../build-info.json', import.meta.url), 'utf8');
    const info = JSON.parse(raw) as Partial<BuildInfo>;
    if (typeof info.version !== 'string') return null;
    return {
      version: info.version,
      commit: info.commit ?? 'unknown',
      dirty: info.dirty === true,
      builtAt: info.builtAt ?? '',
      buildId: info.buildId ?? '',
    };
  } catch {
    return null;
  }
}

const INFO = readBuildInfo();

/** 只在 health 里露出的字段（不含路径、不含构建机信息）。 */
export const SERVER_VERSION = INFO
  ? { version: INFO.version, buildId: INFO.buildId, commit: INFO.commit, dirty: INFO.dirty }
  : { version: 'dev', buildId: null, commit: null, dirty: null };
