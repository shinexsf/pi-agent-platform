# pi-agent-server overview

> pi-agent-server 子项目的架构入口。平台仓为纯核心 + 插件宿主；官方插件与渠道插件是独立仓库里的独立 npm 包。

## 系统全景图

```mermaid
flowchart TB
    subgraph Client["客户端 / 渠道"]
        WebUI["Web UI<br/>(Vue3)"]
        IDE["IDE插件<br/>(JCEF)"]
        IM["IM 渠道<br/>(QQ + 微信)<br/>@shinexsf/plugin-im"]
        TUI["pi TUI<br/>⏸️ 待定"]
    end

    subgraph Master["入口进程 (apps/pi-agent-server)"]
        HTTPAPI["HTTP API<br/>(hono)"]
        SSE["SSE<br/>(经投影包转 DTO)"]
        PLGHOST["插件宿主 server facet<br/>(/api/extensions · /api/p/:key)"]
    end

    subgraph Core["内核 (@pi-agent-platform/core)"]
        SES["SessionRegistry 单入口 + Session 领域对象"]
        PH["插件宿主<br/>(facet 注册表 + 宿主 API<br/>+ 插件间 bus/services)"]
        WPM["WorkerPool<br/>(child_process.spawn)"]
        DB[("SQLite<br/>agents + sessions + attachments")]
    end

    subgraph ProjPkg["投影包 (@pi-agent-platform/event-projection)"]
        PROJ["pi 事件 → 客户端 DTO<br/>(累积文本 / toolCalls / usage / 时长)"]
    end

    subgraph Worker["Worker 进程 (每 session 一个)"]
        Proxy["worker 方法注册表<br/>(正向表；核心方法 __core__.*)"]
        SDK["pi SDK<br/>(createAgentSession)"]
    end

    WebUI -->|HTTP + SSE| HTTPAPI
    IDE -->|HTTP + SSE| HTTPAPI
    IM -->|插件端点 /api/p/im/*| HTTPAPI
    HTTPAPI -->|spawn / 管理| SES
    HTTPAPI -->|插件路由 / 扩展点| PLGHOST
    PLGHOST --> PH
    SSE -->|subscribe 原生事件| SES
    SES -->|原生事件| PROJ
    SES -->|spawn / IPC| WPM
    HTTPAPI -->|prompt / abort IPC| WPM
    WPM -->|session_event / crash| SES
    WPM -->|正向 call/response IPC| Proxy
    Proxy -->|反向 RPC + 事件回流| WPM
    Proxy -->|method dispatch| SDK
    WPM <--> DB
    SDK -.->|历史文件| PiHist[(~/.pi/agent/<br/>sessions/<id>/)]
```

## 核心思想

Server 是一个 Node.js 进程（master），负责 HTTP API、DB 持久化、插件宿主与 worker pool 管理。每个 session 对应一个 worker 子进程，worker 内通过 pi SDK（`createAgentSession()`）运行 agent。Master 通过 IPC 协议跟 worker 通信：正向方法名与 pi `AgentSession` 一一对应（代码层面看起来像直接调 SDK），由两端各一份**方法注册表**分发；worker 内的工具通过反向方法回调 master，插件通过 `bridge` 注册自己的方法而不接触裸 IPC。

**分层**：会话内核（`@pi-agent-platform/core`）与 UI 投影（`@pi-agent-platform/event-projection`）是两个独立包，`apps/pi-agent-server` 退化成**入口之一**——它自己只负责 HTTP / SSE / 静态托管。依赖方向严格单向，内核不知道 UI 长什么样，也不知道自己跑在 HTTP server 里。桌面端（Electron main）可以复用同一套内核与投影，见 [`core-sdk`](pi-agent-server_core-sdk.md)。

**纯平台 + 独立插件**：`@shinexsf/pi-server` 包内不含任何插件；插件全部来自 registry（`pluginsDir`），来源只有 `npm`（`plugin install` 安装的独立包）与 `local`（`plugin add <dir>` 登记的本机目录）。每个插件在 `package.json` 的 `piServer.key` 自声明内部 key，统一用于 HTTP 路由前缀（`/api/p/<key>`、`/plugins/<key>/web`）、内部方法前缀（`<key>.<method>`）、service/bus namespace 与默认工具名前缀（`<key>__<action>`）；完整 npm 包名只作安装 / `config.plugins` / DTO 身份。key 冲突按 registry 顺序先登记先占，后者判定 `degraded`。运行期细节见 [`plugins-runtime`](pi-agent-server_plugins-runtime.md) 与 [`plugins-manual`](pi-agent-server_plugins-manual.md)。

**关键约束**：
- 协议所有权在自己（master ↔ worker），不在 pi
- 100% 能力暴露（worker 包装 SDK，可以扩展）
- pi 升级不影响 master（隔离在 worker 内）

**Session 服务层**（2026-09-30 立层）：session 的 spawn / 复活只有**一个入口** —— `services/session.ts` 的 `SessionRegistry`（`getOrCreate` / `createFromAgent`）；领域状态（hasRow / model / systemPrompt 等）与事件订阅归 `Session` 对象，worker-pool 只剩进程事实。依赖铁律见 [invariants](pi-agent-server_invariants.md)。

## 渠道接入

| 渠道 | 接入 | 说明 |
|---|---|---|
| Web | HTTP + SSE | ✅ MVP |
| IDE (JCEF) | HTTP + SSE | ✅ MVP |
| IM (QQ + 微信) | 官方插件 `@shinexsf/plugin-im` + 渠道插件 `@shinexsf/plugin-channel-qq` / `@shinexsf/plugin-channel-wechat` | 渠道插件不在平台仓库；连接信息在插件文件里，不写平台库表 |
| pi TUI | 待定 | ⏸️ 暂未集成 |

## 子模块架构索引

| 子模块 | 文档 | 状态 |
|---|---|---|
| overview | 本文件 | ✅ |
| core-sdk | [`pi-agent-server_core-sdk.md`](pi-agent-server_core-sdk.md) | ✅ 已写 |
| worker-pool | [`pi-agent-server_worker-pool.md`](pi-agent-server_worker-pool.md) | ✅ 已写 |
| session-lifecycle | [`pi-agent-server_session-lifecycle.md`](pi-agent-server_session-lifecycle.md) | ✅ 已写 |
| session-tree | [`pi-agent-server_session-tree.md`](pi-agent-server_session-tree.md) | ✅ 已写 |
| ipc | [`pi-agent-server_ipc.md`](pi-agent-server_ipc.md) | ✅ 已写 |
| db-schema | [`pi-agent-server_db-schema.md`](pi-agent-server_db-schema.md) | ✅ 已写 |
| http-api | [`pi-agent-server_http-api.md`](pi-agent-server_http-api.md) | ✅ 已写 |
| plugins-runtime | [`pi-agent-server_plugins-runtime.md`](pi-agent-server_plugins-runtime.md) | ✅ 已写 |
| plugins-manual | [`pi-agent-server_plugins-manual.md`](pi-agent-server_plugins-manual.md) | ✅ 已写 |
| plugins | [`pi-agent-server_plugins.md`](pi-agent-server_plugins.md) | ⚠️ v1 背景 |
| invariants | [`pi-agent-server_invariants.md`](pi-agent-server_invariants.md) | ✅ 已写 |
| packaging | [`pi-agent-server_packaging.md`](pi-agent-server_packaging.md) | ✅ 已写 |
| logging | [`pi-agent-server_logging.md`](pi-agent-server_logging.md) | ✅ 已写 |
| debug-testing | [`pi-agent-server_debug-testing.md`](pi-agent-server_debug-testing.md) | ✅ 已写 |
| pi-agent-web | [`../pi-agent-web_overview.md`](../pi-agent-web_overview.md) | ✅ 已写 |

> 插件专属文档（admin / im / notifications / scheduler / webhook / architecture / plugin-authoring）随官方插件仓库维护，不在平台仓 `doc/architecture/` 中。

## 待决项

| 项 | 状态 |
|---|---|
| worker 数量策略（固定 / 动态 / 无限制）| ⏸️ 暂不定 |
| worker 崩溃重启策略 | ✅ 已定 —— 崩溃不自动重启，用户消息懒恢复（见 `pi-agent-server_invariants.md` / `pi-agent-server_session-lifecycle.md`） |
| worker 日志聚合 | ✅ 已定 —— 见 `pi-agent-server_logging.md`（stderr tee 进主时间线） |
| session 超时配置粒度 | ⏸️ 未讨论 |
| pi TUI 接入方式 | ⏸️ 待定 |
| 插件内部 key 跨 scope 撞名 | ⚠️ 当前先登记先占；若未来多 scope，可在 `package.json` 显式声明并按 registry 裁决 |

## 相关决策

架构层 hard rules 集中在 [`pi-agent-server_invariants.md`](pi-agent-server_invariants.md)（不能动，动前须写架构变更重新评审）；模块内关键决策表见各子模块文档。
