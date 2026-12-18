# pi-agent-server Packaging & Distribution

> 把 server + worker + 两份 SPA 聚合成一个纯平台 npm 分发包（**`@shinexsf/pi-server`**，命令名仍是 `pi-server`），
> 通过私有 registry + `npm install -g` 部署。
>
> 关联：打包脚本 `scripts/build-cli.mjs` / `scripts/check-packaged.mjs` / `scripts/pack-manifest.mjs`。

## 目标

- **单一 npm 包**：`@shinexsf/pi-server`（包名与命令名分开：bin 仍叫 `pi-server`）
- **跨平台 1 tarball**：Windows + Linux + macOS 共用，靠 `npm install` 时自动拉对应平台 native binary
- **dev 态零侵入**：仍可 `pnpm dev:server` 跑，原有开发流不变
- **数据跟代码分离**：`~/.pi/server/` 装数据，升级只动 npm 全局包目录
- **零基础设施依赖（除一个私有 registry）**：不用 Docker、不上公开 npm registry、不用 PM2 / systemd；
  但**分发依赖一台自建 verdaccio**（云服务器 · WireGuard 内网 `10.10.1.1:4873`，承载 `@shinexsf` / `@open-wxa` 等内部 scope，是唯一单点）

## 打包产物

`shinexsf-pi-server-X.Y.Z.tgz` (~8.5 MB，含源码) 内容：

```
package/
├── package.json              # name=@shinexsf/pi-server, bin={pi-server: ./bin/pi-server.js}
├── README.md
├── bin/pi-server.js          # shebang 薄壳，import('../dist/bin.js')
└── dist/
    ├── build-info.json       # { version, commit, dirty, builtAt, buildId } ← --version / /api/health 的来源
    ├── server/               # 编译后 server
    │   ├── index.js
    │   ├── public/{ide,web}/  # Vue 3 SPA 构建产物
    │   └── plugin-types/     # vendored .d.ts（`plugin check` 用）
    ├── worker/               # 编译后 worker
    │   └── index.js
    ├── sources/              # 源码随包（apps/workers/packages 的 src + 打包脚本 + manifest + lockfile）
    └── node_modules/@pi-agent-platform/   # workspace 运行时包（见下）
        └── {shared-types,api-types,ipc-protocol,sdk-integration,core,event-projection}/
```

**不含**：
- 第三方 `node_modules/`（依赖由 npm install 时装；`dist/node_modules` 里只有我们自己编译的 workspace 包）
- `*.tgz`（产物）
- `data.db*`（运行时数据）
- `logs/`（运行时日志）
- 参考项目源码 / 私人文档（不随仓库发布）
- `dist/sources/` 只是"能读懂、能重建"的源码副本，不参与运行期解析
- 渠道包的 `admin/`、`__tests__/`、`*.d.ts`、`*.map`（web 半部由 Vite 从 `src` 打进 SPA，server 从不加载）

## workspace 运行时包

`@pi-agent-platform/*` 这 6 个包在 dev 态由 tsx 直跑 TS 源码解析，`tsc`（`moduleResolution: bundler`）会把裸包名 specifier
原样留在产物 JS 里。因此它们**必须随 tarball 发布**，按 npm 目录结构放在
`dist/node_modules/@pi-agent-platform/<pkg>/`，且 manifest 需改写：

```diff
- { "exports": { ".": "./src/index.ts" } }   # workspace/dev 形态
+ { "exports": { ".": "./dist/index.js" } }  # 打包形态（丢 types 条件：不带 .d.ts）
```

由 `build-cli.mjs` 的 `copyWorkspaceRuntimePackages()`（step 5c）生成。

**清单是单一来源**：`scripts/pack-manifest.mjs` 导出的 `RUNTIME_PACKAGES` 同时被
`build-cli.mjs`（决定复制哪些）与 `check-packaged.mjs`（校验是否都进去了）import。
早先两处各硬编码一份、靠注释"保持一致"人肉同步，结果插件机制引入 `plugin-types` 时漏了一处
（产物缺包 → 装完启动 `ERR_MODULE_NOT_FOUND`）。
**不用 esbuild 内联**：`dist/{server,worker}` 大量用 `import.meta.url` 推导 public 目录、插件目录、
worker 入口候选路径，内联会移动这些锚点；发真模块可让打包态与 dev 态解析语义一致。

新增跨包 runtime import 时必须把对应包加进 `scripts/pack-manifest.mjs` 的 `RUNTIME_PACKAGES`
（缺失会被静态自检 `D.workspace` 拦下——前提是构建脚本本身没先崩）。

## 构建流水线

`pnpm pack:cli` 一条命令完成所有：

```bash
pnpm pack:cli
# = node scripts/build-cli.mjs
```

**10 步**（`scripts/build-cli.mjs`，编号与脚本日志一致；纯平台包，无随包插件步骤）：

1. 清空 `cli/dist`，编译 CLI 自己（`pnpm --filter @shinexsf/pi-server build`）
2. 清空 server / worker 的 `dist`（tsc 不删旧产物），`pnpm -r build` 编译 server + worker + packages（含契约包 `@shinexsf/pi-plugin-types` 的 `.d.ts`）
4. SPA 构建（`pnpm build:ide` + `pnpm build:web`，copy 到 `server/public/`）
5. 清空 `cli/dist/{server,worker,vendor,node_modules}`，copy `server/dist/` 到 `cli/dist/server/`
5c. 打包 workspace 运行时包到 `cli/dist/node_modules/@pi-agent-platform/`（manifest 路径改写，清单唯一来源 `scripts/pack-manifest.mjs` 的 `RUNTIME_PACKAGES`）
6. copy `server/public/{ide,web}/` 到 `cli/dist/server/public/`
7. copy `worker/dist/` 到 `cli/dist/worker/`
8. copy `packages/plugin-types/dist/*.d.ts` 到 `cli/dist/server/plugin-types/`（`plugin check` 的 vendored 类型；`plugin-types` 不在 `RUNTIME_PACKAGES` 中，types-only）
9. 写 `cli/dist/build-info.json`（version / commit / dirty / builtAt / buildId）→ 拷源码到 `cli/dist/sources/`（逐包拷，保持仓库内相对路径；整树拷会把 `packages/cli/dist` 包进目标导致 `cpSync` 报 "Cannot copy X to a subdirectory of self"）→ **静态自检**（`scripts/check-packaged.mjs`，不过则 exit 1、不产 tgz）
10. `pnpm pack` 产出 tarball；文件名由包名推导（`@shinexsf/pi-server` → `shinexsf-pi-server-<ver>.tgz`）

## 产物静态自检

`scripts/check-packaged.mjs`（零新依赖，`--dist` / `--json` 可选）在 `pnpm pack` 前跑，秒级、无副作用。
存在理由：workspace 包漏发这类问题在 dev 态**没有任何信号**（tsx + pnpm symlink + bundler resolution 三层掩盖），
唯一暴露路径是「装进干净目录再启动」；静态自检把同一个信号提前到构建期。

| 规则 | 查什么 |
|---|---|
| `A.artifact` | `bin/pi-server.js`、`dist/bin.js`、`server/index.js`、`worker/index.js`、`server/plugin-types/*.d.ts`、`public/{web,ide}/index.html` + `assets` 至少一个 `.js`、workspace 运行时包齐全 |
| `B.plugin` / `B.channel` | 产物**不得**出现 `server/plugins/`、`server/channels/`、`server/channels/manifest.json`（纯平台包；插件/渠道全部独立分发） |
| `C.manifest` | cli `bin`/`main`、workspace 包 `main`/`exports` 目标文件存在 |
| `D.relative` | 产物内相对导入指向存在的文件 |
| `D.workspace` | `@pi-agent-platform/*` 必须解析到产物内目录（回落 monorepo symlink 也算失败） |
| `D.undeclared` | 其他裸包必须在 `packages/cli/package.json` 声明 |
| `E.sanity` | <40 个 `.js` 或 <150 个说明符 → 失败（防空跑绿灯） |

**不覆盖**（交部署环境的自动化测试）：`exports` 条件差异（import vs require）、npm 与 pnpm 解析差异、
native binding 加载、运行期 `import.meta.url` 锚点是否指向正确目录、功能正确性。

**约束**：改动跨包 runtime import 或打包脚本 → 必须跑一次 `pnpm pack:cli`（见根 `AGENTS.md`）。

## 版本语义与分发

**三个版本概念分开**（混用会得出错误结论）：

| 层 | 含义 | 现状 |
|---|---|---|
| 源码版本 | 各 workspace 包的 `version` | **锁步**：内部包不独立 bump（单体 tgz 只发一次，独立号只是标签） |
| 契约版本 | `piServer.apiVersion` | 粗粒度（`"1"`）；插件与宿主的**平台兼容声明 `requires.platform` 尚不存在** |
| 分发版本 | 主包 tgz / 契约包 / 插件包 | 主包两层：base（人控）+ `.N`（发布脚本递增）；契约包 `@shinexsf/pi-plugin-types` 与主包同版本锁步（先发契约包再发主包，双 dist-tag 同步）；插件从 `0.0.1` 起独立 semver |

**两层版本规则**：base `0.0.2-alpha` 由人决定（跨越了多大的变更），序号 `.N` 由发布脚本每次 +1；
发布版本**永远形如 `<base>.<N>`**。`npm version patch` 在 prerelease 上会丢掉 `-alpha` 后缀，所以只能走
`npm version prerelease --preid=alpha`，base 变更只能显式写版本。

**dist-tag**：所有版本都带 `-alpha`，npm 默认不会把它们当 `latest` 解析，因此发布固定 `--tag alpha`，
并且**发布后同步 `latest`** —— 否则 `npm i -g @shinexsf/pi-server` 会静默装到旧版。

**分发拓扑**（私有 registry 在云服务器 `10.10.1.1`，只走 WireGuard 内网、无 HTTPS）：

| 客户端 | registry 地址 | 原因 |
|---|---|---|
| 开发机（WireGuard 内网） | `http://10.10.1.1:4873` | 统一地址，不区分客户端所在机器 |
| wslc 测试容器 | `http://10.10.1.1:4873` | 容器需具备到 `10.10.1.1` 的路由；否则用 `PACKTEST_REGISTRY_HOSTS` 覆盖 |

**客户端只把内部 scope 指到私有源**（第三方包走公网）；私有 scope 规则不配置 uplink 代理，
不会回公网查找。代价是它是唯一单点（服务器数据必须定期备份，
否则所有客户端 token 失效）。

**升级要有回滚材料**：每次发布保留 tgz 与 sha256 归档；装新包前先卸旧包名——
`pi-server` 与 `@shinexsf/pi-server` 的 bin 同名，npm 拒绝覆盖别人的 bin（`EEXIST`）。

## 打包态验证（干净环境装一遍）

静态自检能拦"产物缺件"，拦不住"装进干净机器能不能跑"——那是部署环境的事，但发版前
至少要自己做一轮最小验证：**在一个干净容器里从 registry 装包、起服务、从外部打 API**。
装的是**registry 上的包**（不是工作区产物），所以"发布 → 安装 → 冒烟"是一条真链路。

做法（WSL 开发机上的常驻容器，脚本见本地 skill `packaged-test`，不进仓库）：

| 项 | 值 |
|---|---|
| 镜像 | `pi-packtest:ubuntu2604-node24`（与宿主同版本：Ubuntu 26.04 + Node 24） |
| 容器 | `pi-packtest` 常驻，数据卷 `pi-packtest-data` → `/root/.pi`（凭据 / DB / **全局 npm 包**） |
| 端口 | `127.0.0.1:9911` → 容器内 `9102`（容器内 `config.env` 的 `PORT` 必须对齐） |
| 进包方式 | **容器内 `npm i -g @shinexsf/pi-server@<ver>`**；容器 `/root/.npmrc` 由脚本写入 scope registry + token（不挂 tgz、不拷产物） |

日常三步：`publish`（发一版到 registry）→ `install`（容器内探测可达的 registry 地址 → 写 `.npmrc` →
`npm i -g --prefix /root/.pi/npm-global @shinexsf/pi-server@<ver>` → 重启）→ `verify`（health / models /
agents / 插件列表（纯平台 0 个；安装后 npm 且 active）/ 插件路由 / 动作目录 / 版本）。

六个非显然的坑：`wslc run` 没有 `--sleep`（常驻靠镜像 `CMD ["sleep","infinity"]`）；
全局包必须装在数据卷前缀里，否则重建容器就丢；容器内端口要与发布映射一致；
`npm i -g` 默认跳过 postinstall，需 `--allow-scripts=better-sqlite3,@google/genai,protobufjs`；
**容器内不能用宿主 LAN IP**（mirrored 网络持有同一 IP → 0ms RST，要用非镜像的宿主地址）；
**旧包名 `pi-server` 与新包 bin 同名**（升级必须先卸旧包，否则 `EEXIST`）。
另有一条环境级陷阱：容器数据卷里残留的历史实验插件可能把 `/api/p/*` 挂死（`/api/health` 仍正常），
排查前先确认注册表是干净的。

**不覆盖**：容器内扩展装载链路（`pi-web-access` 等 package 解析）、mock provider 行为——这两块目前仍只在 dev 态验过。

## 部署与启动

```bash
# 客户端只把 @shinexsf 指到私有源（见上表选地址），其他包仍走公网
#   @shinexsf:registry=http://<registry>/  +  //<registry>/:_authToken=<token>

npm install -g @shinexsf/pi-server@alpha     # 装最新预发布
npm install -g @shinexsf/pi-server@0.0.2-alpha.2   # 装指定版（= 回滚方式）

# 之后任何位置都能用 pi-server 命令
pi-server start     # 后台启动，pidfile 写入 ~/.pi/server/run/server.pid
pi-server status    # 检查 running / health
pi-server logs -f   # tail 日志
pi-server stop      # 优雅停止
```

数据目录（Linux/macOS：`$HOME/.pi/server/`，Windows：`%USERPROFILE%\.pi\server\`）：

```
~/.pi/server/
├── data/data.db          ← SQLite
├── attachments/          ← 用户上传
├── logs/server.log       ← 结构化日志（固定名活跃文件；归档 server.<时间戳>.log 同目录）
├── logs/server.console.log ← daemon raw stdout/stderr 兜底（pre-logger 崩溃诊断）
└── run/server.pid        ← 守护进程 PID
```

升级 = `npm i -g @shinexsf/pi-server@<ver>` + `pi-server start`，**数据不动**。
从旧包名（`pi-server`）迁过来时要先 `npm rm -g pi-server` 并清掉残留 bin shim——两者 bin 同名。
`pi-server --version` 输出 `<version>+<commit>.<builtAt>`，多机核对版本就靠它（以前是硬编码字面量）。

## 双模式启动机制

`PI_SERVER_CLI=1` 环境变量是 **marker**：CLI spawn server 时注入它，server 检测到就走"打包态"路径解析。

CLI spawn server 时注入以下环境变量（另强制覆盖 `PORT='9006'`）：

| 变量 | 值 | 用途 |
|---|---|---|
| `PI_SERVER_CLI` | `'1'` | **marker** — server 检测到走打包态路径 |
| `NODE_ENV` | `'production'` | 关 debug 路由、关 stack trace |
| `WORKER_DIST_DIR` | `<global>/dist/worker` | worker 入口绝对路径 |
| `PI_DATA_DIR` | `<dataRoot>/data` | sqlite 目录 |
| `PI_ATTACHMENTS_ROOT` | `<dataRoot>/attachments` | 上传目录 |
| `PUBLIC_DIR` | `<global>/dist/server/public` | SPA 路径 |
| `PI_LOG_FILE` | `<dataRoot>/logs/server.log` | 结构化日志落盘路径（RollingFileSink 固定名 + 归档，见 logging 文档） |

server 端 4 个文件的路径解析模式（统一）：

```typescript
function resolveX(): string {
  // 打包态：CLI 注入的绝对路径
  if (process.env.PI_SERVER_CLI === '1' && process.env.X_DIR) {
    return process.env.X_DIR;
  }
  // dev 态：原相对路径（保持不变）
  return <原 candidates 数组>;
}
```

涉及文件：
- `worker-pool.ts` 的 `resolveWorkerEntry()`
- `config.ts` 的 `databasePath` / `attachmentsDir`
- 插件装载器（插件只来自 registry / `PI_SERVER_PLUGINS_DIR`，tarball 无随包插件）与 `dist/server/public/`
- `index.ts` 的 `resolvePublicDir()`

**为什么用 marker 而不是"看 cwd"**：
- cwd 在 detached 进程下不可靠（PID 1 启动时 cwd 可能被重置）
- marker 显式，比"猜你在不在打包态"安全

## 渠道 / 插件分发策略

渠道与功能插件**全部独立于平台包**：IM 是插件 `@shinexsf/plugin-im`，渠道插件是 `@shinexsf/plugin-channel-*`，功能插件（admin / scheduler / webhook / notifications / authoring / architecture 等）也都是独立 npm 包。
平台 tarball 中 `dist/server/plugins/` 与 `server/channels/` 都不得存在（由 `check-packaged` 断言）。

- 官方插件（`@shinexsf/plugin-*`）在独立插件仓（bundled-plugins）由 `scripts/build-plugins.mjs` 把各 facet 的 `src/*.ts` 编译成原生 ESM 后各自发布 npm；构建与发布都不经过平台打包脚本。
- 本机 / 渠道 / 第三方插件在自己的仓库（本机插件仓 `plugins`）构建，作者提供 build script；安装走 `pi-server plugin install`（npm）或 `pi-server plugin add <dir>`（local）。
- 插件必须在 `package.json` 声明 `piServer.key`，路由前缀 / 内部方法前缀 / namespace / 默认工具名前缀统一用它。

## 跨平台 native binding

`better-sqlite3` 是 native binding。打包策略：

- **tarball 不含 binary**：体积小、跨平台通用
- **不写 postinstall**：跨平台最容易挂
- **不写 `"os"` / `"cpu"` 字段**：否则 npm 拒绝异平台安装
- **依赖 npm 标准 install hook**：`prebuild-install || node-gyp rebuild`
  - `prebuild-install` 从 GitHub Releases 拉预编译 `.node` 文件
  - 失败 fallback 到本地 `node-gyp rebuild`（需要 VS Build Tools / gcc）

**失败场景的用户责任**：
- GitHub Releases 不通（防火墙/网络）→ 等或换镜像
- 没编译工具链 → 装 VS Build Tools（Windows）或 `build-essential`（Linux）
- 都走不通 → 手动下载 prebuilt binary 解压到 `<global>/node_modules/better-sqlite3/`
- 用 npm ≥ 11 安装/发布时 postinstall 可能被默认策略跳过 → 显式 `--allow-scripts=better-sqlite3,@google/genai,protobufjs`
  （后者是 `@google/genai` 的必需后置脚本，缺它会在运行时才炸）

详细 workaround 见 [`packages/cli/README.md`](../../packages/cli/README.md) 的 Troubleshooting 段。

## 进程守护

CLI `start` 命令：

1. 检查 `pidFile` 是否还活（`process.kill(pid, 0)` 探活）
2. 创建数据目录子目录（`~/.pi/server/{data,attachments,logs,run}/`）
3. `spawn(process.execPath, [serverEntry], { detached: true, stdio: ['ignore', logFd, logFd], env: {...}, windowsHide: true })`
4. `child.unref()` 让 server 独立于 CLI 进程
5. 写 `pidFile`

CLI `stop` 命令：

- 读 `pidFile`
- POSIX：`process.kill(pid, 'SIGTERM')`，等 5 秒，超时 `SIGKILL`
- Windows：`exec('taskkill /F /PID <pid>')`（Windows 无 SIGTERM）
- 删 `pidFile`

**关键点**：
- `windowsHide: true`（server spawn）— 防止 detached 进程弹 cmd 窗口
- **`windowsHide: true`（worker spawn）**— `worker-pool.ts:spawn()` 同样需要，否则 worker 创建会弹空窗口（dev 态因为 server 在 cmd 跑不弹，packaged 态 server 没控制台 → 默认弹新窗口）

## 默认端口与配置

- **默认端口 9006**：CLI 强制 `PORT='9006'` 不继承 shell PORT，避免跟用户其他进程冲突
- **`pi-server status`** 显示端口也写死 9006（与 daemon 一致；MVP 阶段不暴露 PORT 配置）
- **`WORKSPACE_ROOT`** 默认 `process.cwd()`（server 启动时 cwd）— 每个 session 在不同 IDE workspace 跑，由调用方提供
- **`PI_AGENT_DIR`** 默认 `~/.pi/agent`（pi SDK 状态）
- **`PI_AGENT_ATTACHMENTS_ROOT`** 默认 `~/.pi-server/attachments`（dev）或 `~/.pi/server/attachments`（packaged）

## 与 OpenSpec / dev-journal 的关系

- **OpenSpec change `cli-packaging`**（本地工作流产物，gitignored，不引用路径）：本架构变更的 proposal / design / specs / tasks 文档，49/49 tasks done
- **dev-journal**（私域，随平台私域仓库版本化，不进本仓库）：开发过程记录 + 踩坑实录
- **architecture changelog**（私域，随平台私域仓库版本化）：架构变更轨迹
- **本文档**：公开的"打包架构是什么"，不含决策过程

## 不在 MVP 范围

- `update` / `rollback` 命令（post-MVP，alpha 验证稳定后）
- `--port` flag（post-MVP）
- `pi-server config` 命令读写 `config.env`（post-MVP）
- 跨平台 CI（GitHub Actions Windows + Linux matrix，post-MVP）
- 公开到 npmjs.com（保持私有 + 本地 tarball）

## 插件类型与纯平台断言

tarball 里与插件相关的内容只有一项：

| 路径 | 谁生成 | 缺了会怎样 |
|---|---|---|
| `dist/server/plugin-types/*.d.ts` | step 8（复制 `packages/plugin-types/dist`） | `pi-server plugin check` 写不进 vendored 类型 → 作者侧类型校验失效 |

`@shinexsf/pi-plugin-types` 是 types-only 包（随主包同版本发布，可作为插件仓 devDependencies 引用）；它**不在 `RUNTIME_PACKAGES` 里**（构建产物没有 `.js`，运行期谁都不 import 它），声明文件仍随 CLI 分发供 `plugin check` 写入插件目录。

`check-packaged` 对应的断言：

- **A**：`server/plugin-types/{index.d.ts,web.d.ts}` 存在
- **B.plugin / B.channel**：产物不得出现 `server/plugins/`、`server/channels/`、`server/channels/manifest.json`（纯平台；插件与渠道全部走 npm 或 local 安装）

打包态**极易漏掉的两处路径解析**：

1. 插件只来自 registry（`pluginsDir`），不存在随包目录兜底（`bundledPluginsDir` 已删除）。
2. 插件 web 资源目录解析走**插件快照**，路由段是内部 key（`piServer.key`），不是 npm 包名。
