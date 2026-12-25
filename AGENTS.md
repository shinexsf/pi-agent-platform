# pi-agent-platform

仓库根即 platform monorepo（纯平台核心仓，不含插件）。Server 是 pi SDK 的 orchestrator + per-session worker pool + 插件宿主，通过 IDE / Web / IM 等前端接入。

- 架构文档总入口：[`doc/architecture/README.md`](doc/architecture/README.md)（改代码前先读对应子模块；公开现状文档，自包含）
- 技术栈：Node.js + hono + pi SDK + child_process worker pool

## 目录

```
apps/
  pi-agent-server/     Hono + SSE + worker-pool + 插件宿主后端
  pi-agent-web/        Vue 3 浏览器端（server 静态托管 /web/）
  pi-agent-ide/        Vue 3 IDE 端（JCEF，server 静态托管 /ide/）
workers/session-worker/ 每 session 一个 pi SDK worker 进程
packages/
  core/                SessionRegistry / worker-pool / 宿主 API / 插件装载 / bus / services / actions
  event-projection/    pi 原生事件 → 会话 DTO 投影
  plugin-types/        插件契约类型 @shinexsf/pi-plugin-types（types-only，同版本发布）
  ipc-protocol/        master↔worker IPC 类型 / 方法注册表
  sdk-integration/     worker 与 pi SDK 适配层
  shared-types/        跨包共享类型 + 插件 key 校验（PLUGIN_KEY_RE / isValidPluginKey）
  api-types/           REST API DTO
  cli/                 pi-server CLI
scripts/               构建/自检/验证脚本（build-cli / check-packaged / pack-manifest / verify-* / check-mermaid / stop-server）
```

## 快速开始

需要 Node.js ≥ 22.19、pnpm ≥ 11；命令在仓库根执行。

```bash
pnpm install
pnpm dev:server     # http://localhost:3000（tsx 直跑源码，无 watch；NODE_ENV=development）
pnpm stop:server    # 按端口精确停 3000（其他端口用 --port=N）
pnpm build:web      # 构建 Web SPA → apps/pi-agent-server/public/web
pnpm build:ide      # 构建 IDE SPA → apps/pi-agent-server/public/ide
```

- dev 端口固定 3000；打包实例默认端口 9006（`~/.pi/server/config.env` 的 `PORT` 可覆盖）
- 改后端（server / packages / worker）→ 重启 `dev:server`
- 改 web 前端 → `pnpm build:web` 后刷新；改 ide 前端 → `pnpm build:ide` 后 IDEA 刷新 JCEF
- `apps/pi-agent-server/public/web` / `public/ide` 不存在时 server 启动会跳过静态挂载（首次 build 后重启一次）
- 改 `ide-bridge` method 契约需与 `pi-agent-idea` 仓同步

## 验证 / 打包

```bash
pnpm -r typecheck         # 全仓类型检查
pnpm verify:sdk           # 内核断言（无 HTTP 进程）
pnpm verify:plugins       # 插件装载面断言（扩展点 / 零副作用 / 热加载 / 账本 / 冲突）
pnpm pack:cli             # 打 @shinexsf/pi-server 包（内含 check-packaged 纯平台静态自检）
node scripts/check-mermaid.mjs   # doc/ 下 mermaid 代码块校验
```

- 新增/改动跨包 runtime import（`@pi-agent-platform/*`）或打包脚本 → 必须跑 `pnpm pack:cli`；启动与功能验证走容器打包测试流程
- 插件目录自检：`pi-server plugin check <dir>`

## 项目约定

- **纯平台 + 插件**：`@shinexsf/pi-server` 只发布平台自身；tarball 中不得有 `dist/server/plugins`、`server/channels`；插件全部走独立 npm 包 / local 目录
- **内核边界**：`packages/core` 持有会话/worker-pool/插件宿主/宿主 API/事件总线/services/actions/attachments；`apps/pi-agent-server` 只做入口（HTTP/SSE/静态）；`event-projection` 独立做 UI 投影，worker 只做 pi SDK 适配；入口 → 内核严格单向
- **插件契约**：插件身份遵循父级 AGENTS 的 `piServer.key` 约定；装载点由目录存在性表达（`server/ worker/ extension/ web/`），`skills/` 是数据目录；`AgentConfig.plugins` 是启用列表（`[]` = 一个都不注入）；插件顶层零副作用、注册返回 disposer
- **日志统一 pino**：server 用 `apps/pi-agent-server/src/logger.ts` 的 `childLogger('<module>')`，worker 用 `workers/session-worker/src/logger.ts`（stderr tee 进主日志）；不要用 `console.*`（只留给第三方 SDK / 启动横幅）
- **DB 表结构变更**：只改初始建表（drizzle schema + `initDb`），不写迁移逻辑；**插件默认自管数据（`host.dataDir`），不要在平台库建表**；确有特殊需求才用 `host.db.migrate` 建带前缀表（README 说明理由）
- **CLI 打包 + 双模式启动**：`PI_SERVER_CLI=1` marker 注入绝对路径，dev 用相对路径 fallback；发布使用 `@shinexsf/pi-server` + `@shinexsf/pi-plugin-types` 同版本锁步（契约包先发）
- **前端同源托管**：插件 `web/**` 必须是原生 ESM（无裸说明符 / 无 Node 内建 / 非 CJS）
- 更详细的架构与不变量见 [`doc/architecture/`](doc/architecture/README.md)（含 `pi-agent-server_invariants.md` / `plugins-runtime` / `plugins-manual` / `packaging`）
