# pi-agent-web overview

> pi-agent-web 子项目的架构入口。Vue 3 SPA，由 `pi-agent-server` 同源托管在 `/web/`。

## 系统全景图

```mermaid
flowchart TB
    subgraph SPA["Vue 3 SPA（/web/）"]
        Shell["AppShell<br/>顶栏（平台动作 + R11 插件动作）<br/>抽屉导航 + 面包屑"]
        Views["内置视图<br/>Agents / Sessions / Config / Templates / Chat"]
        PluginHost["前端插件宿主<br/>pages / rail surfaces / headerActions<br/>toolCards / eventBus / PluginWebHost"]
        PluginPages["PluginPageView<br/>+ 动态路由 syncPluginRoutes"]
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
- **导航数据驱动**：一级项来自路由 `meta.navLabel` / `navOrder` / `navIcon`（`components/layout/nav-tree.ts`）；二级项来自 `CONFIG_SECTIONS`（`/config`）与插件页面的 `parent` 路径（`ui.page({ parent: '/im' | 'config' })`）。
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
/                         → redirect /agents
/agents                   AgentsListView（新建/查看/编辑：/agents/new、/agents/:id、/agents/:id/edit）
/sessions                 SessionsListView（详情/编辑：/sessions/:id、/sessions/:id/edit）
/config                   ConfigView（嵌套路由壳）
  /config/models          ModelsConfig（ProviderEditor：/config/models/new、/config/models/:name/edit）
  /config/settings        DefaultSettings
  /config/mcp             McpServersView
  /config/skills/:name?   SkillsConfig（/config/skills/new → ResourceEditorView）
  /config/prompts/:name?  PromptsConfig（/config/prompts/new → ResourceEditorView）
  /config/plugins         PluginsView（平台插件只读目录 + facet 详情）
  /config/extensions      ExtensionsConfig（pi 原生扩展）
  /config/templates       TemplatesView（Agent 模板）
  /config/logs            SystemLogs
/plugin-page/:key/:pageId  PluginPageView（旧式插件页兜底路由）
/chat/:id                 ChatView（不套 AppShell，独立整页布局）
运行期 addRoute            插件页面（`ui.page({ path, ... })` 注册的真实路径）
```

`CONFIG_SECTIONS`（`views/config/sections.ts`）是配置模块二级菜单与紧凑端分段控件的单一事实来源；插件可以 `parent: 'config'` 挂到配置下。

## 对话页布局（`views/ChatView.vue`）

- **单会话单页**：顶栏整页宽（左侧标题双击改名 / agent 名；右侧内置 toolbar items：模型选择 → 思考等级 → 上下文占用卡片，随后主题切换 / 连接状态 / 会话菜单 `⋯`：fork、关闭）；紧凑端（`<= 768px`）模型/思考/上下文与菜单动作收进 `⋯`。主体 `chat-body` + 右侧停靠 sidebar；底部输入区（`InputBox`：左侧功能区附件 → 向右扩展，右侧功能区 → 向左扩展 + steer/发送）。
- **右侧 sidebar 布局**：桌面 `[chat-main][rail][chat-sidebar]`，右侧**停靠挤压**会话区（消息列与输入区在 `chat-main` 内保持居中并一起收窄）；sidebar 宽度可拖拽，最低 `280px`、默认 `380px`、无固定上限，最大受左侧 `chat-main` 最低 `420px` 限制（`max = viewport - 34 - 420`）。打开状态不持久化；宽度只在页面不刷新期间保留（不落 localStorage）。
- **rail**：悬浮样式（透明 34px gutter，无长条边框/背景栏），位于 `chat-main` 与 sidebar 之间，随 sidebar 边界左移；内置入口 = 运行态（状态 / 已用时 / 待处理 steer·follow-up / 最近用量）、上下文（用量条）、会话信息（`SessionInfoModal` 嵌入式）；**插件入口**来自 `chat.sidebar.right` 槽位（一个 surface = 一个 rail 入口 + 一块面板容器，按 `(pluginId, surfaceId)` 精确挂载，内部 tabs/多视图由插件自己处理）。rail 按钮优先用已知 `surface.icon`（AppIcon 名称），未知时回退 title 首字。
- **移动端 / 窄窗（`<= 768px`）**：`chat.sidebar.right` 展开为从右侧滑入的侧边栏，覆盖会话区（不是底部 sheet），**左侧保留 icon 列表**（rail），面板占剩余宽度；顶栏保留侧栏开合按钮，面板头部有关闭按钮。
- **事件与状态**：`useSSE` 维护历史分页（`HISTORY_PAGE_SIZE=50`，上滚加载更早）、`session_snapshot` / `agent_start` / `agent_settled` / `session_disposed` 与 `plugin` 事件帧；`useSessionRun` 合成运行态（`sending` 为乐观 UI）。
- **工具卡片**（`components/chat/tool-blocks/`）：按工具名分派专用卡片（read/edit/bash/shell/grep/find/ls/write/fetch 等），无专用卡回落 `DefaultCard`；**插件可通过 R10 `toolCard` 接管整卡或 header/body/footer 区域**。MCP 工具按前缀走通用卡，不拆命名空间展示。
- **Markdown / Mermaid**：代码高亮 token 走主题变量；Mermaid 图使用 `htmlLabels: false`、按真实包围盒扩 viewBox、无限画布缩放平移；流式未闭合 fence 先显示源码。

## 前端插件宿主（`src/plugins/` + `components/plugin/`）

前端插件 UI 完全由**服务端运行期注册表**驱动（见 [插件运行期 v2](pi-agent-server_plugins-runtime.md) / [插件作者契约](pi-agent-server_plugins-manual.md)）：

| 扩展点 | 注册（server / web register） | 前端消费位置 |
|---|---|---|
| **R1 页面 + 导航** | `host.ui.page({ path, label, icon, component, parent?, nav? })` | `plugins/pages.ts`：`refreshPluginPages()` 拉 `/api/extensions` 的 `pages`；`syncPluginRoutes()` 增量 `router.addRoute`；与内置路由冲突时退回 `/plugin-page/<key>/<pageId>`。`nav-tree.ts` 读同一份 `pages`（`parent` 只认路径字符串）。`PluginPageView.vue` 调 `mountPluginPage()` |
| **R9 槽位** | `host.ui.slot(...)` 或 `host.session.surfaces.register(...)`（平台空间 `chat.sidebar.right`：平台渲染左侧 icon 列表 + sidebar 容器外框；插件空间 `<key>.<name>` 进 `/api/extensions` 的 `surfaces`，带服务端生成的 `url`） | `components/plugin/SlotHost.vue` 调 `mountSlot()`（支持 `onlyPluginId` + `onlySurfaceId`）；`ChatView.vue` 用 `listSidebarSurfaces()` 渲染 rail 入口与 sidebar 内容 |
| **R10 工具卡** | `host.ui.toolCard({ tool, match?, mode, entry?/regions? })` | `components/chat/tool-blocks/pluginToolCards.ts`：`ruleFor()` 精确优先、其次最长前缀；`PluginToolCard.vue` / `PluginToolRegion.vue` 挂载组件 |
| **R11 顶栏动作** | `host.ui.headerAction({ id, icon, title, component, order?, badge? })` | `plugins/headerActions.ts` + `AppShell.vue`：桌面平铺；紧凑端只留 `INLINE_ON_COMPACT=1` 个，其余与平台「架构图」进「更多」；主题切换常驻；`badge.endpoint` 每 60s 拉 `/api/p/<key><endpoint>` 取 `{count}`；面板单实例（点空白 / Esc / 再点关闭） |
| **插件事件** | worker/extension facet `bridge.emit(name, data)` → SSE `event: plugin`（仅下行） | `plugins/eventBus.ts`：`forwardPluginFrame()` 按 `pluginId + name` 分发；组件用 `host.data.subscribe()` 订阅。`host.data.emit()` 与 `POST /api/sessions/:id/plugins/emit` 已删除；浏览器→worker 走插件 HTTP（`host.api.*` → `/api/p/<key>/*`）→ server facet `host.sessions.call(sessionId, '<key>.<method>')` |

**浏览器侧宿主对象（`PluginWebHost`，`plugins/host.ts#createPluginHost`）**：

- `pluginId`（完整包名）/ `key`（内部 key）/ `sessionId`（全局页面、顶栏面板为空串；会话槽位/工具卡为当前会话）
- `data`：仅 `subscribe(fn)` 收本插件下行事件 `{ name, data }`；没有 `emit` 上行（触发插件逻辑用 `api` 调插件 HTTP）
- `api`：`get / post / put / del / blob`，自动拼前缀 `/api/p/<key>`
- `ui`：`navigate(path)`（通过 `router-navigate.ts`，不暴露 router）、`sheet()`、`toast()`
- `toolCard`：仅工具卡挂载点提供 `call` / `subscribe` / `shell`
- `theme`：`get() / subscribe()`（基于 `html[data-theme]`）；CSS 变量清单由 `PLATFORM_THEME_VARS` 承诺
- `log(level, message)`：带 pluginId 前缀写 console

**加载与缓存**：

- 组件地址由服务端给：`/plugins/<key>/web/<component>.js?v=<rev>`；`revs` 随 `/api/extensions` 与 `/api/sessions/:id/extensions` 返回，`plugin reload` / 重装 / 改 web 文件后 URL 变化，绕过浏览器 ESM 模块缓存。
- 组件契约：原生 ESM，导出 `mount(el, host)`，可返回清理函数；平台保证卸载时调用清理函数、移除容器并做失败隔离（一个插件崩不白屏，区块内显示错误）。
- **插件空间槽位**由宿主插件自行装载组件：用 `/api/extensions` 返回项里的 `url` 动态 `import()`，`mount(el, host)` 的 `host` 形状由宿主插件定义（例如 IM 网关的 `im.channel.create` 传 `{ done, cancel, fail }`），平台不渲染也不规定内部 host 形状。

## 配置与资源管理

- **Agent / Session / 模板资源区**：`builtinTools`（纯工具 + `codemode` / `tool_search`）、`mcp`（总开关 + 平台目录 server 勾选，`McpSelectionGroup.vue`；打开时自动补齐 `codemode` / `tool_search`，关闭不回滚）、`extensions`（pi 原生扩展白名单）、`plugins`（平台插件启用列表）、`skills`、`prompts`。三处共用 `constants/builtin-tools.ts` 与 `McpSelectionGroup.vue`。
- **Agent 模板**（`views/templates/TemplatesView.vue`）：卡片网格 + 页内编辑；agent / session 编辑页的「从模板填充 / 存为模板」共用 `composables/useTemplates.ts`；模板是七字段快照（`systemPrompt` 不入模板）。
- **平台插件页**（`views/config/PluginsView.vue`）：只读消费 `/api/plugins` 与 `/api/plugins/<key>/extensions`——facet 徽标与扩展点表只展示插件实际声明（磁盘有目录）的 facet，固定顺序 `web → server → worker → extension`；不展示 facet 开关列（旧 `switches` 仅为兼容空字段），也不提供整包启停 UI，不需要的插件直接移除；Server 运行期贡献（统一注册中心：页面/槽位/工具卡/顶栏动作/路由/反向方法、`actions`、`interop` topics/services、`rejected`）、静态信息（skills / 动作工具描述符）、worker/extension 声明（`describe()` 可选）与运行期查看提示（worker 侧采集不到，需实际运行后看会话信息/会话资源）；页面只读，安装/卸载走 CLI。
- **pi 扩展页**（`views/config/ExtensionsConfig.vue`）：管理 pi 原生扩展（URL / 单文件 / zip 上传与卸载）。
- **主题**：`useTheme` 维护 `light | dark`，同步 `html[data-theme]` 与 `meta theme-color`；插件暗色适配只认清单里的 CSS 变量。
- **响应式**：768px / 1024px 两个断点，`useMediaQuery` 条件渲染（非纯 CSS 隐藏）；抽屉在桌面为侧栏、紧凑为 overlay；紧凑端配置导航用分段 chip，表格/编辑器切换单栏或只读布局。

## 相关文档

- [`pi-agent-server_overview.md`](pi-agent-server_overview.md) —— server 端架构
- [`pi-agent-server_plugins-runtime.md`](pi-agent-server_plugins-runtime.md) —— 插件运行期扩展点（含 R1/R9/R10/R11 注册面）
- [`pi-agent-server_plugins-manual.md`](pi-agent-server_plugins-manual.md) —— 插件作者契约（`web/index.js` 与 `web-src/` 构建约定）
- [`pi-agent-server_http-api.md`](pi-agent-server_http-api.md) —— REST / SSE 端点
