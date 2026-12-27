# 插件运行期（v2：代码即行为契约 + 统一运行期注册中心）

> change: `plugin-mechanism-v2` 及后续统一注册中心改造。本文描述**当前**实现；v1 的声明式清单、facet 级开关、精确匹配路由、`requires.plugins`、`registrationCount` 断言与浏览器 `data.emit` 上行均已删除。

## 一句话

插件是**带 `package.json` 的目录**：目录里的子目录决定"在哪装载"，文件里的 `export default { init }` 决定"装载时做什么"，内核给的 `host` 决定"能做什么"。

三条正交的线：

| 线 | 由什么表达 | 谁读它 |
|---|---|---|
| **装载点**（在哪跑） | 目录存在性：`server/` `worker/` `extension/` `web/` | 装载器 |
| **扩展点**（做什么） | 代码默认导出里调的注册函数 | 内核注册表 |
| **能力面**（能做什么） | 内核注入的 `host` 对象（八个能力面 + 一个事件出口） | 插件 |

facet 级开关（`piServer.facets`）与声明式菜单已删除 —— 它们是"第二套真相"，会与代码漂移。

## 全景图

```mermaid
flowchart LR
  subgraph L1["① 装载一次（server 进程）"]
    A1["发现<br/>注册表台账（npm/local）"]
    A2{"闸门<br/>apiVersion · PI_PLUGINS<br/>active · key 冲突"}
    A3["import server/index.js + ?v=mtime<br/>可选：collectFacetDescribe()"]
    A4["init(host) / web register(host)"]
    A5["PluginRuntimeRegistry<br/>统一运行期注册中心"]
    A6[("记录 / disposer 账本")]
    A7["degraded / disabled<br/>整包跳过"]
    A1 --> A2
    A2 -->|"放行"| A3 --> A4 --> A5 --> A6
    A2 -->|"不放行"| A7
  end

  B0["② 四个装载点（各在自己的进程）<br/>server 立即 · worker 下次 spawn<br/>pi 扩展 下次建会话 · web 刷新页面"]

  subgraph L3["③ 运行期说话：八个能力面 + 一个事件出口（仅 server facet）"]
    C0["Server host<br/>db · sessions · agents · lifecycle<br/>bus · services · actions · attachments<br/>+ events 出口 + dataDir"]
    C1[("topics<br/>declare / subscribe")]
    C2[("providers<br/>provide / call")]
    C3[("反向方法表<br/>methods.handle / actions.reverse")]
    C4["其他插件的<br/>server facet"]
    C5["面 worker 进程<br/>仅 bridge（registerMethod / call / emit）"]
    C6["浏览器<br/>host.data.subscribe（仅下行）"]
    C7["模型（pi 工具）"]
    C8["外部客户端"]
    C0 --> C1 --> C4
    C0 --> C2 --> C4
    C0 -->|"actions.reverse"| C3 -->|"reverse IPC / bridge.call"| C5
    C0 -->|"actions.tool<br/>描述符随 spawn"| C7
    C0 -->|"actions.http<br/>（开关默认关）"| C8
    C5 -->|"bridge.emit / SSE"| C6
  end

  subgraph L4["④ 观察与撤销（只读 / 归零）"]
    D1["GET /api/runtime/interop<br/>topics + services"]
    D2["GET /api/extensions + revs<br/>GET /api/plugins/:key/extensions"]
    D3["停用 / reload<br/>退订 · 撤提供者 · 撤路由"]
  end

  A4 -->|"插件拿到的 host"| C0
  A4 --> B0
  A6 -.->|"disposePlugin 统一清（含反向方法）"| D3
  C0 -.-> D1
  A5 -.-> D2
```

读法：**① 是"装载一次"**（发现 → 闸门 → import → `init(host)`/`register(host)` → 写入统一注册中心 → 记账；可选 `describe()` 纯声明也在此收集），**② 是"同一个插件落在几个进程"**（四个装载点各有自己的生效时机），**③ 是"运行期怎么说话"**（八个能力面 → 三张互操作表 → 其它 facet / 模型 / 外部 / 浏览器），**④ 是"怎么观察、怎么收回来"**（三个只读端点 + 按插件归零的撤销）。

虚线表示查询/事件/撤销边界：撤销由 `disposePlugin` 统一清（UI/routes/actions/services/bus/反向方法一次清完）、查询面只读。**注册只发生在 `init()`/`register()`、模块顶层零副作用** 现在是作者约定（不再有 `registrationCount()` 机械断言）。

## 四个装载点

| 装载点 | 位置 | 生效时机 | 装载者 |
|---|---|---|---|
| ① server | 运行插件的**那个进程**（当前是 server），`server/index.js` | 启用 / reload 后**立即** | `packages/core/src/services/plugin-extensions.ts` |
| ② worker | 会话 worker 进程，`worker/index.js` | 下次 spawn 该会话 | `workers/session-worker/src/session.ts` |
| ③ pi 原生扩展 | 会话 worker 内的 pi 扩展系统，`extension/index.js` | 下次创建会话 | 同上 |
| ④ 浏览器 | SPA，`web/<component>.js`（`mount(el, host)`） | 浏览器下次加载 / 刷新 | `apps/pi-agent-web/src/plugins/host.ts` |

> `web` facet 实际分成两段执行：`web/index.js` 的 `register(host)` 由 **server 进程**在装载期执行（与 server facet 共用同一装载器和 disposer 账本），注册的是「浏览器要装什么」的 UI 元数据（页面 / 槽位 / 工具卡等）；它没有 window / document，`http.route` 在这个阶段会被拒。真正的组件渲染发生在浏览器，即表中 ④ 的 `web/<component>.js` 的 `mount(el, host)`。

**平台自身能力走同一条路**：worker 侧有 **inline 插件**通道（`workers/session-worker/src/inline-plugins.ts`）—— 编译进平台、不经目录发现、不可卸载，但注册动作与目录插件完全一致。判定分界 = **实现方在不在平台代码里**。当前清单为空：最后一项 `sendFileToUser` 已随 `im` 插件迁到 `im.sendFile` 动作（工具名不变）。

原 `callServer`（8 个管理能力）已改为官方插件 `@shinexsf/plugin-admin` 的**动作**：它的实现方是平台代码，但"平台管理"本身是可停用的能力，所以走插件形态 —— `enabled:false` 之后平台照样能建 agent、开会话、聊完一轮。

## 十二个注册扩展点

| # | 装载点 | 扩展点 | 注册调用 |
|---|---|---|---|
| R1 | server | 页面（**菜单 + 路由一次注册**） | `host.ui.page({ path, label, icon, component, chrome? })`（`icon?: PluginIconRef`；`chrome?: 'host' | 'none'`，默认 `host`） |
| R2 | server | HTTP 路由（段级模式） | `host.http.route({ method, path, handler })` |
| R3 | server | 反向方法（worker → master） | `host.methods.handle(name, fn)` |
| R4 | server | 表迁移（**特殊需求才用**；默认用 `host.dataDir` 自管数据） | `host.db.migrate(name, ddl)` |
| R5 | worker | 正向方法（master/浏览器 → 本插件） | `bridge.registerMethod(name, fn)`（worker facet 入参**只有** `{ bridge, log }`；`host.methods.handle` 是 server facet 的写法） |
| R6 | pi 扩展 | 工具 | `pi.registerTool(def)`（extension facet 入参**只有** `(pi, { bridge })`） |
| R7 | pi 扩展 | 命令 | `pi.registerCommand(...)` |
| R8 | pi 扩展 | 钩子 / 资源注入 | `pi.on(...)` 等 pi 原生面 |
| R9 | 浏览器 | 平台槽位 + 组件 | `host.ui.slot({ slot, id, component })`（平台空间：`chat.sidebar.right` / `chat.composer.left` / `chat.composer.right`） |
| R10 | 浏览器 | 工具卡接管（可声明 `fold: 'never'`） | `host.ui.toolCard({ tool, mode, entry, fold? })` |
| R11 | 浏览器 | 顶栏动作（管理页 global / 会话页 session） | `host.ui.headerAction(def)`（global）· `host.session.headerActions.register(def)`（session；不允许 navigate） |
| R12 | 浏览器 | 消息渲染器替换（会话级，当前 `user-bubble`） | `host.session.messageRenderers.register(def)`（或 `host.ui.messageRenderer(def)`） |

定时器**不在清单里**：它没有注册动作，是 `init()` 里自起的资源（平台不管调度、不补跑）。

### 可选 `describe()` 静态声明（worker / extension）

worker / extension facet 的默认导出可提供无参、无副作用的 `describe()`（支持 sync / Promise）：

- `worker`: `{ methods: [{ name, description? }] }`
- `extension`: `{ tools: [{ name, description?, exposure? }], commands: [{ name, description? }], hooks?: string[] }`

平台在装载 / 详情查询时由 **server 进程** import facet 模块只调用 `describe()`（cache bust、3s 超时、失败只 warn 并记 `declared.errors`，不阻断加载、不改变插件状态），结果存入统一注册中心的 `declared.worker` / `declared.extension`。建议 `describe()` 与 `init()` 共用同一份声明常量，避免声明与真实注册漂移。它只是**目录/展示元数据**，不参与装载决策、不替代真实注册；真实 worker/extension 注册仍以运行期为准（平台不收集每 worker 上报，需启动会话后在会话信息/会话资源面板查看）。

### 顶栏动作区（R11，统一 action 模型）

管理页 global 与会话页 session 共用同一个 **`ToolbarActionDefinition`**（旧 `HeaderActionDefinition` 形状已移除，不做兼容）：

```ts
type ToolbarActionKind = 'navigate' | 'panel' | 'modal' | 'command' | 'menu' | 'custom'
interface ToolbarActionDefinition {
  id: string; title: string; icon?: PluginIconRef
  kind: ToolbarActionKind
  path?: string                 // navigate 必填，以 / 开头（仅 global）
  component?: string           // panel / modal / command 必填 → web/<component>.js
  items?: ToolbarActionItem[]   // menu 必填：一层，子项 navigate/panel/modal/command（不允许嵌套 menu）
  order?: number
  compact?: 'inline' | 'menu' | 'hide'  // 缺省 menu；inline 紧凑端最多 1 个，hide 紧凑端不渲染
  badge?: { endpoint: string }  // 宿主定期 GET /api/p/<key><endpoint> 取 { count }
  activation?: 'plugin' | 'always'       // 仅 session 注册有效；缺省 plugin
}
```

- **插件 UI 图标（`PluginIconRef`）**：所有带 `icon` 字段的插件 UI（rail `surface.icon`、`ui.page` / `ui.directory`、`ToolbarActionDefinition.icon` 与 `menu.items[].icon`、`slot.icon`）统一支持平台 `AppIcon` 已知图标名或 `asset:<web 下相对 .svg>`（如 `asset:icon.svg`，引用插件自带单色 SVG）。`asset:` 在注册期由 core 的 `validateIconRef` 校验（非空相对路径 / `.svg` / 不越界 / 文件存在于 `web/`），非法注册进 `rejected`；前端 `components/ui/PluginIcon.vue` 以 CSS mask + `currentColor` 渲染，自动跟随文字颜色与明暗主题。插件自带图标不再需要进平台 `AppIcon` 图标库；`toolCard` / `messageRenderer` / `kind:'custom'` 组件本身可任意 DOM/SVG，不受此字段限制。

- **kind 语义**
  - `navigate`：跳 SPA 路由；**仅允许管理页 global 注册**，session 注册（含 menu 子项）直接 `rejected`
  - `panel`：内联触发时锚定在按钮下方展开（fixed 浮层），overflow / 紧凑菜单触发时退化为底部 sheet；组件走 `mount(el, host)`
  - `modal`：居中弹框（宿主提供标题壳 + 关闭），组件走 `mount(el, host)`
  - `command`：纯点击，入口模块导出 `run(host)`；宿主 catch 异常、log + toast，不白屏、不等待长期任务
  - `menu`：宿主渲染一层下拉菜单；overflow/紧凑端把 items 平铺展开（title 作为小分组标题），不做二级嵌套
  - `custom`：必须给 `component`（`web/<component>.js` 导出 `mount(el, host)`），宿主渲染任意内联组件容器（桌面/紧凑 inline）；紧凑端被折叠时点击行打开带标题的 sheet，`compact:'hide'` 则隐藏
- **校验**：`id`/`title` 非空；`navigate` 必须有 `path` 且不能给 `component`；`panel/modal/command` 必须有 `component` 且 `web/<component>.js` 存在，不能给 `path`；`menu.items` 非空、子项 id 不重复、不能嵌套 `menu`；`menu` 不能给 path/component；非法一律进 `rejected`（`headerAction` / `sessionHeaderAction`）
- **注册面**：管理页 `host.ui.headerAction(def)` → `extensions.headerActions` → `GET /api/extensions` 的 `headerActions`；会话页 `host.session.headerActions.register(def)` → `extensions.sessionHeaderActions` → `GET /api/sessions/:id/extensions` 的 `headerActions`
- **折叠**：桌面平铺全部；紧凑端（`compact:'inline'` 按 order 最多 1 个）其余进「更多 / ⋯」菜单（`compact:'hide'` 不渲染）；主题/状态等平台固定控件常驻
- **会话顶栏顺序**：内置 `模型 → 思考 → 上下文` → 插件动作（按 order）→ 连接状态 / 主题 / `⋯`；session 不允许跳路由
- **角标**：`badge.endpoint` 每 60s 轮询，面板关闭时刷新
- **浮层单实例**：同一时间只开一个宿主浮层；点空白 / Esc / 再点同一个都关；点菜单项 / overflow 行时先关菜单再执行
- **完全 DOM 逃逸（已拍板）**：插件 web 代码可以直接监听/修改 `document`、向任意位置挂悬浮窗/浮层（平台不设沙箱/闸门）；平台 DOM 结构不保证稳定，插件负责清理节点/监听器/定时器、样式隔离、跟随主题变量；宿主仍调用 `mount` 返回的清理函数；`command` + `run(host)` 是预留的逃生触发点。不做平台 overlay root / 全局 overlay 注册槽位

### 消息渲染器（R12）

- **目标闭合枚举**：
  - `user-bubble`：替换普通用户消息气泡主体（不注册时默认 `.message-user-bubble` 样式完全不变）
  - `user-images` / `user-files`：分别替换默认用户气泡内的图片区域（默认内置 ImageGrid）/ 非图片附件区域（默认内置 file cards）
  - `system-event`：替换 `<system-event>` 信封卡片；不注册时使用内置 `SystemEventCard`（解析 attrs/instruction/data，不再当作普通蓝色用户气泡）
  - `custom-message`：替换 pi `custom_message` / `custom` role 消息；可用 `match` 精确匹配 `customType` 或 `'*'`（缺省等同 `*`）；不注册时使用内置 `CustomMessageCard`
- **注册**：`host.session.messageRenderers.register({ id, target, entry, title?, match?, order?, activation? })`（`host.ui.messageRenderer(def)` 同义）；挂到 `extensions.messageRenderers`，由会话查询返回；`entry` 对应 `web/<entry>.js`，必须导出 `mount(el, host)`
- **校验**：id / target / entry 必填；`web/<entry>.js` 必须存在；`match` 仅 `custom-message` 使用；`activation` 同其它会话级扩展点（缺省 `plugin`；`always` 绕过会话启用列表但平台总闸优先）；非法进 `rejected`（`messageRenderer`）
- **选择规则**：同一 `target`（custom-message 还要匹配 customType）同时只激活一个渲染器——`order` 小者优先，其次 `pluginId` / `id` 稳定排序；平台只挂载选中的那一个
- **挂载上下文**：`host.messageRenderer = { target, snapshot }`：
  - `user-bubble` / `user-images` / `user-files`：`snapshot = { id, content, text, images, fileAttachments, timestamp? }`（`text` 已剥离 `<file>` 标签）
  - `system-event`：`snapshot = { id, raw, attrs, kind?, source?, name?, fired?, run?, instruction?, data?, timestamp? }`
  - `custom-message`：`snapshot = { id, customType, content, text, details?, images, timestamp? }`
  - `host.sessionId` 为当前会话
- **责任边界**：平台仍渲染用户消息外层 `.message-user` 与悬停「回到这里」按钮；插件只替换气泡主体或对应区域。插件 mount 失败时平台隔离错误不白屏；无渲染器或未启用插件时保持默认样式
- **custom_message 数据面**：会话历史解析 `entry.type === 'custom_message'`（display=false 跳过）；实时 `message_start/update/end` 的 `role:'custom'` 也保留 `customType/display/details`（display=false 跳过）

### UI 入口形状

`ui.page` / `slot` / `toolCard` / `messageRenderer` 是"**地址 + 组件**"（同源 URL → `import()` → `mount(el, host)`）；R11 动作在此基础上按 `kind` 分派：`panel/modal` 走 `mount(el, host)`，`command` 走 `run(host)`，`navigate` 直接跳路由，`menu` 由宿主渲染子项。差别只在**位置**与触发方式。

`ui.page` 还带一个 `nav?: boolean`（默认 `true`）：`nav: false` = **只登记路由、不占导航项**，用于"入口在别处但需要一个正式页面"——例如顶栏铃铛的面板里放「查看全部」跳到 `/notifications`，这样既不用在导航里再造一个同名入口，也有正式页可分享/刷新。

**无壳页面 `chrome: 'none'`**（默认 `'host'`）：页面不套管理页 AppShell，整页渲染插件自己的组件（`PluginPageView` 加 `.plugin-page--bare`，`App.vue` 按 `route.meta.chrome === 'none'` 跳过 AppShell；`/chat/:id` 原分支不动）。子页面**继承无壳**：`parent` 指向无壳页，或自身路由在某个无壳页路径之下（服务端在 `listGlobalPageItems()` 解析最终 `chrome`，显式 `'host'` 可覆盖）。前端 `syncPluginRoutes` 对无壳页登记 `<path>/:rest(.*)*` 一条通配路由：根路径与所有子路径都进同一个 `PluginPageView` 实例，**同页子路径变化不 remount**（只更新 `host.route` 并通知订阅者）；刷新/直链靠 `/web/*` SPA fallback。管理页抽屉仍可给无壳页入口（`nav: true`），但点击必须新窗口打开（`AppDrawer` 用 `router.resolve(path).href` + `window.open`，不走 SPA `router.push`）；普通 `chrome:'host'` 页面保持原 SPA 跳转。**能力边界**：平台只给整页容器 + 路由段 + `host.route`（`basePath` / `path` / `subpath` / `query` / `subscribe(fn)` / `go(subpath,{replace?})` / `href(subpath)`）+ `host.url(path?)`（带 SPA base 拼全站地址，所有挂载点通用）+ `host.api/theme/log/ui`；内部子路由（pushState/popstate 或 hash）、渲染、状态、样式全归插件，平台不提供 router 对象/组件库/共享框架。

- 槽位名**分两空间**：
  - **平台空间**（闭合枚举：`chat.sidebar.right` / `chat.composer.left` / `chat.composer.right`）：平台自己渲染 chrome（sidebar = 左侧 icon 列表 + 容器外框；composer = 输入区左右功能区，按 order 线性挂载，宿主控制禁用态；PC / 移动端都展示，移动端紧凑图标），加一个要改平台 UI 并发版
  - **插件空间**（`<key>.<name>`，如 `im.channel.create`，`key` = 宿主插件 `piServer.key`）：**由某个插件当宿主**时定义的挂载点，提供方注册。平台只校验形态（前缀是合法 key 形态、且不落在保留命名空间 `chat` / `__core__`），**不校验**前缀插件是否存在
  - 保留命名空间是必要的：不加的话注册 `chat.sidebar.left` / `chat.composer.top` 就能冒充平台挂载点
- **宿主插件自己装载**：插件空间槽位（作用域 `global`）进 `GET /api/extensions` 的 `surfaces`，每项带**服务端生成的 `url`**（`/plugins/<key>/web/<component>.js?v=<rev>`）。消费方直接 `import(url)`，平台不渲染、也不许消费方自己拼路径
- 装载失败必须隔离：一个提供方崩了不能把宿主页打白（宿主 `try/catch` + 区块内错误），卸载时 MUST 调 `mount` 返回的清理函数
- 与内置路由冲突时插件页**不抢**：退回到 `/plugin-page/<key>/<pageId>` 兜底路径
- **纯目录一级节点**：`host.ui.directory({ path, label, icon?, order? })`（等价 `ui.page({ ..., directory: true })`）只进导航分组，不登记路由、不挂组件；`PageRegistration.directory = true`、`entry = ''`；子页用 `parent: '/dir-path'` 挂到它下面；前端 `syncPluginRoutes` 跳过目录节点，`nav-tree` 渲染为分组标题（非 router-link），二级菜单项支持 `icon`（`ui.page({ icon })` 进入 `NavLeaf.icon`，支持 `PluginIconRef`）
- **工具卡折叠例外**：`toolCard` 注册可声明 `fold: 'never'`（缺省不设 = 可折叠）；`processGroup.ts` 在构建展示项时把匹配规则 `fold === 'never'` 的工具调用从过程组拆出为独立 `ToolDisplayItem`（`StandaloneToolBlock.vue`），默认内置工具卡不提供例外；`fold` 仅允许 `'never'`
- **从任意组件打开 sidebar（R9 上下文传递）**：浏览器 `PluginWebHost.ui.openSidebar(target, payload?)` 支持当前插件 surface（surfaceId 字符串）或跨插件 `{ key|pluginId, surfaceId }`；`ChatView` 通过 `plugins/sidebarNavigation.ts` 校验当前会话已注册 surface 后激活，并把 `{ surfaceId, payload?, activationKey }` 经 `SlotHost` 作为 `host.sidebar` 传给面板（rail 点击打开时 payload undefined；重复 openSidebar 递增 activationKey 触发重挂定位）。返回 `Promise<{ok,reason?,message?}>`；失败原因 `invalid_target/no_chat_view/surface_not_found/unhandled`，平台自动给 info 弱提示，不依赖调用方。`host.ui` 在所有浏览器挂载点都存在，但 openSidebar 仅会话页有效
- **插件页面基础 CSS**：全局 `style.css` 提供 `.plugin-page` 下的轻量基础类（`.plugin-page-header` / `-title` / `-subtitle` / `-section` / `-section-title` / `-card` / `-stack` / `-grid` / `-empty` / `-btn` / `-btn--primary` / `-input` / `-muted`），插件页面可直接使用（只依赖平台主题变量）
- 作用域分两层：**全局** = R1–R4（server facet 的页面/菜单、HTTP、反向方法、表迁移）、R11 管理页 `headerActions` 与插件空间 surfaces；**会话级**（默认按 `AgentConfig.plugins` 过滤）= R5–R8（worker/extension facet）、R9 平台槽位、R10 工具卡、R11 会话页 `sessionHeaderActions`、R12 消息渲染器、插件 skills，以及动作的 `tool` 面（工具描述符随 spawn 下发）。动作的 reverse / service / http 与 bus / services 属于 server 进程全局资源
- **activation（会话级扩展点）**：`activation: 'plugin'`（缺省）按会话启用列表过滤；`activation: 'always'` 跳过会话启用列表，在所有会话挂载（**仍受平台 registry `enabled:false` / kill switch 总闸约束**——插件未装载就没有贡献）。适用于平台槽位 surface、toolCard、session headerAction、messageRenderer（及后续 session 级 UI 扩展）；插件空间槽位 / global headerAction 不接受 activation。查询过滤条件：`enabledIds.has(pluginId) || activation === 'always'`；有 `always` 贡献但未在会话启用列表里的插件不出现在 `disabled` 提示里
- **查询按 scope 严格分离**：`GET /api/extensions` 只返回 global（pages / menus / headerActions / 插件空间 `scope: global` surfaces）；`GET /api/sessions/:id/extensions` 只返回 session（平台空间 `chat.sidebar.right` + toolCards + headerActions，按会话启用列表 + activation 过滤；占位会话返回全部 active）；`GET /api/plugins/<key>/extensions` 返回单插件完整贡献（含 global headerActions 与 sessionHeaderActions）

### 路由是段级模式，不是 glob

`:name` 匹配单段（值进 `request.params`）；`*` 只能作**最后一段**（匹配剩余全部，进 `params['*']`）。分发时**字面量永远优先于模式**（否则"注册顺序决定语义"，作者不可能猜对）。webhook 不需要专用机制：插件拿原始路径自己分发。

## 八个能力面 + 一个事件出口（`host`）

插件访问平台的**唯一**通道 —— 不 import 内核模块，也不拿 `WorkerPool`（暴露 = 插件能杀进程）。

| 面 | 形状 | 说明 |
|---|---|---|
| `sessions` | `call` / `get` / `list` / `status` / `hasRow` / `subscribe` / **`ensure`** / **`systemEvent`** | **`call` 是唯一调用口**：平台方法 `prompt` / `abort` 与插件正向方法同一形状。`sessionId` 永远由调用方给（宿主不提供"选会话"）。`ensure` 是"取/建一个可用会话"，`systemEvent` 是"把非用户消息（信封）交给它" |
| `agents` | `list` / `get` / `update` / **`create(input)`** | 维护自己的配置块；`create` 与 `POST /api/agents` 同契约（`name` / `workspacePath` / `model` 必需，建 workspace 目录并 normalize `config`，返回 `AgentDTO`），供 APP 内新建系统 agent |
| `db` | `migrate` / `query` | 读写都开放；每次 query 进审计日志。**默认不用它存插件数据/建表；优先 `host.dataDir` 自管文件，特殊需求才 `migrate` 带前缀表** |
| `lifecycle` | `onSessionCreated` / `onSessionDisposed` / **`runtime()`** | 会话生命周期钩子 + 只读运行态快照（版本/uptime/端口/池统计；**数据不是句柄**） |
| `bus` | **`declare`** / `publish` / **`publishAndWait`** / `subscribe` / **`topics`** | **插件间广播**（0..n）：topic 必须先声明，owner 双向受控，发布方拿到送达/处理状态。**handler 返回值一律丢弃** —— 要业务数据请用 `services` |
| `services` | **`provide`** / `call` / **`list`** | **插件间定向调用**（恰好 1 个提供者）：返回业务数据、错误外抛、无会话上下文。与面 worker 的 `host.methods`（带 `sessionId`、私有）**是两套独立机制** |
| `attachments` | `upload` / `resolvePath`：附件存取，不给 store 句柄 |
| `serverConfig` | `get()` / `patch(partial)`：读写 `~/.pi/server/config.json`（与 `GET/PUT /api/config/server` 同一份，浅合并；`workspaceRoot` 运行时派生值不落盘） |
| `actions` | **`define`** | 一份 handler → 反向 / service / tool / http 四个投影（见下节「动作契约」）。**面向 agent / 别的插件 / 外部的同一个行为只写这一份** |
| `events`（出口，非能力面） | `emit` | 发给**浏览器**（worker → server → SSE）；server 侧调用会 warn，明确告警而不是静默吞掉。浏览器侧只有 `host.data.subscribe()` 下行，没有 `data.emit` 上行链路 |

内核侧（`packages/core/src/host-api.ts`）声明**八个面 + serverConfig**：`db` / `sessions` / `agents` / `lifecycle` / `bus` / `services` / `actions` / `attachments` / `serverConfig`（server facet host 能力面）。`web`（资源前缀）归入口的 HTTP 层，`events` 是出口而不是能力，`outbound` 属于注册面（server 侧变成 `methods.handle`，worker 侧是 `bridge.registerMethod`）。这些能力面只在 **server facet**（以及 server 进程执行的 `web/index.js register`）的 host 上完整提供（含 `dataDir`）；**worker facet 契约只有 `{ bridge, log }`**，**extension facet 只有 `(pi, { bridge })`**（bridge 提供 emit / log / registerMethod / call），需要 server 能力或写 `dataDir` 时通过 `bridge.call('<key>.<method>', ...)` 反调 server facet 注册的 handler。

**`bus` 与 `events` 不要混**：`bus` 是"发给别的插件"，`events` 是"发给浏览器"。命名冲突过一次（原先想直接复用 `events`），最后按方向拆开。

会话面与 agent 面一律返回 `Promise`（宿主机将来可能跨进程），`db` 面保持同步（DB 本来就是本进程的资源）。**插件数据默认自己维护：写在 `host.dataDir`（自管文件），无特殊需求不要在平台库建表。确有特殊需求（事务/联合查询/大量结构化查询等）才用 `db.migrate` 建带插件前缀的表（内核 `initDb` 只建内核对象的表）。**

## 发布方与订阅方互不相识（广播：`bus`）

```ts
// ① 声明：publisher 型 = 只有我能发，谁都能订阅（广播）；前缀 MUST 是本插件 id
host.bus.declare('webhook.delivery.failed', { declaredBy: 'publisher' });

// ② 发布：拿到送达状态（无订阅者是正常态，不是错误）
const r = host.bus.publish('webhook.delivery.failed', {
  hookId, deliveryId, name, agentId, reason, actionUrl: `/webhooks/${hookId}`,
});
// r = { ok: true, delivered: 1 }；未声明 topic → { ok:false, reason:'unknown-topic' }

// ③ 订阅：可能 pending（发布方还没装载），声明后自动生效
host.bus.subscribe('webhook.delivery.failed', (p) =>
  insert({ title: `Webhook「${p.name}」投递失败`, severity: 'error', source: 'webhook', actionUrl: p.actionUrl }),
);
```

**owner 双向管控**（两条都可机械校验，校验点在 `buildHost(plugin)` 的身份绑定里）：

| `declaredBy` | 谁能发 | 谁能收 |
|---|---|---|
| `publisher` | **只有声明者**（防冒名） | 任何插件（这才是广播） |
| `subscriber` | 任何插件 | **只有声明者**（防抢单） |

推论：广播只属于事件；能力型 topic 恰好一个接收者；多个消费方必须显式成链（例如 notifications 自己发 `notifications.raised`，im 订阅它）。

**handler 返回值被丢弃**（运行时强制，不是文档约定）：`publish` 只回 `{ ok, delivered }`，`publishAndWait` 只回 `{ handled, failed, timedOut }` 且 handler 抛错**不外抛**。要业务数据必须走 `services`。

**统一运行期注册中心 `PluginRuntimeRegistry`（server 侧）**

内部派发表按语义保持独立（UI/routes、actions、services、bus、反向方法），但**所有权、查询、卸载、reload 统一**收在 `PluginRuntimeRegistry`（`services/plugin-extensions.ts`），按 pluginId 一份记录：

| 归属 | 内容 | 空态含义 |
|---|---|---|
| 运行期贡献 | UI（pages/menus/headerActions/sessionHeaderActions/surfaces/toolCards/messageRenderers）+ HTTP routes + `rejected`/`registerError` | 由 facet 注册决定 |
| 动作 | actions 记录（reverse/scope/service/tool/http 四投影） | 未声明动作 |
| 互操作 | bus topics/subscriptions、service providers | topic 可正常 0 订阅；service 缺失是错误 |
| 反向方法 | server facet 的 `methods.handle` + `actions.reverse` | 未装载 |
| 静态信息 | facets / declaredFacets / loadedFacets / skillPaths / 入口路径 / action 工具描述符 | 装载快照提供 |
| `declared` | worker/extension 可选 `describe()` 声明 + 解析错误 | 未声明（正常） |
| 账本 | disposer / dispose hook / 已 flush 反向方法名单 | 卸载统一清理 |

`disposePlugin(id)` 先跑插件 `dispose()` 与 disposer 账本，再统一调用 services/bus/actions 的 `disposePlugin(id)` 并撤销 `plugin:<key>` 反向方法组，最后清 UI 索引与记录；`rollbackPlugin` 走同一套清理。**反向方法不会再在卸载/空方法 reload 后残留**。`PluginRuntimeRegistry` 暴露 `getContributions` / `listContributions` / `dispose` 查询与撤销门面，详情接口与插件页从同一份记录生成。

诊断面：`GET /api/runtime/interop` → `{ topics, services }`（谁声明、谁在听、末次发布；`/api/plugins/:key/extensions` 附带该插件的统一贡献切片）。

## 工具与 skill：谁提供，谁决定

**没有逐 agent 的工具白名单了**（`serverBuiltinTools` 已退役）。规则只有一条：

> **插件对该会话生效 → 它带来的工具、命令、钩子、skill 全部注入；不生效 → 全部消失。**

| 提供方 | 例子 | 注入条件 |
|---|---|---|
| 插件的 `extension/` facet（R6） | 纯 worker 内完成的工具（现有插件已无此类） | 插件在 `agent.config.plugins` 里 |
| 插件的 `worker/` facet | 正向方法（agent 工具 → `bridge.call`） | 同上 |
| 插件的 `skills/<name>/SKILL.md` | `scheduler` / `webhook` 的用法说明 | 同上 |
| **inline 插件**（编译进平台） | 当前为空（`sendFileToUser` 已随 `im` 插件迁走） | 恒注入（不随 `config.plugins`） |
| **动作的 `tool` 面**（平台接管注册） | `admin__*` 8 个、`sendFileToUser`、`notifications__post`、`schedule_task`、`manage_webhook`、`publishPreview` | 插件在 `agent.config.plugins` 里，且动作声明了 `tool` |

`inline` 与目录插件的判定分界是**实现方在不在平台代码里**，但这条只用来判断"要不要目录"；
**能不能停用**是另一个问题 —— 管理动作的实现方是平台代码，却做成了 `admin` 插件，因为
"平台管理"是可停用的能力。曾经唯一恒注入的 `sendFileToUser` 也已归 `im` 插件，所以
**现在没有任何工具绕过 `config.plugins`** —— 这一栏留着是因为通道仍然是内核的一部分。

### 动作契约：一份 handler，四个独立投影

`host.actions.define({ '<action>': { params, handler, reverse, scope, service, tool, http } })` 一次声明
最多产生四类产物，互相独立：

| 字段 | 产物 | 谁会看到 | 缺省 |
|---|---|---|---|
| `reverse` | 反向方法 `<key>.<action>` | 自己插件的 worker（自动注册的工具走这条） | **`true`** |
| `scope` | 只约束 `reverse` 的来源（`own` 只有 owner / `public` 谁都能调） | — | `'own'` |
| `service` | `host.services` 里的同名 service | 别的插件的 server facet | `false` |
| `tool` | pi 工具（描述符随 spawn 下发，worker 自动 `registerTool`） | 模型 | `null` |
| `http` | `POST /api/p/<key>/<path>`（精确路径，body = params） | 外部客户端 | `null`（全局开关默认关） |

默认值判据：**漏了会静默坏的面默认开（`reverse`），漏了会明确报错的面默认关（其余三个）**。
约束只有两条：`tool` 存在 ⇒ `reverse !== false`（工具在 worker 跑）；`http` **不依赖**
`reverse`（主进程直调 handler）。

三种旧机制表达不了的组合，现在能写：`{ reverse:false, service:true }`（只给别的 server）、
`{ scope:'own', service:true }`（别的 server 能、别的 worker 不能）、`{ scope:'own', tool:{…} }`（只给模型）。

工具名缺省 `<key>__<action 点→下划线>`，namespace 缺省 `<key>`，`exposure` 缺省 `deferred`（零上下文成本，靠 `tool_search`
激活）；命名的唯一性由平台在 spawn 时校验，冲突者**不注册 + warn**（pi 自己的注册表是静默先到先得）。

### 插件自带的 skill：数据目录，不是 facet

约定 `<plugin-dir>/skills/<name>/SKILL.md`：

- 装载器扫出目录 → `RuntimePluginSpec.skillPaths` → worker 并入 `additionalSkillPaths`
- 走 pi 的 `temporary` 豁免：用户 `skills` 白名单**既不能杀它，也不能当开关**
- 不参与 `build:plugins` 编译、不进 `PLUGIN_FACET_NAMES`（它是数据，不是装载点）
- `plugin check` 校验：有 `skills/` 就必须每个子目录有合法 frontmatter 的 `SKILL.md`

### 逐 agent 的开关只有一个

`AgentConfig.plugins`（启用列表）是**会话内能力**的唯一开关：

```
（插件 active）∧（在 agent.config.plugins 里）
  → ResolvedPlugin.enabled = true
     → extensionPath / workerPath / skillPaths / actions 描述符下发 worker
```

平台**不代管 pi 原生扩展依赖**（`requires.plugins` 已整体删除）：插件与 pi 原生扩展由用户分别在 `config.plugins` 与 `config.extensions` 里启用。

关掉之后：`extension` facet 不装载（工具消失）、`worker` facet 不装载、`skills/` 不注入、action 工具描述符不下发。
**关不掉的部分**：`server` facet（HTTP 路由、调度器 timer）与 `web` facet（页面、菜单）是进程级全局资源 —— 它们本来就不属于"某个 agent 的会话"。

## 平台承诺的主题变量

插件 web 面拿到的 `el` 的祖先链上一定有平台 CSS 变量（暗色自动切换）。清单是**可枚举、可校验**的：`packages/core/src/plugins/constants.ts` 的 `PLATFORM_THEME_VARS`。

为什么专门立一条：变量名猜错时 `var(--x, #fff)` **不报错**，静默走 fallback —— 表现为"暗色下这一块永远白底"。真实案例：scheduler 的第一版用了 `--bg-elevated` / `--text-muted` / `--bg-hover`，三个都不存在。

`plugin check` 会扫插件 web 产物里的 `var(--name)`，不在清单里给 warning（`theme-var-unknown`）。

## 生命周期

```
装载（server 进程）：
  import(entry?v=<mtime>.<n>)          ← 破 ESM 缓存
  取默认导出的 { init / register, dispose? }
  ↓ web/index.js register(host)        ← 可选；UI 元数据（http.route 在此阶段被拒）
  ↓ server/index.js init(host)         ← 所有注册只能发生在这里（约定：顶层零副作用）
  菜单引用校验 / 反向方法 flush
  ↓ 可选 describe() 收集               ← import worker/extension facet 模块只调纯函数 describe()
                                         超时/抛错只 warn 存 declared.errors，不阻断加载

卸载（reload / disable / 进程退出）：
  dispose?.()                          ← 可选，平台不等待/不重试/不校验结果
  ↓ 跑该插件的 disposer 账本（倒序）
  ↓ 统一清理外部表：services / bus / actions / 撤销 plugin:<key> 反向方法组
  ↓ 清 UI 索引 / 路由 / 记录（rollback 保留 registerError + 静态/declared）
```

**每个注册/订阅都返回 disposer**，装载器按插件 id 记账。`reload` 就是"卸载 → 重新装载"（按插件一份记录，失败回滚不留半注册状态），所以不需要重启 server：

```
pi-server plugin reload     # POST /api/extensions/reload
```

生效边界写在表里（见「四个装载点」）：server facet 立即、worker/pi 扩展等下次 spawn、浏览器刷新。

**浏览器侧是同一件事的另一半**：ES module 按 **URL** 缓存，HTTP 的 `cache-control: no-cache`
只管网络层 —— 同一个 URL 再 `import()` 拿到的仍是内存里那个旧模块。所以两个扩展点查询接口
（`GET /api/extensions`、`GET /api/sessions/:id/extensions`）都附 `revs`：

```jsonc
{ "revs": { "preview": "mwp78590-dim" } }   // = web/ 目录内容的最大 mtime + 总字节数（1s 缓存）
```

前端把它拼成 `/plugins/<key>/web/<entry>.js?v=<rev>`。于是 `plugin reload`、重装、甚至直接改
`web/` 下的文件之后，下一次挂载拿到的必定是新模块 —— 不需要手动清缓存，**插件作者零操作**。

**不做目录监听**：插件**代码**变化不会被 registry 的文件监听捕获，用上面的命令手动触发。

## 目录：单一 registry（npm / local）

| 来源 | 位置 | 进 `registry.json`？ | 卸载方式 |
|---|---|---|---|
| npm | `<pluginsDir>/local-plugins/<包名>` | ✅ registry.json（有 installed.json 台账） | `plugin remove [--purge]`（数据表保留） |
| local | `plugin add <dir>` 指定的任意目录 | ✅ registry.json | 删条目（`--purge` 才删目录） |

`registry.json` 收窄成三行一件事：

```json
{ "version": 2, "plugins": [{ "id": "@shinexsf/plugin-im", "dir": "...", "enabled": true }] }
```

版本 / 描述 / key / facet 声明一律从 `package.json`（`piServer.key` / 目录）推导 —— 记在台账里就会过期。旧版 `removed` 墓碑字段读入时丢弃。

**卸载保留数据**：`plugin remove` 读 `plugin_migrations` 台账（`db.migrate` 时记 `(plugin_id, name)`），列出"留下的表"，**平台不自动删表**（不可逆且可能含真实数据）。默认走 `host.dataDir` 的插件不涉及平台表（数据留在 plugin-data/<id>，由用户/插件自行清理）。

**内部 key 冲突**：`piServer.key` 自声明、不保证全局唯一；`loadPlugins` 按 registry 顺序先登记先占，后声明同 key 的插件判 `degraded`（`reason` 写明冲突 owner，`keyConflictOwner` 记胜出者 id），`findPluginByKey` / `pluginKeyMap` 只认胜出者；`plugin add` 发现冲突只 warn。缺失或非法 key（`^[a-z0-9][a-z0-9-]{0,63}$`）同样 `degraded`。

**dev 必须隔离**：`pnpm dev:server` 把插件目录 pin 到 `.dev-data/plugins`。理由是 registry 带 `fs.watch` —— 共用一份文件时，你在 dev 停用一个插件，已安装实例会跟着重载（api 配置 / `mcp.json` / agents 目录没有监听与写回，不需要 pin）。

## 装载器实现要点（`services/plugin-extensions.ts`）

1. **注册时机约定**：注册只发生在 `init()` / `register()`，模块顶层保持零副作用；`registrationCount()` 断言已作废（不再拦截顶层注册）。将来若需要硬约束，再考虑 host 在 init 后冻结 / dispose 后作废。
2. **cache bust**：`import('...?v=<mtimeMs>.<counter>')`。相对 import 按入口目录解析，不受 query 影响；counter 兜底同一毫秒内连续 reload。
3. **账本 + 统一清理**：注册函数返回 disposer 并入库；卸载时倒序执行，再由 `PluginRuntimeRegistry` 统一清 services / bus / actions / 反向方法组与 UI 索引；`rollbackPlugin` 走同一套清理。
4. **无效注册一律进 `rejected`**（含原因与 `kind`），绝不静默丢弃；`registerError` 记录 init 抛错/超时。
5. **反向方法整块替换 + 卸载撤销**：`flushMethods` 记录 `reverseMethods` 并整组注册；卸载/回滚通过 `unregisterService('plugin:<key>')` 去掉整组，空方法集也不会残留旧条目。
6. **可选 `describe()` 收集**：装载时 server 进程 import worker/extension facet 模块（cache bust），只调用无参 `describe()`；3s 超时 + catch + 形状校验，失败只记 `declared.errors` 与 warning。不调用 init、不影响插件状态。
7. **静态信息**：装载时从 `LoadedPlugin` 抄 facets / declaredFacets / loadedFacets / skillPaths / 入口路径；action 工具描述符查询时从统一 actions 表取。

## 查询面

| 端点 | 内容 |
|---|---|
| `GET /api/plugins` | 静态事实（含 `source: npm\|local`、状态、facet 探测结果） |
| `GET /api/plugins/:key` | 单插件详情（入口探测 / 关联台账条目；无 `dependencies`；`:key` = `piServer.key`） |
| `GET /api/plugins/:key/extensions` | 统一运行期注册中心的单插件完整贡献：`{ pluginId, key, loaded, extensions（含 rejected/registerError）, interop（topics/services）, actions, reverseMethods, static（facets/skills/入口/action 描述符）, declared（worker/extension describe + errors） }`；未装载返回空集合（不 404）。worker/extension 真实运行期清单采集不到，详情页明确提示需实际运行后看会话资源 |
| `GET /api/extensions` | 全局（**只 global scope**）：`pages`（**已摊平菜单字段**，含解析后的 `chrome: 'host' | 'none'`）+ 兼容用的 `menus` + **`headerActions`**（R11 管理页顶栏动作，统一 action 形状）+ **`surfaces`**（插件空间槽位 `scope: global`，每项带 `url`）+ **`revs`**（每个插件 `web/` 的 mtime 版本串） |
| `GET /api/sessions/:id/extensions` | 会话级（**只 session scope**）：`surfaces`（平台空间 `chat.sidebar.right`，不泄漏 global 插件空间）/ `toolCards` / `headerActions`（session 顶栏动作），按 `enabled` 插件 + `activation:always` 过滤；占位会话返回全部 active 插件的会话级注册项；`disabled` 不含因 always 可见的插件 |
| ~~`POST /api/sessions/:id/plugins/emit`~~ | **已删除**：浏览器无 `data.emit` 上行链路；浏览器→worker 走插件 HTTP（`/api/p/<key>/*`）→ server facet `host.sessions.call(sessionId, '<key>.<method>')`，worker→浏览器只保留 SSE 下行 |
| `POST /api/extensions/reload` | 重装插件运行期（`plugin reload`）；**dev 实例要打自己的端口**，CLI 的 `plugin reload` 默认找打包实例 |
| **`GET /api/runtime/interop`** | **插件互操作全表**：`topics[]`（topic / owner / declaredBy / 订阅数 / pending 数 / 末次发布）+ `services[]`（name / owner） |
| `GET /api/p/<key>/*` | 插件 HTTP 端点（唯一分发器） |
| `GET /plugins/<key>/web/*` | 插件 web 资源（按**快照**解析目录，路由段是内部 key） |

## 作者契约（要点）

- 每个 facet 文件 `export default { init(...), describe?(), dispose?() } satisfies PluginDefinition`（纯对象；**顶层零副作用**）；server facet 入参 `init(host)`、worker facet `init({ bridge, log })`、extension facet `init(pi, { bridge })`
- `package.json` 的 `piServer`：`apiVersion`（契约版本）、`key`（内部 key，必填）；无 `requires.plugins`
- 浏览器 `PluginWebHost.data` 只有 `subscribe`（下行）；`host.data.emit` 已删除
- 类型以 **vendored 文件**交付（`plugin add` / `plugin check` 写进 `<插件>/types/plugin-types/`）；契约包 `@shinexsf/pi-plugin-types` 已随主包同版本发布（types-only，可作插件仓 devDependency），但运行期不得 `import` 它（非 `import type` 会被 `plugin check` 拒绝）
- 产物：原生 ESM、web 产物**无裸说明符 / 无 node 内建 / 非 CJS**、`mount(el, host)` 必须导出（`kind:'command'` 入口改为导出 `run(host)`）；允许完全 DOM 逃逸但插件负责清理/样式隔离/主题变量
  - `web/**` 是**编译产物目录**（递归受 `plugin check` 校验）；源码放插件根的 `web-src/` 子项目，产物写回 `web/`
  - 需要 npm 依赖时：作者自带构建（esbuild / vite / rollup），官方插件由 bundled-plugins 仓 `scripts/build-plugins.mjs` 编，本机插件 `plugins` 仓 `scripts/build-web.mjs` 编
  - 平台**不提供 import map**（那会把第三方库版本塞进平台契约）
- 机械校验：`pi-server plugin check <dir>`（入口存在 / ESM / 说明符 / web 产物），`plugin add` 自动调用

## 可执行验收

```bash
pnpm verify:plugins     # 进程内无 HTTP：装载 / 拒绝 / 分发 / 热加载 / 账本 / inline 工具白名单
pnpm verify:sdk         # 内核脱离入口独立运行
pnpm pack:cli           # 含 check-packaged：纯平台包（无随包插件/渠道）+ web 产物断言
```

`verify:plugins` 断言覆盖：扩展点注册齐 · 拒绝可见 · 路由分发 · 热加载真生效 · 统一注册中心聚合 actions/interop/static/declared 与卸载归零（含反向方法表）· scope 分离 · 可选 describe 收集与失败容错 · inline 工具白名单语义。

## 约定与待定

### 约定

- **worker / extension 只有 bridge**：worker `init({ bridge, log })`、extension `init(pi, { bridge })`；8 个能力面 + `events` 出口 + `dataDir` 只在 server facet / web register 的 host 提供。worker 需要 server 能力或写 `dataDir` 一律 `bridge.call('<key>.<method>', ...)` 反调 server facet 的 handler。
- **注册时机**：所有注册只发生在 `init()` / `register()`，不做运行期动态注册；模块顶层零副作用。`registrationCount()` 断言已作废。
- **反代状态**：跨 reload 的状态放 `host.dataDir`（默认）/ `sessions`（特殊需求才 DB）；反向 handler 幂等、可从外部状态重建。插件 reload/disable 视为 server facet 重启（内存状态清空）；已运行 worker 保持旧快照直到下次 spawn，期间反向调用可能 `unknown method`，worker 侧当作可恢复错误处理（或下次重试）。
- **describe 定位**：worker/extension 可选 `describe()` 只做静态声明与展示，无副作用、不依赖 pi/bridge、返回可 JSON 序列化对象；与 init 共用声明常量；不参与装载决策、不替代真实注册。
- **动作优先**：适合多面复用的业务逻辑优先 `actions.define({ tool })`（server 已知、自动四投影）；纯 worker/pi 原生能力（worker-local 逻辑、pi 钩子、多模态结果）才放 worker/extension facet；不适合 action 的场景包括 GET/:param/SSE/二进制等复杂 HTTP、bus/事件/生命周期、长生命周期资源、按会话动态能力、纯内部函数。
- **scope 查询分离**：全局查询只返回 global scope；会话查询只返回 session scope 并按会话启用插件过滤。
- **依赖**：平台不代管 pi 原生扩展依赖（`requires.plugins` 已删除）；用户分别在 `config.plugins` / `config.extensions` 启用。
- **浏览器事件**：只保留 worker/extension `bridge.emit` → SSE `event: plugin` → `host.data.subscribe` 下行；浏览器→worker 用插件 HTTP + server facet `host.sessions.call`。

### 待定

- **live worker 与 plugin reload 的窗口 / 状态一致性**：是否引入插件 generation（反向方法按 generation 路由 / 旧代保留到旧 worker 退出）、是否自动重启空闲或受影响的 worker、busy 会话如何延迟回收 —— 先按上面的约定，机制暂不做。
- **describe 声明与运行期实际注册的偏差校验**：声明信息与真实注册不一致时是否告警/校验（如 `plugin check` 形状校验、与 worker 实际注册对比）暂不做，仅文档标注“静态声明、展示用”。

## 其余待决项

- **server 侧 `events`**：插件主动推 UI 本期未做。将来若需要，可能走"插件自己的 HTTP 路由 + SSE"，而不是新增能力面
- **`bus` / `services` 只有进程内**：worker ↔ master 的事件不走它们（那是 `events` + SSE）；没有持久化/重放；worker facet 也没有 `bus`（会话事实走 `sessions.subscribe`）
- **插件目录监听**：本期靠 `plugin reload` 手动触发
- **`db.query` 全开放**：插件完全可信，已知可 `DROP TABLE`。缓解是审计日志；DDL 拦截留后续开关
- **插件迁包名**：旧短 id 不再兼容，升级后需重装并迁移 `config.plugins`
- **动作 `tool` 的卡片渲染**：`expose.tool.renderer`（toolCard 随描述符注册）预留，本期未做
- **`admin` 的只读状态页**：动作已全绿，`web/` 页面还没做（先用 curl / 模型调用）
