# pi-agent-platform

> ⚠️ **Early Development** — 此项目仍在早期开发阶段，API、架构、数据格式均不稳定，
> 不建议用于生产环境。可能会有 breaking changes without notice。

**Server orchestrator**：基于 [pi SDK](https://github.com/badlogic/pi-mono) 的 AI agent 接入层。
Server 通过 per-session worker pool 隔离会话，支持 IDE / Web / 桌面 / Android / IM 渠道接入。

## 组成（platform 核心仓）

| 子项目 | 说明 |
|---|---|
| [`apps/pi-agent-server`](./apps/pi-agent-server) | Hono 后端：HTTP API + worker pool + 插件宿主 |
| [`apps/pi-agent-web`](./apps/pi-agent-web) | Vue 3 浏览器端 |
| [`apps/pi-agent-ide`](./apps/pi-agent-ide) | Vue 3 IDE 端（JCEF 加载）|
| [`workers/session-worker`](./workers/session-worker) | 每 session 一个 worker 进程，封装 pi SDK |
| [`packages`](./packages) | 共享 types / IPC 协议 / 内核 / 插件契约类型（`@shinexsf/pi-plugin-types`）|

**纯平台包**：`@shinexsf/pi-server` 不随包分发任何插件/渠道；插件全部作为独立 npm 包安装
（`pi-server plugin install @shinexsf/plugin-*`），渠道与自用插件在独立仓库。

## 快速开始

需要 Node.js ≥ 22.19、pnpm ≥ 11。**所有命令在仓库根执行**。

```bash
pnpm install
pnpm dev:server     # http://localhost:3000，dev 态 tsx 直跑源码，无需 build
pnpm build:web      # 构建 Web SPA 到 server 托管目录（/web/）
```

Dev server 默认监听 `http://localhost:3000`（`apps/pi-agent-server/scripts/dev.mjs` 钉死；打包态默认 9102）。
Web UI 在 `/web/`，需先 `pnpm build:web`。

## 插件

- 契约包：`@shinexsf/pi-plugin-types`（types-only，与 `@shinexsf/pi-server` 同版本发布）
- 官方插件：`@shinexsf/plugin-*`（admin / architecture / hello-bundled / im / notifications /
  plugin-authoring / scheduler / webhook），由独立插件仓发布到私有 verdaccio
- 安装：`pi-server plugin install @shinexsf/plugin-im`（安装落 `<pluginsDir>/local-plugins/<包名>`）
- 插件内部 key：`package.json` 的 `piServer.key`（如 `im`），路由前缀 / 方法前缀 / namespace / 默认工具名前缀都用它；同 key 装载冲突先登记先占

架构文档：[`doc/architecture/`](./doc/architecture/README.md)

## License

[MIT](./LICENSE)
