/**
 * 插件运行期扩展点注册表 + 装载器（change: plugin-mechanism-v2）。
 *
 * 装载点与它们的注册动作（按 facet 落位）：
 * - `server/index.js` 的 `init(host)` —— R1 页面 / R2 HTTP 路由 / R3 反向方法 / R4 表迁移
 * - `web/index.js` 的 `register(host)` —— 浏览器侧的**注册**入口（由 server 进程执行，
 *   这里没有 window / document）。它注册的是"浏览器要装什么"（页面 / 槽位 / 工具卡），
 *   真正渲染发生在浏览器；组件本体是 `mount(el, host)`，与本模块无关。
 * - `worker/`、`extension/` 由 worker 侧按 spawn 参数装载，也不在本模块
 *
 * 本模块同时是 server 侧 **PluginRuntimeRegistry 统一运行期注册中心**：
 * 按 pluginId 管理 UI/routes/actions/services/bus/反向方法/静态信息/`describe()` 声明/
 * rejected/registerError/disposer 账本；`disposePlugin()` 一把清完（含反向方法表）。
 *
 * 约定（硬规则在生命周期上执行）：
 * 1. **每个注册/订阅返回 disposer**，按插件 id 记账；重载/卸载统一撤除并清理外部表
 * 2. **宿主能力面真正可达**：插件拿到的 `host` 是入口实现的 `HostApi`
 *    （八个能力面 + `events` 出口 + `dataDir` 可写目录）—— 不是声明了却没人传的空接口
 * 3. **无效注册一律进 `rejected`**，绝不静默丢弃
 * 4. 插件 HTTP 端点走唯一一条分发路由（Hono 路由表首次请求后冻结）
 * 5. **注册只发生在 `init()/register()`**，不做运行期动态注册（顶层零副作用约定；
 *    不再用 `registrationCount()` 断言拦截）
 * 6. worker / extension facet 只有 bridge；可选 `describe()` 是纯静态声明，仅展示
 *
 * **两套命名空间都是正式契约，不是过渡别名**：
 * - `global.*`（menus / pages / routes）与会话无关，是全局 chrome
 * - `session.*`（surfaces / toolCards / headerActions）只对会话有意义
 * 它们定义在 `@shinexsf/pi-plugin-types` 的 `PluginRegistrationHost` 上，
 * 官方 / 本机插件仍可用（例如 `preview` 的 `web/index.js` 注册 `host.session.surfaces`）。别当遗留删掉。
 */

import { existsSync, statSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  type DirectoryDefinition,
  type Disposer,
  type ExtensionActivation,
  type MenuRegistration,
  type MessageRendererRegistration,
  type PageDefinition,
  type PageRegistration,
  type PluginExtensions,
  type PluginHost,
  type PluginRouteHandler,
  type PluginRouteRequest,
  type PluginRouteResponse,
  type RejectedRegistration,
  type RouteRegistration,
  type SlotDefinition,
  type SurfaceRegistration,
  type ToolCardRegistration,
  type ToolCardRegion,
  type PluginActionContext,
  type PluginActionDefinition,
  type PluginSessionsApi,
  type ExtensionFacetDescribe,
  type WorkerFacetDescribe,
  type PluginFacetName,
  type FacetEntryPoint,
  type ToolbarActionDefinition,
  type ToolbarActionItem,
} from '@shinexsf/pi-plugin-types';
import type { HostApi } from '../host-api.js';
import { PLUGIN_SLOT_NAMES, isPlatformSlotName, isPluginNamespaceSlotName } from '../plugins/constants.js';
import { childLogger } from '../logger.js';
import { validateParams } from '@pi-agent-platform/ipc-protocol';
import { getPluginSnapshot } from './plugins.js';
import type { LoadedPlugin, PluginSnapshot } from './plugins.js';
import type { ActionInfo, ActionToolDescriptor } from './plugin-actions.js';
import type { TopicInfo } from './event-bus.js';
import type { ServiceInfo } from './plugin-services.js';

const logger = childLogger('plugin-extensions');

/** 单个 `register()` / `init()` 的执行上限。同步死循环无法被打断，属已知边界。 */
const REGISTER_TIMEOUT_MS = 5_000;
/** `dispose()` 的等待上限：平台不等、不重试、不校验结果，但不让插件挂住重载。 */
const DISPOSE_TIMEOUT_MS = 3_000;
/** 可选 `describe()` 静态声明的调用上限。 */
const DESCRIBE_TIMEOUT_MS = 3_000;

const MENU_PARENTS = new Set(['config']);
const TOOL_MODES = new Set(['replace', 'regions']);
const TOOL_REGIONS: readonly ToolCardRegion[] = ['header', 'body', 'footer'];

/** R3 反向方法：`name` 是插件自报的短名，宿主拼前缀。 */
/** 反向方法 handler。`meta.source` = 调用方插件 id（平台填，插件无法伪造）。 */
type ReverseMethodHandler = (
  sessionId: string,
  args: unknown[],
  meta?: { source?: string },
) => Promise<unknown>;

/** 插件侧 handler 的形状（与 `PluginMethodsApi.handle` 一致）。 */
type PluginMethodHandler = (
  params: unknown,
  ctx: { sessionId: string },
) => unknown | Promise<unknown>;

/** 装载器需要的入口侧能力（内核不暴露 `WorkerPool`）。 */
export interface PluginRuntimeDeps {
  /** 入口实现的宿主能力面。 */
  host: HostApi;
  /** 动作登记表（动作契约的四类投影都落在这张表 + 既有三张表上）。 */
  actions: import('./plugin-actions.js').PluginActions;
  /** 动作 HTTP 面的全局开关（默认关闭）：关闭时动作路由一律 404。 */
  actionsHttpEnabled?: () => boolean;
  /** R3：把某插件的反向方法挂到 worker→master 分发表。 */
  registerService(
    source: `plugin:${string}`,
    kind: 'plugin',
    handlers: Record<string, ReverseMethodHandler>,
  ): void;
  /** 卸载/回滚时整组撤销某插件的反向方法（缺省时由入口侧按空组覆盖兼容）。 */
  unregisterService?(source: `plugin:${string}`): void;
  /**
   * R4 台账：插件登记过一次迁移就记一笔（卸载时 CLI 用它列出"留下的表"）。
   * 存储方式由入口决定（内核不管表结构），默认不记。
   */
  recordMigration?(pluginId: string, name: string): void;
  /**
   * 插件私有**可写**目录（绝对路径）。装载前由入口创建。
   *
   * 为什么不复用 `entry.dir`：bundled 插件装在 `dist/server/plugins/`，升级即被替换 ——
   * 状态文件写在那里等于每次升级都丢。入口负责把它指到数据根下。
   */
  dataDirFor(pluginId: string): string;
}

interface PluginRuntimeEntry {
  /** 插件包目录（`host.dir`，用于校验 `asset:` 图标等静态资产；dispose 时随 entry 清掉）。 */
  dir: string;
  extensions: PluginExtensions;
  /** 已注册端点（handler 不序列化，只留在这里）。 */
  routes: RouteRegistration[];
  /** 本插件注册产生的全部退订函数（**账本**）。 */
  disposers: Disposer[];
  /** facet 模块导出的可选 `dispose()`。 */
  disposeHooks: Array<() => unknown>;
  /** R3 收集的反向方法（flush 到 `registerService`）。 */
  methods: Record<string, ReverseMethodHandler>;
  /** 已打过的一次性 warn（避免每次调用刷屏）。 */
  warned: Set<string>;
  /** 静态包信息（装载时从快照抄入；统一注册中心查询面用）。 */
  static: PluginRuntimeStaticInfo | null;
  /** worker / extension facet 的可选 describe() 声明结果（纯展示元数据）。 */
  declared: PluginDeclaredInfo;
  /** 本插件当前已 flush 到 master 反向分发表的方法全名。 */
  reverseMethods: string[];
}

/** 平台统一运行期注册中心里的「静态包信息」片段。 */
export interface PluginRuntimeStaticInfo {
  facets: Partial<Record<PluginFacetName, boolean>>;
  declaredFacets: PluginFacetName[];
  loadedFacets: PluginFacetName[];
  skillPaths: string[];
  entryPoints: Partial<Record<PluginFacetName, FacetEntryPoint>>;
  workerPath?: string;
  extensionPath?: string;
  /** 动作工具描述符（查询时从统一 actions 表取，见 `getPluginRuntimeContributions`）。 */
  actionDescriptors: ActionToolDescriptor[];
}

/** worker / extension facet 的可选 describe() 声明（展示用，非运行期实际注册）。 */
export interface PluginDeclaredInfo {
  worker?: WorkerFacetDescribe;
  extension?: ExtensionFacetDescribe;
  errors?: Partial<Record<'worker' | 'extension', string>>;
}

/** 统一运行期注册中心对单个插件的完整查询结果。 */
export interface PluginRuntimeContributions {
  pluginId: string;
  key: string;
  loaded: boolean;
  extensions: PluginExtensions;
  interop: {
    topics: TopicInfo[];
    services: ServiceInfo[];
  };
  actions: ActionInfo[];
  reverseMethods: string[];
  static: PluginRuntimeStaticInfo | null;
  declared: PluginDeclaredInfo;
  rejected: RejectedRegistration[];
  registerError?: string;
}

const store = new Map<string, PluginRuntimeEntry>();
/** pluginId(full npm name) → 内部 key；仅当前装载轮有效。 */
const pluginKeyById = new Map<string, string>();
/** 全局唯一性索引（跨插件）。 */
const menuIds = new Set<string>();
const pageIds = new Set<string>();
const surfaceIds = new Set<string>();

const noopDisposer: Disposer = () => {};

/** 内核自己的命名空间（与 `__core__.` 方法名同源）：系统事件由内核发，插件自由订阅。 */
const CORE_ID = '__core__';
const TOPIC_PLUGIN_LOADED = `${CORE_ID}.plugin.loaded`;
const TOPIC_PLUGIN_UNLOADED = `${CORE_ID}.plugin.unloaded`;

/**
 * 声明内核固有 topic。
 *
 * `declaredBy: 'publisher'` → 只有内核能发（防冒名），任何插件都能订阅 —— 这正是
 * 「系统动作发生了」该有的语义。声明是幂等的（同 owner 同名覆盖），每次装载都调一遍。
 */
function declareCoreTopics(): void {
  const { host } = requireDeps();
  host.bus.declare(CORE_ID, CORE_ID, TOPIC_PLUGIN_LOADED, { declaredBy: 'publisher' });
  host.bus.declare(CORE_ID, CORE_ID, TOPIC_PLUGIN_UNLOADED, { declaredBy: 'publisher' });
}

/**
 * 发一条插件级事件（**一个插件一次**，不是每次注册一条）。
 *
 * payload 全部从既有账本汇总，不新增状态：插件带来了哪些 service / 页面 / 路由 / topic / 动作。
 * 消费者（例如 IM 网关）据此决定"要不要重新发现"，不需要轮询。
 */
function emitPluginLoaded(id: string, facets: Record<string, boolean | undefined>): void {
  try {
    const { host, actions } = requireDeps();
    const entry = store.get(id);
    host.bus.publish(CORE_ID, TOPIC_PLUGIN_LOADED, {
      pluginId: id,
      facets: Object.entries(facets)
        .filter(([, on]) => on === true)
        .map(([name]) => name),
      services: host.services.listOf(id).map((s) => (s.namespace ? { name: s.name, namespace: s.namespace } : { name: s.name })),
      pages: (entry?.extensions.pages ?? []).map((p) => p.path ?? p.id),
      routes: (entry?.extensions.routes ?? []).map((r) => `${r.method} ${r.path}`),
      topics: host.bus.topicsOf(id).map((topic) => topic.topic),
      actions: (actions?.listOf?.(id) ?? []).map((a) => a.name),
    });
  } catch (err) {
    logger.warn({ pluginId: id, err: String(err) }, 'plugin.loaded 事件发送失败');
  }
}

function emitPluginUnloaded(id: string): void {
  try {
    requireDeps().host.bus.publish(CORE_ID, TOPIC_PLUGIN_UNLOADED, { pluginId: id });
  } catch (err) {
    logger.warn({ pluginId: id, err: String(err) }, 'plugin.unloaded 事件发送失败');
  }
}

function emptyExtensions(): PluginExtensions {
  return {
    menus: [],
    pages: [],
    headerActions: [],
    sessionHeaderActions: [],
    routes: [],
    surfaces: [],
    toolCards: [],
    messageRenderers: [],
    rejected: [],
  };
}

function keyFor(id: string): string {
  return pluginKeyById.get(id) ?? '';
}

function entryFor(id: string): PluginRuntimeEntry {
  let entry = store.get(id);
  if (!entry) {
    entry = {
      dir: '',
      extensions: emptyExtensions(),
      routes: [],
      disposers: [],
      disposeHooks: [],
      methods: {},
      warned: new Set(),
      static: null,
      declared: {},
      reverseMethods: [],
    };
    store.set(id, entry);
  }
  return entry;
}

/** 账本记账：注册函数拿到 disposer 后统一塞进来。 */
function track(id: string, disposer: Disposer): Disposer {
  entryFor(id).disposers.push(disposer);
  return disposer;
}

/** 运行期注册汇总（`plugin reload` 摘要、诊断页、验收断言共用一份口径）。 */
export interface ExtensionSummary {
  plugins: number;
  menus: number;
  pages: number;
  headerActions: number;
  sessionHeaderActions: number;
  surfaces: number;
  toolCards: number;
  messageRenderers: number;
  routes: number;
  rejected: number;
  disposers: number;
  /** 本进程累计 import 次数（cache bust 生效的直接证据：每次 reload 必须增长）。 */
  imports: number;
}

export function extensionSummary(): ExtensionSummary {
  const total = { menus: 0, pages: 0, headerActions: 0, sessionHeaderActions: 0, surfaces: 0, toolCards: 0, messageRenderers: 0, routes: 0, rejected: 0, disposers: 0 };
  for (const entry of store.values()) {
    total.menus += entry.extensions.menus.length;
    total.pages += entry.extensions.pages.length;
    total.headerActions += entry.extensions.headerActions.length;
    total.sessionHeaderActions += entry.extensions.sessionHeaderActions.length;
    total.surfaces += entry.extensions.surfaces.length;
    total.toolCards += entry.extensions.toolCards.length;
    total.messageRenderers += entry.extensions.messageRenderers.length;
    total.routes += entry.extensions.routes.length;
    total.rejected += entry.extensions.rejected.length;
    total.disposers += entry.disposers.length;
  }
  return { plugins: store.size, ...total, imports: importCounter };
}

/** 硬重置（不调插件 `dispose()`）：测试与进程退出用。 */
export function resetPluginExtensions(): void {
  store.clear();
  pluginKeyById.clear();
  menuIds.clear();
  pageIds.clear();
  surfaceIds.clear();
}

function reject(id: string, kind: RejectedRegistration['kind'], entryId: string, reason: string): Disposer {
  entryFor(id).extensions.rejected.push({ kind, id: entryId, reason });
  logger.warn({ pluginId: id, kind, entryId, reason }, 'plugin registration rejected');
  return noopDisposer;
}

// ---------- 单类注册器（含校验；全部返回 disposer） ----------

function registerMenu(pluginId: string, def: MenuRegistration): Disposer {
  const entry = entryFor(pluginId).extensions;
  if (!def || typeof def.id !== 'string' || !def.id) return reject(pluginId, 'menu', '?', 'id 必须是非空字符串');
  if (typeof def.label !== 'string' || !def.label) return reject(pluginId, 'menu', def.id, 'label 必须是非空字符串');
  if (typeof def.page !== 'string' || !def.page) return reject(pluginId, 'menu', def.id, 'page 必须指向本插件的页面 id');
  const menuIconErr = validateIconRef(entryFor(pluginId).dir, def.icon, 'icon');
  if (menuIconErr) return reject(pluginId, 'menu', def.id, menuIconErr);
  if (def.parent !== undefined && !MENU_PARENTS.has(def.parent)) {
    return reject(pluginId, 'menu', def.id, `parent 只开放 ${[...MENU_PARENTS].join('/')}，收到 ${String(def.parent)}`);
  }
  if (menuIds.has(def.id)) return reject(pluginId, 'menu', def.id, '菜单 id 已被其他插件占用');
  menuIds.add(def.id);
  entry.menus.push({ ...def });
  return track(pluginId, () => {
    menuIds.delete(def.id);
    entry.menus = entry.menus.filter((m) => m.id !== def.id);
  });
}

function registerPage(pluginId: string, def: PageRegistration): Disposer {
  const entry = entryFor(pluginId).extensions;
  if (!def || typeof def.id !== 'string' || !def.id) return reject(pluginId, 'page', '?', 'id 必须是非空字符串');
  if (!def.directory && (typeof def.entry !== 'string' || !def.entry)) {
    return reject(pluginId, 'page', def.id, 'entry 必须是文件名');
  }
  if (def.directory && typeof def.path !== 'string') return reject(pluginId, 'page', def.id, 'directory 必须有 path');
  if (def.chrome !== undefined && def.chrome !== 'host' && def.chrome !== 'none') {
    return reject(pluginId, 'page', def.id, `chrome 只能是 host/none，收到 ${String(def.chrome)}`);
  }
  const pageIconErr = validateIconRef(entryFor(pluginId).dir, (def as PageRegistration & { icon?: unknown }).icon, 'icon');
  if (pageIconErr) return reject(pluginId, 'page', def.id, pageIconErr);
  if (pageIds.has(def.id)) return reject(pluginId, 'page', def.id, '页面 id 已被其他插件占用');
  pageIds.add(def.id);
  entry.pages.push(def.directory ? { ...def, entry: '' } : def);
  return track(pluginId, () => {
    pageIds.delete(def.id);
    entry.pages = entry.pages.filter((p) => p.id !== def.id);
  });
}

// ── R11 顶栏动作（统一 action 模型）────────────────────────────────────────

const TOOLBAR_ACTION_KINDS = new Set(['navigate', 'panel', 'modal', 'command', 'menu', 'custom']);
const TOOLBAR_ACTION_ITEM_KINDS = new Set(['navigate', 'panel', 'modal', 'command']);
const TOOLBAR_COMPACT_VALUES = new Set(['inline', 'menu', 'hide']);
const EXTENSION_ACTIVATIONS = new Set(['plugin', 'always']);

function isToolbarActionKind(value: unknown): value is ToolbarActionDefinition['kind'] {
  return typeof value === 'string' && TOOLBAR_ACTION_KINDS.has(value);
}

function isToolbarItemKind(value: unknown): value is ToolbarActionItem['kind'] {
  return typeof value === 'string' && TOOLBAR_ACTION_ITEM_KINDS.has(value);
}

function isExtensionActivation(value: unknown): value is ExtensionActivation {
  return value === 'plugin' || value === 'always';
}

function componentFileExists(dir: string, component: unknown): component is string {
  if (typeof component !== 'string' || !component) return false;
  return existsSync(path.join(dir, 'web', `${component}.js`));
}

/**
 * 统一校验插件 UI 的 `icon` 引用：AppIcon 名保持宽松；`asset:<web 相对 .svg>`
 * 必须是合法相对路径、不得越界、文件存在（单色 SVG，平台用 CSS mask 渲染）。
 */
function validateIconRef(dir: string, value: unknown, field = 'icon'): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || !value.trim()) return `${field} 必须是非空字符串`;
  if (!value.startsWith('asset:')) return undefined;
  const rel = value.slice('asset:'.length).trim();
  if (!rel || rel.startsWith('/') || rel.includes('..') || !/\.svg$/i.test(rel)) {
    return `${field} asset 必须是非空相对 .svg 路径（如 asset:icon.svg），收到 ${value}`;
  }
  const webRoot = path.resolve(dir, 'web');
  const iconFile = path.resolve(webRoot, rel);
  if (!iconFile.startsWith(webRoot + path.sep)) return `${field} 路径越界：${value}`;
  if (!existsSync(iconFile) || !statSync(iconFile).isFile()) {
    return `${field} 文件不存在：web/${rel}`;
  }
  return undefined;
}

/** 校验一条菜单项（kind 只能是 navigate/panel/modal/command）。 */
function validateToolbarActionItem(
  dir: string,
  item: unknown,
  index: number,
  scope: 'global' | 'session',
): string | undefined {
  if (!item || typeof item !== 'object' || Array.isArray(item)) return `items[${index}] 必须是对象`;
  const def = item as Partial<ToolbarActionItem>;
  if (typeof def.id !== 'string' || !def.id) return `items[${index}].id 必须是非空字符串`;
  if (typeof def.title !== 'string' || !def.title) return `items[${index}].title 必须是非空字符串`;
  const itemIconErr = validateIconRef(dir, def.icon, `items[${index}].icon`);
  if (itemIconErr) return itemIconErr;
  if (!isToolbarItemKind(def.kind)) {
    return `items[${index}].kind 只能是 navigate/panel/modal/command，收到 ${String(def.kind)}`;
  }
  return validateActionPayload(dir, def as { kind: string; path?: string; component?: string }, scope, `items[${index}].`);
}

/** 校验 kind 对应的 path/component 规则（menu 之外的动作与菜单项共用）。 */
function validateActionPayload(
  dir: string,
  def: { kind: string; path?: string; component?: string },
  scope: 'global' | 'session',
  prefix = '',
): string | undefined {
  if (def.kind === 'navigate') {
    if (scope === 'session') return `${prefix}navigate 仅允许管理页 global 注册（会话页不支持路由跳转）`;
    if (typeof def.path !== 'string' || !def.path.startsWith('/')) {
      return `${prefix}path 必须以 / 开头（navigate 必填）`;
    }
    if (def.component !== undefined) return `${prefix}navigate 不能再给 component`;
    return undefined;
  }
  if (def.kind === 'panel' || def.kind === 'modal' || def.kind === 'command' || def.kind === 'custom') {
    if (def.path !== undefined) return `${prefix}${def.kind} 不能给 path（仅 navigate 使用）`;
    if (typeof def.component !== 'string' || !def.component) {
      return `${prefix}component 必须是 web/<name>.js 的名字（${def.kind} 必填）`;
    }
    if (!componentFileExists(dir, def.component)) {
      return `${prefix}入口文件不存在：web/${def.component}.js`;
    }
    return undefined;
  }
  return `${prefix}未知 kind ${String(def.kind)}`;
}

/** 校验完整 ToolbarActionDefinition（global / session 共用，scope 决定 navigate 与 activation 限制）。 */
function validateToolbarAction(
  dir: string,
  def: unknown,
  scope: 'global' | 'session',
): string | undefined {
  if (!def || typeof def !== 'object' || Array.isArray(def)) return '动作必须是对象';
  const a = def as Partial<ToolbarActionDefinition>;
  if (typeof a.id !== 'string' || !a.id) return 'id 必须是非空字符串';
  if (typeof a.title !== 'string' || !a.title) return 'title 必须是非空字符串';
  const actionIconErr = validateIconRef(dir, a.icon, 'icon');
  if (actionIconErr) return actionIconErr;
  if (a.order !== undefined && (typeof a.order !== 'number' || !Number.isFinite(a.order))) return 'order 必须是有限数字';
  if (a.compact !== undefined && (typeof a.compact !== 'string' || !TOOLBAR_COMPACT_VALUES.has(a.compact))) {
    return `compact 只能是 inline/menu/hide，收到 ${String(a.compact)}`;
  }
  if (a.activation !== undefined) {
    if (!isExtensionActivation(a.activation)) return `activation 只能是 plugin/always，收到 ${String(a.activation)}`;
    if (scope === 'global') return '全局 headerAction 不支持 activation（仅会话级扩展点）';
  }
  if (a.badge !== undefined) {
    if (!a.badge || typeof a.badge !== 'object' || typeof a.badge.endpoint !== 'string' || !a.badge.endpoint.startsWith('/')) {
      return 'badge.endpoint 必须以 / 开头';
    }
  }
  if (!isToolbarActionKind(a.kind)) {
    return `kind 必须是 navigate/panel/modal/command/menu/custom，收到 ${String(a.kind)}`;
  }
  if (a.kind === 'menu') {
    if (a.path !== undefined || a.component !== undefined) return 'menu 不能同时提供 path/component';
    if (!Array.isArray(a.items) || a.items.length === 0) return 'menu.items 必须是非空数组';
    const ids = new Set<string>();
    for (let i = 0; i < a.items.length; i += 1) {
      const item = a.items[i];
      const itemErr = validateToolbarActionItem(dir, item, i, scope);
      if (itemErr) return itemErr;
      const id = (item as ToolbarActionItem).id;
      if (ids.has(id)) return `menu.items[${i}].id 重复（${id}）`;
      ids.add(id);
    }
    return undefined;
  }
  if (a.items !== undefined) return '只有 kind=menu 可以提供 items';
  return validateActionPayload(dir, a as { kind: string; path?: string; component?: string }, scope);
}

function registerToolbarAction(
  pluginId: string,
  dir: string,
  def: ToolbarActionDefinition,
  scope: 'global' | 'session',
): Disposer {
  const entry = entryFor(pluginId).extensions;
  const rejectKind = scope === 'global' ? 'headerAction' : 'sessionHeaderAction';
  const label = scope === 'global' ? 'headerAction' : 'sessionHeaderAction';
  const id = def && typeof def.id === 'string' && def.id ? def.id : '?';
  const error = validateToolbarAction(dir, def, scope);
  if (error) return reject(pluginId, rejectKind, id, error);
  const list = scope === 'global' ? entry.headerActions : entry.sessionHeaderActions;
  if (list.some((h) => h.id === def.id)) {
    return reject(pluginId, rejectKind, def.id, `同一插件内 ${label} id 重复`);
  }
  const stored: ToolbarActionDefinition = {
    ...def,
    ...(scope === 'session' ? { activation: def.activation ?? 'plugin' } : {}),
    ...(def.items ? { items: def.items.map((item) => ({ ...item })) } : {}),
  };
  if (scope === 'global') entry.headerActions.push(stored);
  else entry.sessionHeaderActions.push(stored);
  return track(pluginId, () => {
    if (scope === 'global') entry.headerActions = entry.headerActions.filter((h) => h.id !== def.id);
    else entry.sessionHeaderActions = entry.sessionHeaderActions.filter((h) => h.id !== def.id);
  });
}

/** R11 管理页顶栏动作（global scope）。 */
function registerHeaderAction(pluginId: string, dir: string, def: ToolbarActionDefinition): Disposer {
  return registerToolbarAction(pluginId, dir, def, 'global');
}

/** R11 会话页顶栏动作（session scope；不允许 navigate）。 */
function registerSessionHeaderAction(pluginId: string, dir: string, def: ToolbarActionDefinition): Disposer {
  return registerToolbarAction(pluginId, dir, def, 'session');
}

function registerSurface(pluginId: string, dir: string, def: SurfaceRegistration): Disposer {
  const entry = entryFor(pluginId).extensions;
  if (!def || typeof def.id !== 'string' || !def.id) return reject(pluginId, 'surface', '?', 'id 必须是非空字符串');
  // 槽位名两空间：平台空间（闭合枚举，平台渲染 chrome）与插件空间（`<key>.<name>`，
  // 由某个插件当宿主时定义语义）。插件空间只判形态，不判前缀插件是否存在。
  const platformSlot = isPlatformSlotName(def.slot);
  const pluginSlot = isPluginNamespaceSlotName(def.slot);
  if (!platformSlot && !pluginSlot) {
    return reject(
      pluginId,
      'surface',
      def.id,
      `invalid-slot-name：槽位名 ${String(def.slot)} 既不是平台空间（${PLUGIN_SLOT_NAMES.join(', ')}），也不是插件空间的 <key>.<name>`,
    );
  }
  if (def.activation !== undefined && !isExtensionActivation(def.activation)) {
    return reject(pluginId, 'surface', def.id, `activation 只能是 plugin/always，收到 ${String(def.activation)}`);
  }
  if (!platformSlot && def.activation !== undefined) {
    return reject(pluginId, 'surface', def.id, '插件空间槽位不支持 activation（仅会话级扩展点）');
  }
  const surfaceIconErr = validateIconRef(dir, def.icon, 'icon');
  if (surfaceIconErr) return reject(pluginId, 'surface', def.id, surfaceIconErr);
  if (typeof def.entry !== 'string' || !def.entry) return reject(pluginId, 'surface', def.id, 'entry 必须是文件名');
  const key = `${def.slot}::${def.id}`;
  if (surfaceIds.has(key)) return reject(pluginId, 'surface', def.id, `槽位 ${def.slot} 内已有同名挂载点`);
  const file = path.join(dir, 'web', `${def.entry}.js`);
  if (!existsSync(file)) {
    return reject(pluginId, 'surface', def.id, `入口文件不存在：${path.relative(dir, file)}`);
  }
  surfaceIds.add(key);
  entry.surfaces.push({
    ...def,
    scope: platformSlot ? 'session' : 'global',
    ...(platformSlot ? { activation: def.activation ?? 'plugin' } : {}),
  });
  return track(pluginId, () => {
    surfaceIds.delete(key);
    entry.surfaces = entry.surfaces.filter((s) => !(s.slot === def.slot && s.id === def.id));
  });
}

const MESSAGE_RENDERER_TARGETS = new Set(['user-bubble', 'user-images', 'user-files', 'system-event', 'custom-message']);

/** R12 消息渲染器替换（session scope；当前仅 user-bubble）。 */
function registerMessageRenderer(pluginId: string, dir: string, def: MessageRendererRegistration): Disposer {
  const entry = entryFor(pluginId).extensions;
  if (!def || typeof def.id !== 'string' || !def.id) {
    return reject(pluginId, 'messageRenderer', '?', 'id 必须是非空字符串');
  }
  if (typeof def.target !== 'string' || !MESSAGE_RENDERER_TARGETS.has(def.target)) {
    return reject(pluginId, 'messageRenderer', def.id, `target 只能是 ${[...MESSAGE_RENDERER_TARGETS].join('/')}，收到 ${String(def.target)}`);
  }
  if (def.title !== undefined && (typeof def.title !== 'string' || !def.title)) {
    return reject(pluginId, 'messageRenderer', def.id, 'title 必须是非空字符串（可省略）');
  }
  if (def.order !== undefined && (typeof def.order !== 'number' || !Number.isFinite(def.order))) {
    return reject(pluginId, 'messageRenderer', def.id, 'order 必须是有限数字');
  }
  if (def.match !== undefined) {
    if (typeof def.match !== 'string' || !def.match) return reject(pluginId, 'messageRenderer', def.id, 'match 必须是非空字符串（可省略）');
    if (def.target !== 'custom-message') return reject(pluginId, 'messageRenderer', def.id, 'match 仅 custom-message 使用');
  }
  if (def.activation !== undefined && !isExtensionActivation(def.activation)) {
    return reject(pluginId, 'messageRenderer', def.id, `activation 只能是 plugin/always，收到 ${String(def.activation)}`);
  }
  if (typeof def.entry !== 'string' || !def.entry) {
    return reject(pluginId, 'messageRenderer', def.id, 'entry 必须是文件名');
  }
  if (entry.messageRenderers.some((r) => r.id === def.id)) {
    return reject(pluginId, 'messageRenderer', def.id, '同一插件内 messageRenderer id 重复');
  }
  const file = path.join(dir, 'web', `${def.entry}.js`);
  if (!existsSync(file)) {
    return reject(pluginId, 'messageRenderer', def.id, `入口文件不存在：${path.relative(dir, file)}`);
  }
  entry.messageRenderers.push({ ...def, activation: def.activation ?? 'plugin' });
  return track(pluginId, () => {
    entry.messageRenderers = entry.messageRenderers.filter((r) => r.id !== def.id);
  });
}

function registerToolCard(pluginId: string, dir: string, def: ToolCardRegistration): Disposer {
  const entry = entryFor(pluginId).extensions;
  if (!def || typeof def.tool !== 'string' || !def.tool) {
    return reject(pluginId, 'toolCard', '?', 'tool 必须是非空字符串');
  }
  if (def.match !== undefined && def.match !== 'exact' && def.match !== 'prefix') {
    return reject(pluginId, 'toolCard', def.tool, `match 只能是 exact/prefix，收到 ${String(def.match)}`);
  }
  if (!TOOL_MODES.has(def.mode)) return reject(pluginId, 'toolCard', def.tool, `mode 只能是 replace/regions`);
  if (def.fold !== undefined && def.fold !== 'never') {
    return reject(pluginId, 'toolCard', def.tool, `fold 只能是 never，收到 ${String(def.fold)}`);
  }
  if (def.activation !== undefined && !isExtensionActivation(def.activation)) {
    return reject(pluginId, 'toolCard', def.tool, `activation 只能是 plugin/always，收到 ${String(def.activation)}`);
  }
  if (entry.toolCards.some((t) => t.tool === def.tool && (t.match ?? 'exact') === (def.match ?? 'exact'))) {
    return reject(pluginId, 'toolCard', def.tool, '同一 tool 重复接管');
  }
  const declared = def.mode === 'replace' ? [def.entry] : Object.values(def.regions ?? {});
  for (const name of declared) {
    if (typeof name !== 'string' || !name) return reject(pluginId, 'toolCard', def.tool, '入口名缺失');
    const file = path.join(dir, 'web', `${name}.js`);
    if (!existsSync(file)) {
      return reject(pluginId, 'toolCard', def.tool, `入口文件不存在：${path.relative(dir, file)}`);
    }
  }
  if (def.mode === 'replace' && !def.entry) return reject(pluginId, 'toolCard', def.tool, 'mode=replace 必须给 entry');
  if (def.mode === 'regions' && (!def.regions || Object.keys(def.regions).length === 0)) {
    return reject(pluginId, 'toolCard', def.tool, 'mode=regions 必须给 regions');
  }
  if (def.regions) {
    for (const region of Object.keys(def.regions)) {
      if (!TOOL_REGIONS.includes(region as ToolCardRegion)) {
        return reject(pluginId, 'toolCard', def.tool, `未知区域 ${region}`);
      }
    }
  }
  entry.toolCards.push({ ...def, activation: def.activation ?? 'plugin' });
  return track(pluginId, () => {
    entry.toolCards = entry.toolCards.filter((t) => !(t.tool === def.tool && (t.match ?? 'exact') === (def.match ?? 'exact')));
  });
}

/**
 * 校验路由模式：`/a/:id/b` 与 `/a/*` 合法；`*` 只能在最后一段。
 *
 * 段级模式而不是 glob：插件要的是"这个前缀下的都给我"（webhook / 回调），
 * 复杂匹配应该由插件自己在 handler 内做 —— 平台只负责把原始路径送到。
 */
function checkRoutePattern(pattern: string): string | undefined {
  const segments = pattern.split('/');
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i]!;
    if (seg === '*') {
      if (i !== segments.length - 1) return '`*` 只能作为最后一段';
      continue;
    }
    if (seg.includes('*')) return '`*` 必须独占一段（写 `/webhooks/*`，不要 `/webhooks/a*`）';
    if (seg.startsWith(':') && seg.length === 1) return '命名参数不能为空（写 `:id`）';
    if (seg.includes(':') && !seg.startsWith(':')) return '命名参数必须独占一段';
  }
  return undefined;
}

/** 两段模式是否等价（字面量相同，或同位置都是 `:` 参数）。用于拦截交叠注册。 */
function samePattern(a: string, b: string): boolean {
  const sa = a.split('/');
  const sb = b.split('/');
  if (sa.length !== sb.length) return false;
  return sa.every((seg, i) => {
    const other = sb[i]!;
    if (seg === other) return true;
    return seg.startsWith(':') && other.startsWith(':');
  });
}

/** 段匹配：返回解出的参数，不匹配返回 `null`。 */
function matchRoutePattern(pattern: string, requestPath: string): Record<string, string> | null {
  const patternSegs = pattern.split('/');
  const pathSegs = requestPath.split('/');
  const params: Record<string, string> = {};
  for (let i = 0; i < patternSegs.length; i++) {
    const seg = patternSegs[i]!;
    if (seg === '*') {
      params['*'] = pathSegs.slice(i).join('/');
      return params;
    }
    const actual = pathSegs[i];
    if (actual === undefined) return null;
    if (seg.startsWith(':')) {
      params[seg.slice(1)] = decodeURIComponent(actual);
      continue;
    }
    if (seg !== actual) return null;
  }
  return pathSegs.length === patternSegs.length ? params : null;
}

function registerRoute(pluginId: string, def: RouteRegistration, phase: 'register' | 'init'): Disposer {
  const runtime = entryFor(pluginId);
  if (phase !== 'init') {
    return reject(pluginId, 'route', String(def?.path), '路由只能在 server facet 的 init() 里注册');
  }
  if (!def || typeof def.path !== 'string' || !def.path.startsWith('/')) {
    return reject(pluginId, 'route', String(def?.path), 'path 必须以 / 开头');
  }
  const patternError = checkRoutePattern(def.path);
  if (patternError) return reject(pluginId, 'route', def.path, patternError);
  if (def.path.startsWith('/api/p/')) return reject(pluginId, 'route', def.path, '不能注册 /api/p/ 前缀（平台已自动加上）');
  if (typeof def.handler !== 'function') return reject(pluginId, 'route', def.path, 'handler 必须是函数');
  const method = String(def.method).toUpperCase() as RouteRegistration['method'];
  if (!['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(method)) {
    return reject(pluginId, 'route', `${method} ${def.path}`, `不支持的 method ${String(def.method)}`);
  }
  if (runtime.routes.some((r) => r.method === method && r.path === def.path)) {
    return reject(pluginId, 'route', `${method} ${def.path}`, '同一 method+path 重复注册');
  }
  if (runtime.routes.some((r) => r.method === method && samePattern(r.path, def.path))) {
    return reject(pluginId, 'route', `${method} ${def.path}`, `与已有模式 ${method} ${runtime.routes.find((r) => r.method === method && samePattern(r.path, def.path))!.path} 交叠`);
  }
  runtime.routes.push({ method, path: def.path, handler: def.handler });
  runtime.extensions.routes.push({ method, path: def.path });
  return track(pluginId, () => {
    runtime.routes = runtime.routes.filter((r) => !(r.method === method && r.path === def.path));
    runtime.extensions.routes = runtime.extensions.routes.filter((r) => !(r.method === method && r.path === def.path));
  });
}

// ---------- 宿主对象 ----------

/** 一次装载的共享依赖（host + 反向方法登记口）。 */
let runtimeDeps: PluginRuntimeDeps | null = null;

function requireDeps(): PluginRuntimeDeps {
  if (!runtimeDeps) throw new Error('plugin runtime deps not set — call loadPluginExtensions(snapshot, deps) first');
  return runtimeDeps;
}

/** 记一条一次性 warn（同一 key 只打一次）。 */
function warnOnce(id: string, key: string, message: string): void {
  const entry = entryFor(id);
  if (entry.warned.has(key)) return;
  entry.warned.add(key);
  logger.warn({ pluginId: id }, message);
}

/**
 * 构造插件拿到的 `host`。
 *
 * 两组面都是**正式契约**（都在 `plugin-types` 里声明）：
 * - 能力面：`sessions` / `agents` / `db` / `lifecycle` / `bus` / `services` / `actions` /
 *   `attachments` / `serverConfig` + `events` 出口 + `dataDir`
 * - 注册面：`ui` / `http` / `methods`（v2 写法）与 `global.*` / `session.*`（同义注册入口）
 */
function buildHost(plugin: LoadedPlugin, phase: 'register' | 'init'): PluginHost & {
  global: {
    menus: { register(def: MenuRegistration): Disposer };
    pages: { register(def: PageRegistration): Disposer };
    routes: { register(def: RouteRegistration): Disposer };
  };
  session: {
    surfaces: { register(def: SurfaceRegistration): Disposer };
    toolCards: { register(def: ToolCardRegistration): Disposer };
    headerActions: { register(def: ToolbarActionDefinition): Disposer };
    messageRenderers: { register(def: MessageRendererRegistration): Disposer };
  };
  ui: {
    page(def: PageDefinition): Disposer;
    slot(def: SlotDefinition): Disposer;
    headerAction(def: ToolbarActionDefinition): Disposer;
    toolCard(def: ToolCardRegistration): Disposer;
    messageRenderer(def: MessageRendererRegistration): Disposer;
    directory(def: DirectoryDefinition): Disposer;
  };
  http: { route(def: RouteRegistration): Disposer };
  methods: { handle(name: string, handler: ReverseMethodHandlerWithoutSession): Disposer };
  actions: { define(defs: Record<string, PluginActionDefinition>): void };
  serverConfig: {
    get(): Promise<Record<string, unknown>>;
    patch(partial: Record<string, unknown>): Promise<Record<string, unknown>>;
  };
  attachments: {
    upload(input: {
      sessionId: string;
      bytes: Uint8Array;
      mimeType: string;
      filename?: string;
    }): Promise<{
      id: string;
      sha: string;
      mimeType: string;
      sizeBytes: number;
      filename: string;
      originalFilename: string;
    }>;
    resolvePath(sessionId: string, name: string): string;
  };
  bus: {
    declare(topic: string, options: { declaredBy: 'publisher' | 'subscriber' }): { ok: boolean; reason?: string };
    publish(topic: string, payload?: unknown): { ok: boolean; delivered: number; reason?: string };
    publishAndWait(
      topic: string,
      payload?: unknown,
      options?: { timeoutMs?: number },
    ): Promise<{ ok: boolean; handled: number; failed: number; timedOut: number; reason?: string }>;
    subscribe(
      topic: string,
      listener: (payload: unknown) => void,
    ): { dispose: Disposer; state: 'matched' | 'pending' };
    topics(): unknown[];
  };
  services: {
    provide(
      name: string,
      handler: (payload: unknown) => unknown | Promise<unknown>,
      options?: { namespace?: string },
    ): { ok: boolean; reason?: string };
    call(name: string, payload?: unknown, options?: { timeoutMs?: number }): Promise<unknown>;
    list(filter?: { namespace?: string }): Array<{ name: string; owner: string; namespace?: string }>;
    namespaces(): string[];
  };
} {
  const id = plugin.entry.id;
  const key = plugin.key;
  const dir = plugin.entry.dir;
  const { host } = requireDeps();

  const ui = {
    /** R1 整页：一次注册同时产生页面 + 菜单（菜单由路由推出）。 */
    page(def: PageDefinition): Disposer {
      if (!def || typeof def.path !== 'string' || !def.path.startsWith('/')) {
        return reject(id, 'page', String(def?.path), 'path 必须以 / 开头');
      }
      if (typeof def.label !== 'string' || !def.label) {
        return reject(id, 'page', def.path, 'label 必须是非空字符串');
      }
      if (!def.directory && (typeof def.component !== 'string' || !def.component)) {
        return reject(id, 'page', def.path, '非目录页面必须给 component');
      }
      if (def.chrome !== undefined && def.chrome !== 'host' && def.chrome !== 'none') {
        return reject(id, 'page', def.path, `chrome 只能是 host/none，收到 ${String(def.chrome)}`);
      }
      const pageIconErr = validateIconRef(dir, def.icon, 'icon');
      if (pageIconErr) return reject(id, 'page', def.path, pageIconErr);
      // 组件名即页面 id：`/im/channels` → 页面 id 由插件内部 key + 路径派生，避免跨插件撞车。
      const pageId = `${key}${def.path}`;
      const pageDisposer = registerPage(id, {
        id: pageId,
        entry: def.directory ? '' : (def.component ?? ''),
        path: def.path,
        // 页面注册自身保留展示元数据：nav:false 不登记 menu 也不丢 label/icon/order。
        label: def.label,
        ...(def.icon !== undefined ? { icon: def.icon } : {}),
        ...(typeof def.order === 'number' ? { order: def.order } : {}),
        ...(def.nav === false ? { nav: false } : {}),
        ...(def.directory ? { directory: true } : {}),
        ...(typeof def.parent === 'string' && def.parent ? { parent: def.parent } : {}),
        ...(def.chrome ? { chrome: def.chrome } : {}),
      });
      if (pageDisposer === noopDisposer) return pageDisposer;
      // `nav: false` = 只登记路由，不占导航项（入口在别处，例如顶栏动作面板里的「查看全部」）
      if (def.nav === false) return pageDisposer;
      const menuDisposer = registerMenu(id, {
        id: pageId,
        label: def.label,
        icon: def.icon,
        order: def.order,
        page: pageId,
      });
      return track(id, () => {
        menuDisposer();
        pageDisposer();
      });
    },
    /** 纯目录一级节点：无路由/无组件；子页用 `parent: path` 挂到它下面。 */
    directory(def: DirectoryDefinition): Disposer {
      return ui.page({ ...def, directory: true });
    },
    /** R9 局部挂载点：槽位名只能取平台已定义的。 */
    slot(def: SlotDefinition): Disposer {
      return registerSurface(id, dir, {
        id: def.id,
        slot: def.slot,
        entry: def.component,
        title: def.title ?? def.id,
        icon: def.icon,
        order: def.order,
        ...(def.activation ? { activation: def.activation } : {}),
      });
    },
    headerAction: (def: ToolbarActionDefinition) => registerHeaderAction(id, dir, def),
    toolCard: (def: ToolCardRegistration) => registerToolCard(id, dir, def),
    messageRenderer: (def: MessageRendererRegistration) => registerMessageRenderer(id, dir, def),
  };

  return {
    id,
    key,
    dir,
    // 插件私有可写目录：状态文件写这里（`dir` 在打包态会被升级覆盖）。
    dataDir: requireDeps().dataDirFor(id),
    // ── 能力面（真接口）──
    sessions: {
      call: (sessionId, name, args) => host.sessions.call(sessionId, name, args ?? []),
      // 会话/agent 面一律 Promise：宿主机将来可能跨进程（Electron / 远程），
      // 而内核这边是同步实现 —— 这里把同步包成 Promise，形状对外稳定。
      get: (sessionId) => Promise.resolve(host.sessions.get(sessionId)),
      list: () => Promise.resolve(host.sessions.list()),
      status: (sessionId) => Promise.resolve(host.sessions.status(sessionId)),
      hasRow: (sessionId) => Promise.resolve(host.sessions.hasRow(sessionId)),
      subscribe: (sessionId, listener, onDispose) =>
        track(id, host.sessions.subscribe(sessionId, listener, onDispose)),
      ensure: (input) => host.sessions.ensure(input),
      systemEvent: (input) => host.sessions.systemEvent(input),
      // 会话管理：与 HTTP 路由共用同一份实现（跨 worker + DB 双写，插件自己拼会漏一半）。
      // 返回的 SessionDTO 在插件契约里是宽松形状（`PluginSessionDetail`）——插件按需读字段，
      // 平台保证字段名稳定；这一处 cast 是宿主边界的唯一妥协点。
      detail: async (sessionId) =>
        host.sessions.detail(sessionId) as unknown as Awaited<ReturnType<PluginSessionsApi['detail']>>,
      find: async (filter) =>
        host.sessions.find(filter) as unknown as Awaited<ReturnType<PluginSessionsApi['find']>>,
      update: async (sessionId, patch) =>
        host.sessions.update(sessionId, patch as never) as unknown as Awaited<
          ReturnType<PluginSessionsApi['update']>
        >,
      restart: (sessionId) => host.sessions.restart(sessionId),
      // 会话树 / fork：同上，与路由同一实现；DTO 在插件契约里是宽松形状。
      tree: async (sessionId) =>
        host.sessions.tree(sessionId) as unknown as Awaited<ReturnType<PluginSessionsApi['tree']>>,
      navigate: (sessionId, entryId, opts) => host.sessions.navigate(sessionId, entryId, opts),
      fork: async (sessionId, opts) =>
        host.sessions.fork(sessionId, opts) as unknown as Awaited<ReturnType<PluginSessionsApi['fork']>>,
    },
    agents: {
      list: async () => host.agents.list().map((a) => ({ ...a })),
      get: async (agentId) => {
        const agent = host.agents.get(agentId);
        return agent ? { ...agent } : null;
      },
      update: (agentId, patch) => {
        host.agents.update(agentId, patch as never);
        return Promise.resolve();
      },
      create: async (input) => host.agents.create(input as never) as unknown as Record<string, unknown>,
    },
    serverConfig: {
      get: () => host.serverConfig.get(),
      patch: (partial) => host.serverConfig.patch(partial),
    },
    db: {
      migrate(name, ddl) {
        host.db.migrate(name, ddl);
        // 记台账（入口决定存哪）：卸载只删登记与目录，**数据保留**。
        requireDeps().recordMigration?.(id, name);
      },
      query: (sql, params) => host.db.query(sql, params),
    },
    lifecycle: {
      onSessionCreated: (hook) => track(id, host.lifecycle.onSessionCreated(hook)),
      onSessionDisposed: (hook) => track(id, host.lifecycle.onSessionDisposed(hook)),
      // 运行态快照：纯数据转发（无副作用，不需要 disposer）。
      runtime: () => host.lifecycle.runtime(),
    },
    events: {
      // `events` = 发给**浏览器**（worker → server → SSE），只有 worker 侧能发。
      // 明确告警而不是静默吞掉，否则插件作者会以为推送成功了。
      emit: (_name, _data) => warnOnce(id, 'events.emit', 'host.events.emit 只有 worker 侧可用（server 侧请用 host.bus 做插件间广播）'),
    },
    bus: {
      // `bus` = 发给**别的插件**的广播（进程内）。声明与订阅进 disposer 账本，卸载即撤销。
      declare: (topic, options) => {
        const res = host.bus.declare(id, key, topic, options as never);
        if (res.ok) {
          track(id, () => host.bus.disposePlugin(id));
        }
        return res;
      },
      publish: (topic, payload) => host.bus.publish(id, topic, payload),
      publishAndWait: (topic, payload, options) => host.bus.publishAndWait(id, topic, payload, options),
      subscribe: (topic, listener) => {
        const res = host.bus.subscribe(id, topic, listener);
        return { ...res, dispose: track(id, res.dispose) };
      },
      topics: () => host.bus.topics(),
    },
    services: {
      // `services` = 发给**别的插件**的定向调用（无会话上下文、返回业务数据）。
      // 短名（`task.list`）由宿主补全成 `<key>.task.list` —— 与反向方法同一条约定，
      // 作者不该手写自己的 id（写错就是"前缀不符被拒"，而且 reload 时容易漂移）。
      provide: (name, handler, options) => {
        const full = name.startsWith(`${key}.`) || name.startsWith(`${id}.`)
          ? (name.startsWith(`${id}.`) ? `${key}${name.slice(id.length)}` : name)
          : `${key}.${name}`;
        const res = host.services.provide(id, key, full, handler, options);
        if (res.ok) {
          track(id, () => host.services.disposePlugin(id));
        }
        return res;
      },
      call: (name, payload, options) => host.services.call(id, name, payload, options),
      list: (filter) => host.services.list(filter),
      namespaces: () => host.services.namespaces(),
    },
    // 附件面：只给两个动作，不给 `AttachmentStore` 句柄（那会让人能绕过引用计数删文件）。
    attachments: {
      upload: (input) => host.attachments.upload(input),
      resolvePath: (sessionId, name) => host.attachments.resolvePath(sessionId, name),
    },
    // ── 注册面 ──
    ui,
    http: {
      route: (def: RouteRegistration) => registerRoute(id, def, phase),
    },
    actions: {
      /**
       * 一份 handler + 五个暴露字段 → 最多四类**投影**。
       *
       * 校验与记账在 `plugin-actions.ts`（纯函数，可单测）；这里只负责把 accepted 的
       * 记录接进已有的三张表：反向方法表（`entry.methods`，由 `flushMethods` 统一挂到
       * 分发表）、service 面、插件路由表。工具描述符没有副作用，spawn 时按会话取。
       *
       * 为什么复用而不是各开一套：`entry.methods` 已经处理了"重载时整块替换""reload 后
       * 去掉的方法不残留"，再开一张反向表就要把这些语义再实现一遍。
       */
      define(defs) {
        const res = requireDeps().actions.define(id, key, defs);
        if (!res.ok || !res.accepted) {
          // 整批不注册：先抛错，让 init() 失败可见（插件状态 degraded），
          // 而不是"部分动作能用、部分静默消失"。
          throw new Error(res.error ?? 'actions.define 失败');
        }
        const actionsTable = requireDeps().actions;
        for (const rec of res.accepted) {
          const run = async (params: unknown, ctx: PluginActionContext) => {
            const check = validateParams(rec.params, params);
            if (!check.ok) throw new Error(`参数校验失败 ${check.message}`);
            if (check.ignored?.length) {
              logger.debug({ pluginId: id, action: rec.action, ignored: check.ignored }, '动作 schema 含未支持的关帧（已忽略）');
            }
            return rec.handler(params, ctx);
          };

          if (rec.reverse) {
            const entry = entryFor(id);
            if (entry.methods[rec.name]) {
              throw new Error(`动作『${rec.action}』的反向方法与已注册方法重名（${rec.name}）`);
            }
            entry.methods[rec.name] = (sessionId, args, meta) =>
              Promise.resolve(
                run(args[0], {
                  sessionId,
                  caller: { pluginId: meta?.source ?? id, kind: 'worker' },
                }),
              ) as Promise<unknown>;
            track(id, () => {
              delete entry.methods[rec.name];
            });
          }

          if (rec.service) {
            const provided = host.services.provide(
              id,
              key,
              rec.name,
              (payload, meta: { pluginId: string }) => run(payload, { caller: { pluginId: meta.pluginId, kind: 'plugin' } }),
              rec.namespace ? { namespace: rec.namespace } : undefined,
            );
            if (!provided.ok) {
              throw new Error(`动作『${rec.action}』的 service 注册被拒（${provided.reason}）`);
            }
            track(id, () => host.services.disposePlugin(id));
          }

          if (rec.httpPath) {
            // POST + 精确路径：动作面只承诺"一个动作一个地址"，
            // 通配/参数留给 `host.http.route`（那是作者显式声明的）。
            registerRoute(
              id,
              {
                method: 'POST',
                path: rec.httpPath,
                handler: async (request) => {
                  const enabled = requireDeps().actionsHttpEnabled?.() ?? false;
                  if (!enabled) {
                    return { status: 404, json: { error: 'action http surface is disabled' } };
                  }
                  let body: unknown = request.body;
                  if (typeof body === 'string' && body.length > 0) {
                    try {
                      body = JSON.parse(body);
                    } catch {
                      return { status: 400, json: { error: 'body 不是合法 JSON' } };
                    }
                  }
                  const check = validateParams(rec.params, body ?? {});
                  if (!check.ok) {
                    return { status: 400, json: { error: check.message } };
                  }
                  try {
                    const result = await run(body ?? {}, { caller: { pluginId: id, kind: 'http' } });
                    return { status: 200, json: result ?? null };
                  } catch (err) {
                    logger.error({ pluginId: id, action: rec.action, err: String(err) }, '动作 HTTP 执行失败');
                    return { status: 500, json: { error: err instanceof Error ? err.message : String(err) } };
                  }
                },
              },
              phase,
            );
          }

          // 兜底：动作记录在插件卸载时清空（disposePlugin 幂等）
          track(id, () => actionsTable.disposePlugin(id));
        }
      },
    },
    methods: {
      handle(name, handler) {
        if (typeof name !== 'string' || !name) return reject(id, 'method', String(name), '方法名必须是非空字符串');
        const entry = entryFor(id);
        if (entry.methods[name]) return reject(id, 'method', name, '同名方法重复注册');
        // 约定：一个 params 对象（args[0]），会话 id 走 ctx —— 与 worker 侧 bridge 同形。
        const pluginHandler = handler as PluginMethodHandler;
        entry.methods[name] = (sessionId, args) =>
          Promise.resolve(pluginHandler(args[0], { sessionId }));
        return track(id, () => {
          delete entry.methods[name];
        });
      },
    },
    // ── 注册面：`global.*` / `session.*`（与上面的 ui/http 同义，都是正式契约）──
    global: {
      menus: { register: (def) => registerMenu(id, def) },
      pages: { register: (def) => registerPage(id, def) },
      routes: { register: (def) => registerRoute(id, def, phase) },
    },
    session: {
      surfaces: { register: (def) => registerSurface(id, dir, def) },
      toolCards: { register: (def) => registerToolCard(id, dir, def) },
      headerActions: { register: (def) => registerSessionHeaderAction(id, dir, def) },
      messageRenderers: { register: (def) => registerMessageRenderer(id, dir, def) },
    },
    log(level, message, extra) {
      logger[level]({ pluginId: id, ...extra }, message);
    },
  };
}

/** `methods.handle` 的 handler：插件只关心参数，会话 id 由分发侧传入。 */
type ReverseMethodHandlerWithoutSession = (params: unknown) => unknown | Promise<unknown>;

/** 统一注册中心的外部注册表清理：actions / services / bus / 反向方法一次清干净。 */
function cleanupExternalContributions(id: string, key: string): void {
  const deps = runtimeDeps;
  if (!deps) return;
  const run = (label: string, fn: () => void): void => {
    try {
      fn();
    } catch (err) {
      logger.warn({ pluginId: id, label, err: String(err) }, '统一注册中心清理失败');
    }
  };
  run('services', () => deps.host.services.disposePlugin(id));
  run('bus', () => deps.host.bus.disposePlugin(id));
  const actions = deps.actions as PluginRuntimeDeps['actions'] | undefined;
  run('actions', () => actions?.disposePlugin(id));
  if (key) run('reverse', () => deps.unregisterService?.(`plugin:${key}`));
}

/** 从静态快照抄出插件包信息（统一注册中心的静态信息面）。 */
function staticInfoFor(plugin: LoadedPlugin): PluginRuntimeStaticInfo {
  const workerPath = plugin.entries.worker?.exists ? plugin.entries.worker.path : undefined;
  const extensionPath = plugin.entries.extension?.exists ? plugin.entries.extension.path : undefined;
  return {
    facets: { ...plugin.facets },
    declaredFacets: [...plugin.declaredFacets],
    loadedFacets: [...plugin.loadedFacets],
    skillPaths: [...plugin.skillPaths],
    entryPoints: { ...plugin.entries },
    ...(workerPath ? { workerPath } : {}),
    ...(extensionPath ? { extensionPath } : {}),
    actionDescriptors: [],
  };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function sanitizeWorkerDescribe(raw: unknown): WorkerFacetDescribe {
  if (!isPlainObject(raw)) throw new Error('worker describe() 必须返回对象 { methods: [...] }');
  if (!Array.isArray(raw.methods)) throw new Error('worker describe() 缺少 methods 数组');
  const methods = raw.methods.map((item, index) => {
    if (!isPlainObject(item) || typeof item.name !== 'string' || !item.name) {
      throw new Error(`worker describe().methods[${index}] 缺少非空 name`);
    }
    return {
      name: item.name,
      ...(typeof item.description === 'string' ? { description: item.description } : {}),
    };
  });
  return { methods };
}

function sanitizeExtensionDescribe(raw: unknown): ExtensionFacetDescribe {
  if (!isPlainObject(raw)) throw new Error('extension describe() 必须返回对象');
  const out: ExtensionFacetDescribe = {};
  const normalizeList = (
    value: unknown,
    field: string,
    extra: (item: Record<string, unknown>, index: number) => Record<string, unknown>,
  ): Array<Record<string, unknown>> => {
    if (value === undefined) return [];
    if (!Array.isArray(value)) throw new Error(`extension describe().${field} 必须是数组`);
    return value.map((item, index) => {
      if (!isPlainObject(item) || typeof item.name !== 'string' || !item.name) {
        throw new Error(`extension describe().${field}[${index}] 缺少非空 name`);
      }
      return { name: item.name, ...extra(item, index) };
    });
  };
  if (raw.tools !== undefined) {
    out.tools = normalizeList(raw.tools, 'tools', (item) => ({
      ...(typeof item.description === 'string' ? { description: item.description } : {}),
      ...(typeof item.exposure === 'string' ? { exposure: item.exposure as never } : {}),
    })) as ExtensionFacetDescribe['tools'];
  }
  if (raw.commands !== undefined) {
    out.commands = normalizeList(raw.commands, 'commands', (item) => ({
      ...(typeof item.description === 'string' ? { description: item.description } : {}),
    })) as ExtensionFacetDescribe['commands'];
  }
  if (raw.hooks !== undefined) {
    if (!Array.isArray(raw.hooks) || raw.hooks.some((h) => typeof h !== 'string')) {
      throw new Error('extension describe().hooks 必须是字符串数组');
    }
    out.hooks = [...raw.hooks];
  }
  return out;
}

/**
 * server 进程读取 worker / extension facet 的可选 describe() 声明。
 *
 * 只 import facet 模块（cache bust）并调用无参纯函数 describe()，不执行 init()；
 * 超时/抛错只记 warning（不阻断插件加载、不改变插件状态），结果存 `declared` 供展示。
 */
async function collectFacetDescribe(plugin: LoadedPlugin): Promise<void> {
  const id = plugin.entry.id;
  const declared: PluginDeclaredInfo = {};
  const targets: Array<{
    facet: 'worker' | 'extension';
    file: string | undefined;
    sanitize: (raw: unknown) => WorkerFacetDescribe | ExtensionFacetDescribe;
  }> = [
    {
      facet: 'worker',
      file: plugin.entries.worker?.exists ? plugin.entries.worker.path : undefined,
      sanitize: sanitizeWorkerDescribe,
    },
    {
      facet: 'extension',
      file: plugin.entries.extension?.exists ? plugin.entries.extension.path : undefined,
      sanitize: sanitizeExtensionDescribe,
    },
  ];
  for (const target of targets) {
    if (!target.file) continue;
    try {
      const mod = await importEntry(target.file);
      const def = mod?.default as { describe?: unknown } | undefined;
      const fn = (isPlainObject(def) ? def.describe : undefined) ?? mod?.describe;
      if (typeof fn !== 'function') continue;
      const raw = await withTimeout(
        Promise.resolve().then(() => (fn as () => unknown)()),
        DESCRIBE_TIMEOUT_MS,
        'describe',
      );
      if (raw === 'timeout') throw new Error(`describe() 超时（>${DESCRIBE_TIMEOUT_MS}ms）`);
      const value = target.sanitize(raw);
      if (target.facet === 'worker') declared.worker = value as WorkerFacetDescribe;
      else declared.extension = value as ExtensionFacetDescribe;
    } catch (err) {
      const message = String(err).split('\n')[0] ?? String(err);
      declared.errors = { ...(declared.errors ?? {}), [target.facet]: message };
      logger.warn({ pluginId: id, facet: target.facet, err: String(err) }, 'facet describe() 失败（已忽略）');
    }
  }
  entryFor(id).declared = declared;
}

/**
 * 放弃某插件的全部注册项（`register()` 抛错/超时后用）。
 *
 * 为什么要回滚：半注册状态会让界面显示"贡献了半个菜单"，
 * 而目录页又会显示 registerError —— 两处互相矛盾。
 */
function rollbackPlugin(id: string): void {
  const entry = store.get(id);
  if (!entry) return;
  const key = keyFor(id);
  for (const disposer of [...entry.disposers].reverse()) {
    try {
      disposer();
    } catch (err) {
      logger.warn({ pluginId: id, err: String(err) }, 'disposer failed during rollback');
    }
  }
  entry.disposers = [];
  for (const menu of entry.extensions.menus) menuIds.delete(menu.id);
  for (const page of entry.extensions.pages) pageIds.delete(page.id);
  for (const surface of entry.extensions.surfaces) surfaceIds.delete(`${surface.slot}::${surface.id}`);
  entry.routes = [];
  entry.methods = {};
  entry.reverseMethods = [];
  cleanupExternalContributions(id, key);
  entry.extensions = { ...emptyExtensions(), registerError: entry.extensions.registerError };
}

/** 校验「菜单引用的页面必须存在」。 */
function finalizeMenus(id: string): void {
  const entry = entryFor(id).extensions;
  const pages = new Set(entry.pages.map((p) => p.id));
  const kept: MenuRegistration[] = [];
  for (const menu of entry.menus) {
    if (!pages.has(menu.page)) {
      menuIds.delete(menu.id);
      entry.rejected.push({ kind: 'menu', id: menu.id, reason: `page '${menu.page}' 未注册` });
      logger.warn({ pluginId: id, menuId: menu.id, page: menu.page }, 'menu rejected: page missing');
      continue;
    }
    kept.push(menu);
  }
  entry.menus = kept;
}

async function withTimeout<T>(work: Promise<T>, ms: number, label: string): Promise<T | 'timeout'> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<'timeout'>((resolve) => {
        timer = setTimeout(() => resolve('timeout'), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * 导入插件模块，**破 ESM 缓存**。
 *
 * `import(sameUrl)` 会命中模块缓存 —— 这是"reload 跑的还是旧代码"的根因。
 * 用 `?v=<mtimeMs>.<counter>` 让每次 import 都是新 URL；相对 import
 * （插件内部的 `import './panel.js'`）按**入口文件所在目录**解析，不受 query 影响。
 *
 * counter 兜底：同一毫秒内连续 reload（脚本连续触发）mtime 不变，仅靠 mtime 会再次命中缓存。
 */
let importCounter = 0;

async function importEntry(file: string): Promise<Record<string, unknown> | null> {
  if (!existsSync(file) || !statSync(file).isFile()) return null;
  const mtime = statSync(file).mtimeMs;
  const url = `${pathToFileURL(file).href}?v=${mtime}.${++importCounter}`;
  try {
    return (await import(url)) as Record<string, unknown>;
  } catch (err) {
    throw new Error(`import failed: ${String(err)}`);
  }
}

/** 本次进程内执行过的 import 次数（诊断用：`plugin reload` 摘要里能看到它在涨）。 */
export function importCount(): number {
  return importCounter;
}

// ---------- 卸载 ----------

/**
 * 卸载单个插件：`dispose()` → 跑账本 → 清除残留。
 *
 * 顺序不可换：先给插件机会自己放掉常驻资源（定时器 / 长连接），再撤平台侧注册。
 * `dispose()` 可选、尽力而为：超时或抛错只记日志，不阻塞重载。
 */
export async function disposePlugin(id: string): Promise<void> {
  const entry = store.get(id);
  if (!entry) return;

  for (const hook of entry.disposeHooks) {
    try {
      const result = await withTimeout(Promise.resolve().then(hook), DISPOSE_TIMEOUT_MS, 'dispose');
      if (result === 'timeout') logger.warn({ pluginId: id }, `dispose() 超时（>${DISPOSE_TIMEOUT_MS}ms）`);
    } catch (err) {
      logger.warn({ pluginId: id, err: String(err) }, 'dispose() failed');
    }
  }

  for (const disposer of [...entry.disposers].reverse()) {
    try {
      disposer();
    } catch (err) {
      logger.warn({ pluginId: id, err: String(err) }, 'disposer failed');
    }
  }
  entry.disposers = [];

  // 统一注册中心兜底：外部表（actions/services/bus/反向方法）与界面索引一次清干净。
  const key = keyFor(id);
  cleanupExternalContributions(id, key);
  entry.methods = {};
  entry.reverseMethods = [];

  // 兜底：账本漏了也不留残迹（否则重载会撞"id 已被占用"）。
  for (const menu of entry.extensions.menus) menuIds.delete(menu.id);
  for (const page of entry.extensions.pages) pageIds.delete(page.id);
  for (const surface of entry.extensions.surfaces) surfaceIds.delete(`${surface.slot}::${surface.id}`);
  store.delete(id);
  pluginKeyById.delete(id);
  emitPluginUnloaded(id);
}

/**
 * 卸载全部插件，并**断言注册表归零**。
 *
 * 断言失败说明账本有漏：记 error 后硬重置（宁可少一次泄漏告警，也不能让下次装载撞 id）。
 */
export async function disposeAllExtensions(): Promise<void> {
  for (const id of [...store.keys()]) await disposePlugin(id);
  const leftover = { plugins: store.size, menus: menuIds.size, pages: pageIds.size, surfaces: surfaceIds.size };
  if (Object.values(leftover).some((n) => n > 0)) {
    logger.error({ ...leftover }, 'plugin registry not empty after dispose — forcing reset');
    resetPluginExtensions();
  }
}

// ---------- 装载 ----------

/**
 * 装载所有 active 插件的运行期注册。
 *
 * 顺序：先卸载上一轮（`dispose()` → 账本 → 断言归零）→ 再逐个装载：
 * `register()`（web facet）→ `init()`（server facet）→ 校验菜单引用 → flush 反向方法。
 * `enabled: false` / 非 active 的插件不 import（一行代码都不执行）。
 */
export async function loadPluginExtensions(snapshot: PluginSnapshot, deps: PluginRuntimeDeps): Promise<void> {
  runtimeDeps = deps;
  await disposeAllExtensions();
  if (snapshot.disabledByFlag) {
    logger.info('plugin extensions skipped (PI_PLUGINS flag)');
    return;
  }
  declareCoreTopics();

  for (const plugin of snapshot.plugins) {
    if (plugin.status !== 'active') continue;
    const id = plugin.entry.id;
    pluginKeyById.set(id, plugin.key);
    entryFor(id).dir = plugin.entry.dir;
    entryFor(id).static = staticInfoFor(plugin);

    if (plugin.facets.web) {
      const file = path.join(plugin.entry.dir, 'web', 'index.js');
      await runFacet(plugin, 'register', file, 'register');
    }

    if (plugin.facets.server) {
      const file = path.join(plugin.entry.dir, 'server', 'index.js');
      await runFacet(plugin, 'init', file, 'init');
    }

    finalizeMenus(id);
    flushMethods(plugin);
    await collectFacetDescribe(plugin);
    // 插件级事件：一个插件一次（不是每次 service / page / action 注册一条）。
    emitPluginLoaded(id, plugin.facets as unknown as Record<string, boolean | undefined>);
  }

  logger.info(
    extensionSummary(),
    'plugin extensions loaded (server facets live now; worker/extension facets on next spawn)',
  );
}

/** 执行一个 facet 模块：捕获导出（含可选 dispose），超时/抛错则回滚。 */
async function runFacet(
  plugin: LoadedPlugin,
  phase: 'register' | 'init',
  file: string,
  label: 'register' | 'init',
): Promise<void> {
  const id = plugin.entry.id;
  try {
    // 约定：注册只能发生在 init()/register() 里，模块顶层保持零副作用。
    // （不做事后断言；顶层副作用由作者约定 + 文档/skill 约束，平台不再用 registrationCount 拦截。）
    const mod = await importEntry(file);
    // 两种导出形状都认（迁移期）：
    // - 新契约：`export default { init(host), dispose?() }`（纯对象声明）
    // - 旧插件：`export default function init(host)` / `export function register(host)`
    const def = mod?.default as unknown;
    const facetObj = def && typeof def === 'object' ? (def as { init?: unknown; register?: unknown; dispose?: unknown }) : undefined;
    const fn =
      phase === 'init'
        ? typeof def === 'function'
          ? def
          : (facetObj?.init ?? mod?.init)
        : (mod?.register ?? facetObj?.register);
    const dispose = facetObj?.dispose ?? mod?.dispose;
    if (typeof dispose === 'function') entryFor(id).disposeHooks.push(dispose as () => unknown);
    if (typeof fn !== 'function') return;
    const result = await withTimeout(
      Promise.resolve().then(() => (fn as (host: unknown) => unknown)(buildHost(plugin, phase))),
      REGISTER_TIMEOUT_MS,
      label,
    );
    if (result === 'timeout') {
      entryFor(id).extensions.registerError = `${label}() 超时（>${REGISTER_TIMEOUT_MS}ms）`;
      rollbackPlugin(id);
      logger.warn({ pluginId: id }, `${label}() timed out`);
    }
  } catch (err) {
    entryFor(id).extensions.registerError = String(err).split('\n')[0];
    rollbackPlugin(id);
    logger.error({ pluginId: id, err: String(err) }, `${label}() failed`);
  }
}

/**
 * R3：把本插件收集到的反向方法一次性挂到分发表。
 *
 * 插件只写短名（`echo`），**前缀由宿主拼**：`<key>.echo`（去掉了老 IPC 层的
 * `plugin.` 段 —— 它让同一个动作在 service 与 reverse 上是两个字符串）。
 * 注册表按前缀做准入，所以这里必须拼完整名，否则会被整批判为不合法。
 */
function flushMethods(plugin: LoadedPlugin): void {
  const id = plugin.entry.id;
  const key = plugin.key;
  const entry = store.get(id);
  if (!entry) return;
  const prefixed: Record<string, ReverseMethodHandler> = {};
  for (const [name, handler] of Object.entries(entry.methods)) {
    prefixed[name.startsWith(`${key}.`) ? name : `${key}.${name}`] = handler;
  }
  entry.reverseMethods = Object.keys(prefixed);
  if (entry.reverseMethods.length === 0) return;
  try {
    requireDeps().registerService(`plugin:${key}`, 'plugin', prefixed);
  } catch (err) {
    logger.error({ pluginId: id, key, err: String(err) }, 'registerService failed');
  }
}

// ---------- 查询 ----------

/** 单插件的全部注册项（含被拒项）。未装载的插件返回空集合。 */
export function getPluginExtensions(id: string): PluginExtensions {
  const entry = store.get(id);
  if (!entry) return emptyExtensions();
  return {
    ...entry.extensions,
    menus: [...entry.extensions.menus],
    pages: [...entry.extensions.pages],
    headerActions: [...entry.extensions.headerActions],
    sessionHeaderActions: [...entry.extensions.sessionHeaderActions],
    surfaces: [...entry.extensions.surfaces],
    toolCards: [...entry.extensions.toolCards],
    messageRenderers: [...entry.extensions.messageRenderers],
    rejected: [...entry.extensions.rejected],
  };
}

export interface GlobalExtensionItem<T> {
  pluginId: string;
  key: string;
  def: T;
}

/** 全局注册（菜单 / 页面）——导航与插件页路由用。 */
export function listGlobalExtensions(): {
  menus: GlobalExtensionItem<MenuRegistration>[];
  pages: GlobalExtensionItem<PageRegistration>[];
  headerActions: GlobalExtensionItem<ToolbarActionDefinition>[];
  /** 插件空间槽位（`<key>.<name>`）：宿主插件自己装载，与页面同级全局可见。 */
  surfaces: GlobalExtensionItem<SurfaceRegistration>[];
} {
  const menus: GlobalExtensionItem<MenuRegistration>[] = [];
  const pages: GlobalExtensionItem<PageRegistration>[] = [];
  const headerActions: GlobalExtensionItem<ToolbarActionDefinition>[] = [];
  const surfaces: GlobalExtensionItem<SurfaceRegistration>[] = [];
  for (const [pluginId, entry] of store) {
    const key = keyFor(pluginId);
    for (const def of entry.extensions.menus) menus.push({ pluginId, key, def });
    for (const def of entry.extensions.pages) pages.push({ pluginId, key, def });
    for (const def of entry.extensions.headerActions) headerActions.push({ pluginId, key, def });
    for (const def of entry.extensions.surfaces) {
      if ((def as SurfaceRegistration & { scope?: string }).scope === 'global') surfaces.push({ pluginId, key, def });
    }
  }
  surfaces.sort(
    (a, b) =>
      (a.def.order ?? Number.MAX_SAFE_INTEGER) - (b.def.order ?? Number.MAX_SAFE_INTEGER) ||
      a.pluginId.localeCompare(b.pluginId) ||
      a.def.id.localeCompare(b.def.id),
  );
  headerActions.sort(
    (a, b) =>
      (a.def.order ?? Number.MAX_SAFE_INTEGER) - (b.def.order ?? Number.MAX_SAFE_INTEGER) ||
      a.pluginId.localeCompare(b.pluginId) ||
      a.def.id.localeCompare(b.def.id),
  );
  // 排序：显式 order 优先，其次 pluginId+id（稳定输出）
  menus.sort((a, b) => (a.def.order ?? Number.MAX_SAFE_INTEGER) - (b.def.order ?? Number.MAX_SAFE_INTEGER) || a.def.id.localeCompare(b.def.id));
  return { menus, pages, headerActions, surfaces };
}

/**
 * 页面 + 导航元信息（**合一**）。
 *
 * `ui.page({ path, label, icon, component })` 一次注册产生页面与菜单两条注册项，
 * 但消费方（导航 / 路由）不该再去 join 两遍：这里把菜单上的展示字段摊到页面上，
 * 合成一份"可点击的页面"。旧式 `pages` + `menus` 分开注册的插件也照样能合出来。
 */
export interface GlobalPageItem extends PageRegistration {
  pluginId: string;
  key: string;
  /** 展示字段：菜单字段优先，其次页面注册自身保留的 label/icon/order（nav:false 也有）。 */
  path?: string;
  label?: string;
  icon?: string;
  order?: number;
  /** 父页面路径（`/im`）或静态父模块名（`config`）。 */
  parent?: string;
}

/**
 * 解析页面最终外壳（缺省 `host`）：
 * - 显式 `chrome:'none'` / `chrome:'host'` 优先
 * - 否则继承：`parent` 指向无壳页，或自身路由落在某个无壳页路径之下 → `none`
 */
function resolvePageChromes(pages: GlobalPageItem[]): void {
  const pageByPath = new Map<string, GlobalPageItem>();
  for (const page of pages) {
    if (page.path && !page.directory) pageByPath.set(page.path, page);
  }
  const noneRoots = new Set<string>();
  for (const page of pages) {
    if (page.chrome === 'none' && page.path && !page.directory) noneRoots.add(page.path);
  }
  const visiting = new Set<string>();
  const effective = (page: GlobalPageItem): 'host' | 'none' => {
    if (page.chrome === 'host' || page.chrome === 'none') return page.chrome;
    if (visiting.has(page.id)) return 'host';
    visiting.add(page.id);
    try {
      if (page.parent && page.parent.startsWith('/')) {
        const parentPage = pageByPath.get(page.parent);
        if (parentPage && effective(parentPage) === 'none') return 'none';
      }
      if (page.path) {
        for (const root of noneRoots) {
          if (root !== '/' && page.path.startsWith(`${root}/`)) return 'none';
        }
      }
      return 'host';
    } finally {
      visiting.delete(page.id);
    }
  };
  for (const page of pages) page.chrome = effective(page);
}

export function listGlobalPageItems(): GlobalPageItem[] {
  const out: GlobalPageItem[] = [];
  for (const [pluginId, entry] of store) {
    const key = keyFor(pluginId);
    const byPage = new Map(entry.extensions.menus.map((m) => [m.page, m]));
    for (const page of entry.extensions.pages) {
      const menu = byPage.get(page.id);
      // 展示字段优先取菜单；nav:false（不登记菜单）时保留页面注册自身的 label/icon/order。
      const label = menu?.label ?? page.label;
      const icon = menu?.icon ?? page.icon;
      const order = menu?.order ?? page.order;
      // 页面上声明的 `parent` 是跨插件挂载（`/im`）；菜单上的 `parent` 是旧的静态父模块。
      const parent = menu?.parent ?? page.parent;
      // `ui.page` 把路径写进了页面 id（`<key>/<path>`）；旧式插件没有路径字段，
      // 就退回旧的 `/plugin-page/<key>/<pageId>` 形态（由前端拼）。
      out.push({
        ...page,
        pluginId,
        key,
        ...(label !== undefined ? { label } : {}),
        ...(icon !== undefined ? { icon } : {}),
        ...(order !== undefined ? { order } : {}),
        ...(parent !== undefined ? { parent } : {}),
        ...(page.nav === false ? { nav: false } : {}),
      });
    }
  }
  resolvePageChromes(out);
  out.sort(
    (a, b) =>
      (a.order ?? Number.MAX_SAFE_INTEGER) - (b.order ?? Number.MAX_SAFE_INTEGER) ||
      a.pluginId.localeCompare(b.pluginId) ||
      a.id.localeCompare(b.id),
  );
  return out;
}

/**
 * 会话级注册（槽位 / 工具卡片 / 顶栏动作）。
 *
 * 过滤规则：插件在会话启用列表中（enabledIds）或扩展声明 `activation: 'always'`。
 * `always` 只绕过会话启用列表；插件 registry `enabled:false` / kill switch 在装载层已经挡住
 * （未装载的插件不在 store 里，也就没有贡献）。
 */
export function sessionExtensionActive(
  pluginId: string,
  def: { activation?: ExtensionActivation },
  enabledIds: ReadonlySet<string>,
): boolean {
  return enabledIds.has(pluginId) || def.activation === 'always';
}

export function listSessionExtensions(enabledIds: ReadonlySet<string>): {
  surfaces: GlobalExtensionItem<SurfaceRegistration>[];
  toolCards: GlobalExtensionItem<ToolCardRegistration>[];
  headerActions: GlobalExtensionItem<ToolbarActionDefinition>[];
  messageRenderers: GlobalExtensionItem<MessageRendererRegistration>[];
} {
  const surfaces: GlobalExtensionItem<SurfaceRegistration>[] = [];
  const toolCards: GlobalExtensionItem<ToolCardRegistration>[] = [];
  const headerActions: GlobalExtensionItem<ToolbarActionDefinition>[] = [];
  const messageRenderers: GlobalExtensionItem<MessageRendererRegistration>[] = [];
  for (const [pluginId, entry] of store) {
    const key = keyFor(pluginId);
    for (const def of entry.extensions.surfaces) {
      // 会话级接口只返回 session scope（平台 sidebar 槽位）；global（插件空间）走 /api/extensions。
      if ((def as SurfaceRegistration & { scope?: string }).scope !== 'session') continue;
      if (!sessionExtensionActive(pluginId, def, enabledIds)) continue;
      surfaces.push({ pluginId, key, def });
    }
    for (const def of entry.extensions.toolCards) {
      if (!sessionExtensionActive(pluginId, def, enabledIds)) continue;
      toolCards.push({ pluginId, key, def });
    }
    for (const def of entry.extensions.sessionHeaderActions) {
      if (!sessionExtensionActive(pluginId, def, enabledIds)) continue;
      headerActions.push({ pluginId, key, def });
    }
    for (const def of entry.extensions.messageRenderers) {
      if (!sessionExtensionActive(pluginId, def, enabledIds)) continue;
      messageRenderers.push({ pluginId, key, def });
    }
  }
  surfaces.sort(
    (a, b) =>
      (a.def.order ?? Number.MAX_SAFE_INTEGER) - (b.def.order ?? Number.MAX_SAFE_INTEGER) ||
      a.pluginId.localeCompare(b.pluginId) ||
      a.def.id.localeCompare(b.def.id),
  );
  headerActions.sort(
    (a, b) =>
      (a.def.order ?? Number.MAX_SAFE_INTEGER) - (b.def.order ?? Number.MAX_SAFE_INTEGER) ||
      a.pluginId.localeCompare(b.pluginId) ||
      a.def.id.localeCompare(b.def.id),
  );
  messageRenderers.sort(
    (a, b) =>
      (a.def.order ?? Number.MAX_SAFE_INTEGER) - (b.def.order ?? Number.MAX_SAFE_INTEGER) ||
      a.pluginId.localeCompare(b.pluginId) ||
      a.def.id.localeCompare(b.def.id),
  );
  return { surfaces, toolCards, headerActions, messageRenderers };
}

/**
 * 统一运行期注册中心查询：按 pluginId 汇总 server 进程内全部贡献。
 * 未装载的插件返回 undefined（路由层负责回空集合，区分"没有此插件"与"未装载"）。
 */
export function getPluginRuntimeContributions(id: string): PluginRuntimeContributions | undefined {
  const entry = store.get(id);
  if (!entry) return undefined;
  const key = keyFor(id);
  const deps = runtimeDeps;
  const extensions = getPluginExtensions(id);
  const actions = deps?.actions as PluginRuntimeDeps['actions'] | undefined;
  const actionDescriptors = actions?.descriptorsOf?.(id) ?? [];
  const staticInfo = entry.static
    ? { ...entry.static, actionDescriptors }
    : null;
  const declared: PluginDeclaredInfo = {
    ...entry.declared,
    ...(entry.declared.errors ? { errors: { ...entry.declared.errors } } : {}),
  };
  return {
    pluginId: id,
    key,
    loaded: true,
    extensions,
    interop: {
      topics: deps?.host.bus.topicsOf(id) ?? [],
      services: deps?.host.services.listOf(id) ?? [],
    },
    actions: actions?.listOf?.(id) ?? [],
    reverseMethods: [...entry.reverseMethods],
    static: staticInfo,
    declared,
    rejected: [...extensions.rejected],
    ...(extensions.registerError ? { registerError: extensions.registerError } : {}),
  };
}

/** 统一运行期注册中心：全部已装载插件的贡献列表。 */
export function listPluginRuntimeContributions(): PluginRuntimeContributions[] {
  return [...store.keys()]
    .map((id) => getPluginRuntimeContributions(id))
    .filter((item): item is PluginRuntimeContributions => Boolean(item));
}

/** 统一运行期注册中心门面（查询 / 卸载统一从这里走）。 */
export const PluginRuntimeRegistry = {
  getContributions: getPluginRuntimeContributions,
  listContributions: listPluginRuntimeContributions,
  dispose: (id: string) => disposePlugin(id),
};

// ---------- 分发 ----------

export interface DispatchContext {
  /** 已剥掉 `/api/p/<pluginId>` 前缀的路径。 */
  path: string;
  method: string;
  query: Record<string, string>;
  body: string;
  headers: Headers;
  /** 客户端连接的取消信号（透传给插件，流式响应靠它收尾）。 */
  signal?: AbortSignal;
}

/** 已登记的插件 id（含未启用的：用于把「没启用」与「没这条路由」区分开）。 */
export function listPluginIds(pluginsDir: string): string[] {
  return getPluginSnapshot(pluginsDir).plugins.map((p) => p.entry.id);
}

/** 该插件是否注册过任何端点（用于「未匹配」时的差异化提示）。 */
export function hasRoutes(id: string): boolean {
  return (store.get(id)?.routes.length ?? 0) > 0;
}

/**
 * 执行一次插件端点调用；未匹配返回 `null`。
 *
 * 返回标准 `Response` 时调用方 MUST 原样透传（流式响应 / 自定义状态码）。
 */
export async function dispatchPluginRoute(
  id: string,
  ctx: DispatchContext,
  isEnabled: (pluginId: string) => boolean,
): Promise<PluginRouteResponse | Response | 'not-enabled' | 'not-found' | null> {
  if (!isEnabled(id)) return 'not-enabled';
  const routes = store.get(id)?.routes;
  if (!routes || routes.length === 0) return null;
  const method = ctx.method.toUpperCase();
  // 两遍匹配：**字面量永远优先**，再看模式路由（按注册顺序）。
  // 一遍扫会变成"注册顺序决定语义"，插件在 `:id` 之后再注册 `/item/literal`
  // 就拿不到自己的路由 —— 那是隐式规则，作者不可能猜对。
  let matched: { route: RouteRegistration; params: Record<string, string> } | null = null;
  const exact = routes.find((r) => r.method === method && r.path === ctx.path);
  if (exact) {
    matched = { route: exact, params: {} };
  } else {
    for (const r of routes) {
      if (r.method !== method) continue;
      if (!r.path.includes(':') && !r.path.includes('*')) continue;
      const params = matchRoutePattern(r.path, ctx.path);
      if (params) {
        matched = { route: r, params };
        break;
      }
    }
  }
  if (!matched) return null;
  const request: PluginRouteRequest = {
    method,
    // 原始路径原样给（剥前缀后不归一化）：webhook 自己分发。
    path: ctx.path,
    params: matched.params,
    query: ctx.query,
    body: ctx.body,
    header: (name) => ctx.headers.get(name) ?? undefined,
    ...(ctx.signal ? { signal: ctx.signal } : {}),
  };
  const handler = matched.route.handler as PluginRouteHandler;
  const result = await handler(request);
  return result ?? {};
}
