/**
 * 插件间**定向调用**（service）—— 进程内、恰好一个提供者、返回业务数据。
 *
 * 与广播总线（`event-bus.ts`）的区别，只在这四点：
 *
 * | | bus（广播） | services（调用） |
 * |---|---|---|
 * | 定向 | 否（0..n 订阅者） | **是**（恰好 1 个提供者） |
 * | 返回 | 只回报成败（handler 返回值被丢弃） | **业务数据** |
 * | 缺失 | 正常态（delivered:0） | **错误**（`unknown service`） |
 * | 抛错 | 吞掉，只计数 | **透传给调用方** |
 *
 * 与 `host.methods`（反向 IPC 表）的区别：那边面向**本会话 worker**，签名带 `sessionId`，
 * 且天然是私有的（worker 只跟自己插件的 server facet 说话）。这一面面向**其他插件**，
 * 无会话上下文。两者 MUST NOT 复用同一张表。
 *
 * 命名：MUST 是 `<key>.<资源>.<动作>`，前缀 MUST 等于提供者 key（`piServer.key`）。
 * 不做：payload schema 校验（形状由 spec 固定，缺字段由 handler 自己抛错）、跨进程。
 */

import { childLogger } from '../logger.js';

const logger = childLogger('plugin-services');

export type ServiceFailure = 'not-owner' | 'duplicate' | 'invalid-namespace';

export interface ServiceInfo {
  name: string;
  owner: string;
  /** 注册时声明的发现标签（可缺省）。 */
  namespace?: string;
}

/** `list()` 的过滤条件。`namespace` 为**精确匹配**（不做前缀包含）。 */
export interface ServiceListFilter {
  namespace?: string;
}

/** 调用方信息：`services.call` 时由宿主填，提供者只读。 */
export interface ServiceCallerMeta {
  pluginId: string;
}

export type ServiceHandler = (
  payload: unknown,
  meta: ServiceCallerMeta,
) => unknown | Promise<unknown>;

interface ProviderEntry {
  name: string;
  owner: string;
  handler: ServiceHandler;
  namespace?: string;
}

export interface PluginServices {
  /**
   * 声明一个服务。名字前缀不符 → `not-owner`；同名已存在 → `duplicate`。
   *
   * `namespace` 是可选发现标签：只校验形态（`<scope>.<...>`，如 `<key>.<接口名>`），**不校验该 scope 是否
   * 存在/声明过**，也不做所有权或抢注保护 —— 它是自由标签，不是身份。
   */
  provide(
    pluginId: string,
    key: string,
    name: string,
    handler: ServiceHandler,
    options?: { namespace?: string },
  ): { ok: boolean; reason?: ServiceFailure };
  /** 定向调用：返回业务数据；缺失/超时/提供者抛错都会抛给调用方。 */
  call(callerPluginId: string, name: string, payload?: unknown, options?: { timeoutMs?: number }): Promise<unknown>;
  /** 目录：全部已提供的服务；`filter.namespace` 精确匹配。 */
  list(filter?: ServiceListFilter): ServiceInfo[];
  /** 现有 namespace 清单（排错用）。 */
  namespaces(): string[];
  /** 某插件提供的服务（查询面用）。 */
  listOf(pluginId: string): ServiceInfo[];
  /** 卸载兜底：撤销该插件的全部服务。 */
  disposePlugin(pluginId: string): void;
  count(): number;
  clear(): void;
}

const DEFAULT_CALL_TIMEOUT_MS = 5_000;

function hasOwnerPrefix(key: string, name: string): boolean {
  return name.startsWith(`${key}.`) && name.length > key.length + 1;
}

/**
 * namespace 只校验**形态**：`<scope>.<至少一段>`（通常是 `<key>.<接口名>`）。
 *
 * 不校验那个 pluginId 是否存在/声明过 —— namespace 是"协议标签"（第三方可以自组织一份协议包
 * 定义它），平台不认领、不防抢注。`name` 的前缀才是簿记约束（卸载记账与排障）。
 */
function isValidNamespace(ns: string): boolean {
  if (typeof ns !== 'string' || ns.length < 3 || ns.length > 128) return false;
  if (!/^[a-zA-Z0-9_-]+(\.[a-zA-Z0-9_-]+)+$/.test(ns)) return false;
  return true;
}

export function createPluginServices(): PluginServices {
  const providers = new Map<string, ProviderEntry>();

  return {
    provide(pluginId, key, name, handler, options) {
      if (!hasOwnerPrefix(key, name)) {
        logger.error({ pluginId, key, name }, 'services.provide rejected: 名字必须以「插件 key.」为前缀');
        return { ok: false, reason: 'not-owner' };
      }
      if (typeof handler !== 'function') {
        logger.error({ pluginId, name }, 'services.provide rejected: handler 必须是函数');
        return { ok: false, reason: 'not-owner' };
      }
      const namespace = options?.namespace;
      if (namespace !== undefined && !isValidNamespace(namespace)) {
        logger.error({ pluginId, name, namespace }, 'services.provide rejected: namespace 形态非法（MUST 形如 <key>.<接口名>）');
        return { ok: false, reason: 'invalid-namespace' };
      }
      const existing = providers.get(name);
      if (existing) {
        logger.error({ pluginId, name, owner: existing.owner }, 'services.provide rejected: 同名服务已存在');
        return { ok: false, reason: 'duplicate' };
      }
      providers.set(name, { name, owner: pluginId, handler, namespace });
      return { ok: true };
    },

    async call(callerPluginId, name, payload, options) {
      const entry = providers.get(name);
      if (!entry) {
        logger.debug({ caller: callerPluginId, name }, 'services.call: unknown service');
        throw new Error(`unknown service: ${name}`);
      }
      const timeoutMs = options?.timeoutMs ?? DEFAULT_CALL_TIMEOUT_MS;
      const TIMEOUT = Symbol('timeout');

      const result = await Promise.race([
        Promise.resolve().then(() => entry.handler(payload, { pluginId: callerPluginId })),
        new Promise<typeof TIMEOUT>((resolve) => setTimeout(() => resolve(TIMEOUT), timeoutMs)),
      ]);

      if (result === TIMEOUT) {
        // 超时不取消：handler 仍在跑（进程内无取消原语），契约里写明
        logger.warn({ caller: callerPluginId, name, timeoutMs }, 'services.call: 超时（未取消 handler）');
        throw new Error(`service timeout: ${name}`);
      }
      return result;
    },

    list(filter) {
      const ns = filter?.namespace;
      return [...providers.values()]
        .filter((entry) => (ns === undefined ? true : entry.namespace === ns))
        .map(({ name, owner, namespace }) => (namespace ? { name, owner, namespace } : { name, owner }))
        .sort((a, b) => a.name.localeCompare(b.name));
    },

    listOf(pluginId) {
      return this.list().filter((s) => s.owner === pluginId);
    },

    namespaces() {
      const set = new Set<string>();
      for (const entry of providers.values()) if (entry.namespace) set.add(entry.namespace);
      return [...set].sort();
    },

    disposePlugin(pluginId) {
      for (const [name, entry] of providers) {
        if (entry.owner === pluginId) providers.delete(name);
      }
    },

    count() {
      return providers.size;
    },

    clear() {
      providers.clear();
    },
  };
}
