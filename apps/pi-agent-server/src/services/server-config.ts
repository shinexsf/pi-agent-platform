/**
 * `~/.pi/server/config.json` —— 服务器级配置的唯一读写实现。
 *
 * 两个消费者必须共用同一份逻辑（不能各写一份路径/合并规则）：
 * - HTTP：`GET/PUT /api/config/server`（管理页默认入口设置等）
 * - 插件 host：`host.serverConfig.get()` / `patch(partial)`（Launcher 安装时写 defaultRoute 等）
 */

import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';

export function serverConfigPath(): string {
  const home = process.env.HOME ?? process.env.USERPROFILE ?? process.env.HOMEPATH ?? '.';
  const sep = home.includes('\\') ? '\\' : '/';
  return `${home}${sep}.pi${sep}server${sep}config.json`;
}

/** 读配置；文件不存在/损坏/非对象时返回 `{}`（与旧 GET 行为一致）。 */
export async function readServerConfig(): Promise<Record<string, unknown>> {
  try {
    const filePath = serverConfigPath();
    if (!existsSync(filePath)) return {};
    const content = await fs.readFile(filePath, 'utf-8');
    const parsed = JSON.parse(content) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

export async function writeServerConfig(config: Record<string, unknown>): Promise<void> {
  const filePath = serverConfigPath();
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, JSON.stringify(config, null, 2), 'utf-8');
}

/** 浅合并写入并返回合并后的配置；`workspaceRoot` 是运行时派生值，不落盘。 */
export async function patchServerConfig(partial: Record<string, unknown>): Promise<Record<string, unknown>> {
  const { workspaceRoot: _runtimeWorkspaceRoot, ...persistable } = partial ?? {};
  const existing = await readServerConfig();
  const merged = { ...existing, ...persistable };
  await writeServerConfig(merged);
  return merged;
}
