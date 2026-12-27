# pi-agent-web overview

> pi-agent-web 子项目的架构入口。Vue 3 SPA，由 `pi-agent-server` 同源托管在 `/web/`。

## 系统全景图

```mermaid
flowchart TB
    subgraph SPA["Vue 3 SPA（/web/）"]
        Shell["AppShell<br/>顶栏（统一 R11 动作渲染器 / overflow / 浮层）<br/>抽屉导航 + 面包屑"]
        Views["内置视图<br/>Agents / Sessions / Config / Templates / Chat"]
        PluginHost["前端插件宿主<br/>pages / sidebar surfaces / toolbar actions<br/>toolCards / messageRenderers / eventBus / PluginWebHost"]
        PluginPages["PluginPageView<br/>chrome host / none + 动态路由 syncPluginRoutes + host.route<br/>DefaultEntryView（/ → defaultRoute）"]
        Shell --> Views
        Shell --> PluginPages
        Views --> PluginHost
        PluginPages --> PluginHost
    end

    subgraph Server["pi-agent-server"]
        ExtAPI["GET /api/extensions<br/>GET /api/sessions/:id/extensions"]
        PluginAPI["/api/p/<key>/*<br/>/plugins/<key>/web/*"]
        CoreAPI["会话 / 配置 / 模板 / SSE"]
    end

    PluginHost -->|"拉注册表 + revs"| ExtAPI
    PluginHost -->|"动态 import mount(el, host)"| PluginAPI
    PluginHost -->|"host.api.*"| PluginAPI
    PluginHost -->|"data.subscribe（SSE plugin 帧）"| CoreAPI
    Views -->|"REST + SSE"| CoreAPI
```

## 核心思想

- **Vue 3 SPA**（Vite 构建），不引重型组件库，业务组件自写；样式统一走全局 CSS 变量 + scoped style。
- **导航数据驱动**：一级项来自路由 `meta.navLabel` / `navOrder` / `navIcon`（`components/layout/nav-tree.ts`）+ 插件页/纯目录节点；二级项来自 `CONFIG_SECTIONS`（`/config`）与插件页面的 `parent` 路径（`ui.page({ parent: '/im' | 'config' })`），二级项支持 `icon`（`NavLeaf.icon` + `pluginKey`，`AppDrawer` 用 `PluginIcon` 渲染 AppIcon 名或插件 `asset:` SVG）；纯目录一级节点（`page.directory`）渲染为不可点击分组、不登记路由。**无壳页**（`page.chrome === 'none'`）入口仍显示在抽屉但 `newWindow: true`：点击 `window.open(router.resolve(path).href)` 新窗口打开（不走 SPA 跳转）；普通 `chrome:'host'` 页保持 `router-link`。
- **无壳整页与默认入口**：`chrome:'none'` 页面由 `App.vue` 按 `route.meta.chrome === 'none'` 跳过 AppShell（`/chat/:id` 原分支不动），整页渲染插件组件；`/` 路由是 `DefaultEntryView`，拉 `GET /api/config/server` 的 `defaultRoute` 后跳转（未设置/非法/未匹配回退 `/agents`；先等插件路由登记，支持 defaultRoute 指向无壳插件页）；「默认入口」下拉在 **设置 → APP 与桌面**（`/config/apps`，`views/config/AppDesktopSettings.vue`；候选只列根页面：内置 `/agents` `/sessions` `/config` + 无 `parent` 且非其他页面子路径的插件根页，无壳根页标「· 无壳页」，当前自定值保留；保存走 `PUT /api/config/server`）。「默认设置」页（`/config/settings`）只管 pi 默认模型/思考等级/启用模型，不再放默认入口。
- **嵌入模式（同源 iframe）**：任意页面路由带 query `?embed=1`（如 `/web/agents?embed=1`、`/web/config/settings?embed=1`）时，`App.vue` 同样走 bare layout（不套 AppShell，只渲染 `<router-view>`），并在 `<html>` 上设置 `data-embed="1"` 供插件/页面样式识别；仅当 `embed === '1'` 时生效，普通访问与 `route.query` 原语义不变（`embed` 不剥离）。`chrome:'none'` 页本身已无壳，不依赖该参数。配合服务端 `/web/*` 与 `/plugins/*` 的 `Content-Security-Policy: frame-ancestors 'self'`（仅允许同源 iframe 嵌入、不设 `X-Frame-Options`），Launcher/窗口管理器可用同源 iframe 嵌系统页与插件页。
- **插件把 UI 当扩展点**：页面、右侧 sidebar 容器（`chat.sidebar.right`）、顶栏动作、工具卡、事件都由服务端注册表驱动，前端只做消费与隔离（详见「前端插件宿主」）。
- **配置是显式清单**：agent / session / 模板编辑都用同一套「全选 / 清空 / 清理无效项」资源控件；`config` 字段的设计由 `shared-types` 的 `AgentConfig` 决定，前端不引入「跟随默认」这层隐式回落。

## 技术栈

| 维度 | 选择 |
|---|---|
| 框架 | Vue 3（`<script setup>` + `ref` / `computed` / `watch`） |
| 构建 | Vite（`@vitejs/plugin-vue` + `@tailwindcss/vite`） |
| 样式 | 全局 CSS 变量（`--bg` / `--surface` / `--accent` 等，暗色 `html[data-theme="dark"]`）+ scoped style |
| 路由 | Vue Router（嵌套路由 + 运行期 `addRoute` 登记插件页） |
| HTTP / SSE | 原生 `fetch` / `EventSource`（`useSSE` 封装重连与投影帧处理） |
| Markdown / Mermaid | 自写 `MarkdownView` + `useMermaid`（主题从 CSS 变量推导） |

## 路由与页面（`src/main.ts`）

```
/                         DefaultEntryView（读 /api/config/server.defaultRoute → 跳转；未设置回退 /agents）
                          （/config/apps「APP 与桌面」提供「默认入口」下拉，候选只列根页面）
/agents                   AgentsListView（新建/查看/编辑：/agents/new、/agents/:id、/agents/:id/edit）
/sessions                 SessionsListView（详情/编辑：/sessions/:id、/sessions/:id/edit）
/config                   ConfigView（嵌套路由壳）
  /config/models          ModelsConfig（ProviderEditor：/config/models/new、/config/models/:name/edit）
  /config/settings        DefaultSettings（pi 默认模型/思考等级/启用模型）
  /config/apps            AppDesktopSettings（APP 与桌面：默认入口 defaultRoute 等）
  /config/mcp             McpServersView
  /config/skills/:name?   SkillsConfig（/config/skills/new → ResourceEditorView）
  /config/prompts/:name?  PromptsConfig（/config/prompts/new → ResourceEditorView）
  /config/plugins         PluginsView（平台插件只读目录 + facet 详情）
  /config/extensions      ExtensionsConfig（pi 原生扩展）
  /config/templates       TemplatesView（Agent 模板）
  /config/logs            SystemLogs
/plugin-page/:key/:pageId  PluginPageView（旧式插件页兜底路由）
/chat/:id                 ChatView（不套 AppShell，独立整页布局）
运行期 addRoute            插件页面（`ui.page({ path, ... })` 注册的真实路径；
                           chrome:'none' 登记 `<path>/:rest(.*)*`，meta.chrome='none'，
                           根路径与所有子路径复用同一 PluginPageView 实例，子路径变化不 remount）
```

`CONFIG_SECTIONS`（`views/config/sections.ts`）是配置模块二级菜单与紧凑端分段控件的单一事实来源；插件可以 `parent: 'config'` 挂到配置下。

## 对话页布局（`views/ChatView.vue`）

- **单会话单页**：顶栏整页宽（左侧标题双击改名，下方副信息为 `agent 名 · 当前模型供应商 · 当前思考等级`；右侧内置 toolbar items：桌面显示模型选择 → 思考等级；**上下文占用为约 24px 窄环、整数百分比内嵌环心**（环外不再放文字；悬浮/点击 tooltip 保留 used/limit/remaining/usage 详情；390px 顶栏不溢出；数据由 tool/message/compaction/命令完成边界节流刷新，`/context?usageOnly=1`，间隔 ≥2s，并在 `/compact` 完成后刷新）（取代已从会话页移除的主题切换按钮）→ **会话插件动作** → 连接状态 / 会话菜单 `⋯`：fork、关闭）；紧凑端（`<= 768px`）模型/思考与插件动作收进 `⋯`（`compact:'inline'` 最多 1 个保留在顶栏，`hide` 不渲染），上下文占用 ring 与连接状态始终可见；主题切换仍可在抽屉/其它入口完成。主体 `chat-body` + 右侧停靠 sidebar；底部输入区（`InputBox`：左侧功能区附件 → 向右扩展，右侧功能区 → 向左扩展 + steer/发送）。
- **右侧 sidebar 布局**：桌面 `[chat-main][rail][chat-sidebar]`，右侧**停靠挤压**会话区（消息列与输入区在 `chat-main` 内保持居中并一起收窄）；sidebar 公共顶栏 `.drawer-head`（所有内置 tab 与插件 surface 共用）右侧提供 **4 个宽度模式按钮 + 关闭**：默认窄宽 `380px`、半屏（`viewport/2`）、最大停靠（`viewport - 34 - 420`，即会话区刚好保留最小 `420px`，不盖住对话区）、完全展开（`viewport - 34`，占满除 rail 的整行、会话区让位）；手动拖左侧细线 `.drawer-resize` 进入自定义宽度（`280px`～`maxSidebarWidth`）且模式按钮取消高亮。移动端（`<=768px`）已是全宽覆盖层，隐藏全部宽度模式按钮只保留关闭。打开状态与宽度模式不持久化（不落 localStorage）。
- **输入区插件槽位**：`InputBox.vue` 左侧功能区（附件后）挂 `SlotHost slot="chat.composer.left"`，右侧功能区（steer/send 前）挂 `SlotHost slot="chat.composer.right"`；按 surface order 线性挂载，宿主控制 `is-disabled`（disabled/sending）；PC 与移动端都展示（移动端紧凑图标）。
- **rail**：悬浮样式（透明 34px gutter，无长条边框/背景栏），位于 `chat-main` 与 sidebar 之间，随 sidebar 边界左移；内置入口 = 运行态（状态 / 已用时 / 待处理 steer·follow-up / 最近用量）、上下文（用量条）、会话信息（`SessionInfoModal` 嵌入式）；**插件入口**来自 `chat.sidebar.right` 槽位（一个 surface = 一个 rail 入口 + 一块面板容器，按 `(pluginId, surfaceId)` 精确挂载，内部 tabs/多视图由插件自己处理）。rail 按钮用 `PluginIcon` 渲染 `surface.icon`：已知 `AppIcon` 名或插件自带 `asset:<web 相对 .svg>`（如 `asset:icon.svg`，CSS mask + currentColor）；缺省或未知时回退 title 首字。
- **移动端 / 窄窗（`<= 768px`）**：关闭态 rail 图标列表**悬浮在会话区右上角**（不占顶栏按钮）；点击图标后 `chat.sidebar.right` 展开为全宽覆盖层（不是底部 sheet）盖住会话区，rail 贴到覆盖层左侧（34px）、面板占剩余宽度；面板头部有关闭按钮，再点当前图标 / 关闭按钮收起重置回右上角悬浮态。
- **从插件组件打开 sidebar（R9 宿主 API）**：工具卡 / 消息渲染器 / 面板等可调 `host.ui.openSidebar(target, payload?)`：`target` 可为 surfaceId 字符串（本插件自己的 surface）或 `{ key, surfaceId }` / `{ pluginId, surfaceId }`（支持**跨插件**，目标 surface 必须在当前会话已注册/启用——插件在 `config.plugins` 或 surface `activation:'always'`）。`plugins/sidebarNavigation.ts` 把请求交给当前 `ChatView` 校验并切换 `activeSurface`，把 `{ surfaceId, payload, activationKey }` 经 `SlotHost` 的 `sidebar` prop 传给面板（面板读 `host.sidebar.payload`；rail 点击打开时 payload 为 undefined）。同一 surface 再次 `openSidebar` 递增 `activationKey` 触发面板重挂定位；失败返回 `{ ok:false, reason:'invalid_target'|'no_chat_view'|'surface_not_found'|'unhandled', message? }`，平台自动给一条 info 弱提示（不依赖调用方处理）。`host.ui` 是所有浏览器挂载点通用的 UI 命名空间；`openSidebar` 仅在会话页有效（管理页无 ChatView 返回 `no_chat_view`）。
- **事件与状态**：`useSSE` 维护历史分页（`HISTORY_PAGE_SIZE=50`，上滚加载更早）、`session_snapshot` / `agent_start` / `agent_settled` / `session_disposed` / `session_info_changed` / `compaction_start` / `compaction_end` / `queue_update` 与 `plugin` 事件帧；`useSessionRun` 合成运行态（`sending` 为乐观 UI）。标题事件实时更新 `ChatView` 顶栏、`document.title`，并经 `BroadcastChannel` + 窗口事件（列表页辅以 3s 静默标题轮询/可见性刷新）同步 `SessionsListView`。
- **Steer 取消**：`SteerSubBar` 在每条未投递 steer 上提供 `×`（单条取消）与「清空全部」；调用 `POST /api/sessions/:id/steer/cancel`，以服务端/pi 队列为准并同步 `queue_update` / `pendingSteer`。只取消未投递 steer，不触发 abort、不中断当前 turn；已投递项 / 空队列幂等。
- **Compact 全链路**：`/compact` 执行中命令气泡显示 spinner + 输入区忙碌按钮「压缩中…」（防重复提交，`dispatchCommand` 同时互斥）；完成（或重开历史）渲染 `CompactionCard`（`role:"custom", customType:"compaction"`），仅展示真实可用字段：`tokensBefore` / `tokensAfter`（SDK 估算值，标记为估算）/ 上下文占比（有 `contextWindow` 时）/ 节省 token / `reason` / 可折叠摘要 / 文件操作计数；缺失字段不展示、不伪造。历史 parser 保留 pi JSONL `compaction` entry，实时 `compaction_end` 与命令响应按 `summary + tokensBefore` 去重，重开与实时显示同一种卡片。
- **工具卡片**（`components/chat/tool-blocks/`）：按工具名分派专用卡片（read/edit/bash/shell/grep/find/ls/write/fetch 等），无专用卡回落 `DefaultCard`；**插件可通过 R10 `toolCard` 接管整卡或 header/body/footer 区域**。MCP 工具按前缀走通用卡，不拆命名空间展示。内置 `read` / `write` / `edit` 卡片的路径按钮可点击：`MessageItem` / `ProcessGroup` / `StandaloneToolBlock` 的 `@open-file` → `plugins/filePreview.ts` 请求通道 → `ChatView` 查 `/api/p/preview/file-info`（>10 MB 先 `confirm` 确认）、找到 `preview` 插件的 `preview.rail` surface 后以 `{ temporary: true, path }` 打开临时预览；`ToolCard` 头部对交互元素（button/link 等）不触发折叠。
- **用户消息气泡 / 消息渲染**：默认 `.message-user-bubble` 样式不变；R12 `messageRenderers` 支持 `user-bubble`（整气泡替换）、`user-images` / `user-files`（默认气泡内图片/文件区域替换）、`system-event`（内置 `SystemEventCard.vue` 解析信封，插件可替换）、`custom-message`（内置 `CustomMessageCard.vue`，插件可按 `match` customType 替换）；`plugins/messageRenderers.ts` 选 order 最小规则，`PluginUserMessageBubble.vue` 调 `mountMessageRenderer()` 挂载 `web/<entry>.js`；外层 `.message-user` 与「回到这里」按钮仍由平台渲染。
- **工具卡折叠例外**：`processGroup.ts` 将匹配 `toolCard.fold === 'never'` 的工具调用拆出过程组，`MessageList.vue` 用 `StandaloneToolBlock.vue` 独立渲染；其余工具照常进 `ProcessGroup`。
- **工作过程摘要头**：`ProcessGroup` 的耗时按过程组墙钟区间计算（首个块 `startedAt` → 运行中 `now` / 结束后最后一块/tool `endedAt`），不再累加各工具 `durationMs`；运行中每 250ms 刷新。实时工具数用图标 + 数字（title 保留完整文案），窄屏收紧间距并 `overflow:hidden` 防止摘要头撑宽会话页。
- **system-event / custom_message**：普通用户消息以 `<system-event` 开头时渲染 `SystemEventCard`（不再当蓝色气泡）；pi `custom_message` / `role:"custom"` 历史与实时消息进入 `CustomMessageCard`（display=false 跳过）。
- **Markdown / Mermaid**：代码高亮 token 走主题变量；Mermaid 图使用 `htmlLabels: false`、按真实包围盒扩 viewBox、无限画布缩放平移；流式未闭合 fence 先显示源码。

## 前端插件宿主（`src/plugins/` + `components/plugin/`）

前端插件 UI 完全由**服务端运行期注册表**驱动（见 [插件运行期 v2](pi-agent-server_plugins-runtime.md) / [插件作者契约](pi-agent-server_plugins-manual.md)）：

> **插件 UI 图标统一 `PluginIconRef`**：所有带 `icon` 的插件 UI（rail surface / 页面与目录 / global·session 顶栏动作与 menu 子项 / slot）支持平台 `AppIcon` 名或 `asset:<web 相对 .svg>`；`asset:` 由服务端校验（.svg/存在/不越界）并在前端通过 `PluginIcon.vue` 以 CSS mask + currentColor 渲染，自带图标不依赖平台图标库。

| 扩展点 | 注册（server / web register） | 前端消费位置 |
|---|---|---|
| **R1 页面 + 导航** | `host.ui.page({ path, label, icon, component?, parent?, nav?, directory?, chrome? })`（`chrome?: 'host' \| 'none'`，默认 `host`；子页继承无壳）/ `host.ui.directory({ path, label, icon?, order? })`（`icon?: PluginIconRef`） | `plugins/pages.ts`：`refreshPluginPages()` 拉 `/api/extensions` 的 `pages`（服务端已解析 `chrome`）；`syncPluginRoutes()` 跳过 `directory` 节点、增量 `router.addRoute`（无壳页登记 `<path>/:rest(.*)*`，meta 带 `chrome` / `pluginBasePath`）；与内置路由冲突时退回 `/plugin-page/<key>/<pageId>`；`initPluginRoutes()` 供冷启动/默认入口等待。`nav-tree.ts` 读同一份 `pages`（`parent` 只认路径字符串；目录节点 `directory:true` 渲染为分组；`chrome:'none'` 标 `newWindow:true`；二级项带 `icon` + `pluginKey`）；`AppDrawer.vue` 用 `PluginIcon` 渲染图标，`newWindow` 项渲染 `<a target=_blank>` + `window.open(router.resolve(path).href)`。`PluginPageView.vue` 调 `mountPluginPage(el, key, pageId, { route })`，无壳页加 `.plugin-page--bare` 占满视口；同页子路径变化不 remount，只调 `createPluginRouteController().notify()` 更新 `host.route` 并通知订阅者；页面可用 `.plugin-page-*` 基础 CSS 类 |
| **R9 槽位** | `host.ui.slot(...)` 或 `host.session.surfaces.register(...)`（平台空间 `chat.sidebar.right` = rail + 容器外框；`chat.composer.left/right` = 输入区左右功能区；插件空间 `<key>.<name>` 进 `/api/extensions` 的 `surfaces` 带 `url`） | `components/plugin/SlotHost.vue` 调 `mountSlot()`；`ChatView.vue` 用 `listSidebarSurfaces()` 渲染 rail 入口（`PluginIcon` 渲染 `surface.icon`，支持 `asset:`）与 sidebar 内容（只筛 `chat.sidebar.right`）；`InputBox.vue` 用 `SlotHost` 挂载 `chat.composer.left/right`（禁用态；PC / 移动端都展示，移动端紧凑图标）；`host.ui.openSidebar(target, payload?)` → `plugins/sidebarNavigation.ts` → `ChatView` 校验/激活（可跨插件）并经 `SlotHost` 注入 `host.sidebar` |
| **R10 工具卡** | `host.ui.toolCard({ tool, match?, mode, entry?/regions?, fold? })` | `components/chat/tool-blocks/pluginToolCards.ts`：`ruleFor()` 精确优先、其次最长前缀；`PluginToolCard.vue` / `PluginToolRegion.vue` 挂载组件；`ProcessGroup` 消费 `fold:'never'`，`processGroup.ts` 拆出过程组后由 `StandaloneToolBlock.vue` 独立渲染 |
| **R12 消息渲染器** | `host.session.messageRenderers.register({ id, target: user-bubble\|user-images\|user-files\|system-event\|custom-message, entry, title?, match?, order?, activation? })`（或 `host.ui.messageRenderer`） | `plugins/messageRenderers.ts`：`refreshMessageRendererRules()`，`rendererFor(target, {customType})` 按 target/match/order/pluginId/id 选唯一规则；`PluginUserMessageBubble.vue` 统一挂载（按 target 构造 snapshot：user 气泡/部件、system-event、custom-message）；内置回退：默认 `.message-user-bubble` / `ImageGrid` / file cards、`SystemEventCard.vue`、`CustomMessageCard.vue` |
| **R11 顶栏动作** | 管理页 global：`host.ui.headerAction(def)`；会话页 session：`host.session.headerActions.register(def)`（`ToolbarActionDefinition`：`kind: navigate\|panel\|modal\|command\|menu\|custom`、`path/component/items/order/compact/badge/activation`） | `plugins/headerActions.ts`（统一运行时：`executeToolbarAction` / `flattenToolbarActions` / `useActionBadges` / `installPanelDismiss` / overlay 单实例）+ `components/plugin/ToolbarActionButton.vue` + `ToolbarCustomItem.vue`（`kind:custom` 内联挂载；紧凑 overflow 点击打开 sheet）：`AppShell.vue` 渲染管理页动作；`ChatView.vue` 渲染会话动作（内置控件之后、`⋯` 之前；session host 带 `sessionId`）；动作与 menu 子项图标均走 `PluginIcon`（支持 `asset:`）。`navigate` 共用 SPA 路由；`panel` 内联锚定 / overflow 或紧凑端转 sheet；`modal` 居中弹框；`command` 调入口 `run(host)`（异常 log + toast）；`menu` 一层下拉，overflow 中 items 平铺。紧凑端 `compact:'inline'` 最多 1 个，其余进「更多/⋯」。`badge.endpoint` 每 60s 拉 `/api/p/<key><endpoint>` 取 `{count}`；点空白 / Esc / 再点同一个关闭；DOM 浮层挂 `document.body`（完全 DOM 逃逸允许，插件负责清理） |
| **插件事件** | worker/extension facet `bridge.emit(name, data)` → SSE `event: plugin`（仅下行） | `plugins/eventBus.ts`：`forwardPluginFrame()` 按 `pluginId + name` 分发；组件用 `host.data.subscribe()` 订阅。`host.data.emit()` 与 `POST /api/sessions/:id/plugins/emit` 已删除；浏览器→worker 走插件 HTTP（`host.api.*` → `/api/p/<key>/*`）→ server facet `host.sessions.call(sessionId, '<key>.<method>')` |

**浏览器侧宿主对象（`PluginWebHost`，`plugins/host.ts#createPluginHost`）**：

- `pluginId`（完整包名）/ `key`（内部 key）/ `sessionId`（全局页面、顶栏面板为空串；会话槽位/工具卡为当前会话）/ `url(path?)`（所有挂载点通用）
- `data`：仅 `subscribe(fn)` 收本插件下行事件 `{ name, data }`；没有 `emit` 上行（触发插件逻辑用 `api` 调插件 HTTP）
- `api`：`get / post / put / del / blob`，自动拼前缀 `/api/p/<key>`
- `ui`：通用浏览器 UI 命名空间（所有挂载点都有，含管理页/会话页；后续 confirm 等通用组件也放这里）——`navigate(path)`（通过 `router-navigate.ts`，不暴露 router）、`sheet()`、`toast()`、`openSidebar(target, payload?)`（`target` 支持 surfaceId 字符串或 `{ key|pluginId, surfaceId }` 跨插件；仅会话页有效，返回 `Promise<OpenSidebarResult>`；失败平台自动 info 弱提示；payload 传给面板 `host.sidebar.payload`）
- `url(path?)`：所有挂载点提供（`plugins/spa-base.ts#withSpaBase`）——拼全站地址自动带 SPA base（生产 `/web/`、开发 `/`），保留 query/hash，已带 base 幂等，空/非法返回 base 根（`host.url('/agents')` → `/web/agents`；`host.url()` → `/web/`）
- `route`：页面挂载点提供（`plugins/route.ts` 的 `createPluginRouteController`）：`basePath` / `path` / `subpath` / `query` + `subscribe(fn)`（popstate / 平台路由变化 / `go()` 时通知，同页不 remount）+ `go(subpath,{replace?})`（拼 SPA base + basePath 后 pushState/replaceState 并通知）+ `href(subpath)`（含 `/web` base 的可分享地址）；非页面挂载点为 `undefined`
- `sidebar`：仅 `chat.sidebar.right` 面板挂载点提供 `{ surfaceId, payload?, activationKey }`（rail 点击打开时 payload 为 undefined；每次 `openSidebar` 递增 activationKey）
- `toolCard`：仅工具卡挂载点提供 `call` / `subscribe` / `shell`
- `messageRenderer`：仅 R12 消息渲染器提供 `{ target, snapshot }`（user-*：`{ id, content, text, images, fileAttachments, timestamp? }`；system-event：`{ id, raw, attrs, kind?, source?, name?, fired?, run?, instruction?, data?, timestamp? }`；custom-message：`{ id, customType, content, text, details?, images, timestamp? }`）
- `theme`：`get() / subscribe()`（基于 `html[data-theme]`）；CSS 变量清单由 `PLATFORM_THEME_VARS` 承诺
- `log(level, message)`：带 pluginId 前缀写 console

**加载与缓存**：

- 组件地址由服务端给：`/plugins/<key>/web/<component>.js?v=<rev>`；`revs` 随 `/api/extensions` 与 `/api/sessions/:id/extensions` 返回，`plugin reload` / 重装 / 改 web 文件后 URL 变化，绕过浏览器 ESM 模块缓存。
- 组件契约：原生 ESM，`panel/modal/page/slot/toolCard` 导出 `mount(el, host)`（可返回清理函数），`command` 动作入口导出 `run(host)`；平台保证卸载时调用清理函数、移除容器并做失败隔离（一个插件崩不白屏，区块内显示错误）。完全 DOM 逃逸允许，但插件负责清理自建节点/监听器/定时器与样式隔离（平台 DOM 不稳定）。
- **插件空间槽位**由宿主插件自行装载组件：用 `/api/extensions` 返回项里的 `url` 动态 `import()`，`mount(el, host)` 的 `host` 形状由宿主插件定义（例如 IM 网关的 `im.channel.create` 传 `{ done, cancel, fail }`），平台不渲染也不规定内部 host 形状。

## 配置与资源管理

- **Agent / Session / 模板资源区**：`builtinTools`（纯工具 + `codemode` / `tool_search`）、`mcp`（总开关 + 平台目录 server 勾选，`McpSelectionGroup.vue`；打开时自动补齐 `codemode` / `tool_search`，关闭不回滚）、`extensions`（pi 原生扩展白名单）、`plugins`（平台插件启用列表）、`skills`、`prompts`。三处共用 `constants/builtin-tools.ts` 与 `McpSelectionGroup.vue`。
- **Agent 模板**（`views/templates/TemplatesView.vue`）：卡片网格 + 页内编辑；agent / session 编辑页的「从模板填充 / 存为模板」共用 `composables/useTemplates.ts`；模板是七字段快照（`systemPrompt` 不入模板）。
- **平台插件页**（`views/config/PluginsView.vue`）：只读消费 `/api/plugins` 与 `/api/plugins/<key>/extensions`——facet 徽标与扩展点表只展示插件实际声明（磁盘有目录）的 facet，固定顺序 `web → server → worker → extension`；不展示 facet 开关列（旧 `switches` 仅为兼容空字段），也不提供整包启停 UI，不需要的插件直接移除；Server 运行期贡献（统一注册中心：页面/槽位/工具卡/global 顶栏动作/session 顶栏动作/路由/反向方法、`actions`、`interop` topics/services、`rejected`）、静态信息（skills / 动作工具描述符）、worker/extension 声明（`describe()` 可选）与运行期查看提示（worker 侧采集不到，需实际运行后看会话信息/会话资源）；贡献表展示每个会话级扩展点的生效时机徽标（「随会话启用」= `plugin` / 「全局生效」= `always`），并列出 R12 消息渲染器（target / title / entry）、工具卡 fold、R1 目录节点与插件页 `.plugin-page-*` 轻量基础样式；页面只读，安装/卸载走 CLI。
- **pi 扩展页**（`views/config/ExtensionsConfig.vue`）：管理 pi 原生扩展（URL / 单文件 / zip 上传与卸载）。
- **主题**：`useTheme` 维护 `light | dark`，同步 `html[data-theme]` 与 `meta theme-color`；插件暗色适配只认清单里的 CSS 变量。
- **响应式**：768px / 1024px 两个断点，`useMediaQuery` 条件渲染（非纯 CSS 隐藏）；抽屉在桌面为侧栏、紧凑为 overlay；紧凑端配置导航用分段 chip，表格/编辑器切换单栏或只读布局。

## 相关文档

- [`pi-agent-server_overview.md`](pi-agent-server_overview.md) —— server 端架构
- [`pi-agent-server_plugins-runtime.md`](pi-agent-server_plugins-runtime.md) —— 插件运行期扩展点（含 R1/R9/R10/R11 注册面）
- [`pi-agent-server_plugins-manual.md`](pi-agent-server_plugins-manual.md) —— 插件作者契约（`web/index.js` 与 `web-src/` 构建约定）
- [`pi-agent-server_http-api.md`](pi-agent-server_http-api.md) —— REST / SSE 端点
