/**
 * web facet 契约。
 *
 * 单独一个入口是为了把 DOM 类型隔离在浏览器侧：server / worker 的 tsconfig
 * 不引 DOM lib，它们只 import 包根（`@shinexsf/pi-plugin-types`）。
 *
 * 边界不变量：宿主与插件之间只交换
 * - 普通 JSON（不可变、非响应式）
 * - 回调
 * - DOM 节点（只有 `el` 这一个交接点）
 */

/** 工具调用快照（冻结的普通 JSON，不是响应式对象）。 */
export interface ToolCallSnapshot {
  /** 工具名（如 `sendFileToUser`、`mcp__rea__list_architectures`）。 */
  name: string;
  /** 参数（原始 JSON）。 */
  args: unknown;
  /** 结果文本（累积后的完整内容）；流式期间为已到达的部分。 */
  result?: string;
  /** 错误信息（工具失败时）。 */
  error?: string;
  /** 工具产出的图片（data URI）。 */
  images?: string[];
  /** 是否仍在流式。 */
  streaming: boolean;
  /** 总耗时（ms）；未结束时为已耗时。 */
  durationMs?: number;
  /** 条目 id，可用作订阅键。 */
  entryId?: string;
}

/** 工具卡片宿主提供的额外能力（`mode: 'replace'` 时才有意义）。 */
export interface ToolCardHostExtras {
  /** 当前工具调用快照（冻结）。 */
  call: ToolCallSnapshot;
  /** 订阅该工具调用的更新；返回取消函数。 */
  subscribe(fn: (snapshot: ToolCallSnapshot) => void): () => void;
  /** 平台原生的卡片外壳（头部 + 折叠行为）；插件可选择用它包住自己的内容。 */
  shell(): {
    /** 把内容渲染到卡片体内，返回清理函数。 */
    body(render: (el: HTMLElement) => void): void;
    /** 当前是否展开。 */
    expanded(): boolean;
    /** 订阅展开态变化。 */
    onToggle(fn: (expanded: boolean) => void): () => void;
  };
}

/** 无壳/普通插件页面当前地址快照（`query` 已解析为键值对）。 */
export interface PluginRouteSnapshot {
  /** 页面根路径（不带 SPA `/web/` base），如 `/app-probe`。 */
  basePath: string;
  /** 当前完整路由路径（不带 `/web/` base），如 `/app-probe/tasks/42`。 */
  path: string;
  /** 相对 `basePath` 的子路径：根页面为 `''`，子路径以 `/` 开头（如 `/tasks/42`）。 */
  subpath: string;
  query: Record<string, string>;
}

/**
 * 页面路由宿主（`host.route`）：平台把整段路由交给插件，并给最小地址原语。
 *
 * - 同页内子路径变化不会 remount；`subscribe(fn)` 在 popstate / 平台路由变化 / `go()` 时通知
 * - `go` 与 `href` 自动带上 SPA base（`/web/`）与 `basePath`；hash 路由由插件自己监听 `hashchange`
 */
export interface PluginRouteHost extends PluginRouteSnapshot {
  subscribe(fn: (route: PluginRouteSnapshot) => void): () => void;
  /** 跳到相对 `basePath` 的子路径（可带 `?query`/`#hash`）；默认 pushState，`replace:true` 用 replaceState。 */
  go(subpath?: string, options?: { replace?: boolean }): void;
  /** 拼出可分享的完整浏览器地址（含 SPA base 与 `basePath`）。 */
  href(subpath?: string): string;
}

/** 浏览器侧宿主能力。 */
/** R12 用户消息气泡渲染器拿到的消息快照（普通 JSON，非响应式）。 */
export interface PluginUserMessageBubbleSnapshot {
  id: string;
  /** 原始消息文本（可能含 `<file attId=...>` 信封标签）。 */
  content: string;
  /** 去掉 `<file>` 标签后的展示文本（与内置气泡的文本一致）。 */
  text: string;
  images: Array<{ mimeType: string; data: string; sha256?: string }>;
  fileAttachments: Array<{ attId: string; name: string; type: string }>;
  timestamp?: number;
}

/** R12 system-event 渲染器快照（解析后的 `<system-event>` 信封）。 */
export interface PluginSystemEventSnapshot {
  id: string;
  raw: string;
  attrs: Record<string, string>;
  kind?: string;
  source?: string;
  name?: string;
  fired?: string;
  run?: string;
  instruction?: string;
  data?: unknown;
  timestamp?: number;
}

/** R12 custom-message 渲染器快照（pi custom_message / custom role）。 */
export interface PluginCustomMessageSnapshot {
  id: string;
  customType: string;
  content: string;
  text: string;
  details?: unknown;
  images: Array<{ mimeType: string; data: string; sha256?: string }>;
  timestamp?: number;
}

export type PluginMessageRendererContext =
  | { target: 'user-bubble' | 'user-images' | 'user-files'; snapshot: PluginUserMessageBubbleSnapshot }
  | { target: 'system-event'; snapshot: PluginSystemEventSnapshot }
  | { target: 'custom-message'; snapshot: PluginCustomMessageSnapshot };

/** 打开/定位右侧 sidebar surface 时传给面板的上下文（R9）。 */
export interface PluginSidebarSurfaceContext {
  /** 当前激活的 surface id（对应 `SurfaceRegistration.id`）。 */
  surfaceId: string;
  /** 最近一次通过 `host.ui.openSidebar(surfaceId, payload)` 传入的载荷；用户点 rail 图标打开时为 undefined。 */
  payload?: unknown;
  /** 每次打开/重新定位递增；同一 surface 多次通过 API 打开会得到新的 key（面板据此重新定位）。 */
  activationKey: number;
}

/**
 * 要打开的 sidebar surface 目标。
 * - 字符串 = 当前插件自己的 surfaceId（简写，向后兼容）
 * - 对象：`{ surfaceId }` 也默认当前插件；`{ key, surfaceId }` 按插件内部 key 跨插件定位；
 *   `{ pluginId, surfaceId }` 按完整包名精确跨插件定位（两者都给时同时匹配）。
 */
export type SidebarSurfaceTarget =
  | string
  | {
      /** 目标插件完整包名（如 `@shinexsf/plugin-preview`）。 */
      pluginId?: string;
      /** 目标插件内部 key（如 `preview`）。 */
      key?: string;
      /** 目标 surface id（如 `preview.rail`）。 */
      surfaceId: string;
    };

export type OpenSidebarFailureReason =
  | 'invalid_target'
  | 'no_chat_view'
  | 'surface_not_found'
  | 'unhandled';

/** `host.ui.openSidebar` 的结果：失败时调用方可处理，平台也会自动给一条弱提示（不依赖调用方）。 */
export interface OpenSidebarResult {
  ok: boolean;
  reason?: OpenSidebarFailureReason;
  /** 可直接展示给用户的弱提示文案。 */
  message?: string;
}

export interface PluginWebHost {
  readonly pluginId: string;
  /** 插件内部 key（`/api/p/<key>/...` 路由前缀）。 */
  readonly key: string;
  /** 只读会话标识；全局页面（如配置页插件）为空串。 */
  readonly sessionId: string;
  /**
   * 拼全站地址（带平台 SPA base；**所有挂载点**都有：页面 / 顶栏动作 / 槽位 / 工具卡 / 消息渲染器）。
   *
   * 平台是唯一知道部署 base 的地方（生产 `/web/`、开发 `/`），插件不要硬编码 `/web/`。
   * - `url('/agents')` → base `/` 时 `/agents`；base `/web/` 时 `/web/agents`
   * - `url()` / `url('/')` → base 根（`/` 或 `/web/`）
   * - 保留 query / hash；path 不以 `/` 开头按 `/` 处理
   * - 已带 base 前缀（如 base `/web/` 时传 `/web/agents`）不重复拼（幂等）
   * - 非法 / 空 / 非字符串 → 返回 base 根
   */
  url(path?: string): string;
  /**
   * 插件事件通道（worker → server → SSE，**仅下行**）。载荷是冻结的普通 JSON。
   * 浏览器需要触发插件逻辑时，调插件自己的 server HTTP 端点，由 server facet
   * 经 `host.sessions.call(sessionId, '<key>.<method>')` 转发到 worker。
   */
  data: {
    /** 订阅本插件的事件；回调收到 `{ name, data }`。 */
    subscribe(fn: (frame: { name: string; data: unknown }) => void): () => void;
  };
  /** 调用本插件自己前缀下的 REST（相对 `/api/p/<key>/`）。 */
  api: {
    get(path: string): Promise<unknown>;
    post(path: string, body?: unknown): Promise<unknown>;
    put(path: string, body?: unknown): Promise<unknown>;
    del(path: string): Promise<unknown>;
    /** 取二进制（图片、下载文件）。路径前缀同样是 `/api/p/<key>/`。 */
    blob(path: string): Promise<Blob>;
  };
  /**
   * 宿主通用浏览器 UI 能力（所有挂载点都有：页面 / 管理页动作面板 / 会话槽位 / 工具卡 / 消息渲染器等）。
   * 未来通用组件（如 confirm）也归这里；会话专属能力由具体方法在非会话上下文给出失败结果。
   */
  ui: {
    /**
     * 站内跳转（SPA 路由，不整页刷新）。
     *
     * 给"面板里放一个「查看全部」"这类场景用：插件可以只注册顶栏动作（R11），
     * 再提供一个 `nav: false` 的页面（R1），从面板里跳过去。
     */
    navigate(path: string): void;
    /** 底部抽屉（移动端友好）。 */
    sheet(options: { title?: string; render: (el: HTMLElement) => void | (() => void) }): () => void;
    /** 轻提示。 */
    toast(message: string, kind?: 'info' | 'success' | 'error'): void;
    /**
     * 打开当前会话的右侧 sidebar 并激活一个 `chat.sidebar.right` surface（支持跨插件）。
     *
     * - `target` 可为 surfaceId 字符串（当前插件自己的 surface）或 `{ key, surfaceId }` /
     *   `{ pluginId, surfaceId }`（跨插件，目标 surface 必须在当前会话已注册/可用）
     * - `payload` 通过目标面板的 `host.sidebar.payload` 原样传入（普通 JSON / 内存对象，不要传 DOM/函数）
     * - 仅会话页（ChatView）有效；管理页等无聊天侧栏的上下文会返回 `{ ok:false, reason:'no_chat_view' }`
     * - 返回 `OpenSidebarResult`：找不到/未启用时带 `reason` 与可展示 `message`；调用方可选择不处理，
     *   平台会自动显示一条弱提示，不依赖插件自己报错
     */
    openSidebar(target: SidebarSurfaceTarget, payload?: unknown): Promise<OpenSidebarResult>;
  };
  /**
   * 当前面板被打开时由宿主注入的 sidebar 上下文（仅 `chat.sidebar.right` surface 有值）；
   * 其它挂载点（工具卡 / composer 槽位 / 页面等）为 undefined。
   */
  readonly sidebar?: PluginSidebarSurfaceContext;
  /**
   * 页面路由上下文（页面挂载点提供；非页面挂载点为 `undefined`）。
   * 无壳页至少提供 `basePath` / `path` / `subpath` / `query` + `subscribe` / `go` / `href`。
   */
  readonly route?: PluginRouteHost;
  /** 工具卡片专属能力；非卡片挂载点下为 `undefined`。 */
  toolCard?: ToolCardHostExtras;
  /**
   * 消息渲染器专属上下文；只在 R12 messageRenderer 挂载点提供。
   * 插件通过 `host.messageRenderer.snapshot` 读取当前用户消息（含去除 `<file>` 标签后的 text / 图片 / 附件）。
   */
  readonly messageRenderer?: PluginMessageRendererContext;
  /**
   * 主题：平台保证下列 CSS 变量存在于 `el` 的**祖先链**上（暗色自动切换，插件不用自己判断）。
   *
   * 这条是约定，也是**唯一**正确的着色方式 —— 不要写死颜色，也不要猜变量名：
   * 猜错时 `var(--x, #fff)` 会静默走 fallback，结果就是暗色下一片白底
   * （`plugin check` 会扫出未承诺的变量名并告警）。
   *
   * | 类别 | 变量 |
   * |---|---|
   * | 背景/表面 | `--bg` `--surface` `--surface-raised` `--surface-subtle` `--surface-hover` |
   * | 文字 | `--text` `--text-secondary` `--text-tertiary` |
   * | 描边 | `--border` `--border-subtle` `--border-strong` |
   * | 主色 | `--accent` `--accent-hover` `--accent-ink` `--accent-soft` |
   * | 语义 | `--success` `--success-soft` `--warning` `--warning-soft` `--danger` `--danger-hover` `--danger-soft` `--on-error` |
   * | 其它 | `--focus` `--shadow-soft` `--shadow-raised` `--radius-sm/md/lg` `--font-sans` `--font-mono` |
   *
   * `get()` / `subscribe()` 只在需要"给画布/图表定色"这类拿不到 CSS 的场景用。
   */
  theme: {
    get(): 'light' | 'dark';
    subscribe(fn: (theme: 'light' | 'dark') => void): () => void;
  };
  log(level: 'info' | 'warn' | 'error', message: string): void;
}

/**
 * web facet 挂载入口（panel / modal / slot / page / toolCard）。
 *
 * - 默认把内容画在宿主给的 `el` 内；
 * - **完全 DOM 逃逸是允许的**（Phase 2 拍板）：可以直接监听/修改 `document`、往任意位置挂悬浮窗/浮层，
 *   平台不设沙箱或闸门。但平台 DOM 结构不保证稳定（Vue 重渲染/改版可能让补丁失效），
 *   插件必须自己清理加的节点 / 监听器 / 定时器、做好样式隔离并跟随主题 CSS 变量，不破坏平台控件/事件；
 * - 返回的清理函数在槽位关闭时被调用（宿主先停止推数据，再调用它，最后移除 `el`）。
 */
export type PluginWebMount = (el: HTMLElement, host: PluginWebHost) => void | (() => void);

/**
 * `kind: 'command'` 的入口形状（`web/<component>.js` 导出 `run(host)`）。
 *
 * 宿主只渲染固定触发点（按钮/菜单项），点击后交给插件代码决定后续 UI（可完全 DOM 逃逸）。
 * 抛错/异步失败由宿主 catch、log 并 toast，不白屏；宿主不等待长期任务。
 */
export type PluginWebCommand = (host: PluginWebHost) => void | Promise<void>;
