# pi-agent-server ipc

> master ↔ worker 的进程间协议。master 通过 `child_process` IPC 通道跟 worker（每个会话一个进程，内含一个 pi `AgentSession`）通信。
>
> 一条协议、两个方向、一个事件流。**方法层**由两张注册表驱动，**事件层**是单向广播。

## 设计目标

- **代码层透明**：正向方法名与 pi `AgentSession` 一一对应，调用方不需要另学一套词汇
- **零依赖**：不引入 RPC 框架，只走 Node 内建 IPC
- **类型安全**：协议类型在 `packages/ipc-protocol`，两端共用
- **双向 RPC**：worker 内的工具可反向回调宿主动作（下发文件 / 写通知 / 调 server 能力）
- **可扩展**：插件能注册自己的方法，且不可能冒充内置方法

## 三个通道

| 通道 | 方向 | 语义 | 回执 |
|---|---|---|---|
| **正向调用** `call` / `response` | master → worker | 指令：发消息、切模型、压缩上下文… | 有（无超时，`prompt` 可长跑） |
| **反向调用** `reverse-call` / `reverse-response` | worker → master | 宿主 API：下发文件、写通知、调 server 能力 | 有（60s 超时） |
| **事件** `event` | worker → master | pi 原生事件透传 | **无** |

> 判据：**要回执、要顺序 → 用调用；可丢、高频 → 用事件**。事件不带 id，也没有 ack —— 需要确认的通信走调用，而不是在事件上叠回执。
>
> 三层调用各管一段：**worker→自己的 server facet** 走反向方法（带 `sessionId`，本文）· **插件→插件** 走 `host.services`（无会话，见 [`core-sdk`](pi-agent-server_core-sdk.md)）· **插件→某会话** 走 `sessions.call`。

## 信封

正向与反向**同形**，只差 `kind`：

```typescript
/** 两向共用。kind 是唯一区别。 */
interface CallEnvelope<K extends 'call' | 'reverse-call'> {
  kind: K;
  id: number;
  method: string;
  args: unknown[];
}

/** 两向共用。按 ok 判别，不靠可选字段。 */
type ResponseEnvelope<K extends 'response' | 'reverse-response'> =
  | { kind: K; id: number; ok: true; result: unknown }
  | { kind: K; id: number; ok: false; error: { message: string; stack?: string } };

/** 单向广播。没有 id、没有回执。 */
interface WorkerEvent { kind: 'event'; event: WorkerEventKind; data?: unknown }
```

`CallRequest` 与 `ReverseCallRequest` 都是 `CallEnvelope` 的实例；`method` 在正向侧收窄为 `WorkerMethod` 联合（17 个），反向侧是普通字符串（由 master 注册表决定）。

**为什么同形**：两个方向本来就是"一方问、一方答"的同一件事。分成两套类型必然漂移——曾经反向响应就是 `{ ok: boolean, result?, error? }` 的折叠写法，与正向的判别式联合不一致。同形之后两端的 pending / 响应处理逻辑可以共用一套心智。

**超时**：正向不设超时（`prompt` 可能跑几分钟）；反向 60s —— 反向方法里存在真正的 I/O（`im.sendFile` 会走渠道上传），30s 会误杀。

**不带版本字段**：master 与 worker 同仓、同版本、同一次启动。跨版本互通不存在，加版本号只会得到永远不会被读取的字段。

## 方法注册表：分发的唯一依据

两端各持一份 `IpcMethodRegistry` 实例：

| 侧 | 表 | 回答的问题 |
|---|---|---|
| **worker** | 正向表 | 谁能处理 master 发来的 `call` |
| **master** | 反向表 | 谁能处理 worker 发来的 `reverse-call` |

条目是**纯数据**（因此可以随握手在进程间传递）：

| 字段 | 取值 | 说明 |
|---|---|---|
| `name` | 完整方法名 | 内核 `__core__.<method>`；插件必须 `<key>.<name>`（**没有裸名**）|
| `direction` | `forward` / `reverse` | 走哪个方向 |
| `handlerSide` | `worker` / `master` | handler 在哪一侧执行（派生自 `direction`，落成数据便于诊断） |
| `source` | `core` / `plugin:<key>` | **归属**。判断方法属于谁一律查这个字段 |
| `kind` | `mirror` / `platform` / `plugin` | 与 pi 同名 / 平台生命周期 / 插件贡献 |
| `status` | `enabled` / `disabled` / `deprecated` | 插件被禁用时置 `disabled`，条目不删 |
| `description` / `paramsSchema` | 可选 | 诊断面用，分发时不校验 |

### 命名规则

- **内置方法不带前缀**，正向内置方法必须与 pi `AgentSession` 同名同义（平台生命周期的 `createSession` 除外）
- **两个名字空间，无裸名**：`source: 'core'` 必须 `__core__.<method>`；插件必须 `<它的 key>.<name>`（key = `piServer.key`）。注册时校验，不合规直接拒绝并进 `rejected[]`

前缀只做两件事：**防止插件冒充内置方法**、**按来源分组管理**（日志 / 审计 / 禁用）。归属与语义判断一律读 `source` 字段，**不切分字符串**——前缀是准入规则，不是解析手段。

### 错误语义

| 情形 | 返回 |
|---|---|
| 方法未注册 | `unknown method: <name>` |
| 已注册但插件被禁用 | `method disabled: <name>` |
| 已注册但标记废弃 | 正常执行 + 一条 warn 日志 |

两种失败必须可区分：客户端要能判断"这个平台没有这个能力"还是"这个能力被关掉了"。

### 握手与观测

- worker 就绪时发 `ready` 事件，`data.methods` 携带本侧注册表摘要（纯数据，不含 handler）。master 收到后记录"正向 N 个 / 反向 M 个"，反向表为空时告警（说明组合根的注册漏了，此后每次反向调用都会失败）
- `GET /api/runtime/methods` 返回完整方法清单：master 的反向表 + 每个存活 worker 的正向表

## 正向方法（17 个）

16 个镜像 pi `AgentSession`，1 个平台生命周期方法。

| 方法 | 类型 | 说明 |
|---|---|---|
| `prompt` | mirror | 发一条用户消息（可带附件），`args: [text, { streamingBehavior?, attachments? }]` |
| `abort` | mirror | 中断当前运行 |
| `setModel` | mirror | 切 model，`args: [provider, modelId]` |
| `setThinkingLevel` | mirror | 切 thinking level |
| `setTools` | mirror | 覆盖启用工具集 |
| `setSessionName` | mirror | 设置 pi 原生显示名（穿透写 jsonl，见下文标题同步） |
| `compact` | mirror | 压缩上下文 |
| `getContextUsage` | mirror | 读上下文用量 |
| `getSystemPrompt` | mirror | 读系统提示词 |
| `getSessionResources` | mirror | 读会话资源清单 |
| `listAvailableModels` | mirror | 列可用 model |
| `listCommands` | mirror | 列斜杠命令 |
| `dispatchCommand` | mirror | 执行斜杠命令 |
| `getSteeringMessages` | mirror | 读未投递的 steer/followUp 队列（`{ steering, followUp }`） |
| `clearQueue` | mirror | 清空未投递队列（pi SDK `clearQueue()`） |
| `cancelSteering` | mirror | 取消未投递 steer（单条 `{ index?, text? }` 或 `{ all: true }`；不清当前 turn）；worker 内串行化队列变更 |
| `createSession` | **platform** | 创建 / 恢复 pi 会话，唯一带平台语义的正向方法 |

`createSession` 是"平台预置方法"，不与镜像方法合并：它返回 `CreateSessionResult`（`piSessionPath` / 实际 model / 实际 thinkingLevel / pi 原生名字），是会话生命周期的起点，而镜像方法是会话运行期的操作。

### `createSession` 入参：三段式

单一对象参数，形状对齐 `sessions` 表：

| 段 | 字段 | 来源 |
|---|---|---|
| ① 会话行对齐 | `sessionId` / `model` / `thinkingLevel` / `config` / `existingSessionPath` | `sessions` 行（新会话时取 agent 创建它的那份配置） |
| ② 平台注入 | `workspacePath` | 不进表。取自 agent（工作目录跟随 agent）；动作工具的描述符挂在第 ③ 段的 `plugins[i].actions` 上 |
| ③ 派生 | `plugins` | **必须**由 ① 的 `config.plugins` 派生（`config.extensions` 是 pi 原生扩展白名单） |

两条硬约束：

- **`workspacePath` 是唯一来自 `agents` 表的字段**；其余全部来自会话行。会话是运行时主体，agent 只在建会话那一刻提供初始值
- **`plugins` 不能独立传入**。它由 `config.plugins` 在同一函数内派生，调用方拿不到第二份列表——这样"config 用会话行、插件用 agent"的双源漂移在形状上就不成立（该 bug 曾真实存在：respawn 时 config 走会话行、插件走 agent，改 agent 的插件启用列表会漂移已存在会话的插件集合）

`existingSessionPath` 缺省即"全新会话"（没有历史可载入），不需要为跳过位置参数而传 `undefined`。

## 反向方法

worker → master 的宿主动作。全部登记在 master 侧注册表。

| 方法 | 提供者 | args 契约 |
|---|---|---|
| `im.sendFile` | im 网关 | `[{ filePath, fileName?, caption? }]` |
| `notifications.post` | notifications 插件（`scope: 'own'`） | `[{ title, body, severity? }]` |
| `admin.session.restart` 等 | `admin` 插件的动作（`scope: 'public'`） | 一个 params 对象 |

**调用方身份由注册表上下文传入**（handler 的第一个参数是 `sessionId`），不放在 `args` 里——身份不是业务参数，让调用方自带身份等于让它可以撒谎。

反向方法的名字空间是 **`<key>.<name>`**（key = 插件 `piServer.key`；没有 `plugin.` 段了 —— 它只存在于 IPC 一层，会让同一个动作在 service 与 reverse 上是两个字符串）。内核正向方法用保留空间 **`__core__.<method>`**：注册时 `source: 'core'` 的裸名会被拒，插件也不许进这个空间。归属由注册表的 `source` 字段决定，**不解析字符串**。

## 事件通道

`WorkerEventKind` 共 13 种，按用途分四组：

| 组 | 事件 |
|---|---|
| 生命周期 | `ready` / `agent_start` / `agent_settled` / `agent_end` |
| 消息与工具 | `message_update` / `message_end` / `tool_call` / `tool_result` |
| 重试与队列 | `auto_retry_start` / `auto_retry_end` / `queue_update` |
| 平台内部与插件 | `session_info_changed`（master 消费写 `sessions.title`，同时投影为最小 `{ name }` 进 SSE 供前端实时更新标题）/ `plugin_event`（转发为固定 SSE 事件名 `plugin`，载荷带 `{ pluginId, name, data }`）|

## 名字空间：方法名与事件名是两套

方法名用内部 key 作前缀，浏览器 SSE 插件事件用固定事件名 `plugin`（载荷带身份）：

| 东西 | 形状 | 为什么 |
|---|---|---|
| 正向/反向方法名 | `__core__.<method>` / `<key>.<name>` | `<key>` 是插件自声明的 `piServer.key`；方法名是**地址**，归属由注册表 `source` 字段（`plugin:<key>`）决定，不解析字符串 |
| 浏览器 SSE 插件事件名 | **固定 `plugin`**（worker 内部事件 `plugin_event`，载荷 `{ pluginId, name, data }`） | `EventSource` 监听不到任意事件名；固定事件名让浏览器只挂一个监听器，`pluginId` 保留完整包名身份 |

SSE 事件名与插件内部 key 解耦：改 key / 改包名不影响前端监听器。

**事件名集合是开放的**：`event` 字段就是 pi 自己的事件类型（`message_start` / `message_update` / `tool_execution_*` / `agent_start` / `agent_settled` / `agent_end` / `turn_*` / `compaction_*` / `auto_retry_*` / `queue_update` / `session_info_changed` …），worker **原样透传，没有白名单**。平台只保留两个名字：`ready`（进程握手，带方法注册表摘要）与 `plugin_event`（插件上行，没有 pi 对应物）。

所以新增 pi 事件类型**不需要动协议、不需要动 worker** —— 它天然会流过来。

**分工**：

| 层 | 做什么 | 不做什么 |
|---|---|---|
| **worker** | 无损 **coalescing**：`message_update` 按 message 只留窗口内最新快照（快照本身是累积全量，丢中间态不丢信息），60ms 窗口 + 边界事件 flush | 不打 id、不提文本、不改名、不算时长 —— 也就是**不做投影** |
| **投影包**（`@pi-agent-platform/event-projection`） | 有损 **projection**：pi 事件 → 客户端 DTO（messageId、累积文本、toolCalls、usage、durationMs、事件改名、过滤 UI 无关事件） | 不做路由与限流 |
| **入口**（`routes/events.ts`） | 序列化成 SSE；`plugin_event` 改名与 64 KiB / 100fps 硬上限 | 不做事件语义解释（`session_info_changed` 由投影器裁成最小载荷） |

判据：**coalescing 不改事件说了什么，projection 决定给谁看什么，入口决定怎么送出去。**

投影包独立存在的理由：它服务的是 **UI**（同一套 Vue 前端），不是某一层传输。放进内核 → 内核知道了 UI 长什么样；放进 `routes/events.ts` → 桌面端走 IPC 时只能复制一份，SSE 契约立刻有两份会漂移的真相。详见 [`core-sdk`](pi-agent-server_core-sdk.md)。

**代价与收益**：worker 瘦了约 250 行（删掉白名单映射 + DTO 构造），代价是每次事件多一次 JSON 序列化（原生事件比 DTO 大），换来的是信息不再在出 worker 之前丢失 —— `agent_end.willRetry`、`tool_execution_update`（→ `tool_progress`）、`compaction_start/end` 现在都能到客户端。

## 插件桥：封装层

插件**不接触裸 IPC**。worker facet 拿到的 `bridge` 就是封装层，它做三件事：

| 职责 | 实现 |
|---|---|
| **拼前缀** | `bridge.registerMethod('scan', h)` → 注册为 `<本插件 key>.scan` |
| **解前缀** | 分发时剥掉前缀，handler 收到的就是自己注册的名字 |
| **限制可调面** | `bridge.call(method, args)` 只走反向表；正向方法名会得到 `unknown method` |

三个方法的分工：

- `emit(name, data)` —— 上行插件事件，无回执、可丢、高频
- `registerMethod(name, handler)` —— 注册本插件可被调用的方法，有回执、有顺序
- `call(method, args)` —— 调 master 反向方法

浏览器触发插件逻辑没有专用上行通道：原先的 `POST /api/sessions/:id/plugins/emit` → `<key>.emit` 已删除；浏览器改调插件自己的 server HTTP（`/api/p/<key>/*`），由 server facet 用 `host.sessions.call(sessionId, '<key>.<method>', args)` 走 master 正向调用。worker/extension 向浏览器只保留 `bridge.emit` → SSE 单向下行。

## 通道时序

```mermaid
sequenceDiagram
    participant B as 浏览器 / IDE
    participant M as master WorkerPool
    participant W as worker（含 pi AgentSession）
    participant P as 插件 facet

    M->>W: call createSession（三段式入参）
    W-->>M: response ok + CreateSessionResult
    W->>M: event ready（data.methods = 正向注册表摘要）
    Note over M: 记录正向/反向方法数；反向表为空则告警

    B->>M: POST /prompt
    M->>W: call prompt
    W->>M: event message_update / tool_call …（无损 coalescing）
    M->>B: SSE（投影后的事件名）
    W-->>M: response ok

    W->>M: reverse-call im.sendFile（60s 超时）
    M->>M: 反向注册表查表（ctx.sessionId 由 master 注入）
    M->>B: 渠道下发 / 落地
    M->>W: reverse-response ok

    B->>M: POST /api/p/<key>/*（插件 own HTTP）
    M->>W: call <key>.<method>（server facet host.sessions.call）
    W->>P: forward handler(params)
    P-->>W: 返回值
    W-->>M: response ok
    W->>M: event plugin_event（bridge.emit，仅下行）
    M->>B: SSE event: plugin
```

## 与 pi 自带 RPC 模式的区别

| 维度 | pi `--mode rpc` | 本方案 |
|---|---|---|
| 协议所有权 | pi 的 | 我们的 |
| 能力暴露 | RPC 子集 | 全部（worker 包住 SDK） |
| 协议耦合 | server ↔ pi | master ↔ worker（自控） |
| 升级影响 | pi 改协议 → server 必改 | 只改 worker 实现 |

## 标题同步通道

三组协议字段服务 `sessions.title` 与 pi 原生 display name 的双向同步：

- **正向 `setSessionName`**：pi `AgentSession.setSessionName()` 的透传。它是内存 API 但穿透写文件（内部 append jsonl `session_info` entry 并**同步**发事件，先于本次 call 的 response 到达 master，FIFO 无竞态）；worker 活着时禁止绕过它直接改 jsonl（树簿记依赖内存态）
- **事件 `session_info_changed`**（`data: { name }`）：**master 消费**写 `sessions.title`（无 row 即 placeholder → debug 跳过、不缓冲）；投影器同时把它以最小载荷 `{ name: string | null }` 转发进 SSE（客户端实时更新会话页 / 列表 / 浏览器标题），不放宽其它内部事件
- **`CreateSessionResult.sessionName`**：`createSession` 带出 pi 侧当前名字，供加载时与 DB title 比对（heal，DB 优先）

命名来源三通道（平台手动改名 / pi TUI / 未来自动命名插件）全部汇入同一事件回流；三种会话状态的行为矩阵见 [`pi-agent-server_session-lifecycle.md`](pi-agent-server_session-lifecycle.md) 的"Session title 双向同步"。

## master 侧入口

业务代码统一通过 `workerPool.call(sessionId, method, args)` 发起正向调用（内部走注册表 + pending map）。`packages/sdk-integration` 里另有 `AgentSessionProxy`——同一协议的另一种封装，镜像 pi `AgentSession` 的方法签名，当前不在 server 主路径上使用。

## 相关文档

- [`pi-agent-server_worker-pool.md`](pi-agent-server_worker-pool.md) —— 进程模型与 `registerService` 注册入口
- [`pi-agent-server_plugins-runtime.md`](pi-agent-server_plugins-runtime.md) —— 动作契约：反向 / service / tool / http 四个投影
- [`pi-agent-server_plugins.md`](pi-agent-server_plugins.md) / [`plugins-manual`](pi-agent-server_plugins-manual.md) —— 插件桥（`emit` / `registerMethod` / `call`）
- [`pi-agent-server_session-lifecycle.md`](pi-agent-server_session-lifecycle.md) —— 会话创建、恢复与配置快照
- [`pi-agent-server_core-sdk.md`](pi-agent-server_core-sdk.md) —— 内核边界、订阅契约、投影包归属
- [`pi-agent-server_overview.md`](pi-agent-server_overview.md) —— 整体定位
