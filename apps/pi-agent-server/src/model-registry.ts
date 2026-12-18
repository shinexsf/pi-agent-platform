/**
 * Server-side Model Registry wrapper.
 *
 * Wraps pi SDK `ModelRuntime` + `ModelRegistry` to provide:
 * - Lazy async initialization (don't block server startup)
 * - Cached list of available models (refreshed on demand)
 * - Graceful fallback when pi SDK init fails (return empty list, banner warns)
 *
 * Why server has its own ModelRegistry (R9 mitigation):
 *   - Worker is per-session; no global worker to query for model list
 *   - Server `/api/models` endpoint must serve all sessions globally
 *   - Accepting the dep cost is simpler than spawning temp discovery workers
 */

import path from 'node:path';
import { ModelRegistry, ModelRuntime } from '@earendil-works/pi-coding-agent';
import { childLogger } from '@pi-agent-platform/core';
import { config } from './config.js';

const logger = childLogger('model-registry');

export interface ModelInfo {
  provider: string;
  modelId: string;
  displayName: string;
  hasAuth: boolean;
}

let cachedRegistry: ModelRegistry | null = null;
let cachedRuntime: ModelRuntime | null = null;
let cachedModels: ModelInfo[] | null = null;
let initFailed = false;

/**
 * Initialize ModelRegistry. Returns cached instance if already initialized.
 * On failure, logs error and throws (caller can choose to continue with empty list).
 */
export async function initModelRegistry(): Promise<ModelRegistry> {
  if (cachedRegistry) return cachedRegistry;
  if (initFailed) {
    throw new Error('ModelRegistry previously failed to initialize');
  }
  // 显式传 agentDir 下的两个文件：ModelRuntime.create({}) 默认读 pi 自己的
  // getAgentDir()（PI_CODING_AGENT_DIR），会忽略本平台的 PI_AGENT_DIR。
  const runtime = await ModelRuntime.create({
    authPath: path.join(config.agentDir, 'auth.json'),
    modelsPath: path.join(config.agentDir, 'models.json'),
  });
  const registry = new ModelRegistry(runtime);
  cachedRuntime = runtime;
  cachedRegistry = registry;
  cachedModels = null; // invalidate cache
  return registry;
}

/**
 * The cached ModelRuntime (for provider catalog queries, e.g. dynamic
 * builtin-providers endpoint). null until initModelRegistry() succeeds.
 */
export function getInitializedRuntime(): ModelRuntime | null {
  return cachedRuntime;
}

/**
 * List available models. Lazily initializes registry on first call.
 * Returns empty list if initialization failed.
 */
export async function listAvailableModels(): Promise<ModelInfo[]> {
  if (cachedModels) return cachedModels;
  try {
    const registry = await initModelRegistry();
    const models = registry.getAvailable();
    cachedModels = models.map((m) => ({
      provider: m.provider,
      modelId: m.id,
      displayName: m.name || `${m.provider}/${m.id}`,
      hasAuth: registry.hasConfiguredAuth(m),
    }));
    return cachedModels;
  } catch (err) {
    initFailed = true;
    logger.error({ err }, 'listAvailableModels failed');
    return [];
  }
}

/**
 * 重新加载 models.json / auth.json（配置页 PUT /api/config/models 后调用）。
 *
 * 缓存了 registry/runtime/models 快照，不刷新的话新加的 provider / 模型要等
 * 服务重启才会出现在 /api/models 里。
 */
export async function refreshModelRegistry(): Promise<void> {
  cachedModels = null;
  initFailed = false;
  if (!cachedRegistry) return; // 尚未初始化：下次访问会直接读盘
  try {
    await cachedRegistry.refresh({ allowNetwork: false });
  } catch (err) {
    logger.warn({ err }, 'model runtime refresh failed; dropping cached runtime');
    resetModelRegistry();
  }
  cachedModels = null;
}

/**
 * Reset cached state (for tests).
 */
export function resetModelRegistry(): void {
  cachedRegistry = null;
  cachedRuntime = null;
  cachedModels = null;
  initFailed = false;
}
