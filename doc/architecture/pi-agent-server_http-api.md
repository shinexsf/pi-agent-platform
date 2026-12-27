# pi-agent-server http-api

> HTTP API 路由。hono 框架。

## Health

| 路径 | 方法 | 用途 |
|---|---|---|
| `/api/health` | GET | 健康检查 |

## Agent CRUD

| 路径 | 方法 | 用途 |
|---|---|---|
| `/api/agents` | GET | 列出 agents |
| `/api/agents` | POST | 创建 agent |
| `/api/agents/:id` | GET | 详情 |
| `/api/agents/:id` | POST | 更新 |
| `/api/agents/:id/delete` | POST | 删除 |

## Session CRUD

| 路径 | 方法 | 用途 |
|---|---|---|
| `/api/sessions` | GET | 列出 sessions（agentId 可选过滤）|
| `/api/sessions/:id` | GET | 详情（**保留兼容**，web 端用；新客户端用 `/context`）|
| `/api/sessions/:id` | POST | 更新（title 走改名同步语义，见下）|
| `/api/sessions/:id/archive` | POST | 归档（软删除：DB status='archived'，sessions row 保留，可从历史重开）|
| `/api/sessions/:id/delete` | POST | **硬删除**：DB row + pi session 文件 + attachment 子目录全部级联清掉 |
| `/api/sessions/:id/messages` | GET | 历史消息列表（master 直接读 `pi_session_path` jsonl 文件，不走 IPC）；`?limit=&before=` 分页；pi JSONL `type:"compaction"` 会作为 `role:"custom", customType:"compaction"` 记录项返回（含真实 `tokensBefore` / `summary` / `usage?` / `details?`），见下 |
| **`/api/sessions/:id/context`** | **GET** | **★ 统一 context 端点**(commands + models + session metadata + systemPrompt + contextUsage)；`?usageOnly=1` 轻量刷新（仅 session/currentModel/currentThinkingLevel/contextUsage/run，不拉 commands/models/systemPrompt、不复活死 worker）|

## 会话交互（核心）

| 路径 | 方法 | 用途 | sessionId 来源 |
|---|---|---|---|
| **`/api/sessions/agents/:agentId`** | **POST** | **占位 + spawn worker + 返 4 类 commands + models** | **master 生成**（UUID）|
| `/api/sessions/:id/prompt` | POST | 发消息（URL 携带 sessionId）| URL |
| `/api/sessions/:id/abort` | POST | 中断 | URL |
| `/api/sessions/:id/steer/cancel` | POST | 取消未投递 steer：body `{ index?, text? }` 取消单条，`{ all: true }`（或空 body）清空全部；不触发 abort / 不中断当前 turn；返回 `{ ok, removed, removedText?, queue: { steering, followUp }, run }` 并广播最终 `queue_update`（空队列 / 已投递幂等）| URL |
| `/api/sessions/:id/close` | POST | 杀 worker（IDE 关 tab） | URL |
| `/api/sessions/:id/model` | POST | 切模型 | URL |
| `/api/sessions/:id/think` | POST | 切 thinking | URL |
| `/api/sessions/:id/command` | POST | dispatch slash command（builtin 经 `Session.executeCommand` 短路 → 未知 fallthrough worker 二级分发）；`/compact` 成功时 `result.data` 带真实 SDK 压缩结果 `{ kind:"compaction", summary?, tokensBefore?, tokensAfter?, usage?, details? }`（缺字段即省略）| URL |
| `/api/sessions/:id/rename` | POST | 重命名 session（title 1-200 字符，空/undefined → 清空）；**同步 pi 原生命名**，见下“改名端点语义” | URL |
| `/api/sessions/:id/attachments` | POST | 上传图片（base64，magic-byte sniff；上限 25 MB；PNG/JPEG/GIF/WebP） | URL |
| `/api/sessions/:id/attachments` | GET | 列出 session 附件元数据（不含文件路径，新→旧） | URL |
| **`/api/sessions/import-from-file`** | **POST** | **关联外部 pi session 文件入库**（读 .jsonl 头部拿 sessionId，snapshot agent 配置建 row；不 spawn worker）。body: `{ agentId, piSessionPath, title? }`。Idempotent（id 冲突返已存在 row） | master |
| **`/api/models`** | **GET** | **全局 model registry**（IDE Add-Agent 对话框下拉用） | master |
| **`/api/runtime/actions`** | **GET** | **动作目录**：每条一份 handler 的暴露面（`scope` / `reverse` / `service` / `hasTool` / `http` / `hasParams`）——见 [plugins-runtime](pi-agent-server_plugins-runtime.md) | master |
| **`/api/p/<key>/<path>`** | **POST** | **动作的 HTTP 面**：动作声明 `http` 时自动挂上（精确路径、body = params、200/400/404/500）。全局开关默认关（`PI_SERVER_ACTION_HTTP=1`），关闭时一律 404；`<key>` = 插件 `piServer.key` | 插件 |

**两阶段流程**（v2）：
1. 客户端打开新对话 → `POST /api/sessions/agents/:agentId` → **master 生成 sessionId + spawn placeholder worker + 调 listCommands/listAvailableModels** → 返回 `{ sessionId, agentId, commands[], models[] }`（**sessions 表未写**）
2. 客户端发 prompt → `POST /api/sessions/:sessionId/prompt` → master `sessionRegistry().getOrCreate`（INSERT sessions + `Session.hasRow = true`）+ 发消息

### 改名端点语义（title ↔ pi 原生命名同步）

三个改名入口（`POST /:id/command {name:'name'}`、`POST /:id/rename`、`PATCH /:id` title 分支）共用同一策略：

| 会话状态 | 行为 |
|---|---|
| worker 存活 | 调 `setSessionName` IPC（pi 落 jsonl `session_info` entry），**DB 由 `session_info_changed` 事件回流写入**——单写入路径，响应返回时 DB 已一致（IPC FIFO）；title 出现 ⟺ 事件桥通 |
| worker 已死（row 在）| fallback 直写 DB（与旧行为一致），下次加载时 heal 收敛 pi 侧（DB 优先）|
| placeholder（无 row）| 404 `session_not_found`（`/name`、`/rename` 均是，不缓冲）|

校验不变：title 1-200 字符（超长 400 `title_too_long`），空/undefined → 清空。pi 侧改名回流、加载 heal 细节见 [`pi-agent-server_session-lifecycle.md`](pi-agent-server_session-lifecycle.md) 的“Session title 双向同步”。

## 统一端点（v2 新增）

### `GET /api/sessions/:id/context`

合并 slash commands + 全局 models + session metadata + system prompt 为单次 fetch：

```typescript
interface SessionContextDTO {
  sessionId: string;
  hasRow: boolean;              // false = placeholder (no DB row yet)
  session: SessionDTO | null;   // null if placeholder
  commands: SlashCommandDTO[];  // 4 类：builtins + extensions + prompts + skills
  models: ModelInfo[];          // 全局可用 models（不依赖 worker）
  currentModel: { provider: string; modelId: string } | null;  // 当前 session 用的 model
  currentThinkingLevel: 'off' | 'low' | 'medium' | 'high' | null;  // 当前 thinking level
  contextUsage: { tokens: number | null; contextWindow: number; percent: number | null } | null;  // context window 使用情况
  systemPrompt: { text: string; length: number; source: 'override' | 'default' } | null;  // 完整 system prompt（2026-08-30+）
}
```

**Cases**：
| worker alive | session row | 返回 |
|---|---|---|
| ✅ | 有 / 无 | `{ ... commands, models, session, systemPrompt, ... }`（placeholder 时 session=null）|
| ❌ | 有 | 同步 respawn worker → 返回同 case 1 |
| ❌ | 无（placeholder 已被 scanner 杀）| `commands: []`、`models: [...全局]`、`session: null`（不主动重建，`systemPrompt: null`）|

**`systemPrompt` 字段说明**（2026-08-30+，机制 2026-10-09 起为 pi 1.1.0 `before_agent_start` 接管）：
- `source: "override"` — worker 接管拼接（agent 配置了 `config.systemPrompt`），拼接 user prompt + Available tools + tool promptGuidelines + `<project_context>` + `<available_skills>` + cwd
- `source: "default"` — pi SDK 默认 prompt 分支（agent.systemPrompt 为空），含 Role def / 硬编码 Guidelines / Pi documentation
- `text` — 完整 system prompt 字符串
- `length` — 字符数
- `null` — 缓存未命中（worker 还没走完 createSession）

接管拼接的完整机制见 [Session 生命周期 · systemPrompt 拼接职责](pi-agent-server_session-lifecycle.md)。

**已删除的端点**（合并到 context）：
- ❌ `GET /api/sessions/:id/commands`
- ⚠️ `GET /api/models`（**曾删除，2026-08-26 重新加入**——给 IDE Add-Agent 对话框下拉用；不再依赖 worker；webui 仍走 `/context`）

## 插件（plugin-mechanism + 运行期扩展点）

插件机制的完整语义见 [插件架构](pi-agent-server_plugins.md)、[运行期扩展点](pi-agent-server_plugins-runtime.md) 与 [使用手册](pi-agent-server_plugins-manual.md)。这里只列端点。

**两类信息别弄混**：`/api/plugins*` 是**静态安装/装载事实**（只读，不含运行期注册项）；页面/路由/槽位/工具卡/通知等运行期贡献全部从下面的 `extensions` / `p` 端点拿。

**身份约定**：插件 id 是完整 npm 包名（如 `@shinexsf/plugin-im`），`key` 是插件自声明的 `piServer.key`（如 `im`）。路由前缀、资源 URL、方法/服务/bus 前缀、默认工具名一律用 `<key>`；`/api/extensions` 与插件 DTO 同时带 `pluginId`（或 `id`）与 `key`。插件扩展项里的 `icon` 字段统一为 `PluginIconRef`（平台 `AppIcon` 名或 `asset:<web 相对 .svg>`，原样透传；服务端注册时校验 `asset:` 文件存在/不越界），前端按插件 `key` 拼 `/plugins/<key>/web/<file>` 渲染。所有插件只来自 registry（`source: npm | local`），平台包不携带随包插件。

| 端点 | 方法 | 说明 |
|---|---|---|
| `/api/plugins` | GET | 静态事实：`{ plugins: PluginEntryDTO[], disabledByFlag, pluginsDir, facetSupport }`；每条含 `id` / `key` / `version` / `apiVersion?` / `source` / `status` / `reason?` / `description?` / `author?` / `homepage?` / `facets` / `declaredFacets` / `loadedFacets` / `entries` / `dir`；`switches` 为历史兼容字段恒为 `{}`（facet 级开关已废弃，页面不展示）（`requires` 已删） |
| `/api/plugins/reload` | GET | 强制重读 registry 快照（registry 变更也会被 `fs.watch` 自动失效） |
| `/api/plugins/<key>` | GET | **单插件详情**：`{ detail: { plugin, entryPoints, manifestPath, registryEntry } }`（无 `dependencies`）；`<key>` = `piServer.key`，未知 → 404 |
| `/api/plugins/<key>/extensions` | GET | 统一运行期注册中心单插件完整贡献：`{ pluginId, key, loaded, extensions: { menus, pages, headerActions, sessionHeaderActions, routes, surfaces, toolCards, messageRenderers, rejected[], registerError? }, interop: { topics, services }, actions: PluginActionDTO[], reverseMethods: string[], static: { facets, declaredFacets, loadedFacets, skillPaths, entryPoints, workerPath?, extensionPath?, actionDescriptors[] } \| null, declared: { worker?, extension?, errors? }, rejected[], registerError? }`；未装载返回空集合（不 404）。worker/extension 真实运行期注册采集不到（详情页提示运行后看会话资源），`declared` 只是可选 `describe()` 静态声明 |
| `/api/extensions` | GET | **全局**注册项聚合（**只 global scope**）：`{ pages[], headerActions[], surfaces[], menus[], disabledByFlag, revs }`。`pages` 已摊平导航字段（`pluginId` / `key` 与页面字段同级；含服务端解析后的 `chrome: 'host' \| 'none'`——子页按 `parent`/路径继承无壳；纯目录节点 `directory: true`、`entry: ""`）；`headerActions` = `{ pluginId, key, ...def }`（统一 `ToolbarActionDefinition`：`kind` / `path?` / `component?` / `items?` / `order?` / `compact?` / `badge?`）；`surfaces` 只含**插件空间**槽位（`scope: global`），每项带服务端生成的 `url`；`menus` 为兼容旧客户端保留；`revs` 是插件 id → `web/` 内容版本串 |
| `/api/extensions/reload` | GET / POST | 重装插件运行期（`pi-server plugin reload`）；不重启 server |
| `/api/sessions/:id/plugins` | GET | 会话级解析结果：`{ disabledByFlag, placeholder?, plugins: PluginEntryDTO[] }`（仅 `enabled` 插件）；占位会话（无行）返回全部 active 插件 |
| `/api/sessions/:id/extensions` | GET | 会话级注册项（**只 session scope**）：`{ surfaces[], toolCards[], headerActions[], messageRenderers[], disabled, disabledByFlag, placeholder?, revs }`；`surfaces` 仅平台空间 `chat.sidebar.right`（不泄漏 global 插件空间），`headerActions` 为 session 顶栏动作（含 `kind:'custom'`），`messageRenderers` 为 R12 消息渲染器（target `user-bubble` / `user-images` / `user-files` / `system-event` / `custom-message`），每项为摊平形状 `{ pluginId, key, ...def }`（含 `activation`）；按该会话 enabled 插件 + `activation:"always"` 过滤（`disabled` 不含因 always 可见的插件）；占位会话返回全部 active 插件的会话级注册项 |
| ~~`/api/sessions/:id/plugins/emit`~~ | ~~POST~~ | **已删除**：浏览器 `host.data.emit` 上行链路移除；浏览器→worker 改用插件 HTTP `/api/p/<key>/*` → server facet `host.sessions.call(sessionId, '<key>.<method>')`，worker→浏览器只保留 SSE 下行 |
| `/api/runtime/methods` | GET | IPC 方法总览：worker forward 表（核心 `__core__.*` + 插件 `<key>.*`）与 master reverse 表（含动作方法的 `reach`） |
| `/api/runtime/actions` | GET | 动作目录：`{ actions: [{ name, owner, scope, reverse, service, hasTool, toolName, http, hasParams }] }`；`name` 为 `<key>.<action>` |
| `/api/runtime/interop` | GET | 插件互操作全表：`{ topics[], services[] }`（topic / owner / `declaredBy` / 订阅数 / pending / 末次发布；service 的 name / owner / namespace?）。与 `/api/runtime/methods` 不是一张表 |
| `/api/p/<key>/*` | ANY | 插件 HTTP 端点唯一分发器：承载 `host.http.route`（段级模式）与开启时的动作 HTTP 面；未启用或未匹配 → 404（响应体带 `hasRoutes` 等诊断） |
| `/api/p/<key>/<path>` | POST | 动作 `http` 投影（精确路径、body = params、400 参数错、500 handler 错、404 开关关闭）；全局开关 `PI_SERVER_ACTION_HTTP=1` 默认关 |
| `/plugins/<key>/web/<file>` | GET | 插件 web facet 静态资产（同源托管；按 key 快照反查目录，带路径穿越与扩展名白名单校验；`cache-control: no-cache`） |
| `/plugin-page/<key>/<page-id>` | GET | 旧式插件页的前端兜底路由（SPA 内部路由；url 中 `<page-id>` 形如 `<key>/<id>` 由客户端处理，服务端不校验 pageId） |

> **同源 iframe 策略**：`/web/*`（含 SPA fallback 的 HTML 与静态资源）与 `/plugins/*` 的响应统一带 `Content-Security-Policy: frame-ancestors 'self'`（只允许同源页面 iframe 嵌入；不设 `X-Frame-Options`；若响应已有 CSP 则保留原指令、缺少 `frame-ancestors` 时追加）。`/api/*` 不受该策略头影响。前端系统页路由加 `?embed=1` 即不套 AppShell（见 [pi-agent-web_overview](pi-agent-web_overview.md)）。

```jsonc
// GET /api/plugins（列表，顶层带 facetSupport 与 pluginsDir）
{ "plugins": [{ "id": "@shinexsf/plugin-preview", "key": "preview", "version": "0.1.0",
                "source": "npm", "status": "active",
                "declaredFacets": ["server","web"], "switches": {},
                "loadedFacets": ["server","web"],
                "entries": { "server": { "path": "…/server/index.js", "exists": true, "candidates": ["…"] },
                             "web": { "path": "…/web/<mountKey>.js", "exists": true, "candidates": ["…"] } },
                "dir": "…" }],
  "disabledByFlag": false, "pluginsDir": "/home/…/.pi/server/plugins",
  "facetSupport": { "server": "loaded", "worker": "loaded", "extension": "loaded", "web": "loaded" } }

// GET /api/extensions（全局注册项）
{ "pages": [{ "pluginId": "@shinexsf/plugin-notifications", "key": "notifications",
              "id": "notifications/notifications", "entry": "page", "path": "/notifications",
              "label": "通知", "icon": "bell", "order": 10 }],
  "headerActions": [{ "pluginId": "@shinexsf/plugin-notifications", "key": "notifications",
                      "id": "inbox", "kind": "panel", "icon": "bell", "title": "通知",
                      "component": "panel", "order": 10,
                      "badge": { "endpoint": "/unread-count" } }],
  "surfaces": [{ "pluginId": "@shinexsf/plugin-channel-mock", "key": "channel-mock",
                 "slot": "im.channel.create", "id": "mock-create", "title": "Mock",
                 "component": "create", "url": "/plugins/channel-mock/web/create.js?v=…" }],
  "menus": [], "disabledByFlag": false,
  "revs": { "@shinexsf/plugin-preview": "…" } }

// GET /api/sessions/:id/extensions（会话级，已按插件集过滤；每项为摊平形状）
{ "surfaces": [{ "pluginId": "@shinexsf/plugin-preview", "key": "preview",
                 "slot": "chat.sidebar.right", "id": "preview.rail", "title": "预览",
                 "entry": "panel", "order": 30, "scope": "session", "activation": "plugin" }],
  "toolCards": [],
  "headerActions": [{ "pluginId": "@local/plugin-x", "key": "x", "id": "always-cmd",
                      "kind": "command", "title": "全局生效", "component": "cmd",
                      "activation": "always" }],
  "messageRenderers": [{ "pluginId": "@local/plugin-user-bubble-probe", "key": "user-bubble-probe",
                         "id": "user-bubble-probe", "target": "user-bubble", "entry": "bubble",
                         "title": "自定义用户气泡", "order": 10, "activation": "plugin" }],
  "disabled": { "@shinexsf/plugin-admin": "该 agent 未启用此插件" },
  "disabledByFlag": false, "placeholder": false,
  "revs": { "@shinexsf/plugin-preview": "…" } }

// GET /api/sessions/:id/plugins（会话级解析结果）
{ "disabledByFlag": false, "placeholder": false,
  "plugins": [{ "id": "@shinexsf/plugin-preview", "key": "preview", "version": "0.1.0",
                "source": "npm", "status": "active", "declaredFacets": ["server","web"],
                "loadedFacets": ["server","web"], "dir": "…" }] }
```

## 流式响应

| 路径 | 方法 | 用途 |
|---|---|---|
| `/api/sessions/:id/events` | GET | **SSE 事件流** |


## 配置管理（2026-09-09 新增）

| 路径 | 方法 | 用途 |
|---|---|---|
| `/api/config/builtin-providers` | GET | 获取内置 provider 列表（**动态**：从 pi runtime `getProviders()` 取、按 apiKey 可配能力过滤、显示名 override；失败降级静态清单）|
| `/api/config/models` | GET | 获取模型配置（providers + auth）|
| `/api/config/models` | PUT | 更新模型配置 |
| `/api/config/models/test` | POST | 测试模型连接 |
| `/api/config/settings` | GET | 获取全局设置 |
| `/api/config/settings` | PUT | 更新全局设置 |
| `/api/config/server` | GET | 获取服务器默认配置（`~/.pi/server/config.json`；额外带运行时派生的 `workspaceRoot`，不落盘）；常见字段 `defaultRoute`（`/` 默认入口，未设置回退 `/agents`）|
| `/api/config/server` | PUT | 浅合并更新服务器默认配置（剔除 `workspaceRoot`；与插件 `host.serverConfig.patch()` 共用同一实现） |
| `/api/config/skills` | GET | 列出 skills（**用户目录** `~/.pi/agent/skills`；不含平台随包 skill） |
| `/api/config/skills/:name` | GET/PUT/DELETE | 读取/更新/删除 skill |
| `/api/config/prompts` | GET | 列出 prompts |
| `/api/config/prompts/:name` | GET/PUT/DELETE | 读取/更新/删除 prompt |
| `/api/config/extensions` | GET | pi 原生扩展名 + **平台插件候选**：`{ names, count, plugins: [{ id, dir, piExtension, workerFacet, skills }] }`（后者是 `agent.config.plugins` 的候选集，只含有会话内能力的插件） |
| `/api/config/extensions/install-by-url` | POST | 通过 URL 安装 |
| `/api/config/extensions/upload-single` | POST | 上传单文件 |
| `/api/config/extensions/upload-zip` | POST | 上传 zip 包 |
| `/api/config/extensions/:name` | DELETE | 卸载插件 |
| `/api/config/mcp-servers` | GET | 平台 MCP 目录（`~/.pi/server/mcp.json`）：`{ path, servers[{name,config,exposure}], errors[], conflicts[] }`。`errors` 是逐条解析失败，`conflicts` 是同时被 pi 自己的 `mcp.json` 定义的名字（pi 优先）|
| `/api/config/mcp-servers` | POST | 新增 server：`{ name, config }`。名字重复 409；`config` 缺 `command`/`url`、exposure 非法、名字含非法字符 → 400（复用读路径同一个 parser）|
| `/api/config/mcp-servers/:name` | POST | 覆盖某个 server（body 带 `name` 时改名，撞名 409，原 server 不存在 404）|
| `/api/config/mcp-servers/:name` | DELETE | 删除 server（不存在 404）|
| `/api/templates` | GET | 列出配置模板（七字段快照，全局）|
| `/api/templates` | POST | 新建模板（`name` 必填，重复名 409；`config` 归一后落库）|
| `/api/templates/:id` | GET/PATCH/DELETE | 读取 / 改名·改描述 / 删除 |

## 触发器 / 通知（2026-11-06）

管理面（web console 驱动，扁平不按 agent 分组）：

| 路径 | 方法 | 用途 |
|---|---|---|

外部入口（哑端点，唯一入口，**不是** `/api/*` 本地信任模型）：

| 路径 | 方法 | 用途 |
|---|---|---|

通知与渠道配置：

| 路径 | 方法 | 用途 |
|---|---|---|
| `/api/p/notifications/` | GET | `?unread&severity&limit` → `{ items, unreadCount }`（通知插件端点，原 `/api/notifications` 已删） |
| `/api/p/notifications/:id/read` · `/read-all` · `/unread-count` | POST/GET | 标已读 / 未读数（顶栏角标）。**没有创建端点**，也没有 `since` 游标 |
| `/api/p/webhook/hooks/:id` | POST | **外部入口**（Bearer secret + 可选 `Idempotency-Key`）。202 delivered / 200 duplicate / 409 skipped\|failed / 401 / 404。见 [webhooks]() |
| `/api/p/webhook/hooks` · `/hooks/:id` · `/hooks/:id/deliveries` · `/hooks/:id/run` · `/hooks/:id/rotate-secret` · `/meta` · `/sessions` | GET/POST/PUT/PATCH/DELETE | webhook 管理端点（`PUT` 与 `PATCH` 同处理器，原因同 scheduler） |
| `/api/p/scheduler/tasks` · `/tasks/:id` · `/tasks/:id/run` · `/tasks/:id/runs` · `/preview` · `/meta` · `/sessions` | GET/POST/PUT/PATCH/DELETE | 定时任务插件端点（见 [scheduled-tasks]()）。`PUT` 与 `PATCH` 同处理器：插件 web 面的 `api` 只有 get/post/put/del |

## Worker（调试）

| 路径 | 方法 | 用途 |
|---|---|---|
| `/api/workers` | GET | 列出活跃 workers |
| `/api/workers/:id` | GET | worker 详情 |

## 错误约定

| 类型 | 处理 |
|---|---|
| 业务错误（model 不可用等）| **走 SSE 流**（chat 内显示），API 返回 200 |
| API 参数错误 | API 返回 400 + JSON |
| Worker pool 容量满 | API 返回 503 + `{ error, code: 'capacity_exceeded' }` |
| 系统错误 | API 返回 500 + JSON |

## 历史消息分页（`GET /api/sessions/:id/messages`）

| 参数 | 说明 |
|---|---|
| （无） | **全量**（向后兼容：IDE / IM 等旧客户端语义不变） |
| `limit` | 尾部窗口大小，默认 50，可选 1–200 |
| `before` | 游标：返回**结束于**该行号的上一窗（上一页的 `nextBefore`） |

响应新增（仅分页请求携带）：`hasMore: boolean`、`nextBefore: number`（下一页游标）。

窗口选取：从文件尾**按行回溯**计数（用 `"type":"message"` 子串筛行，不 JSON.parse），只对窗口内的行完整解析；`messageCount` = 窗口内 message 行数。
**页首对齐**：窗口起点向前回退到最近的 `user` 消息，保证一次工具调用的 call/result 不被切到两页；窗口内没有 user 消息时以窗口起点为页首（一串工具链是一整块不可分页单位）。

## SSE 协议

事件分为三类：**连接/快照**、**消息增量**、**运行态**。

```
event: connected
data: {"sessionId":"..."}

event: session_snapshot                      ← 新连接首帧：权威运行态（刷新/重连后立刻知道是否在跑）
data: {"run":{"status":"idle|running","startedAt":1234,"pendingSteer":0,"pendingFollowUp":0}}

event: message_update                        ← 节流后的消息增量（worker 侧 60ms 合并）
data: {"messageId":"...","role":"assistant","content":"...","blocks":[...],"usage":{...}}

event: message_end
data: {"messageId":"...","role":"assistant","content":"...","usage":{...},"durationMs":1234}

event: tool_call
data: {"messageId":"...","toolCalls":[{"id":"call_x","name":"read","args":{...}}]}

event: tool_result
data: {"toolCallId":"call_x","content":"...","isError":false,"durationMs":42}

event: agent_start / agent_end / agent_settled   ← 运行态三段：开始 / 本轮结束 / 完全静默
data: {}

event: session_disposed
reason: worker-death                       ← session 对象终态（close/崩溃/超时/LRU/delete），随后**服务端关流**
```

> **流式渲染契约**：`message_update` 是**累积式**的（worker 维护 running total，客户端直接覆盖而非追加）；`blocks` 可选，携带未闭合块的 `open` 标记，供客户端只重渲染未闭合块、其余命中缓存。
> **墙钟计时字段**：assistant / toolResult 消息可带 `startedAt`（当前消息开始时刻）与 `durationMs`（JSONL / 实时投影都提供）；`toolCalls[]` 可带 `startedAt` / `endedAt`（实时 `tool_call` / `tool_result` 与历史合并时补齐），供工作过程摘要头按区间计时。
>
> **`run` 字段三处一致**：`session_snapshot` 帧、`GET /api/sessions/:id`、`GET /api/sessions/:id/context` 都带同一份 `run`；客户端以 SSE 帧为准、HTTP 为初值。
>
> `session_info_changed` 会出现在此流（最小载荷 `data: {"name":"..."}` 或 `{"name":null}`）——master 仍用它同步 `sessions.title`；客户端据此实时更新会话页标题、浏览器 `document.title` 与列表标题（SharedWorker 白名单 `SESSION_EVENTS` 已包含它）。
>
> `compaction_start` `{ reason?, tokensBefore? }` / `compaction_end` `{ reason?, aborted?, errorMessage?, tokensBefore?, tokensAfter?, summary?, usage?, details? }` 来自 pi 原生事件（只转发真实存在的字段）；`compaction_end` 详情来自 pi `result`（`tokensAfter` 为 SDK `estimatedTokensAfter`）。
>
> **订阅与终态**（core-session-refactor）：订阅经 `Session.subscribe`（`track()` 锚定无 worker 对象，绝不因开流而 spawn）。worker 死 → registry dispose → 下发 `session_disposed` 后关流；客户端（原生 EventSource）**自动重连**并经 `track()` 挂到下一个 Session 对象，消息流恢复。
>
> **客户端连接数**：web / IDE 的传输层是 SharedWorker 单流扇出（同 origin 只持 1 条 `/events`，标签页经 `MessagePort` 订阅），不再每标签页一条连接 —— 否则会被 Chromium 的每 origin 6 条 HTTP/1.1 上限拖死（详见 changelog 040）。服务端契约不变。

```mermaid
sequenceDiagram
    participant C as Client EventSource
    participant R as routes events.ts
    participant S as Session
    participant P as WorkerPool
    C->>R: GET /api/sessions/:id/events
    R->>S: track(id) 锚定无 worker 对象 + subscribe(listener, onDispose)
    R-->>C: event connected
    P-->>S: session_event（转发）
    S-->>C: event message_update / message_end / agent_end ...
    Note over P,S: worker 死（close / 崩溃 / 超时 / LRU）→ emit crash → registry.dispose
    S-->>C: event session_disposed
    R->>R: 关流
    C->>R: EventSource 自动重连
    R->>S: track（可能新对象）+ subscribe → 消息流恢复
```

## Request / Response 示例

```typescript
// POST /api/sessions/agents/:agentId    // 阶段 1：占位 + spawn worker
// Request: (空)
// Response 200: {
//   sessionId: "uuid",
//   agentId: "uuid",
//   commands: [ {name: "session", ...}, {name: "test-prompt", ...}, {name: "skill:test-skill", ...}, ... ],
//   models: [ {provider: "deepseek", modelId: "deepseek-v4-flash", ...}, ... ]
// }

// GET /api/sessions/:id/context
// Response 200: {
//   sessionId, hasRow, session, commands, models
// }

// POST /api/sessions/:id/prompt    // 阶段 2：发消息
// Request: { "message": "...", "agentId": "uuid", "streamingBehavior": "steer" }
// Response 200: { sessionId, workerPid }

// POST /api/sessions/:id/close    // IDE 关 tab
// Request: (空)
// Response 200: { ok: true }

// POST /api/sessions/:id/model
// Request: { provider: "deepseek", modelId: "deepseek-v4-flash" }
// Response 200: { ok: true, provider, modelId }

// POST /api/sessions/:id/command
// Request: { name: "session", args: "" }
// Response 200: { ok: true, result: { kind: "text", content: "**Session** `xxx`\n- Status: ...\n..." } }
```

## 配置环境变量

| 变量 | 默认 | 作用 |
|---|---|---|
| `PORT` | 3000 | HTTP 端口 |
| `DATABASE_PATH` | `./data.db` | SQLite 文件 |
| `WORKSPACE_ROOT` | `process.cwd()` | 客户端未传 workspacePath 时的默认 |
| `PI_AGENT_DIR` | `~/.pi/agent/` | pi SDK agent dir |
| `WORKER_STARTUP_TIMEOUT_MS` | 5000 | worker 启动 ready 超时 |
| **`PLACEHOLDER_TIMEOUT_MINUTES`** | **5** | placeholder worker 超时（v2 新增）|
| **`MAX_WORKERS`** | **20** | worker pool 上限（v2 新增）|
| ~~`SESSION_TIMEOUT_MINUTES`~~ | ~~30~~ | ~~**已删除**（v2 移除 active session 自动超时）~~|

## 待决

- WebSocket 协议（IM 渠道，飞书 SDK 等）
- 认证授权（v1 无）
- 分页（v1 不分页）
- 限流（v1 不做）

## 相关文档

- [`pi-agent-server_session-lifecycle.md`](pi-agent-server_session-lifecycle.md) —— session 两阶段创建 + 占位 spawn worker
- [`pi-agent-server_worker-pool.md`](pi-agent-server_worker-pool.md) —— 进程域边界 + LRU + hasRowQuery 注入
- [`pi-agent-server_ipc.md`](pi-agent-server_ipc.md) —— SSE event 来源

## 会话树与 fork（2026-11-25，2026-11-27 收窄）

> 读树的端点（`GET /api/sessions/:id/tree`）**已移除**：树的可视化搬进本机插件 `session-tree`，
> 平台只保留下面两个页面级动作（回退一句 / 分叉一次）。内核与插件面（`host.sessions.tree`）不变。

| 端点 | 语义 |
|---|---|
| `POST /api/sessions/:id/tree/navigate` | 在同一会话文件内移动 leaf（pi 的 `/tree`）。body `{ entryId, expectedLeafId? }`；流式中 → 409 `session_busy`；`expectedLeafId` 不匹配 → 409 `leaf_mismatch`（带当前 leaf） |
| `POST /api/sessions/:id/fork` | 抽出一条路径成新会话。body `{ entryId?, position?, model?, thinkingLevel?, title? }`；错误码 400 `invalid_entry_for_position` / 409 `fork_has_no_conversation` / 409 `source_not_persisted` / 404 `entry_not_found` |

SSE 新增具名事件 **`session_branch`**：`{ leafId, oldLeafId, reason: 'navigate' | 'worker-gone' }`。
宿主合成（pi 的 `session_tree` 只发给扩展）；客户端收到就重拉 `/messages`。

> web 的 SSE 走 SharedWorker，`workers/sseShared.worker.ts` 的 `SESSION_EVENTS` 是白名单 ——
> 新增具名事件必须同步加进去，否则共享连接模式下会被静默丢弃。
