/**
 * 插件宿主（change: plugin-runtime-extensions）。
 *
 * 职责：
 * 1. 从 `GET /api/extensions`（全局菜单/页面）与 `GET /api/sessions/:id/extensions`
 *    （会话级槽位/工具卡片）读**运行期注册表**——不再读 `package.json` 的声明
 * 2. 按需 `import()` 插件入口（`/plugins/<id>/web/<entry>.js`）
 * 3. 给插件一个受控的 `PluginWebHost`，插件自己往容器里渲染
 *
 * 边界：只交换普通 JSON、回调与 DOM 节点；不交换响应式对象或组件。
 */

import type {
  GlobalExtensionsResponse,
  SessionExtensionsResponse,
  WithPlugin,
} from '@pi-agent-platform/api-types'
import type { MenuRegistration, MessageRendererRegistration, PageRegistration, SurfaceRegistration, ToolbarActionDefinition, ToolCardRegistration } from '@shinexsf/pi-plugin-types'
import type {
  OpenSidebarResult,
  PluginMessageRendererContext,
  PluginWebHost,
  SidebarSurfaceTarget,
  ToolCallSnapshot,
} from '@shinexsf/pi-plugin-types/web'
import { dispatchPluginEvent, onPluginEvent } from './eventBus'
import { requestOpenSidebar } from './sidebarNavigation'
import { withSpaBase } from './spa-base'

/** 插件 web 入口导出的契约（panel / modal / page / slot / toolCard 用 mount）。 */
export interface PluginWebModule {
  mount(container: HTMLElement, host: PluginWebHost): void | (() => void)
}

/** 顶栏动作 / command 入口：mount（panel/modal）或 run(host)（command）。 */
export interface PluginWebActionModule {
  mount?(container: HTMLElement, host: PluginWebHost): void | (() => void)
  run?(host: PluginWebHost): unknown
}

// ---------- 注册表拉取 ----------

const EMPTY_GLOBAL: GlobalExtensionsResponse = {
  menus: [],
  pages: [],
  headerActions: [],
  surfaces: [],
  disabledByFlag: false,
}
const EMPTY_SESSION: SessionExtensionsResponse = {
  surfaces: [],
  toolCards: [],
  headerActions: [],
  messageRenderers: [],
  disabled: {},
  disabledByFlag: false,
}

let cachedGlobal: GlobalExtensionsResponse | null = null
const cachedSession = new Map<string, SessionExtensionsResponse>()

/**
 * 插件 web 资源版本（插件 id → 版本串）。
 *
 * 浏览器按 **URL** 缓存 ES module：`?v=` 不变时，`plugin reload` 后 `import()` 仍然
 * 拿到内存里那个旧模块（HTTP 的 `no-cache` 只管网络层）。版本变了 URL 就变了，
 * 于是不需要手动清缓存/改代码后强制刷新。
 */
let pluginRevs: Record<string, string> = {}

function absorbRevs(body: { revs?: Record<string, string> }): void {
  if (body.revs) pluginRevs = { ...pluginRevs, ...body.revs }
}

export async function loadGlobalExtensions(force = false): Promise<GlobalExtensionsResponse> {
  if (cachedGlobal && !force) return cachedGlobal
  try {
    const res = await fetch('/api/extensions')
    if (!res.ok) throw new Error(`GET /api/extensions ${res.status}`)
    const body = (await res.json()) as GlobalExtensionsResponse
    cachedGlobal = { ...EMPTY_GLOBAL, ...body }
    absorbRevs(body)
  } catch (err) {
    console.warn('[plugin] global extensions failed', err)
    cachedGlobal = EMPTY_GLOBAL
  }
  return cachedGlobal
}

export async function loadSessionExtensions(
  sessionId: string | undefined,
  force = false,
): Promise<SessionExtensionsResponse> {
  if (!sessionId) return EMPTY_SESSION
  if (!force) {
    const cached = cachedSession.get(sessionId)
    if (cached) return cached
  }
  try {
    const res = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}/extensions`)
    if (!res.ok) throw new Error(`GET /api/sessions/:id/extensions ${res.status}`)
    const body = (await res.json()) as SessionExtensionsResponse
    const value = { ...EMPTY_SESSION, ...body }
    cachedSession.set(sessionId, value)
    absorbRevs(body)
    return value
  } catch (err) {
    console.warn('[plugin] session extensions failed', err)
    return EMPTY_SESSION
  }
}

/** 插件安装/启停后清缓存（目录页刷新时调用）。 */
export function invalidatePluginCaches(): void {
  cachedGlobal = null
  cachedSession.clear()
  pluginRevs = {}
}

/** 全局菜单（导航用）。 */
export async function listPluginMenus(): Promise<Array<WithPlugin<MenuRegistration>>> {
  const body = await loadGlobalExtensions()
  return body.disabledByFlag ? [] : body.menus
}

/** 全局页面定义（插件页路由用）。 */
export async function listPluginPages(): Promise<Array<WithPlugin<PageRegistration>>> {
  const body = await loadGlobalExtensions()
  return body.disabledByFlag ? [] : body.pages
}

/** 拼出插件 web 入口的 URL（server 静态托管）。 */
export function webEntryUrl(pluginId: string, key: string, entry: string): string {
  const base = `/plugins/${key}/web/${encodeURIComponent(entry)}.js`
  const rev = pluginRevs[pluginId]
  return rev ? `${base}?v=${encodeURIComponent(rev)}` : base
}

// ---------- 宿主上下文 ----------

export interface MountHostOptions {
  pluginId: string
  key: string
  sessionId?: string
  /** 消息渲染器上下文（只有 messageRenderer 挂载点才传）。 */
  messageRenderer?: PluginWebHost['messageRenderer']
  /** sidebar surface 上下文（只有 chat.sidebar.right 面板挂载点才传）。 */
  sidebar?: PluginWebHost['sidebar']
  /** 页面路由上下文（页面挂载点传；`host.route`）。 */
  route?: PluginWebHost['route']
  /** 工具卡片上下文（只有卡片挂载点才传）。 */
  toolCard?: {
    snapshot: ToolCallSnapshot
    subscribe(fn: (snapshot: ToolCallSnapshot) => void): () => void
    shell?: PluginWebHost['toolCard'] extends undefined ? never : NonNullable<PluginWebHost['toolCard']>['shell']
  }
}

function resolveTheme(): 'light' | 'dark' {
  return document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light'
}

/** 极简 toast（不引第三方，样式走 CSS 变量；统一挂顶部居中容器，避免压住底部输入区）。 */
export function showToast(message: string, kind: 'info' | 'success' | 'error' = 'info'): void {
  let host = document.getElementById('plugin-toast-host')
  if (!host) {
    host = document.createElement('div')
    host.id = 'plugin-toast-host'
    host.className = 'plugin-toast-host'
    document.body.appendChild(host)
  }
  const el = document.createElement('div')
  el.className = `plugin-toast plugin-toast--${kind}`
  el.textContent = message
  host.appendChild(el)
  setTimeout(() => {
    el.remove()
    if (host && host.childElementCount === 0) host.remove()
  }, 2600)
}

/** 底部抽屉：移动端友好；返回关闭函数。 */
function showSheet(options: { title?: string; render: (el: HTMLElement) => void | (() => void) }): () => void {
  const overlay = document.createElement('div')
  overlay.className = 'plugin-sheet-overlay'
  const sheet = document.createElement('div')
  sheet.className = 'plugin-sheet'
  if (options.title) {
    const head = document.createElement('div')
    head.className = 'plugin-sheet-head'
    head.textContent = options.title
    sheet.appendChild(head)
  }
  const body = document.createElement('div')
  body.className = 'plugin-sheet-body'
  sheet.appendChild(body)
  overlay.appendChild(sheet)
  document.body.appendChild(overlay)
  const cleanup = options.render(body)
  let closed = false
  const close = () => {
    if (closed) return
    closed = true
    try {
      if (typeof cleanup === 'function') cleanup()
    } catch (err) {
      console.warn('[plugin] sheet cleanup failed', err)
    }
    overlay.remove()
  }
  overlay.addEventListener('click', (event) => {
    if (event.target === overlay) close()
  })
  return close
}

async function pluginApi(key: string, method: string, path: string, body?: unknown): Promise<unknown> {
  const url = `/api/p/${key}${path.startsWith('/') ? path : `/${path}`}`
  const init: RequestInit = { method }
  if (body !== undefined) {
    init.headers = { 'content-type': 'application/json' }
    init.body = JSON.stringify(body)
  }
  const res = await fetch(url, init)
  const text = await res.text()
  const contentType = res.headers.get('content-type') ?? ''
  const parsed = contentType.includes('application/json') && text ? (JSON.parse(text) as unknown) : text
  if (!res.ok) {
    throw new Error(`${method} ${url} → ${res.status} ${typeof parsed === 'string' ? parsed : JSON.stringify(parsed)}`)
  }
  return parsed
}

function normalizeSidebarTarget(
  ownPluginId: string,
  target: SidebarSurfaceTarget,
): { pluginId?: string; key?: string; surfaceId: string } | null {
  if (typeof target === 'string') {
    const surfaceId = target.trim()
    return surfaceId ? { pluginId: ownPluginId, surfaceId } : null
  }
  if (!target || typeof target !== 'object') return null
  const surfaceId = typeof target.surfaceId === 'string' ? target.surfaceId.trim() : ''
  if (!surfaceId) return null
  const pluginId = typeof target.pluginId === 'string' && target.pluginId.trim() ? target.pluginId.trim() : undefined
  const key = typeof target.key === 'string' && target.key.trim() ? target.key.trim() : undefined
  // 没给 pluginId/key = 当前插件自己的 surface
  if (!pluginId && !key) return { pluginId: ownPluginId, surfaceId }
  return { ...(pluginId ? { pluginId } : {}), ...(key ? { key } : {}), surfaceId }
}

export function createPluginHost(options: MountHostOptions): PluginWebHost {
  const { pluginId, key, sessionId } = options
  return {
    pluginId,
    key,
    sessionId: sessionId ?? '',
    url: (path?: string) => withSpaBase(path),
    data: {
      subscribe(fn) {
        // 事件总线按 name 分订阅；这里把本插件所有 name 汇总成一个通道。
        // 实现方式：用通配订阅（name 传 '*'）在 eventBus 侧扩展成本高，
        // 这里改为逐个 name 注册——插件在 register 里已声明会用到哪些事件名，
        // 但我们不限制，所以用 '*' 通配匹配。
        return onPluginEvent(pluginId, '*', (payload) => {
          const frame = payload as { name?: unknown; data?: unknown }
          if (typeof frame?.name === 'string') fn({ name: frame.name, data: frame.data })
        })
      },
    },
    api: {
      blob: (path) =>
        fetch(`/api/p/${key}${path.startsWith('/') ? path : `/${path}`}`).then((res) => {
          if (!res.ok) throw new Error(`GET blob → ${res.status}`);
          return res.blob();
        }),
      get: (path) => pluginApi(key, 'GET', path),
      post: (path, body) => pluginApi(key, 'POST', path, body),
      put: (path, body) => pluginApi(key, 'PUT', path, body),
      del: (path) => pluginApi(key, 'DELETE', path),
    },
    ui: {
      // 站内跳转：插件只拿到动作，拿不到 router（否则能改路由表）
      navigate: (path: string) => {
        void import('../router-navigate').then(({ navigate }) => navigate(path));
      },
      sheet: showSheet,
      toast: showToast,
      openSidebar: async (
        target: SidebarSurfaceTarget,
        payload?: unknown,
      ): Promise<OpenSidebarResult> => {
        const normalized = normalizeSidebarTarget(pluginId, target)
        if (!normalized) {
          const message = '打开侧边栏失败：缺少有效的 surfaceId'
          const result: OpenSidebarResult = {
            ok: false,
            reason: 'invalid_target',
            message,
          }
          showToast(message, 'info')
          console.warn('[plugin] openSidebar invalid target', pluginId, target)
          return result
        }
        const result = await requestOpenSidebar({
          pluginId,
          target: normalized,
          payload,
        })
        if (!result.ok) {
          if (result.message) showToast(result.message, 'info')
          else showToast('无法打开侧边栏', 'info')
          console.warn('[plugin] openSidebar failed', pluginId, normalized, result)
        }
        return result
      },
    },
    sidebar: options.sidebar,
    ...(options.route ? { route: options.route } : {}),
    messageRenderer: options.messageRenderer,
    toolCard: options.toolCard
      ? {
          call: options.toolCard.snapshot,
          subscribe: options.toolCard.subscribe,
          shell: options.toolCard.shell ?? (() => ({ body: () => {}, expanded: () => false, onToggle: () => () => {} })),
        }
      : undefined,
    theme: {
      get: resolveTheme,
      subscribe(fn) {
        const observer = new MutationObserver(() => fn(resolveTheme()))
        observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] })
        return () => observer.disconnect()
      },
    },
    log(level, message) {
      const fn = level === 'error' ? console.error : level === 'warn' ? console.warn : console.log
      fn(`[plugin:${pluginId}] ${message}`)
    },
  }
}

// ---------- 挂载 ----------

export async function importPluginActionModule(
  pluginId: string,
  key: string,
  entry: string,
): Promise<PluginWebActionModule> {
  return (await import(/* @vite-ignore */ webEntryUrl(pluginId, key, entry))) as PluginWebActionModule
}

export async function importPluginModule(pluginId: string, key: string, entry: string): Promise<PluginWebModule> {
  const mod = await importPluginActionModule(pluginId, key, entry)
  if (typeof mod.mount !== 'function') throw new Error('web 入口未导出 mount()')
  return { mount: mod.mount }
}

/**
 * `kind: 'command'` 的调用入口：动态 import web 入口并执行 `run(host)`。
 * 抛错由调用方 catch / log / toast；宿主不关心长期任务生命周期。
 */
export async function runPluginCommand(
  pluginId: string,
  key: string,
  component: string,
  sessionId?: string,
): Promise<void> {
  const mod = await importPluginActionModule(pluginId, key, component)
  if (typeof mod.run !== 'function') throw new Error(`web/${component}.js 未导出 run(host)`)
  await mod.run(createPluginHost({ pluginId, key, sessionId }))
}

function createHostElement(pluginId: string, kind: string, target: string): HTMLDivElement {
  const el = document.createElement('div')
  el.className = 'plugin-surface'
  el.dataset.pluginId = pluginId
  el.dataset.slot = target
  el.dataset.kind = kind
  return el
}

const mountError = (el: HTMLElement, pluginId: string, err: unknown): void => {
  el.textContent = `插件 ${pluginId} 加载失败`
  el.classList.add('plugin-surface--error')
  console.error('[plugin] mount failed', pluginId, err)
}

/**
 * 挂载某个槽位下的全部插件面板。
 *
 * @param container 宿主提供的容器（插件只能往里画）
 * @returns 卸载函数
 */
export async function mountSlot(
  container: HTMLElement,
  slot: SurfaceRegistration['slot'],
  options: {
    sessionId?: string
    onlyPluginId?: string
    onlySurfaceId?: string
    sidebar?: PluginWebHost['sidebar']
  } = {},
): Promise<() => void> {
  const body = await loadSessionExtensions(options.sessionId)
  const mounted: Array<() => void> = []
  if (body.disabledByFlag) return () => {}

  for (const surface of body.surfaces) {
    if (surface.slot !== slot) continue
    if (options.onlyPluginId && surface.pluginId !== options.onlyPluginId) continue
    if (options.onlySurfaceId && surface.id !== options.onlySurfaceId) continue
    const el = createHostElement(surface.pluginId, 'surface', slot)
    el.dataset.surfaceId = surface.id
    container.appendChild(el)
    try {
      const mod = await importPluginModule(surface.pluginId, surface.key, surface.entry)
      const cleanup = mod.mount(
        el,
        createPluginHost({
          pluginId: surface.pluginId,
          key: surface.key,
          sessionId: options.sessionId,
          sidebar: options.sidebar,
        }),
      )
      mounted.push(() => {
        try {
          if (typeof cleanup === 'function') cleanup()
        } catch (err) {
          console.warn('[plugin] unmount failed', surface.pluginId, err)
        }
        el.remove()
      })
    } catch (err) {
      mountError(el, surface.pluginId, err)
      mounted.push(() => el.remove())
    }
  }

  return () => {
    for (const unmount of mounted) unmount()
  }
}

/** 挂载 R11 `kind: 'custom'` 内联顶栏组件（桌面/紧凑 inline 场景）。 */
export async function mountToolbarCustomAction(
  container: HTMLElement,
  action: { pluginId: string; key: string; component?: string },
  sessionId?: string,
): Promise<() => void> {
  const component = action.component ?? '';
  const el = createHostElement(action.pluginId, 'toolbar-custom', component)
  container.appendChild(el)
  try {
    const mod = await importPluginModule(action.pluginId, action.key, component)
    const cleanup = mod.mount(
      el,
      createPluginHost({ pluginId: action.pluginId, key: action.key, sessionId }),
    )
    return () => {
      try {
        if (typeof cleanup === 'function') cleanup()
      } catch (err) {
        console.warn('[plugin] toolbar custom unmount failed', action.pluginId, err)
      }
      el.remove()
    }
  } catch (err) {
    mountError(el, action.pluginId, err)
    return () => el.remove()
  }
}

/**
 * 挂载 R12 消息渲染器（当前用于 user-bubble 替换）。
 *
 * 插件模块 `web/<entry>.js` 导出 `mount(el, host)`；host.messageRenderer.snapshot 提供
 * 当前消息快照（content / text / images / fileAttachments / timestamp）。平台负责
 * 失败隔离与卸载清理；默认气泡样式在无 renderer 时保持原样。
 */
export async function mountMessageRenderer(
  container: HTMLElement,
  rule: WithPlugin<MessageRendererRegistration>,
  options: { sessionId?: string; snapshot: PluginMessageRendererContext['snapshot'] },
): Promise<() => void> {
  const el = createHostElement(rule.pluginId, 'message-renderer', rule.target)
  el.dataset.rendererId = rule.id
  container.appendChild(el)
  try {
    const mod = await importPluginModule(rule.pluginId, rule.key, rule.entry)
    const cleanup = mod.mount(
      el,
      createPluginHost({
        pluginId: rule.pluginId,
        key: rule.key,
        sessionId: options.sessionId,
        messageRenderer: { target: rule.target, snapshot: options.snapshot } as NonNullable<PluginWebHost['messageRenderer']>,
      }),
    )
    return () => {
      try {
        if (typeof cleanup === 'function') cleanup()
      } catch (err) {
        console.warn('[plugin] message renderer unmount failed', rule.pluginId, err)
      }
      el.remove()
    }
  } catch (err) {
    mountError(el, rule.pluginId, err)
    return () => el.remove()
  }
}

/** 右侧 sidebar 槽位（`chat.sidebar.right`）的可用条目：一个 surface = 一个 rail 入口 + 一块面板容器。 */
export async function listSidebarSurfaces(
  sessionId?: string,
): Promise<Array<{ pluginId: string; key: string; surface: SurfaceRegistration }>> {
  const body = await loadSessionExtensions(sessionId)
  if (body.disabledByFlag) return []
  return body.surfaces
    .filter((s) => s.slot === 'chat.sidebar.right')
    .map((s) => ({ pluginId: s.pluginId, key: s.key, surface: s }))
    .sort(
      (a, b) =>
        (a.surface.order ?? 100) - (b.surface.order ?? 100) ||
        a.pluginId.localeCompare(b.pluginId) ||
        a.surface.id.localeCompare(b.surface.id),
    )
}

/** 会话页顶栏插件动作（回退为空数组；服务端已按启用列表 + activation 过滤并排序）。 */
export async function listSessionHeaderActions(
  sessionId?: string,
): Promise<Array<WithPlugin<ToolbarActionDefinition>>> {
  const body = await loadSessionExtensions(sessionId)
  if (body.disabledByFlag) return []
  return [...(body.headerActions ?? [])]
}

/**
 * 挂载一个插件页面（菜单点击后）。
 *
 * 找不到页面定义时返回一个错误卸载函数，页面显示原因而不是白屏。
 */
export async function mountPluginPage(
  container: HTMLElement,
  pluginKey: string,
  pageId: string,
  options: { route?: PluginWebHost['route'] } = {},
): Promise<() => void> {
  const pages = await listPluginPages()
  const page = pages.find((p) => p.key === pluginKey && p.id === pageId)
  if (!page) {
    container.textContent = `插件页面不存在：${pluginKey} / ${pageId}`
    container.classList.add('plugin-surface--error')
    return () => {}
  }
  const realPluginId = page.pluginId
  const el = createHostElement(realPluginId, 'page', pageId)
  container.appendChild(el)
  try {
    const mod = await importPluginModule(realPluginId, page.key, page.entry)
    const cleanup = mod.mount(
      el,
      createPluginHost({ pluginId: realPluginId, key: page.key, route: options.route }),
    )
    return () => {
      try {
        if (typeof cleanup === 'function') cleanup()
      } catch (err) {
        console.warn('[plugin] page unmount failed', realPluginId, err)
      }
      el.remove()
    }
  } catch (err) {
    mountError(el, realPluginId, err)
    return () => el.remove()
  }
}

/** 找到某个工具的卡片接管声明（会话级）。 */
export function findToolCardRule(
  body: SessionExtensionsResponse,
  toolName: string,
): WithPlugin<ToolCardRegistration> | undefined {
  for (const rule of body.toolCards) {
    if (rule.match === 'prefix' ? toolName.startsWith(rule.tool) : toolName === rule.tool) return rule
  }
  return undefined
}

/** 挂载工具卡片的一段区域或整卡。 */
export async function mountToolCard(
  container: HTMLElement,
  rule: WithPlugin<ToolCardRegistration>,
  entry: string,
  options: {
    sessionId?: string
    snapshot: ToolCallSnapshot
    subscribe: (fn: (snapshot: ToolCallSnapshot) => void) => () => void
    shell?: Parameters<typeof createPluginHost>[0]['toolCard'] extends undefined ? never : NonNullable<Parameters<typeof createPluginHost>[0]['toolCard']>['shell']
  },
): Promise<() => void> {
  const el = createHostElement(rule.pluginId, 'tool-card', entry)
  container.appendChild(el)
  try {
    const mod = await importPluginModule(rule.pluginId, rule.key, entry)
    const cleanup = mod.mount(
      el,
      createPluginHost({
        pluginId: rule.pluginId,
        key: rule.key,
        sessionId: options.sessionId,
        toolCard: { snapshot: options.snapshot, subscribe: options.subscribe, shell: options.shell },
      }),
    )
    return () => {
      try {
        if (typeof cleanup === 'function') cleanup()
      } catch (err) {
        console.warn('[plugin] tool card unmount failed', rule.pluginId, err)
      }
      el.remove()
    }
  } catch (err) {
    mountError(el, rule.pluginId, err)
    return () => el.remove()
  }
}

/** 把 SSE 的一帧 `plugin` 事件接进总线（useSSE 调用）。 */
export function forwardPluginFrame(payload: string): void {
  try {
    const frame = JSON.parse(payload) as { pluginId?: unknown; name?: unknown; data?: unknown }
    if (typeof frame.pluginId !== 'string' || typeof frame.name !== 'string') return
    // 同时扇出到精确订阅（旧写法）与通配订阅（`data.subscribe`）
    dispatchToBus({ pluginId: frame.pluginId, name: frame.name, data: frame.data })
  } catch (err) {
    console.warn('[plugin] bad frame', err)
  }
}

function dispatchToBus(frame: { pluginId: string; name: string; data?: unknown }): void {
  // dispatchPluginEvent 只按精确 name 分发；这里额外扇出一次 `${pluginId}::*`
  // 让 `data.subscribe` 的通用通道也能收到。
  dispatchPluginEvent(frame)
  dispatchPluginEvent({ pluginId: frame.pluginId, name: '*', data: { name: frame.name, data: frame.data } })
}

