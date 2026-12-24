# pi-agent-platform

> ⚠️ **Early Development** — 此项目仍在早期开发阶段，API、架构、数据格式均不稳定，不建议用于生产环境。可能会有 breaking changes without notice。

**自托管的 agent server 平台**：基于 [pi SDK](https://github.com/earendil-works/pi) 的 server orchestrator + 插件宿主。一个 server 进程统一管理多个 agent 与会话（每 session 一个独立 worker 子进程），对内提供 HTTP / SSE / 静态托管，浏览器端与 IDE 端开箱可用；平台内核保持薄，页面、面板、顶栏动作、工具卡、渠道等一切能力通过插件接入。

## 核心特性

- **会话隔离**：每个 session 由独立 worker 子进程承载（worker pool 复用 + 按需启停），单会话异常不拖垮 server，崩溃可回收重建。
- **双前端**：Web SPA 由 server 同源托管在 `/web/`；IDE 端（JCEF 加载）托管在 `/ide/`。
- **插件化一切**：插件可带 `server` / `worker` / `extension` / `web` 四个装载点（facet）；运行期由统一注册中心收拢页面、路由、槽位、顶栏动作、工具卡、反向方法、迁移、动作等贡献。
- **会话树与 fork**：pi 会话文件本身就是树，支持切换分支与 fork，保留 `parent_session_id` 血缘。
- **配置与模板**：agents / sessions / agent 模板、模型 provider、MCP、skills、prompts、pi 原生扩展、平台插件启用列表（`AgentConfig.plugins`）统一配置。
- **动作契约**：一份 handler 投影到 HTTP、内部方法、service、agent 工具四种入口。
- **纯平台包**：`@shinexsf/pi-server` 只含平台自身，不随包分发任何插件或渠道。

## 组成

| 目录 / 包 | 说明 |
|---|---|
| [`apps/pi-agent-server`](./apps/pi-agent-server) | Hono 后端：HTTP API + SSE + worker pool + 插件宿主 |
| [`apps/pi-agent-web`](./apps/pi-agent-web) | Vue 3 浏览器端（server 静态托管在 `/web/`） |
| [`apps/pi-agent-ide`](./apps/pi-agent-ide) | Vue 3 IDE 端（JCEF 加载，server 静态托管在 `/ide/`） |
| [`workers/session-worker`](./workers/session-worker) | 每 session 一个 worker 进程，封装 pi SDK |
| [`packages/core`](./packages/core) | 会话内核：SessionRegistry / worker-pool / 宿主 API / 插件装载 / 事件总线 / services / actions |
| [`packages/event-projection`](./packages/event-projection) | pi 原生事件 → 会话 DTO 投影 |
| [`packages/plugin-types`](./packages/plugin-types) | 插件契约类型 `@shinexsf/pi-plugin-types`（types-only，与 pi-server 同版本锁步发布） |
| [`packages/cli`](./packages/cli) | `pi-server` CLI（start / stop / status / logs / plugin） |
| [`packages/*`](./packages) | 其余共享包：shared-types / api-types / ipc-protocol / sdk-integration |

## 快速开始

需要 Node.js ≥ 22.19、pnpm ≥ 11。**所有命令在仓库根执行**。

```bash
pnpm install
pnpm dev:server     # http://localhost:3000，dev 态 tsx 直跑源码，无需 build
pnpm build:web      # 构建 Web SPA 到 server 托管目录（/web/）
pnpm build:ide      # 构建 IDE SPA 到 server 托管目录（/ide/）
```

Dev server 默认监听 `http://localhost:3000`（`apps/pi-agent-server/scripts/dev.mjs` 钉死，后端改动无自动重载，改完重启 `pnpm dev:server`）；打包实例默认端口 9006（`~/.pi/server/config.env` 的 `PORT` 可覆盖）。

打开 `http://localhost:3000/web/`（首次需先 `pnpm build:web`）。

## 插件

插件与平台核心解耦，身份分两层：

- **包名（安装 / `config.plugins` / DTO）**：如 `@scope/plugin-foo`
- **内部 key（`package.json` 的 `piServer.key`）**：必填，格式 `^[a-z0-9][a-z0-9-]{0,63}$`。统一用于：
  - HTTP 路由前缀：`/api/p/<key>/...`、`/plugins/<key>/web/...`、`/api/plugins/<key>`
  - 内部方法前缀：`<key>.<action>` / `<key>.<method>`
  - namespace 与默认工具名前缀：`<key>__<action>`、默认 tool namespace `<key>`

key 自声明、非全局唯一：装载时同 key 冲突按 registry 顺序先登记先占，后者判 `degraded`；缺失/非法 key 同样 `degraded`。

装载点由插件目录存在性表达（`server/ worker/ extension/ web/`，`skills/` 是数据目录）；插件顶层零副作用、注册返回 disposer；启用列表只有一个开关 `AgentConfig.plugins`。

```bash
# 安装插件包（落到 <pluginsDir>/local-plugins/<包名>）
pi-server plugin install <pkg>

# 登记本地插件目录
pi-server plugin add /path/to/plugin

# 自检 / 列表 / 启停 / 热加载 / 卸载
pi-server plugin check /path/to/plugin
pi-server plugin list
pi-server plugin reload
```

dev 实例可把插件目录指到 `.dev-data/plugins`：`export PI_SERVER_PLUGINS_DIR=$PWD/.dev-data/plugins`。

插件作者契约（目录布局、facet、宿主 API、`actions`、`bus` / `services`、主题变量、`plugin check`）见 [`doc/architecture/pi-agent-server_plugins-manual.md`](./doc/architecture/pi-agent-server_plugins-manual.md)；装载/热加载/安全边界见 [`pi-agent-server_plugins-runtime.md`](./doc/architecture/pi-agent-server_plugins-runtime.md)。

## CLI

打包后（`pnpm pack:cli`）产出 `pi-server` 命令：

```bash
pi-server start | stop | status | logs
pi-server plugin install <spec> | add <dir> | list | enable <id> | disable <id> | check <dir> | reload | remove <id>
```

## 开发与验证

```bash
pnpm -r typecheck          # 全仓类型检查
pnpm verify:sdk            # 内核断言（无 HTTP 进程）
pnpm verify:plugins        # 插件装载面断言（扩展点 / 零副作用 / 热加载 / 账本 / 冲突）
pnpm pack:cli              # 打包 @shinexsf/pi-server（内含 check-packaged 静态自检）
node scripts/check-mermaid.mjs   # doc/ 下 mermaid 代码块校验
pnpm stop:server           # 停止 dev server（按端口精确 kill）
```

## 目录结构（简）

```
pi-agent-platform/
├── apps/                 server / web / ide
├── workers/session-worker/
├── packages/             core / event-projection / plugin-types / cli / 共享包
├── scripts/              构建、自检、验证脚本
├── doc/architecture/     架构文档总入口
└── AGENTS.md             协作与开发约定
```

## 文档

- 架构总入口：[`doc/architecture/README.md`](./doc/architecture/README.md)
- 内核边界与宿主 API：[`pi-agent-server_core-sdk.md`](./doc/architecture/pi-agent-server_core-sdk.md)
- 插件运行期 v2：[`pi-agent-server_plugins-runtime.md`](./doc/architecture/pi-agent-server_plugins-runtime.md)
- 插件作者契约：[`pi-agent-server_plugins-manual.md`](./doc/architecture/pi-agent-server_plugins-manual.md)
- 协作规则与开发命令：[`AGENTS.md`](./AGENTS.md)

## License

[MIT](./LICENSE)
