# 插件作者契约（v2 + 统一运行期注册中心）

> change: `plugin-mechanism-v2` 及后续统一注册中心改造。这份文档是**写给插件作者**的：目录怎么放、代码怎么写、产物长什么样、怎么自查。
> 运行期的内部设计（装载器、账本、热加载）见 [插件运行期](pi-agent-server_plugins-runtime.md)。

## 0. 三十秒上手

```bash
# 一个最小插件：只提供一个配置页
mkdir -p my-plugin/server && cd my-plugin
cat > package.json <<'EOF'
{ "name": "my-plugin", "version": "0.1.0", "type": "module", "piServer": { "apiVersion": "1", "key": "my-plugin" } }
EOF
cat > server/index.js <<'EOF'
export default {
  init(host) {
    host.ui.page({ path: '/my-plugin', label: '我的插件', icon: 'templates', component: 'page' });
  },
};
EOF
mkdir -p web && cat > web/page.js <<'EOF'
export function mount(el, host) {
  el.innerHTML = '<h2>Hello</h2><p>这个页面由插件提供。</p>';
  return () => { el.innerHTML = ''; };
}
EOF

pi-server plugin check .      # 机械校验（会顺手写入类型声明）
pi-server plugin add .        # 登记 + 触发装载
```

刷新浏览器：顶层导航多出「我的插件」，点进去就是 `web/page.js` 渲染的内容，URL 是 `/my-plugin`。

> **插件内部 key（0.0.3+）**：每个插件在 `package.json` 的 `piServer.key` 里**自声明**一个内部 key
> （格式 `^[a-z0-9][a-z0-9-]{0,63}$`，例如 `im` / `admin` / `channel-qq`）。它同时用作：
> **HTTP 路由前缀**（`/api/p/<key>/...`、`/plugins/<key>/web/...`、`/api/plugins/<key>`）、
> **内部方法前缀**（`<key>.<action>`、反向 IPC `plugin:<key>`）、**namespace / 默认工具名前缀**
> （`<key>__<action>`、默认 tool namespace `<key>`）。插件 id 仍是 npm 包名（用于安装、`config.plugins`、DTO）。
> key 自声明、非全局唯一：装载时若多个已登记插件声明同一 key，**先登记的先占**，后者判 `degraded`（reason 写明冲突）；
> `plugin add` 发现冲突会 warn。key 缺失/非法同样判 `degraded`。
> 契约类型包为 `@shinexsf/pi-plugin-types`（devDependency，仅 `import type`，与 pi-server 同版本）。

## 1. 目录与 `package.json`

```
my-plugin/
├── package.json          ← 只放 piServer 元数据（见下）
├── server/               ← ① 装载点：目录存在即声明
│   └── index.js          export default { init(host), dispose?() }
├── worker/               ← ②
│   └── index.js          export default { init({ bridge, log }), describe?() }
├── extension/            ← ③
│   └── index.js          export default { init(pi, { bridge }), describe?() }
├── web/                  ← ④ 浏览器产物（原生 ESM）
│   ├── page.js           export function mount(el, host)
│   └── panel.js
├── skills/               ← 数据目录（不是 facet）：插件生效即注入，不占 agent 配置项
│   └── my-skill/SKILL.md  ← front matter 必须有 name / description
│                           只有 skills/ 的插件也合法（判 active），见官方插件 `plugin-authoring`
└── types/plugin-types/   ← `plugin check` 写入的 vendored 类型（不要手改、不要提交进 git）
```

`package.json` 的 `piServer` 只有两项是平台认的：

```json
{
  "name": "@demo/my-plugin",
  "version": "0.1.0",
  "type": "module",
  "piServer": {
    "apiVersion": "1",
    "key": "my-plugin"
  }
}
```

| 字段 | 语义 |
|---|---|
| `piServer.apiVersion` | 平台契约版本。**必须写在 `package.json`**（装载器要**不执行你的代码**就判掉不兼容的包） |
| `piServer.key` | **内部 key**（必填，`^[a-z0-9][a-z0-9-]{0,63}$`）。HTTP 路由前缀 `/api/p/<key>/...`、内部方法前缀 `<key>.<action>`、namespace、默认工具名 `<key>__<action>` 都用它。自声明非全局唯一：同 key 冲突装载时先登记先占、后者判 `degraded` |
`piServer.requires.plugins` 已删除：平台不代管 pi 原生扩展依赖，插件与 pi 原生扩展由用户分别在 `config.plugins` / `config.extensions` 里启用。

`piServer.facets` 这类声明式配置**已删除**：facet 由目录存在性表达，行为由代码默认导出表达。两者之外不设第三套真相。

## 2. 装载点与默认导出

### 2.1 `server/index.js` —— 进程内注册（菜单 / 页面 / 端点 / 方法 / 迁移）

```js
export default {
  init(host) {
    // R1 页面：菜单与路由一次注册（菜单由路由推出，不要分别注册）
    host.ui.page({ path: '/im/channels', label: 'IM 渠道', icon: 'im', component: 'channels', order: 10 });

    // R1 无壳页面：chrome:'none' = 整页渲染插件壳（不套 AppShell），路由段 <path>/* 都归它
    host.ui.page({ path: '/my-app', label: '我的 APP', icon: 'asset:icon.svg', component: 'app', chrome: 'none', nav: true });

    // 只登记路由、不占导航项（入口在别处，例如顶栏面板里的「查看全部」）
    host.ui.page({ path: '/im/all', label: 'IM', icon: 'im', component: 'all', nav: false });

    // R9 右侧 sidebar 布局容器（平台空间，当前仅 chat.sidebar.right）：平台渲染 rail 入口 + 容器外框
    host.ui.slot({ slot: 'chat.sidebar.right', id: 'my-panel', title: '我的面板', component: 'panel' });

    // R9' 局部挂载点（插件空间）：你**自己当宿主**时定义的点位，别的插件往里注册
    //     命名式样 <宿主 key>.<区域>.<动作>；平台只校验形态，不要求你声明
    host.ui.slot({ slot: 'im.channel.create', id: 'qq-create', title: 'QQ', component: 'create' });

    // R10 工具卡接管
    host.ui.toolCard({ tool: 'my_tool', mode: 'replace', entry: 'card' });

    // R12 消息渲染器：替换用户消息气泡（session scope；缺省 activation=plugin；不注册则默认样式不变）
    host.session.messageRenderers.register({
      id: 'user-bubble',
      target: 'user-bubble',
      entry: 'bubble',      // web/bubble.js 导出 mount(el, host)
      title: '我的用户气泡',
      order: 10,
      activation: 'plugin',
    });

    // R11 管理页顶栏动作（统一 action 模型）：kind = navigate|panel|modal|command|menu
    host.ui.headerAction({
      id: 'inbox',
      kind: 'panel',
      icon: 'bell',
      title: '通知',
      component: 'hdr',
      order: 10,
      badge: { endpoint: '/unread-count' }, // 浏览器定期 GET /api/p/<key>/unread-count 取 { count }
    });

    // R11 会话页顶栏动作（session scope；不支持 navigate；activation 缺省 plugin）
    host.session.headerActions.register({
      id: 'session-panel',
      kind: 'panel',
      title: '会话面板',
      component: 'panel',
      activation: 'always', // 跳过会话启用列表，所有会话生效（仍受平台 registry 总闸约束）
    });

    // R2 HTTP 端点：挂在 /api/p/<key>/ 下
    host.http.route({ method: 'GET', path: '/stats', handler: async (req) => ({ json: { ok: true } }) });
    host.http.route({ method: 'POST', path: '/webhooks/*', handler: (req) => ({ json: { raw: req.path } }) });
    host.http.route({ method: 'GET', path: '/item/:id', handler: (req) => ({ json: { id: req.params.id } }) });

    // R3 反向方法：worker → 你（完整名 <你的 key>.<name> 由宿主拼）
    host.methods.handle('sendFile', async ({ filePath }) => { /* ... */ });

    // 持久化：默认写插件自己的 dataDir（自己维护数据文件，**不要往平台库建表**）
    //   fs.writeFileSync(path.join(host.dataDir, 'notes.json'), JSON.stringify(notes))
    //
    // R4 表迁移（仅特殊需求：事务/联合查询/大量结构化查询等；幂等；平台记台账，卸载时提示"留下的表"）
    // host.db.migrate('my_notes', 'CREATE TABLE IF NOT EXISTS my_notes (id TEXT PRIMARY KEY, body TEXT)');
  },

  // 可选：平台不等待、不重试、不校验结果。定时器 / 长连接自己清。
  dispose() { clearInterval(myTimer); },
};
```

### 2.2 `worker/index.js` —— 会话进程内（正向方法）

```js
const declaredMethods = [{ name: 'scan', description: '扫描示例' }];

export default {
  init({ bridge, log }) {
    // R5 正向方法：master 可以通过 sessions.call(会话, '<key>.scan', args) 调到你
    bridge.registerMethod('scan', async (params) => ({ scanned: params }));
    bridge.emit('ready', { at: Date.now() });          // 下行事件（无回执，可丢）
    await bridge.call('notifications.post', [{...}]);  // 调反向方法（名字空间 = <key>.<name>）
    log.info?.('worker facet ready');
  },
  // 可选：静态声明（展示用，不替代 init 里的真实注册）；与 init 共用常量避免漂移
  describe() { return { methods: declaredMethods }; },
};
```

> 浏览器触发 worker：**没有 `data.emit` 上行链路**。由插件的 server facet 提供 HTTP 路由（`host.http.route`），里面用 `host.sessions.call(sessionId, '<key>.scan', args)` 转发到 worker。

> worker facet 的实际入参只有 `{ bridge, log }`：bridge 提供 `emit / log / registerMethod / call`。它**不拿** `sessions` / `db` / `bus` / `services` / `actions` / `attachments` / `dataDir` 等宿主能力面——那些只在 server facet（以及 server 进程执行的 `web/index.js register`）的 host 上提供；需要主进程状态请让 server facet 提供反向方法，worker 通过 `bridge.call` 调用。

### 2.3 `extension/index.js` —— 以 pi 扩展身份（工具 / 命令 / 钩子）

```js
const declared = {
  tools: [{ name: 'my_tool', description: '...' }],
  commands: [{ name: 'my-cmd', description: '...' }],
  hooks: ['session_start'],
};

export default {
  async init(pi, { bridge }) {
    pi.registerTool({
      name: 'my_tool',
      label: 'My Tool',
      description: '...',
      parameters: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'], additionalProperties: false },
      execute: async (_id, { text }) => ({ content: [{ type: 'text', text }] }),
    });
    pi.registerCommand?.('my-cmd', { handler: async () => 'ok' });
    pi.on?.('session_start', () => {});
  },
  // 可选静态声明（纯元数据；真实工具/命令/钩子以 init 注册为准）
  describe() { return declared; },
};
```

> extension facet 的第二个参数实际也只有 `{ bridge }`（不是完整 `host`）。它以隐藏 inline pi 扩展 `plugin:<id>` 的形式加载，豁免 agent `extensions` 白名单过滤；工具 / 命令 / 钩子随插件的 `config.plugins` 开关生效。

### 2.4 顶栏动作（R11，统一 action 模型）

管理页 global 和会话页 session 共用同一个 `ToolbarActionDefinition`（**没有旧形状兼容**，旧 `{ id, icon, title, component }` 会因缺 `kind` 被拒）：

```js
// 管理页 global：host.ui.headerAction(def)
host.ui.headerAction({
  id: 'inbox',
  kind: 'panel',                 // navigate | panel | modal | command | menu
  icon: 'bell',                  // 可省略；省略时宿主渲染文字按钮
  title: '通知',
  component: 'hdr',              // panel/modal/command 必填 → web/<component>.js
  order: 10,
  compact: 'inline',             // 缺省 'menu'；紧凑端 'inline' 最多 1 个，'hide' 不渲染
  badge: { endpoint: '/unread-count' }, // 宿主定期 GET 取 { count }
});

// menu：宿主渲染一层下拉；items 只能是 navigate/panel/modal/command
host.ui.headerAction({
  id: 'quick', kind: 'menu', icon: 'more', title: '快捷菜单',
  items: [
    { id: 'open', kind: 'navigate', title: '打开配置', icon: 'settings', path: '/config' },
    { id: 'run', kind: 'command', title: '执行命令', icon: 'play', component: 'cmd' },
  ],
});

// 会话页 session：host.session.headerActions.register(def)；不允许 navigate（含 menu 子项）
host.session.headerActions.register({
  id: 's-panel', kind: 'panel', title: '会话面板', component: 'panel', order: 10,
  activation: 'plugin',          // 缺省 plugin；'always' 跳过会话启用列表（平台总闸仍生效）
});
```

- **kind 行为**：`navigate`（仅 global，跳 SPA 路由）/ `panel`（内联时锚定在按钮下方，overflow/紧凑端退化为底部 sheet；`mount(el, host)`）/ `modal`（居中弹框，宿主带标题壳与关闭；`mount(el, host)`）/ `command`（入口模块导出 `run(host)`，宿主 catch 异常并 toast）/ `menu`（一层下拉，overflow 中 items 平铺展开）
- **校验**：`navigate` 必须有 `path`、不能给 `component`；`panel/modal/command` 必须有存在的 `web/<component>.js`、不能给 `path`；`menu.items` 非空、id 不重复、不允许嵌套 menu；非法注册进 `rejected`（`headerAction` / `sessionHeaderAction`）
- **折叠由宿主决定**：桌面平铺；紧凑端 `compact:'inline'` 最多保留 1 个（按 order），其余进「更多 / ⋯」；`compact:'hide'` 紧凑端不渲染；主题/状态固定控件常驻
- **角标要一个只读端点**：注册发生在 server 侧，拿不到浏览器里的实时状态
- **面板里做站内跳转**用 `host.ui.navigate('/some/path')`（SPA 路由，不整页刷新）
- **想要"既能在顶栏快速看、又有正式页面"**：R11（`panel`）+ `ui.page({ ..., nav: false })` 配对
- **激活时机**：global 动作跟随插件装载全局可见；session 动作默认 `activation:'plugin'`（按会话/agent `config.plugins` 过滤），`activation:'always'` 跳过会话启用列表（仍受平台 registry `enabled:false` 总闸约束；无浏览器本地禁用层）
- **完全 DOM 逃逸**：插件 web 代码可直接操作 `document` / 挂悬浮窗（详见 §2.5 与 §7）；`command` + `run(host)` 是逃生触发点（`run(host)` 收到与 `mount` 相同的 `PluginWebHost`，含 `sessionId` 为空串或当前会话）

### 2.4.1 消息渲染器（R12，当前仅 `user-bubble`）

用插件替换**用户消息气泡**的渲染；不注册时平台保持原有默认气泡样式不变（`MessageItem` 仍渲染 `.message-user-bubble`）。

```js
// server/index.js
host.session.messageRenderers.register({
  id: 'user-bubble',
  target: 'user-bubble',       // 当前唯一 target；后续可扩展 system-event / custom message
  entry: 'bubble',             // → web/bubble.js 导出 mount(el, host)
  title: '自定义用户气泡',
  order: 10,                   // 同一 target 多插件时 order 小者优先（再按 pluginId / id）
  activation: 'plugin',        // 缺省 plugin；'always' 绕过会话启用列表（平台总闸优先）
});
```

```js
// web/bubble.js
export function mount(el, host) {
  const snap = host.messageRenderer?.snapshot; // { id, content, text, images, fileAttachments, timestamp? }
  const box = document.createElement('div');
  box.textContent = snap?.text ?? '';
  el.appendChild(box);
  return () => { el.replaceChildren(); };
}
```

- **snapshot**：`content` 原始文本（可能含 `<file>` 信封）；`text` 已剥离 `<file>` 标签，与默认气泡一致；`images` / `fileAttachments` 与默认渲染相同；`host.sessionId` 为当前会话
- **平台仍提供**外层 `.message-user` 行和悬停「回到这里」按钮；插件只替换气泡主体；多个插件注册同一 target 只激活 `order` 最小的那个
- 校验规则：`id/target/entry` 必填、`web/<entry>.js` 必须存在、`activation ∈ plugin|always`；非法进 `rejected`（`messageRenderer`）；`activation` 语义与其它会话级扩展点一致

### 2.4.2 无壳页面与 `host.route`（`chrome: 'none'`）

`ui.page` 的 `chrome?: 'host' | 'none'`（默认 `'host'`）决定页面壳：

- `'host'`：管理页内页面（套 AppShell 顶栏 + 抽屉），`nav: true` 的入口是 SPA 跳转
- `'none'`：无壳整页（不套 AppShell），平台把 `<path>` 与 `<path>/*` 整段路由交给插件；`nav: true` 时管理页抽屉仍显示入口，但点击**新窗口打开**（`window.open(router.resolve(path).href)`）。子页面继承无壳：`parent` 指向无壳页，或自身 path 在某个无壳页路径之下（显式 `chrome:'host'` 可覆盖）

插件 web 入口的 `mount(el, host)` 在页面挂载点会拿到 `host.route`：

```ts
interface PluginRouteHost {
  readonly basePath: string   // 页面根路径（不带 /web base），如 '/my-app'
  readonly path: string       // 当前完整路由路径，如 '/my-app/tasks/42'
  readonly subpath: string    // 相对 basePath：'' 或 '/tasks/42'
  readonly query: Record<string, string>
  subscribe(fn: (route: PluginRouteSnapshot) => void): () => void // popstate / 平台路由变化 / go() 时通知；不 remount
  go(subpath?: string, options?: { replace?: boolean }): void      // 拼好 SPA base + basePath 后 pushState/replaceState 并通知
  href(subpath?: string): string                                  // 可分享 URL（含 /web base）
}
```

- 同页内子路径变化**不会重新 mount**：插件状态保留，平台只更新 `host.route` 并通知 `subscribe` 回调
- 插件内部路由自选：`host.route.go(...)` / 自己 `history.pushState` + `popstate`，或 hash（自己监听 `hashchange`）；刷新/直链可用（`/web/*` SPA fallback）
- 平台只给整页容器 + 路由段 + 当前地址 + 宿主服务（`api` / `theme` / `log` / `ui`）；不提供 router 对象/组件库/共享框架
- 要挂到管理页（例如设置扩展）仍然声明普通 `ui.page({ path: '/config/my-app', parent: 'config', ... })`（默认 `chrome:'host'`）
- `nav:false` 页不登记导航菜单（`nav` 行为不变），但页面注册自身的 `label` / `icon` / `order` 仍保留并出现在 `GET /api/extensions` 的 pages DTO（带 `nav:false`）；设置页候选等元数据消费方因此仍能看到它（如 Launcher 的 `/launcher`）
- **同源 iframe 嵌入**：`chrome:'none'` 页本身无壳；`chrome:'host'` 系统页可在 URL 加 `?embed=1`（如 `/web/agents?embed=1`）进入 bare layout（不套 AppShell，`<html data-embed="1">`）。服务端 `/web/*` 与 `/plugins/*` 响应带 `Content-Security-Policy: frame-ancestors 'self'`（仅同源可嵌入）

### 2.4.3 全站地址 helper：`host.url(path?)`

插件 web 需要拼「带平台 SPA base 的全站地址」时不要硬编码 `/web/`（开发 base 是 `/`，生产是 `/web/`，只有平台知道）。**所有挂载点**（页面 `mount`、顶栏 action `command run(host)` / `panel` / `modal` / `custom`、slot、toolCard、messageRenderer）拿到的 `host` 都有 `host.url(path?)`：

```js
host.url('/agents');                    // base '/' → '/agents'；base '/web/' → '/web/agents'
host.url('/app-probe/tasks/42?x=1');    // 保留 query / hash → '/web/app-probe/tasks/42?x=1'
host.url();                             // base 根：'/' 或 '/web/'
host.url('/');                          // 同上
host.url('agents');                     // 不以 / 开头按 / 处理 → '/web/agents'
host.url('/web/agents');                // 已带 base 前缀 → 幂等，不重复拼
host.url(''); host.url(null);           // 非法 / 空 → base 根
```

典型用途：Launcher 顶栏 icon 用 `window.open(host.url('/launcher'))`、桌面点系统 APP 用 `host.url('/agents')`、将来 iframe `src`。平台实现见 `apps/pi-agent-web/src/plugins/spa-base.ts`（与 `host.route` 共用同一 base 推导）。

### 2.5 `web/index.js` + `web/*.js` —— UI 注册与浏览器组件

`web/` facet 分两段执行：

```js
// web/index.js —— 由 server 进程执行（无 window/document），只注册 UI 元数据
export function register(host) {
  host.session.surfaces.register({
    id: 'demo.sidebar', slot: 'chat.sidebar.right', entry: 'panel', title: '演示', icon: 'asset:icon.svg', order: 30,
  });
}
```

`chat.sidebar.right` 是一个**布局容器**：平台渲染左侧 icon 列表、sidebar 外框与公共顶栏（标题、默认/半屏/最大停靠/完全展开四个宽度模式按钮、关闭；移动端隐藏宽度按钮；面板内部要几个 tabs / 视图/多列由插件自己决定）；旧槽位 `chat.rail.right` 已移除（不做兼容）。一个 surface 用 `(pluginId + surface.id)` 精确区分，同一插件可以注册多个入口。宽度模式对所有内置 tab 与插件 surface 统一生效，插件面板不需要自己处理。

**从工具卡 / 消息渲染器 / 其它组件打开 sidebar**：浏览器侧 `host.ui.openSidebar(target, payload?)` 可打开一个 `chat.sidebar.right` surface（**支持跨插件**）：
- `target`：surfaceId 字符串 = 当前插件自己的 surface；`{ key, surfaceId }` / `{ pluginId, surfaceId }` = 跨插件定位（目标 surface 必须在当前会话已注册/可用：目标插件在 `config.plugins` 中，或 surface 声明 `activation:'always'`）
- `payload`：普通 JSON / 内存对象，经面板 `host.sidebar.payload` 原样传入（不要传 DOM/函数）；rail 图标打开时 payload 为 `undefined`
- 同一 surface 再次 `openSidebar` 递增 `activationKey`（面板重挂，可按 payload 重新定位）；用户点 rail 打开时没有 payload
- 返回值 `Promise<{ ok, reason?, message? }>`：`reason` ∈ `invalid_target | no_chat_view | surface_not_found | unhandled`；失败时调用方可以忽略，**平台会自动显示一条 info 弱提示**（不依赖插件自己处理）
- 仅会话页（`ChatView`）有效；管理页等无侧栏上下文返回 `no_chat_view`（`host.ui` 对象在所有浏览器挂载点都存在；`host.sidebar` 只在 sidebar 面板挂载点注入）
示例：A 插件工具卡 → `host.ui.openSidebar({ key:'preview', surfaceId:'preview.rail' }, { temporary:true, path, title })` → 预览面板从 `host.sidebar.payload` 打开临时预览（不写入持久列表）。

**插件 UI 图标引用（`PluginIconRef`）**：所有带 `icon` 字段的插件 UI（`surface.icon`、`ui.page` / `ui.directory` 的 `icon`、`ToolbarActionDefinition.icon` 与 `menu.items[].icon`、以及 `slot.icon`）统一支持两种写法：
① 平台 `AppIcon` 已知图标名（如 `templates`、`tools`、`sessions`、`bell`、`settings`，以 `AppIcon.vue` / `KNOWN_RAIL_ICONS` 为准）；
② `asset:<web 下相对 .svg>`（如 `asset:icon.svg`）引用插件自带的单色 SVG（`web/icon.svg`），宿主以 CSS mask + `currentColor` 渲染，自动跟随文字颜色与明暗主题（插件自带图标的首选方式，不依赖平台图标库）。
`asset:` 引用在注册时严格校验：非空相对路径、`.svg` 扩展名、不得越界、文件必须存在于 `web/`，否则注册项进 `rejected`；前端统一由 `components/ui/PluginIcon.vue` 渲染（AppIcon 名 → `AppIcon`；`asset:` → CSS mask + `currentColor`）。rail 缺省或未知时回退渲染 `title` 首字。`toolCard` / `messageRenderer` / `kind:'custom'` 的组件本身可以任意 DOM/SVG，不受此图标字段限制；插件空间 slot 的 `icon` 由宿主插件消费（平台只校验/透传）。

**activation**：平台空间槽位、工具卡、session headerAction 可声明 `activation: 'plugin' | 'always'`（缺省 `plugin`）。`plugin` 按插件是否在该会话/agent 的 `config.plugins` 里过滤；`always` 跳过会话启用列表，所有会话都挂载，但插件 registry 未装载 / kill switch 时仍然没有贡献（总闸优先）。插件空间槽位与 global headerAction 不接受 activation。

**完全 DOM 逃逸**：插件可以直接修改 `document`、向 `document.body` 等处挂悬浮窗/浮层（平台不设沙箱或 overlay root API）。约定：平台 DOM 结构不保证稳定（Vue 重渲染/改版可能让补丁失效）；插件必须自己清理加的节点、监听器、定时器，做好样式隔离并跟随主题 CSS 变量，不破坏平台控件/事件；`mount` 返回的清理函数仍会在槽位/面板关闭时被调用。

`register(host)` 在插件装载期（server 进程）执行，拿到与 server facet 同源的 host（可调 `ui` / `session` / `global` / 能力面；`http.route` 在此阶段会被拒绝）；它注册的是「浏览器要装什么」。浏览器随后按注册表动态 import `web/<component>.js` 并调用 `mount(el, host)`，即下面这段：

```js
export function mount(el, host) {
  const title = document.createElement('h2');
  title.textContent = `plugin ${host.pluginId}`;
  el.append(title);

  const off = host.data.subscribe(({ name, data }) => { /* worker 下行事件 */ });
  host.api.get('/stats').then((v) => console.log(v));
  const fullUrl = host.url('/agents');   // 生产 '/web/agents'，开发 '/agents'
  // 需要触发插件逻辑：调插件自己的 server HTTP（host.api.post(...)），
  // 由 server facet 转发到 worker；浏览器侧没有 host.data.emit。
  // host.api.post('/run', { ... });

  return () => { off(); el.replaceChildren(); };   // 必须返回清理函数
}

// kind:'command' 的入口：导出 run(host) 而不是 mount；可完全 DOM 逃逸（示例）
export async function run(host) {
  const el = document.createElement('div');
  el.textContent = `command for session ${host.sessionId || '(global)'}`;
  document.body.appendChild(el);
  // 插件自己负责清理；长期任务不要阻塞宿主
  setTimeout(() => el.remove(), 3000);
}
}
```

**硬约束**：

- `host.pluginId` 是完整 npm 包名，`host.key` 是插件内部 key；`host.api.*` 自动把请求拼到 `/api/p/<key>` 前缀，只有自己拼跨插件 URL 时才用 `host.key`
- 产物必须是**原生 ESM**，且**不含裸说明符**（浏览器没有 import map，`import 'vue'` 只会在挂载时失败）
- 不得 import node 内建；不得写全局 CSS 选择器、不得 teleport 到 `el` 之外
- 所有 DOM 落在 `el` 之内；边界两侧只交换普通 JSON / 回调 / DOM 节点
- 想用框架可以自带运行时，但**不要 bundle 一份宿主已有的框架副本**（两边不共享实例）


### 2.6 当宿主：怎么消费别人注册的槽位

你的页面想把"某块区域"交给别的插件渲染时，不需要任何新 API：

```js
// ① server 侧：如果这块区域是你的，你只声明它属于你（可选，纯文档性）
//    真正需要的是提供方注册 —— 那是别人的事

// ② web 侧：拉全局扩展点 → 过滤你的槽位名 → 用注册项自带的 url 动态装载
const exts = await (await fetch('/api/extensions')).json();
const mine = (exts.surfaces ?? [])
  .filter((s) => s.slot === 'im.channel.create')
  .sort((a, b) => (a.order ?? 100) - (b.order ?? 100));

for (const s of mine) {
  try {
    const mod = await import(s.url);            // ← url 由服务端给，别自己拼 /plugins/<key>/web/...
    const dispose = mod.mount(container, { done(), cancel(), fail(msg) {} });
  } catch (err) {
    container.textContent = `组件加载失败：${err.message}`;   // ← 一个提供方崩，不能把宿主页打白
  }
}
```

三条硬约定：

1. **装载地址只用 `url`**：`/plugins/<key>/web/<file>.js` 这条规则只许存在于服务端
2. **失败隔离**：`try/catch` + 区块内错误文案；其余区块照常
3. **卸载归你**：离开页面 / 弹窗关闭 / `plugin reload` 后重拉时，调 `mount` 返回的清理函数

槽位名两空间（平台空间闭合 / 插件空间 `<key>.<name>`，`chat` 与 `__core__` 是保留前缀）见 `plugins-runtime.md`。


## 3. 宿主能力面（按装载点）

**不是所有 facet 都拿同一份 host。** 实际运行时的四种宿主对象：

| 宿主 | 提供方 | 能用什么 |
|---|---|---|
| **Server host** | `server/index.js init(host)` 与 `web/index.js register(host)`（都在 server 进程） | 8 个能力面 + `serverConfig` + `events` 告警占位 + `dataDir` + 注册面 `ui` / `http` / `methods`（`web register` 阶段 `http.route` 被拒） |
| **Worker bridge host** | `worker/index.js init({ bridge, log })` | 只有 `{ bridge, log }`；bridge：`emit` / `log` / `registerMethod` / `call`；没有 db / bus / services / dataDir 等能力面；需要时让 server facet 提供反向方法，用 `bridge.call` 调 |
| **Extension bridge** | `extension/index.js init(pi, { bridge })` | pi 原生 API（工具 / 命令 / 钩子）+ `{ bridge }`（同上四个方法）；同样没有能力面 / dataDir |
| **Browser host** | `web/<component>.js mount(el, host)` | `pluginId` / `key` / `sessionId` / `data` / `api` / `ui` / `route?`（页面挂载点）/ `toolCard?` / `messageRenderer?` / `theme` / `log` |

**Server / web register 的 host（8 个能力面 + 1 出口 + 1 目录）**

| 面 | 方法 |
|---|---|
| `sessions` | `call` · `get` · `list` · `status` · `hasRow` · `subscribe` · **`ensure`** · **`systemEvent`** · 管理：`detail` · `find` · `update` · `restart` · **树与 fork：`tree` · `navigate` · `fork`** |
| `agents` | `list` · `get` · `update(id, patch)` · **`create(input)`**（与 `POST /api/agents` 同契约：`name` / `workspacePath` / `model` 必需；建 workspace 目录 + normalize `config`，返回 `AgentDTO`） |
| `db` | `migrate(name, ddl)` · `query(sql, params?)`（读写都开放，走审计日志）。**默认不要用它建表/存插件数据：优先 `host.dataDir` 自管；确有特殊需求才 `migrate` 建带前缀表（README 写明理由）** |
| `lifecycle` | `onSessionCreated(fn)` · `onSessionDisposed(fn)` · `runtime()`（运行态快照，**纯数据不是句柄**） |
| `bus` | `declare(topic, { declaredBy })` · `publish` · `publishAndWait` · `subscribe` · `topics()` —— 插件间广播（0..n、无业务返回值），前缀必须是本插件 key |
| `services` | `provide(name, fn)` · `call(name, payload)` · `list()` · `namespaces()` —— 插件间定向调用（恰好 1 个提供者、返回业务数据、错误外抛、无会话上下文） |
| `actions` | `define({ '<action>': { params, handler, reverse?, scope?, service?, tool?, http? } })` —— 一份 handler，四个投影（见 §3.0） |
| `attachments` | `upload({sessionId, bytes, mimeType, filename?})` · `resolvePath(sessionId, name)` —— 附件存取，不给 store 句柄 |
| `serverConfig` | `get()` · `patch(partial)` —— 读写 `~/.pi/server/config.json`（与 `GET/PUT /api/config/server` 同一份文件；`patch` 浅合并并返回合并结果，`workspaceRoot` 不落盘） |
| `events`（出口） | `emit(name, data)` —— 仅 worker 侧可用；server 侧调用只记 warn |
| `dataDir` | 插件私有可写目录绝对路径（`plugin-data/<id>`，已创建）；**插件数据的默认去处**（状态/台账/缓存都放这里，自己维护文件）；不要写 `dir`；无特殊需求不要在平台库建表 |
| 注册面 `ui` / `http` / `methods` | `ui.page` / `slot` / `headerAction` / `toolCard`；`http.route`；`methods.handle`（反向方法）；旧写法 `global.*` / `session.*` 仍可用 |
| `url(path?)`（浏览器侧，所有挂载点通用） | 拼全站地址（自动带 SPA base，保留 query/hash；已带 base 幂等；空/非法返回 base 根） |
| `ui`（浏览器侧，`PluginWebHost`，所有挂载点通用） | `navigate(path)` · `toast` · `sheet` · `openSidebar(target, payload?)`（跨插件；仅会话页有效；返回 `Promise<{ok,reason?,message?}>`，失败平台自动弱提示）；浏览器 host 另有 `data.subscribe`（仅下行，无 emit）、`api.get/post/put/del/blob`、`theme.get/subscribe`、`log`、`route?`（页面挂载点：`basePath/path/subpath/query/subscribe/go/href`）、`sidebar`（仅 sidebar 面板上下文 `surfaceId/payload/activationKey`）、toolCard 专属 `call/subscribe/shell`、messageRenderer 专属 `snapshot` |

**Worker / extension bridge 的方法**

| 方法 | 说明 |
|---|---|
| `bridge.registerMethod(name, fn)` | R5 正向方法，全名 `<key>.<name>`；handler 收到 `(params, { sessionId })` |
| `bridge.call(method, args?)` | 调反向方法（master 侧动作 reverse / `host.methods`）；`source` 由 bridge 注入为插件 key，插件无法伪造 |
| `bridge.emit(name, data)` | 下行插件事件 → SSE `event: plugin` → 浏览器 `host.data.subscribe`（无回执、可丢；仅 worker/extension 发） |
| `bridge.log(level, message, extra?)` | 写进平台 worker 日志（带 pluginId / key） |

- 每个注册 / 订阅都返回**退订函数**（平台卸载时也会统一撤，但你自己的资源要自己清）
- `sessions.call` 是唯一调用口：`prompt` / `abort` 这类平台方法与插件正向方法形状相同；**`sessionId` 永远由你给**（平台不提供"选会话"）
- `sessions.ensure` 是"取一个可用会话"（新建 / 懒恢复 / 目标无效抛错），`sessions.systemEvent` 是"把一条非用户消息交给会话"（信封由**内核**拼，你不要自己拼 `<system-event>`）
- `sessions.tree` / `navigate` / `fork` 与 HTTP 路由**同一份实现**，失败语义一致：`navigate` 在流式中抛错、`fork` 在"分叉点之前没有对话"时抛错。三者都跨 worker（leaf 只在 pi 内存里）与 DB（fork 建行 + 血缘 + 附件），**不要自己拼**
- **持久化默认用 `host.dataDir`（自管插件数据文件），无特殊需求不要在平台库建表**；只有确有特殊需求（事务/联合查询/大量结构化查询等）才用 `host.db.migrate` 建带插件前缀的表（并在 README 说明理由）；除 `db.migrate` 建表之外，别碰平台表
- **工具与 skill 不需要"注册到某个 agent"**：插件对该会话生效，它们就自动注入；插件的 `server` / `web` facet 是全局的，不受 agent 开关影响；`worker` / `extension` facet、skills、动作 `tool` 面受 `AgentConfig.plugins` 控制

## 3.0 一份 handler，几个暴露面（`actions`）

面向 agent / 别的插件 / 外部的**同一个行为**，只写一份 handler，用五个独立字段声明它怎么被暴露：

```js
host.actions.define({
  'task.create': {
    params: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'] },
    handler: async (params, ctx) => { /* ctx.sessionId 是调用方会话；ctx.caller 是调用方身份 */ },
    reverse: true,        // 默认 true：注册 <key>.task.create（自己 worker 能调）
    scope: 'own',         // 默认 own：只有 owner 的 worker 能调；'public' 才跨插件
    service: false,       // 默认 false：true 则进 host.services 目录（别的插件能 call）
    tool: null,           // 默认 null：给了就自动注册成 pi 工具（模型可见）
    http: null,           // 默认 null：给了就挂 POST /api/p/<key>/<path>（外部可达）
  },
});
```

| 字段 | 缺省 | 谁会看到 | 漏了的后果 |
|---|---|---|---|
| `reverse` | **`true`** | 自己插件的 worker | 工具/接缝静默调不通 |
| `scope` | `'own'` | 只约束 `reverse` 的来源 | 别的插件调不通（会**明确报** `unknown method`） |
| `service` | `false` | 别的插件的 server facet | `unknown service`（明确报错） |
| `tool` | `null` | 模型 | 模型没有这个工具（会被 `tool_search` 也搜不到） |
| `http` | `null` | 外部客户端 | 404 |

默认值不是随手定的：**漏了会静默坏的面默认开，漏了会明确报错的面默认关。**

两种"必须知道"的约束：

- `tool` 存在 ⇒ `reverse !== false`（工具在 worker 里跑，只能经反向方法回到 handler）；`http` **不依赖** `reverse`（主进程直调 handler）
- `deferred`（缺省 `exposure`）的工具**必须**配 `tool_search`，否则模型完全看不见它 —— 平台会在 spawn 时 warn。`deferred` 工具禁止配 `promptSnippet` / `promptGuidelines`（激活会重建 system prompt、破前缀缓存）

工具名缺省 `<key>__<action 点→下划线>`，`namespace.name` 的 namespace 缺省就是 `<key>`。重名时平台**不注册 + warn**（pi 自己的工具表是静默先到先得，这里反过来：可发现、不改名）。

**一个工具多个 mode 也能绑动作**：约束只是「一个工具 ↔ 一个动作」，不要求「一个动作只做一件事」。
声明一个 dispatcher 动作 + `tool.name` 覆盖派生名即可（`scheduler` 的 `schedule_task`、
`webhook` 的 `manage_webhook` 都这么做 —— handler 内部转调同一份 `api`，不是第二份实现）。
判据是**参数是否共享**：共享就聚合（模型少一次判断），不共享就拆成多个动作。

**什么时候手写 `pi.registerTool`**：工具完全在 worker 内完成，不需要主进程状态 / 跨插件 / 会话外信息。

**什么时候用 action、什么时候用 worker/extension facet**：

- 优先 `actions.define({ tool })`：server 已知、需要工具 / 反向 / service / HTTP 多面复用、执行依赖主进程 DB / 其他插件 / 会话信息。
- 放 worker/extension facet：纯 worker-local 逻辑、pi 原生工具/命令/钩子、多模态结果、插件自己的长生命周期资源。
- 不适合 action 的场景：需要 GET / `:param` / `*` / SSE / 二进制等复杂 HTTP（用 `host.http.route`）、需要广播/事件/生命周期（用 `host.bus` / `host.lifecycle`）、按会话动态能力、纯内部函数。
- worker/extension facet 只有 bridge：需要 server 能力或写 `dataDir` 时，由 server facet 注册反向方法 / action，worker 侧 `bridge.call('<key>.<method>', [...])`；跨 reload 状态放 `dataDir`（默认）/ `sessions`（特殊需求才 DB），handler 幂等。

## 3.0.1 要广播还是要调用（`bus` vs `services`）

两个面都跨插件，但分工只有一句话：**返回值是元信息 → `bus`；返回值是数据 → `services`。**

| | `bus`（广播） | `services`（调用） |
|---|---|---|
| 定向 | 否（0..n 订阅者，谁接谁接） | **是**（恰好一个提供者） |
| 返回 | `{ delivered }` / `{ handled, failed }` —— **handler 返回值被运行时丢弃** | 业务数据（`notifications.unread` → `7`） |
| 缺了 | 正常态（`delivered: 0`） | **错误**（`unknown service`） |
| handler 抛错 | 吞掉，只计入 `failed` | **抛给调用方** |
| 声明方式 | `bus.declare(topic, { declaredBy })` | `services.provide(name, fn)` 或动作的 `service: true` |
| 命名 | `<key>.<类别>`（如 `scheduler.run.failed`） | 短名，宿主补全成 `<key>.<资源>.<动作>`（如 `scheduler.task.list`） |

### 三条硬规则

1. **topic / 服务名前缀 MUST 是本插件 key**（`piServer.key`） —— 声明权与所有权因此天然一一对应，冒名不可能
2. **owner 双向受控**：`declaredBy: 'publisher'` 的 topic 只有声明者能 `publish`（防冒名），任何插件能 `subscribe`（广播）；`declaredBy: 'subscriber'` 的 topic 只有声明者能 `subscribe`（防抢单），任何插件能 `publish`（能力地址）
3. **事件处理器里不要做等待型工作** —— `publishAndWait` 会等最慢的订阅者（head-of-line block），重型逻辑应该由订阅方自己起异步任务，或改用 `services.call`

### 一个常见误用

```js
// ✗ 想通过事件把数据带回去 —— 返回值会被丢弃
host.bus.subscribe('x.y', () => ({ unread: 7 }));

// ✓ 要数据就声明一个服务
host.services.provide('unread', () => 7);
const n = await host.services.call('notifications.unread', {});
```

**订阅不存在的 topic 不是错**：`subscribe` 返回 `state:'pending'`，等对方装载后自动生效（插件装载顺序是目录扫描顺序，不可依赖）。反向：`services.call` 到未提供的名字是**错误**，调用方必须处理。

## 3.1 主题：只用平台承诺的 CSS 变量

插件 web 面的 `el` 祖先链上一定有平台 CSS 变量，暗色自动切换。**不要写死颜色，也不要猜变量名** —— 猜错时 `var(--x, #fff)` 不报错、静默走 fallback，表现就是"暗色下这一块永远白底"（`plugin check` 会报 `theme-var-unknown`）。

| 类别 | 变量 |
|---|---|
| 背景 / 表面 | `--bg` `--surface` `--surface-raised` `--surface-subtle` `--surface-hover` |
| 文字 | `--text` `--text-secondary` `--text-tertiary` |
| 描边 | `--border` `--border-subtle` `--border-strong` |
| 主色 | `--accent` `--accent-hover` `--accent-ink` `--accent-soft` |
| 语义 | `--success(-soft)` `--warning(-soft)` `--danger(-hover/-soft)` `--on-error` |
| 其它 | `--focus` `--shadow-soft` `--shadow-raised` `--radius-sm/md/lg` `--font-sans` `--font-mono` |

清单的权威来源：`packages/core/src/plugins/constants.ts` 的 `PLATFORM_THEME_VARS`（与 `apps/pi-agent-web/src/style.css` 同步）。`host.theme.get()/subscribe()` 只在"给画布/图表定色"这类拿不到 CSS 的场景用。

## 3.2 边界：契约只承诺"什么一定发生"

平台对插件有五类约束，硬软程度**故意不同** —— 判据是"这条约束限制的是确定性，还是自由度"：

| 约束对象 | 该不该硬 | 现状 |
|---|---|---|
| 能力面（能拿到什么） | 硬：少、带类型、带版本 | server / web register host 8 个面 + `serverConfig` + `dataDir`；worker / extension bridge；浏览器 `PluginWebHost`（含所有挂载点 `url` + 页面 `route`）；vendored 类型 |
| 生命周期（何时存在） | 硬：作者能依赖才能做产品 | 装载/卸载四步、`?v=` 破 ESM 缓存 |
| 资源回收（干了什么） | **该硬，目前半自愿** | 注册面有 disposer 账本；`mount()` 里的 DOM / 样式 / 监听只能靠插件返回的清理函数 |
| 构图形态（长什么样） | 软 | 槽位只给容器，画什么由插件决定 |
| 代码隔离（能不能干坏事） | 不在程序内 | 见下 |

三条判据（判断一条约束该不该写进契约）：

1. **能否机械校验** —— 不能校验的约束只是愿望（`plugin check` 能查的才写）
2. **约束的是确定性还是自由度** —— 约束确定性（时机、容器、卸载）不花代价；约束自由度（只能画成抽屉）会削掉产品形态
3. **坏事之后能否归因 + 一键撤销** —— 决定要不要"提前禁止"

**信任边界在程序之外**：插件是用户自己装的可信代码，运行时不提供沙箱，也不打算提供 ——
可信度治理属于分发侧（市场、代码扫描、签名）。程序只承诺"坏了收得回来"：前端是无状态的，
**停用插件 + 刷新页面**即可回到干净态。注意"刷新"是必须的一步：已 `import()` 的模块、
已挂载的 DOM、注入到 `<head>` 的样式都不会因为后端不再发资源而消失。

**`web` facet 不绑定框架**：`mount(el, host)` 只交换 DOM 与普通数据，宿主换框架插件不用改。
宿主自带 Vue，可作为**可选**便利层复用（省一份 runtime、能复用平台组件），但不写进契约 ——
契约一旦要求"导出 Vue 组件"，所有插件就被锁进宿主的框架版本。

### 框架选型（若将来给插件提供组件层：Vue）

| 判据 | Vue 3 | React 18/19 |
|---|---|---|
| 运行时能否共享一份 | 可以（`createApp` 是纯函数，无全局钩子状态） | 可以，但双实例后果严重（hooks / context 失效） |
| 不构建能否写组件 | ✅ 运行时模板编译（`createApp({ template })`） | ❌ 离开 JSX 只能手写 `h()` |
| 卸载是否干净 | `app.unmount()` 同步清 DOM | `root.unmount()` 同样可行，effect 清理仍靠自觉 |
| 能否复用宿主组件 | ✅ 同框架 | ❌ 只能拿 DOM 或重写 |

叠加两条既有约束 —— 宿主已发 Vue（复用 0 额外字节）、`web` facet 只收**编译产物**（浏览器没有 import map，
也不给框架运行时）—— React 在这个场景只剩生态优势，而插件作者主要是本机用户与 agent，生态权重低。

### web facet 与 npm 依赖

server / worker / extension facet 跑在 Node 里，可以 `import` 任意 npm 包（`plugin add` 会装进插件目录）。
**web facet 跑在浏览器**，平台只给一个 `import()` 的加载点、没有 import map，所以产物必须是**不含裸说明符的原生 ESM**
（`plugin check` 会拦 `web-bare-specifier` / `web-node-builtin` / `web-cjs`）。

三条路线：① 重活放服务端（推荐，例：二维码在渠道 server facet 渲染成 data URL）；② 作者自带构建把依赖内联；
③ 同目录相对模块互相引用。**平台不提供 import map** —— 那会把第三方库版本塞进平台契约。

### `web-src/` 子项目：需要 npm 依赖时的标准布局

非 bundle 插件把前端源码放在插件目录的 `web-src/`（它有自己的 `package.json`），产物进 `web/`：

```
plugins/<id>/
├── package.json          ← 只写 **server 侧**依赖（plugin add 会 npm install 到这里）
├── server/index.js
├── web-src/              ← 源码（TS / npm 依赖随你；不要往插件根 package.json 塞构建工具）
│   ├── package.json      ← 必须有 "build" script，把产物写进 ../web/
│   └── src/page.ts
└── web/page.js           ← 产物（平台只认这里；`plugin check` 递归校验、拦裸说明符）
```

```bash
# 在插件仓里构建（平台仓不替插件编译）
npm run build        # 官方插件：bundle server/web/extension facet → 原生 ESM
npm run build:web    # 本机插件：web-src/ → web/
```

约定只有一句「`web-src/package.json` 有 `build` script 且产物落到 `../web/`」，工具链随意（esbuild / vite / rollup）。
**平台不替第三方插件编译**（官方插件由 bundled-plugins 仓的 `build-plugins.mjs` 编）：否则 esbuild 会从 devDependency 变成运行时依赖，
还要处理别人的 tsconfig / alias / target。

两个必须知道的点：

- 懒加载的嵌套产物**不带**入口的 `?v=<mtime>` → 大库文件名带版本（`vendor/echarts-5.5.0.js`）
- `plugin add` 会在插件目录里 `npm install`，所以**构建依赖别写进插件根的 `package.json`**

## 4. 类型：vendored 文件，不走 npm

```bash
pi-server plugin check .     # 写入 types/plugin-types/{index.d.ts,web.d.ts,tsconfig.hint.json}
```

作者的 `tsconfig.json`：

```json
{ "compilerOptions": { "paths": { "@shinexsf/pi-plugin-types": ["./types/plugin-types/index.d.ts"] } } }
```

写法：

```ts
import type { PluginDefinition } from '@shinexsf/pi-plugin-types';
export default { init(host) { /* ... */ } } satisfies PluginDefinition;
```

类型有两种等价获取方式：插件仓可在 devDependencies 里引用公开的 `@shinexsf/pi-plugin-types`（与 `@shinexsf/pi-server` 同版本锁步、types-only），或直接使用 `plugin check` 写入的 `types/plugin-types/` vendored 文件；`plugin check` 会校验类型版本，防止照着过期类型写。运行期仍然禁止 import 它（非 `import type` 会被拒绝）。

`plugin-types` 是 **types-only**：它没有任何运行期导出。产物里出现 `import '@shinexsf/pi-plugin-types'`（非 `import type`）会被 `plugin check` 拒绝。

## 5. 自查与调试

```bash
pi-server plugin check <dir>     # 入口存在 / ESM / 说明符 / web 产物 / 类型版本
pi-server plugin list            # id / key / version / source(npm|local) / status / facets / dir
pi-server plugin reload          # 让运行中的 server 重装插件（不重启）
pi-server plugin disable <id>    # 停用（保留数据）
pi-server plugin remove <id>     # 卸载（删登记；--purge 才删安装目录，数据表保留）
```

REST：

| 端点 | 看什么 |
|---|---|
| `GET /api/plugins` | 所有插件的状态、facet 探测结果 |
| `GET /api/plugins/<key>/extensions` | 你注册了什么，**以及被拒了什么**（`rejected` 带原因）；`<key>` = `piServer.key` |
| `GET /api/extensions` | 全局页面（已带导航字段） |
| **`GET /api/runtime/interop`** | **你声明/订阅的 topic 与提供的 service 在不在表里**（谁在听、有没有 pending、有没有人提供） |
| `GET /api/sessions/:id/extensions` | 该会话的槽位 / 工具卡 / 顶栏动作 / 消息渲染器（含 activation 过滤结果） |
| `GET /api/p/<key>/...` | 你自己的端点 |

生效时机：**server facet 立即**（`plugin reload` 或 registry 变化）；**`web/index.js register` 的 UI 注册元数据也立即**（它在 server 进程执行）；**worker / pi 扩展 / skills / 动作 tool 描述符等下次 spawn**；**浏览器刷新**（`?v=rev` 自动破 ESM 缓存）。

## 6. 打包与分发

- **第三方**：自己编译 web 产物（平台不替你编译），发布 `.js`
- **官方插件**：在独立插件仓（bundled-plugins）由 `scripts/build-plugins.mjs` 编译成 `web/*.js` 后发布；platform 包不再携带插件
- 安装：本地目录 → `pi-server plugin add <dir>`；**没有**网页安装入口

## 7. 已知坑

| 症状 | 原因 |
|---|---|
| 插件列表里没有、也没有报错 | 插件必须登记到 `pluginsDir` 的 `registry.json`（`plugin install` / `plugin add`）；实例读的是别的 `PI_SERVER_PLUGINS_DIR` 时看不到 |
| `degraded`：`apiVersion` 不匹配 | `package.json` 的 `piServer.apiVersion` 与平台不一致（版本号写对了才能被装载） |
| `degraded`：`key` 缺失/非法/冲突 | 必须在 `package.json` 的 `piServer.key` 声明合法内部 key；同 key 冲突时按 registry 顺序先登记先占，后者被判 degraded（reason 写明 owner） |
| 注册项进了 `rejected` | 重名 / 未定义槽位 / `*` 位置不合法 / web 入口文件不存在 / `asset:` 图标缺失、越界或非 `.svg` —— 原因字段写清了 |
| 插件图标显示成首字或告警图标 | rail 缺省/未知回退 `title` 首字；非 asset 的未知 `icon` 会走 `AppIcon` fallback | 用插件自带 `web/icon.svg` + `icon: 'asset:icon.svg'`（首选）或平台 `AppIcon` 已知名；检查 `/api/plugins/<key>/extensions` 的 `rejected` |
| 改了代码没生效 | 插件**代码**变化不会被文件监听捕获，跑 `pi-server plugin reload`；worker/pi 扩展还要等下次 spawn。浏览器侧的 `web/*.js` 不用管缓存（`?v=<rev>` 自动变），但要刷新页面才会重新挂载 |
| 改了代码没生效（**dev 实例**） | `plugin reload` 这条 CLI **默认打打包实例**，不是你的 dev 端口 —— dev 要 `curl -X POST :3000/api/extensions/reload`（或重启 dev）。官方/本机插件的 `server` facet 跑的是**构建产物**，改 `server/src/*.ts` 后在对应插件仓重新构建（官方仓 `npm run build` / 本机仓 `npm run build:web`），否则旧代码会拿新签名静默失败 |
| 发布了事件但对方没收到 | 先看 `/api/runtime/interop`：① topic 不在表里 = 你没 `declare`（或前缀不是自己 key → `invalid-topic`）；② 你在表里、订阅数 0 = 没人订阅（正常态）；③ 对方侧 `pending > 0` = 它比你先装载，等你 `declare` 后自动接上 |
| `services.call` 抛 `unknown service` | 名字是 `<提供方 key>.<名字>`；`provide` 写短名（宿主补前缀），`call` 必须写全名。提供方停用后立刻变 `unknown service`（这是验证撤销是否归零的最快办法） |
| 页面白屏、导航有项 | web 产物 404：检查 `web/<component>.js` 是否真的存在（`plugin check` 会红） |
| 详情页白屏，报 `undefined … 'params'` | **平台不给 `mount()` 传路由参数**：签名只有 `(el, host)`。页面注册成 `/x/:id` 后，id 要自己从 `location.pathname` 取最后一段（`new` 之类特殊值自己约定）。typecheck 拦不住（模块导出边界是 `any`） |
| 顶层注册了东西 | 约定是顶层保持零副作用、注册只发生在 `init()` / `register()`（平台已不作 `registrationCount` 断言拦截，但 reload 会重复执行顶层，容易造成重复注册或脏状态） |
| 暗色下输入框/按钮还是白底 | 用了不存在的 CSS 变量名（fallback 生效）。改用「3.1 主题」表里的变量，`plugin check` 会告警 |
| 工具/skill 在该 agent 上不出现 | `agent.config.plugins` 里没有这个插件（逐 agent 开关）；`server`/`web` facet 不受它影响，所以页面还在、工具没了 |
| worker facet 里拿 `host.db` / `host.bus` / `host.sessions` 是 undefined | worker facet 运行时入参只有 `{ bridge, log }`（extension facet 只有 `(pi, { bridge })`）；能力面只在 server facet / web register 的 host 上提供。需要主进程能力请让 server facet 提供反向方法，用 `bridge.call` 调 |
| 插件详情页看不到 worker / extension 实际注册 | worker 侧注册信息平台采集不到（不做每 worker 上报）；需实际启动会话后在「会话信息 / 会话资源」面板查看。详情页的 `declared` 只是可选 `describe()` 静态声明 |
| 浏览器调用 `host.data.emit()` 报错 / 无效 | 该 API 已删除（不再有上行链路）。改为调插件自己的 server HTTP（`host.api.post(...)`），由 server facet `host.sessions.call(sessionId, '<key>.<method>', args)` 转发到 worker |
| 页面 slot/toolCard/会话动作/消息渲染器只在会话里看不到 | 确认服务端 `/api/sessions/:id/extensions` 只返回 session scope（`chat.sidebar.right` + toolCards + session headerActions + messageRenderers），插件未在 `config.plugins` 时只有 `activation:'always'` 的贡献会出现；插件空间槽位走 `/api/extensions`（global） |
| 页面注册成功但打开 404 | `ui.page` 注册时当前不校验 `web/<component>.js` 是否存在（`slot` / `headerAction` / `toolCard` 会校验）；先跑 `plugin check` 并确认组件文件在 `web/` 下 |
| 顶栏动作进了 `rejected` | 新契约必填 `kind`（`navigate/panel/modal/command/menu`）；`navigate` 仅 global 且必须有 `path`、不能给 `component`；`panel/modal/command` 必须有 `component` 且文件存在；`menu.items` 非空且不能嵌套 menu；session 注册不允许 navigate；global 动作 / 插件空间槽位不支持 `activation` |
| 会话页插件动作不出现 | 插件未在会话/agent `config.plugins` 里时只有 `activation:"always"` 的扩展点出现；`always` 仍受平台 registry `enabled:false` 总闸约束 |
| 用户消息气泡没被替换 | 检查 `messageRenderers` 是否出现在 `/api/sessions/:id/extensions`（插件启用列表 / activation）、`target` 是否为 `user-bubble`、多个渲染器时是否被更小 `order` 的规则覆盖；入口 `web/<entry>.js` 必须导出 `mount(el, host)` |
| 声明了 `skills/` 但不生效 | 目录结构必须是 `skills/<name>/SKILL.md`，且 frontmatter 有 `name`/`description`；`plugin check` 会红 |
| 只有 `skills/` 的插件被判 degraded | 老版本会（"没有 facet"）；现在 skill 也算可加载内容。若仍 degraded，看 `reason` 是不是"既没 facet 也没 skills"（skills 目录里必须有子目录）|
| 动作写了 `tool` 但模型看不见 | 缺省 `exposure: 'deferred'`，要靠 `tool_search` 才能被搜到 —— 会话的 `builtinTools` 里没勾 `tool_search` 时平台会在 spawn 日志里 warn。想常驻就用 `exposure: 'direct'` |
| 动作工具名冲突 | 平台不注册 + warn（不静默改名）。工具名缺省 `<key>__<action>`，两个插件（key 不同）不会撞，撞的多半是同一插件内手写了 `tool.name` |

## 7.1 约定与待定（摘要）

**约定**

- **facet 宿主边界**：server / web register 拿完整 8 能力面 + `serverConfig` + `events` 出口 + `dataDir`；worker `init({ bridge, log })`；extension `init(pi, { bridge })`；浏览器 `PluginWebHost`。worker/extension 需要 server 能力或写 `dataDir` 一律走 `bridge.call` 反调 server facet。
- **注册时机**：只在 `init()` / `register()` 注册，不做运行期动态注册；顶层零副作用（约定，不再有机械断言）。
- **状态与 reload**：跨 reload 状态放 `dataDir` / DB / `sessions`；反向 handler 幂等、可重建；reload/disable 视为 server facet 重启；已运行 worker 保持旧快照，期间反向调用失败按可恢复错误处理。
- **describe()**：可选、无参、无副作用、不依赖 pi/bridge、可 JSON 序列化；与 init 共用声明常量；只是展示元数据，不参与装载决策、不替代真实注册。
- **动作优先**：多面复用逻辑优先 `actions.define({ tool })`；worker-local / pi 原生 / 复杂 HTTP / 广播 / 生命周期等按上文分流。
- **查询 scope**：`/api/extensions` 只 global；`/api/sessions/:id/extensions` 只 session；插件详情 `/api/plugins/<key>/extensions` 看单插件完整贡献（worker/extension 实际注册需运行后看会话资源）。
- **浏览器事件**：仅下行 `bridge.emit` → SSE → `host.data.subscribe`；无 `data.emit`。
- **依赖**：平台不代管 pi 原生扩展依赖（无 `requires.plugins`）。

**待定**

- live worker 与 plugin reload 窗口/状态一致性（generation 路由、自动重启 worker、busy 会话延迟回收）—— 机制未定，先按约定。
- `describe()` 声明与运行期实际注册的偏差校验 —— 暂不做。

## 8. 完整参考

官方插件 `@shinexsf/plugin-authoring` 的 skill 内附示例（`plugin add` 直接可用）：

- `skills/pi-plugin-authoring/examples/hello-plugin` —— 最小集（server + web）
- `skills/pi-plugin-authoring/examples/kitchen-sink` —— 四类 facet 全景（含 `bus.declare` / `services.provide` / `actions.define`）

inline 插件通道见 `workers/session-worker/src/inline-plugins.ts`（`INLINE_PLUGINS`，目前为空 —— 唯一那条 `sendFileToUser` 已随 `im` 插件迁到动作）：它演示了"声明 → 注入"的完整形状，也是"实现方在平台代码里、且不该由 agent 开关控制"时的写法。
`admin` 是"平台代码 + 可停用"的范例：8 个动作一份 handler，四个投影全开。
