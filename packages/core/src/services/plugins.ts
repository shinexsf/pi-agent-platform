/**
 * 插件加载与会话级闸门。
 *
 * 职责：
 * - 读 `registry.json` + 扫安装目录（孤儿检测），算出每个插件的运行时状态
 * - 按会话解析可用插件集合（`requires.plugins` 校验，**绝不代勾**）
 * - 监听注册表变化并驱动 `reload()`（server / web facet 立即生效；worker / extension 待下次 spawn）
 *
 * 与本文件的分工：**`startPluginRuntime()`（在 `services/plugin-extensions.ts`）负责
 * 真正 import 并在四个装载点执行注册**；本文件只负责"目录 → 快照/状态"与按会话裁剪。
 */

import { existsSync, readFileSync, readdirSync, statSync, watch, type FSWatcher } from 'node:fs';
import path from 'node:path';
import {
  describePluginState,
  readManifest,
  readRegistry,
  scanPluginDirs,
  scanSkillPaths,
  detectFacetEntry,
  listFacetDirs,
} from '../plugins/registry.js';
import { resolveRegistryFile } from '../plugins/registry.js';
import { FACET_SUPPORT, PLUGIN_FACET_NAMES } from '../plugins/constants.js';
import type {
  FacetEntryPoint,
  PluginFacetName,
  PluginManifest,
  PluginRegistryEntry,
  PluginStatus,
  ResolvedPlugin,
} from '@shinexsf/pi-plugin-types';
import type {
  PluginDependencyDTO,
  PluginDetailDTO,
  PluginEntryDTO,
} from '@pi-agent-platform/api-types';
import { childLogger } from '../logger.js';
import { isValidPluginKey } from '@pi-agent-platform/shared-types';
import { extensionSummary, loadPluginExtensions, type ExtensionSummary, type PluginRuntimeDeps } from './plugin-extensions.js';

const logger = childLogger('plugins');

export interface LoadedPlugin {
  entry: PluginRegistryEntry;
  /** 插件自声明的内部 key（`piServer.key`）；缺失/非法时为空串。 */
  key: string;
  /** 若本插件声明的 key 已被前面的已登记插件占用，这里是胜出者 id（本插件被判 degraded）。 */
  keyConflictOwner?: string;
  /** `npm` = 从 registry 安装（带 installed.json 台账）；`local` = `plugin add <dir>` 本地登记。 */
  source: 'npm' | 'local';
  status: PluginStatus;
  reason?: string;
  /** 开关 ∧ 声明 ∧ 入口（可加载）。 */
  facets: Partial<Record<PluginFacetName, boolean>>;
  /** 磁盘上声明了哪些 facet（只看目录）。 */
  declaredFacets: PluginFacetName[];
  /** registry 里显式关闭的 facet（原样）。 */
  switches: Partial<Record<PluginFacetName, boolean>>;
  /** 各 facet 的入口探测结果。 */
  entries: Partial<Record<PluginFacetName, FacetEntryPoint>>;
  /** 平台实际会装载的 facet。 */
  loadedFacets: PluginFacetName[];
  /** 插件自带的 skill 目录（`skills/*\/SKILL.md` 的父目录；不是 facet）。 */
  skillPaths: string[];
  manifest: PluginManifest | null;
}

export interface PluginSnapshot {
  plugins: LoadedPlugin[];
  /** 全局 kill switch 是否生效。 */
  disabledByFlag: boolean;
  /** 注册表文件路径，便于日志/调试。 */
  registryPath: string;
}

/** `PI_PLUGINS=0` 关闭全部插件（回退开关）。 */
export function killSwitchActive(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env.PI_PLUGINS;
  return raw === '0' || raw === 'false' || raw === 'off';
}

/**
 * 装载快照。
 *
 * - `enabled: false` → `disabled`
 * - 目录缺失 / 清单坏 / 契约版本不符 → `degraded`
 * - 有目录未登记 → 额外产出 `orphan` 条目（不加载，仅供展示）
 */
export function loadPlugins(pluginsDir: string): PluginSnapshot {
  const registryFile = resolveRegistryFile(pluginsDir);
  const disabledByFlag = killSwitchActive();
  if (disabledByFlag) {
    logger.info({ pluginsDir }, 'plugins disabled by PI_PLUGINS flag');
    return { plugins: [], disabledByFlag, registryPath: registryFile };
  }

  let file;
  try {
    file = readRegistry(registryFile);
  } catch (err) {
    logger.error({ err: String(err), registryFile }, 'failed to read plugin registry — continuing with no plugins');
    return { plugins: [], disabledByFlag, registryPath: registryFile };
  }

  const toLoaded = (entry: PluginRegistryEntry, keyConflictOwner?: string): LoadedPlugin => {
    const state = describePluginState(entry);
    const source: LoadedPlugin['source'] = existsSync(path.join(entry.dir, 'installed.json')) ? 'npm' : 'local';
    const key = state.manifest?.key ?? '';
    if (keyConflictOwner) {
      return {
        entry,
        key,
        keyConflictOwner,
        source,
        status: 'degraded',
        reason: `内部 key 冲突: "${key}" 已被 ${keyConflictOwner} 使用（本插件被裁决不加载）`,
        facets: {},
        declaredFacets: state.declaredFacets,
        switches: state.switches,
        entries: state.entries,
        loadedFacets: [],
        skillPaths: state.skillPaths ?? [],
        manifest: state.manifest,
      };
    }
    return {
      entry,
      key,
      source,
      status: state.status,
      reason: state.reason,
      facets: state.facets,
      declaredFacets: state.declaredFacets,
      switches: state.switches,
      entries: state.entries,
      loadedFacets: state.loadedFacets,
      skillPaths: state.skillPaths ?? [],
      manifest: state.manifest,
    };
  };

  // ── 1. 已登记插件（所有装载都来自 registry） ──────────────────────────────
  const plugins: LoadedPlugin[] = [];
  const byId = new Map<string, LoadedPlugin>();
  const keyOwners = new Map<string, string>();
  for (const entry of file.plugins) {
    // 先探测一次 key（manifest 可能缺失/非法；非法 key 由 describePluginState 判 degraded）
    const probe = describePluginState(entry);
    const declaredKey = probe.manifest?.key ?? '';
    let conflictOwner: string | undefined;
    if (isValidPluginKey(declaredKey)) {
      const owner = keyOwners.get(declaredKey);
      if (owner) {
        conflictOwner = owner;
        logger.error(
          { pluginId: entry.id, key: declaredKey, owner },
          'plugin key conflict — 后登记的插件被判 degraded（先登记的先占）',
        );
      } else {
        keyOwners.set(declaredKey, entry.id);
      }
    }
    const loaded = toLoaded(entry, conflictOwner);
    plugins.push(loaded);
    byId.set(entry.id, loaded);
  }

  // ── 2. 插件目录里未登记的 → orphan（不加载，只展示） ─────────────────────
  const registered = new Set(file.plugins.map((p) => path.resolve(p.dir)));
  for (const dir of scanPluginDirs(pluginsDir)) {
    if (registered.has(path.resolve(dir))) continue;
    const id = path.basename(dir);
    if (byId.has(id)) continue;
    const manifest = readManifest(dir);
    const entries: Partial<Record<PluginFacetName, FacetEntryPoint>> = {};
    for (const facet of PLUGIN_FACET_NAMES) entries[facet] = detectFacetEntry(dir, facet);
    const declaredFacets = listFacetDirs(dir);
    plugins.push({
      entry: { id, dir, enabled: false },
      key: manifest?.key ?? '',
      source: 'local',
      status: 'orphan',
      reason: '目录存在但未在 registry.json 登记（用 pi-server plugin add 重新登记）',
      facets: {},
      declaredFacets,
      switches: {},
      entries,
      loadedFacets: [],
      skillPaths: scanSkillPaths(dir),
      manifest,
    });
    byId.set(id, plugins[plugins.length - 1]!);
  }

  logger.info(
    {
      count: plugins.length,
      active: plugins.filter((p) => p.status === 'active').length,
      registryFile,
    },
    'plugin snapshot loaded',
  );
  return { plugins, disabledByFlag, registryPath: registryFile };
}

/** 转成对外的只读 DTO。 */
export function toPluginEntryDTO(plugin: LoadedPlugin): PluginEntryDTO {
  const manifest = plugin.manifest;
  return {
    id: plugin.entry.id,
    key: plugin.key,
    version: manifest?.version ?? '?',
    source: plugin.source,
    status: plugin.status,
    reason: plugin.reason,
    description: manifest?.description,
    author: manifest?.author,
    homepage: manifest?.homepage,
    facets: plugin.facets,
    declaredFacets: plugin.declaredFacets,
    switches: plugin.switches,
    loadedFacets: plugin.loadedFacets,
    entries: Object.fromEntries(
      PLUGIN_FACET_NAMES.map((facet) => [facet, detectFacetEntry(plugin.entry.dir, facet)]),
    ) as Record<PluginFacetName, FacetEntryPoint>,
    requires: manifest?.requiresPlugins ?? {},
    dir: plugin.entry.dir,
  };
}

/**
 * 判定一个 pi 插件是否已安装。
 *
 * 判定顺序（与 pi 自己的解析一致）：
 * 1. `<agentDir>/settings.json` 的 `packages`（剥 `npm:` 前缀）—— 用户显式装的
 * 2. `<agentDir>/npm/node_modules/<pkg>` —— 安装产物落地
 *
 * 两者都查不到 → `false`；settings 读不出来 → `null`（"我不知道" ≠ "没装"）。
 */
export function resolveDependency(
  name: string,
  range: string,
  agentDir: string,
): PluginDependencyDTO {
  let settingsReadable = true;
  let packages: string[] = [];
  try {
    const raw = readFileSync(path.join(agentDir, 'settings.json'), 'utf-8');
    const parsed = JSON.parse(raw) as { packages?: unknown };
    if (Array.isArray(parsed.packages)) {
      packages = parsed.packages.filter((p): p is string => typeof p === 'string');
    }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    // 文件不存在 = 没装任何扩展，这是可判定的 false；其它错误才算"未知"。
    if (code !== 'ENOENT') settingsReadable = false;
  }

  const stripNpm = (spec: string) => spec.replace(/^npm:/, '');
  if (packages.some((spec) => stripNpm(spec).split('@')[0] === name || stripNpm(spec).startsWith(`${name}@`) || stripNpm(spec) === name)) {
    return { name, range, installed: true, via: 'settings', version: readInstalledVersion(agentDir, name) };
  }

  const nested = path.join(agentDir, 'npm', 'node_modules', name, 'package.json');
  if (existsSync(nested)) {
    return { name, range, installed: true, via: 'node_modules', version: readInstalledVersion(agentDir, name) };
  }

  return { name, range, installed: settingsReadable ? false : null };
}

/** 读 `<agentDir>/npm/node_modules/<pkg>/package.json` 的版本（读不到就不报版本）。 */
function readInstalledVersion(agentDir: string, name: string): string | undefined {
  try {
    const raw = readFileSync(path.join(agentDir, 'npm', 'node_modules', name, 'package.json'), 'utf-8');
    const version = (JSON.parse(raw) as { version?: unknown }).version;
    return typeof version === 'string' ? version : undefined;
  } catch {
    return undefined;
  }
}

/**
 * 单个插件的详情视图：声明 + 入口探测 + 依赖安装状态。
 *
 * 只读：不写 registry、不动目录。`null` 表示 registry 里没有这个 id。
 */
export function describePluginDetail(
  pluginsDir: string,
  id: string,
  agentDir: string,
): PluginDetailDTO | null {
  const snapshot = getPluginSnapshot(pluginsDir);
  const plugin = snapshot.plugins.find((p) => p.entry.id === id);
  if (!plugin) return null;

  // 入口探测每次现读：编译产物可能刚被重新构建，缓存会让页面说谎。
  const entryPoints = Object.fromEntries(
    PLUGIN_FACET_NAMES.map((facet) => [facet, detectFacetEntry(plugin.entry.dir, facet)]),
  ) as Record<PluginFacetName, FacetEntryPoint>;

  const dependencies = Object.entries(plugin.manifest?.requiresPlugins ?? {}).map(([name, range]) =>
    resolveDependency(name, range, agentDir),
  );

  return {
    plugin: toPluginEntryDTO(plugin),
    entryPoints,
    dependencies,
    manifestPath: path.join(plugin.entry.dir, 'package.json'),
    registryEntry: {
      id: plugin.entry.id,
      key: plugin.key,
      dir: plugin.entry.dir,
      enabled: plugin.entry.enabled,
      source: plugin.source,
      /** orphan 是磁盘上存在但未登记目录；其余条目都在 registry.json 里。 */
      inRegistry: plugin.status !== 'orphan',
    },
  };
}

/** facet → 装载支持度（`server` 本期为 `declared-only`）。 */
export function facetSupportMap(): Record<PluginFacetName, 'loaded' | 'declared-only'> {
  return { ...FACET_SUPPORT };
}

/**
 * 会话级闸门解析。
 *
 * 通过条件（全部满足）：
 * 1. 插件在 registry 里处于 active
 * 2. **该 agent 的 `plugins` 启用列表里有它**（缺失即空 = 一个都不启用）
 * 3. 全部 `requires.plugins`（pi 扩展名）既已装在 pi、又在该 agent 的 `extensions` 里
 *
 * 校验失败不代勾：**声明 ≠ 启用**。
 *
 * @param enabledPlugins        该 agent 启用的平台插件 id（`config.plugins`）
 * @param installedPiExtensions pi 里已安装的 pi 插件名（settings.json 的 packages/extensions）
 * @param agentExtensions       该 agent 允许使用的 pi 插件名（`config.extensions`）
 */
export function resolveSessionPlugins(options: {
  snapshot: PluginSnapshot;
  enabledPlugins?: readonly string[];
  agentExtensions: readonly string[];
  installedPiExtensions: readonly string[];
}): ResolvedPlugin[] {
  const { snapshot, enabledPlugins, agentExtensions, installedPiExtensions } = options;
  if (snapshot.disabledByFlag) return [];

  const installed = new Set(installedPiExtensions.map((n) => n.toLowerCase()));
  const enabledByAgent = new Set(agentExtensions.map((n) => n.toLowerCase()));
  const chosen = new Set((enabledPlugins ?? []).map((id) => id.toLowerCase()));

  return snapshot.plugins.map((plugin) => {
    const base = { id: plugin.entry.id, key: plugin.key, dir: plugin.entry.dir };
    if (plugin.status !== 'active') {
      return { ...base, enabled: false, reason: plugin.reason ?? `status: ${plugin.status}` };
    }
    // 该 agent 没启用这个插件 → 会话内能力（工具/命令/钩子/skill）全部不注入。
    // server / web facet 是进程级全局资源，不受这里影响。
    if (!chosen.has(plugin.entry.id.toLowerCase())) {
      return { ...base, enabled: false, reason: '该 agent 未启用此插件' };
    }
    const missing = Object.keys(plugin.manifest?.requiresPlugins ?? {}).filter((name) => {
      const key = name.toLowerCase();
      if (!installed.has(key)) return true;
      return !enabledByAgent.has(key);
    });
    if (missing.length > 0) {
      return { ...base, enabled: false, reason: `依赖未启用: ${missing.join(', ')}` };
    }
    const extensionPath = plugin.facets.extension ? path.join(plugin.entry.dir, 'extension', 'index.js') : undefined;
    const workerPath = plugin.facets.worker ? path.join(plugin.entry.dir, 'worker', 'index.js') : undefined;
    // skill 与工具**同源生效**：插件对会话生效 → 自动获得，不占 agent 配置项。
    return { ...base, enabled: true, extensionPath, workerPath, skillPaths: plugin.skillPaths ?? [] };
  });
}

/**
 * 监听 registry.json 变化。
 * 返回停止函数。文件被原子写替换时目录监听仍有效。
 */
export function watchRegistry(pluginsDir: string, onChange: () => void): () => void {
  let watcher: FSWatcher | null = null;
  let timer: NodeJS.Timeout | null = null;

  const emit = (): void => {
    if (timer) clearTimeout(timer);
    // 原子写会先产生 tmp 文件再 rename，合并短时间内的多次事件
    timer = setTimeout(() => {
      timer = null;
      onChange();
    }, 150);
  };

  try {
    watcher = watch(pluginsDir, { persistent: false }, (_event, filename) => {
      if (!filename || String(filename).startsWith('registry.json')) emit();
    });
    watcher.on('error', (err) => logger.warn({ err: String(err) }, 'registry watcher error'));
  } catch (err) {
    logger.warn({ err: String(err), pluginsDir }, 'failed to watch plugin registry (server facets will not hot-reload)');
  }

  return () => {
    if (timer) clearTimeout(timer);
    watcher?.close();
  };
}

// ---------- 运行期快照缓存 ----------

let cached: { snapshot: PluginSnapshot; at: number } | null = null;
const SNAPSHOT_TTL_MS = 1_000;

/** 读快照（默认 1s 缓存，watcher 会主动失效）。 */
export function getPluginSnapshot(pluginsDir: string): PluginSnapshot {
  const now = Date.now();
  if (cached && now - cached.at < SNAPSHOT_TTL_MS) return cached.snapshot;
  const snapshot = loadPlugins(pluginsDir);
  cached = { snapshot, at: now };
  return snapshot;
}

/** 按内部 key 反查插件（只认冲突裁决后的胜出者；key 非法/空不匹配）。 */
export function findPluginByKey(pluginsDir: string, key: string): LoadedPlugin | undefined {
  if (!isValidPluginKey(key)) return undefined;
  return getPluginSnapshot(pluginsDir).plugins.find((p) => p.key === key && !p.keyConflictOwner);
}

/** 已注册插件的 key 表（key → pluginId），冲突时保留胜出者。 */
export function pluginKeyMap(pluginsDir: string): Map<string, string> {
  const map = new Map<string, string>();
  for (const plugin of getPluginSnapshot(pluginsDir).plugins) {
    if (!isValidPluginKey(plugin.key) || plugin.keyConflictOwner) continue;
    if (!map.has(plugin.key)) map.set(plugin.key, plugin.entry.id);
  }
  return map;
}

/** 强制失效（注册表变化时调用）。 */
export function invalidatePluginSnapshot(): void {
  cached = null;
}

// ---------- web facet 资源版本（前端动态 import 的 cache-busting） ----------

/**
 * 插件 `web/` 目录内容的版本串（最大 mtime + 总字节数）。
 *
 * 存在理由：浏览器按 **URL** 缓存 ES module，HTTP 的 `no-cache` 只能让网络层重取 ——
 * 同一个 URL 再 `import()` 拿到的仍是内存里那个模块。所以改完插件代码必须让 URL 变。
 * 用文件 mtime 而不是自增计数器：改文件/重装/reload 都会变，不依赖谁记得去递增。
 */
function webDirRevision(dir: string): string {
  let maxMtime = 0;
  let bytes = 0;
  const walk = (d: string, depth: number): void => {
    if (depth > 3) return;
    let names: string[];
    try {
      names = readdirSync(d);
    } catch {
      return;
    }
    for (const name of names) {
      const abs = path.join(d, name);
      let st;
      try {
        st = statSync(abs);
      } catch {
        continue;
      }
      if (st.isDirectory()) walk(abs, depth + 1);
      else {
        if (st.mtimeMs > maxMtime) maxMtime = st.mtimeMs;
        bytes += st.size;
      }
    }
  };
  walk(path.join(dir, 'web'), 0);
  if (!maxMtime) return '0';
  return `${Math.round(maxMtime).toString(36)}-${bytes.toString(36)}`;
}

let revisionCache: { at: number; value: Record<string, string> } | null = null;
const REVISION_TTL_MS = 1_000;

/**
 * 全部可装载插件的 web 资源版本（插件 id → 版本串）。
 *
 * 前端把它拼成 `/plugins/<id>/web/<entry>.js?v=<rev>`，于是 `plugin reload` / 重装 /
 * 直接改文件之后，下一次挂载拿到的必定是新模块（不需要手动清浏览器缓存）。
 */
export function pluginWebRevisions(pluginsDir: string): Record<string, string> {
  const now = Date.now();
  if (revisionCache && now - revisionCache.at < REVISION_TTL_MS) return revisionCache.value;
  const value: Record<string, string> = {};
  for (const plugin of getPluginSnapshot(pluginsDir).plugins) {
    const dir = plugin.entry.dir;
    if (!dir) continue;
    value[plugin.entry.id] = webDirRevision(dir);
  }
  revisionCache = { at: now, value };
  return value;
}

/**
 * 启动插件运行期：装载一次 + 监听注册表变化。
 *
 * 装载分两步：先算静态快照，再执行插件代码（`register()` / `init()`）。
 * 后者可能抛错/超时，所以整体是异步的。
 */
/** 运行期句柄：`stop()` 停监听，`reload()` 立刻按磁盘现状重装一遍（`plugin reload`）。 */
export interface PluginRuntimeHandle {
  stop(): void;
  reload(): Promise<ExtensionSummary>;
}

export async function startPluginRuntime(
  pluginsDir: string,
  deps: PluginRuntimeDeps,
): Promise<PluginRuntimeHandle> {
  invalidatePluginSnapshot();
  const snapshot = getPluginSnapshot(pluginsDir);
  await loadPluginExtensions(snapshot, deps);

  const reload = async (): Promise<ExtensionSummary> => {
    invalidatePluginSnapshot();
    const next = getPluginSnapshot(pluginsDir);
    await loadPluginExtensions(next, deps);
    logger.info(
      { count: next.plugins.length, active: next.plugins.filter((p) => p.status === 'active').length },
      'plugin runtime reloaded (server facets now; worker/extension facets on next spawn)',
    );
    return extensionSummary();
  };

  const stopWatch = watchRegistry(pluginsDir, () => {
    void reload().catch((err) => logger.error({ err: String(err) }, 'plugin extensions reload failed'));
  });
  return { stop: stopWatch, reload };
}
