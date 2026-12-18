# pi-agent-platform

> ⚠️ **Early Development** — 此项目仍在早期开发阶段，API、架构、数据格式均不稳定，不建议用于生产环境。可能会有 breaking changes without notice。

**Server orchestrator + 插件宿主**：基于 [pi SDK](https://github.com/badlogic/pi-mono) 的通用 agent 平台。仓库根即 **platform monorepo（纯平台核心仓）**：server 通过 per-session worker pool 隔离会话，统一提供 HTTP / SSE / 静态托管；IDE / Web / IM 等客户端能力与功能模块以独立插件包接入。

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

**纯平台包**：`@shinexsf/pi-server` 不随包分发任何插件或渠道。插件全部作为独立 npm 包（或 local 目录）安装到实例的插件目录，可从私有 registry 安装官方插件。

## 快速开始

需要 Node.js ≥ 22.19、pnpm ≥ 11。**所有命令在仓库根执行**。

```bash
pnpm install
pnpm dev:server     # http://localhost:3000，dev 态 tsx 直跑源码，无需 build
pnpm build:web      # 构建 Web SPA 到 server 托管目录（/web/）
```

Dev server 默认监听 `http://localhost:3000`（`apps/pi-agent-server/scripts/dev.mjs` 钉死，后端改动无自动重载，改完重启 `pnpm dev:server`）；打包实例默认端口 9006（`~/.pi/server/config.env` 的 `PORT` 可覆盖）。

打开 `http://localhost:3000/web/`（首次需先 `pnpm build:web`）。

## 插件

插件与平台核心解耦，身份分两层：

- **包名（安装 / `config.plugins` / DTO）**：如 `@shinexsf/plugin-im`
- **内部 key（`package.json` 的 `piServer.key`）**：如 `im`，必填，格式 `^[a-z0-9][a-z0-9-]{0,63}$`。统一用于：
  - HTTP 路由前缀：`/api/p/<key>/...`、`/plugins/<key>/web/...`、`/api/plugins/<key>`
  - 内部方法前缀：`<key>.<action>` / `<key>.<method>`
  - namespace 与默认工具名前缀：`<key>__<action>`、默认 tool namespace `<key>`

key 自声明、非全局唯一：装载时同 key 冲突按 registry 顺序先登记先占，后者判 `degraded`；缺失/非法 key 同样 `degraded`。

### 官方插件

`@shinexsf/plugin-*`（admin / architecture / hello-bundled / im / notifications / plugin-authoring / scheduler / webhook）在独立插件仓库构建并发布到私有 verdaccio；平台仓库不包含它们的源码。渠道与自用插件也在独立仓库维护。

```bash
# 安装官方插件（落到 <pluginsDir>/local-plugins/<包名>）
pi-server plugin install @shinexsf/plugin-im

# local 插件目录登记
pi-server plugin add /path/to/plugin

# dev 实例记得把插件目录指到 .dev-data/plugins
export PI_SERVER_PLUGINS_DIR=$PWD/.dev-data/plugins
```

插件作者契约（目录布局、facets、宿主 API、`actions`、`bus` / `services`、主题变量、`plugin check`）见 [`doc/architecture/pi-agent-server_plugins-manual.md`](./doc/architecture/pi-agent-server_plugins-manual.md)；装载/热加载/安全边界见 [`pi-agent-server_plugins-runtime.md`](./doc/architecture/pi-agent-server_plugins-runtime.md)。

## 开发与验证

```bash
pnpm -r typecheck          # 全仓类型检查
pnpm verify:sdk            # 内核断言（无 HTTP 进程）
pnpm verify:plugins        # 插件装载面断言（扩展点 / 零副作用 / 热加载 / 账本 / 冲突）
pnpm pack:cli              # 打包 @shinexsf/pi-server（内含 check-packaged 静态自检）
node scripts/check-mermaid.mjs   # doc/ 下 mermaid 代码块校验
pnpm stop:server           # 停止 dev server（按端口精确 kill）
```

发布、升级与容器打包态验证流程由私域运维文档 / skill 维护（不随本仓库分发）。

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
- 平台拆分、插件契约、打包分发详见 `doc/architecture/` 各子模块
- 协作规则与开发命令：[`AGENTS.md`](./AGENTS.md)

## License

[MIT](./LICENSE)
