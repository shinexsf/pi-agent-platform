/**
 * `pi-server plugin` — 插件安装与注册（change: plugin-mechanism）。
 *
 * 设计约束：
 * - **安装只能走 CLI**：server 不暴露任何安装端点
 * - 插件就是一个 npm 包 + 目录约定；`registry.json` 是安装事实的唯一来源
 * - `dependencies` 装进插件自己的 `node_modules`；`peerDependencies`（pi 原生插件）
 *   **不装副本**，只建 junction/symlink 指向 pi 的安装目录（同一实例）
 * - 任一步失败都不写登记（避免"注册了跑不起来"的僵尸条目）
 *
 * 两条入口，落点相同（`<pluginsDir>/local-plugins/<包名>` 那条只属于 `install`）：
 * - `install <pkg[@ver]>`：从 npm registry（私有 verdaccio / 公网）拉包 → 解包 → 复用 `add`
 * - `add <dir>`：登记一个已经在本机的目录（作者本地调试、离线 tgz 都用它）
 *
 * **落点按执行用户解析**：`pluginsDir() = $PI_SERVER_PLUGINS_DIR ?? <homedir>/.pi/server/plugins`。
 * 于是"谁跑 server，就用谁跑 install"——`sudo -u <server 属主> pi-server plugin install …`
 * 就是跨用户场景的正解，不需要往别人的数据根里塞权限。装完会核对运行中实例是否真的读到它。
 */

import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import process from 'node:process';
import Database from 'better-sqlite3';
import {
  acquireRegistryLock,
  addTombstone,
  describePluginState,
  detectFacets,
  isTombstoned,
  pluginDir,
  readRegistry,
  removeEntry,
  removeTombstone,
  scanPluginDirs,
  upsertEntry,
  writeRegistry,
  withRegistry,
  deletePluginDir,
} from '@pi-agent-platform/core/plugins';
import { PLUGIN_API_VERSION } from '@pi-agent-platform/core/plugins';
import type { PluginRegistryFile } from '@pi-agent-platform/plugin-types';
import { error, log, warn } from '../logger.js';
import { isRunning, resolveServerPort } from '../daemon.js';
import { bundledPluginsDir, databasePath, piNpmModulesDir, pluginRegistryFile, pluginsDir } from '../paths.js';
import { ensureVendoredTypes, PLUGIN_TYPES_VERSION, readVendoredTypesVersion } from '../plugin-types-vendor.js';

interface PackageJsonLike {
  name?: string;
  version?: string;
  dependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
  peerDependenciesMeta?: Record<string, { optional?: boolean }>;
  piServer?: { apiVersion?: string; requires?: { plugins?: Record<string, string> } };
}

function readPackageJson(dir: string): PackageJsonLike | null {
  const file = path.join(dir, 'package.json');
  if (!existsSync(file)) return null;
  try {
    return JSON.parse(readFileSync(file, 'utf-8')) as PackageJsonLike;
  } catch {
    return null;
  }
}

// ---------- 安装步骤 ----------

/** 1) 装私有依赖。没有 dependencies 就跳过（避免无网也跑一次 npm）。 */
function installDependencies(dir: string, pkg: PackageJsonLike): boolean {
  const deps = Object.keys(pkg.dependencies ?? {});
  if (deps.length === 0) {
    log(`no dependencies to install (${pkg.name})`);
    return true;
  }
  log(`installing ${deps.length} dependencies with --omit=dev …`);
  const res = spawnSync('npm', ['install', '--omit=dev', '--no-audit', '--no-fund'], {
    cwd: dir,
    stdio: 'inherit',
    shell: process.platform === 'win32',
  });
  if (res.status !== 0) {
    error(`npm install failed (exit ${res.status ?? 'null'})`);
    return false;
  }
  return true;
}

/**
 * 2) 为 pi 原生插件依赖建链接（不装副本）。
 *
 * 目标不存在 → 记为 missing（由 requires.plugins 校验报告），不阻断安装。
 */
function linkPeerPlugins(dir: string, pkg: PackageJsonLike): { linked: string[]; missing: string[] } {
  const linked: string[] = [];
  const missing: string[] = [];
  const peers = Object.keys(pkg.peerDependencies ?? {});
  const piModules = piNpmModulesDir();

  for (const name of peers) {
    const target = path.join(piModules, name);
    if (!existsSync(target)) {
      missing.push(name);
      continue;
    }
    const linkPath = path.join(dir, 'node_modules', name);
    mkdirSync(path.dirname(linkPath), { recursive: true });
    // 已存在的实体副本（例如误用 --omit=dev 之前装过）先删掉，避免遮蔽链接
    if (existsSync(linkPath)) rmSync(linkPath, { recursive: true, force: true });
    // Windows 用 junction（免管理员），其它平台用目录 symlink
    symlinkSync(target, linkPath, process.platform === 'win32' ? 'junction' : 'dir');
    linked.push(name);
  }
  return { linked, missing };
}

/** 3) 校验链接真的指向 pi 的安装目录（防止悄悄用了副本）。 */
function verifyPeerLinks(dir: string, linked: string[]): string[] {
  const piModules = piNpmModulesDir();
  const bad: string[] = [];
  for (const name of linked) {
    try {
      const real = realpathSync(path.join(dir, 'node_modules', name));
      if (!real.startsWith(piModules)) bad.push(`${name} → ${real}`);
    } catch {
      bad.push(`${name}（无法解析）`);
    }
  }
  return bad;
}

// ---------- 子命令 ----------

export async function pluginAddCommand(rawDir: string): Promise<void> {
  const dir = path.resolve(rawDir);
  const pkg = readPackageJson(dir);
  if (!pkg) {
    error(`not a package directory (missing package.json): ${dir}`);
    process.exit(1);
  }
  if (typeof pkg.name !== 'string' || typeof pkg.version !== 'string') {
    error('package.json must declare name and version');
    process.exit(1);
  }
  const apiVersion = pkg.piServer?.apiVersion;
  if (typeof apiVersion !== 'string') {
    error(`package.json is missing "piServer.apiVersion" (expected "${PLUGIN_API_VERSION}")`);
    process.exit(1);
  }
  if (apiVersion !== PLUGIN_API_VERSION) {
    error(`apiVersion mismatch: plugin declares ${apiVersion}, platform expects ${PLUGIN_API_VERSION}`);
    process.exit(1);
  }

  const facets = detectFacets(dir);
  if (facets.length === 0) {
    error('no facet found — expected at least one of server/ worker/ extension/ web/ with index.js');
    process.exit(1);
  }

  // 先抢锁再装：避免白装一轮（也避免两个 CLI 同时链接同一目录）
  const lock = acquireRegistryLock(pluginsDir());
  if (!lock) {
    error('registry is locked by another process (retry in a couple of minutes)');
    process.exit(1);
  }
  try {
    if (!installDependencies(dir, pkg)) process.exit(1);

    const { linked, missing } = linkPeerPlugins(dir, pkg);
    if (linked.length > 0) log(`linked peer plugins → pi install: ${linked.join(', ')}`);
    if (missing.length > 0) {
      warn(`peer plugins not installed in pi: ${missing.join(', ')} — the plugin will not load for any session until they are`);
    }

    const badLinks = verifyPeerLinks(dir, linked);
    if (badLinks.length > 0) {
      warn(`peer link verification failed (a second copy may shadow pi's): ${badLinks.join('; ')}`);
    }

    // 安装前先机械校验：入口在不在、是不是 ESM、web 产物有没有裸说明符。
    // 失败就不写 registry —— 避免"登记了但跑不起来"的僵尸条目。
    const { checkPluginDir, formatCheckResult } = await import('@pi-agent-platform/core/plugins');
    const check = checkPluginDir(dir);
    if (!check.ok) {
      for (const line of formatCheckResult(check)) error(line);
      error('plugin check failed — nothing registered');
      process.exit(1);
    }
    ensureVendoredTypes(dir);

    const entry: PluginRegistryFile['plugins'][number] = { id: pkg.name as string, dir, enabled: true };
    const next = upsertEntry(readRegistry(pluginRegistryFile()), entry);
    writeRegistry(pluginRegistryFile(), next);

    log(`registered ${pkg.name}@${pkg.version} (facets: ${facets.join(', ')})`);
    log('restart the server, or wait for the registry watcher, to load it');
  } finally {
    lock.release();
  }
}

// ---------- install：从 registry 拉包并落到 local-plugins ----------

/** `@scope/name@1.2.3` / `name@1.2.3` / `name` → 拆包名与版本。
 *
 * 作用域包名的 `@` 在开头，不能当分隔符：只有 `lastIndexOf('@') > 0` 才算“带版本”。
 */
function parsePluginSpec(spec: string): { name: string; version?: string } {
  const at = spec.lastIndexOf('@');
  if (at > 0) {
    const version = spec.slice(at + 1).trim();
    return { name: spec.slice(0, at), version: version || undefined };
  }
  return { name: spec.trim(), version: undefined };
}

/** `~/.npmrc` 里的 `@scope:registry=`（与 npm 一致：后写的胜）。没有就返回 undefined（走 npm 默认源）。 */
function scopeRegistry(name: string): string | undefined {
  if (!name.startsWith('@')) return undefined;
  const scope = name.split('/')[0];
  const file = path.join(os.homedir(), '.npmrc');
  if (!existsSync(file)) return undefined;
  let hit: string | undefined;
  for (const line of readFileSync(file, 'utf-8').split(/\r?\n/)) {
    const m = /^\s*(\S+?)\s*:\s*registry\s*=\s*(\S+)\s*$/.exec(line);
    if (m && m[1] === scope) hit = m[2]!.replace(/\/+$/, '');
  }
  return hit;
}

function sha256File(file: string): string {
  return createHash('sha256').update(readFileSync(file)).digest('hex');
}

/** 解 tgz。用系统 `tar`（POSIX / Windows 10 1803+ 自带 bsdtar），失败时给退路。 */
function extractTarball(tgz: string, into: string): boolean {
  mkdirSync(into, { recursive: true });
  const res = spawnSync('tar', ['-xzf', tgz, '-C', into], { encoding: 'utf-8' });
  if (res.error || res.status !== 0) {
    const why = res.error?.message ?? (res.stderr || '').trim() ?? `exit ${res.status}`;
    error(`解包失败（${why}）`);
    error(`退路：把 ${tgz} 自行解压，然后 \`pi-server plugin add <解压出的 package 目录>\``);
    return false;
  }
  return true;
}

/** 升级时必须原样保留的运行期文件（渠道插件的真实凭据就在 config.json / state 里）。 */
const PRESERVED_ENTRIES = ['config.json', 'state', 'installed.json'];

async function tryReload(port: number): Promise<boolean> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 15_000);
  try {
    const res = await fetch(`http://localhost:${port}/api/extensions/reload`, {
      method: 'POST',
      signal: ctrl.signal,
    });
    return res.ok;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 装完核对：运行中的实例到底读没读到它。
 *
 * 这是跨用户场景唯一的防默坑：装到 A 用户的目录、server 属主是 B 时，一切命令都返回成功，
 * 但插件永远不会出现。所以只要 server 能连上，就比一次 `dir`。
 */
async function verifyInstalled(id: string, dir: string, port: number): Promise<void> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 5_000);
  try {
    const res = await fetch(`http://localhost:${port}/api/plugins`, { signal: ctrl.signal });
    if (!res.ok) return;
    const body = (await res.json()) as { plugins?: Array<{ id?: string; dir?: string; status?: string }> };
    const hit = body.plugins?.find((p) => p.id === id);
    const sameDir = (a?: string): boolean =>
      Boolean(a) && path.resolve(a as string).toLowerCase() === path.resolve(dir).toLowerCase();
    if (!hit) {
      warn(
        `已装到 ${dir}，但 :${port} 上的实例列表里没有它 —— 那个实例读的可能是别的 pluginsDir` +
          `（另一个用户的数据根？）。重启后仍不出现就查 PI_SERVER_PLUGINS_DIR。`,
      );
      return;
    }
    if (!sameDir(hit.dir)) {
      warn(`实例读的是 ${hit.dir}，不是刚装的 ${dir} → 这个插件不会生效（安装目录与实例属主不匹配）`);
      return;
    }
    log(`visible on :${port} (status: ${hit.status})`);
  } catch {
    // server 没起 / 端口不对：不算错误，下次启动自然会读到
  } finally {
    clearTimeout(timer);
  }
}

/**
 * `pi-server plugin install <spec>` —— 从 registry 装/升级一个插件。
 *
 * 落点固定为 `<pluginsDir>/local-plugins/<包名>`（作用域包名 → 嵌套目录）。
 * 选这一层的原因：`scanPluginDirs()` 只扫 `pluginsDir` 的**直接**子目录，于是半成品
 * 不会被当成 orphan 插件；同时与历史手工安装（脚本）的目录一致，升级无需迁移。
 */
export async function pluginInstallCommand(
  rawSpec: string,
  opts: { registry?: string; noReload?: boolean; port?: number; keepTarball?: boolean } = {},
): Promise<void> {
  const spec = parsePluginSpec(rawSpec);
  if (!spec.name) {
    error('需要包名，例如：pi-server plugin install @shinexsf/plugin-issues[@0.0.1]');
    process.exit(1);
  }
  const registry = opts.registry?.replace(/\/+$/, '') ?? scopeRegistry(spec.name);
  const target = spec.version ? `${spec.name}@${spec.version}` : spec.name;
  log(`installing ${target}${registry ? ` from ${registry}` : ' (npm default registry)'}`);

  const tmpRoot = mkdtempSync(path.join(os.tmpdir(), 'pi-plugin-install-'));
  const finish = (): void => {
    if (!opts.keepTarball) rmSync(tmpRoot, { recursive: true, force: true });
    else log(`tarball kept: ${path.join(tmpRoot, 'package.tgz')}`);
  };

  // 1) 下载（不加 --silent：失败时要把 npm 的真实报错带出来；产物按目录扫，不解析 stdout）
  const args = ['pack', target, ...(registry ? ['--registry', registry] : [])];
  const packed = spawnSync('npm', args, {
    cwd: tmpRoot,
    encoding: 'utf-8',
    shell: process.platform === 'win32',
  });
  if (packed.error || packed.status !== 0) {
    const why =
      packed.error?.message ??
      ((packed.stderr || packed.stdout || '').trim() || `exit ${packed.status}`);
    error(`npm pack 失败：\n${why}`);
    error('排查：版本是否存在？~/.npmrc 里该 scope 的 token 配了吗？registry 可达吗？');
    finish();
    process.exit(1);
  }
  const tgz = readdirSync(tmpRoot).find((f) => f.endsWith('.tgz'));
  if (!tgz) {
    error('npm pack 没产出 tarball');
    finish();
    process.exit(1);
  }
  const tgzPath = path.join(tmpRoot, tgz);
  if (opts.keepTarball) cpSync(tgzPath, path.join(tmpRoot, 'package.tgz'));
  const sha = sha256File(tgzPath);
  log(`tarball ${tgz}  sha256=${sha.slice(0, 16)}…`);

  // 2) 解包 + 读清单
  const extractDir = path.join(tmpRoot, 'x');
  if (!extractTarball(tgzPath, extractDir)) {
    finish();
    process.exit(1);
  }
  const src = path.join(extractDir, 'package');
  const pkg = readPackageJson(src);
  if (!pkg?.name) {
    error(`tarball 结构不符（缺 package/package.json）：${tgz}`);
    finish();
    process.exit(1);
  }
  const pkgName = pkg.name;
  const dest = path.join(pluginsDir(), 'local-plugins', ...pkgName.split('/'));
  log(`id = ${pkgName}@${pkg.version ?? '?'} → ${dest}`);

  // 3) 保留运行期文件 → 换代码
  const stash = path.join(tmpRoot, 'keep');
  mkdirSync(stash, { recursive: true });
  const kept: string[] = [];
  for (const name of PRESERVED_ENTRIES) {
    const from = path.join(dest, name);
    if (!existsSync(from)) continue;
    cpSync(from, path.join(stash, name), { recursive: true });
    kept.push(name);
  }
  rmSync(dest, { recursive: true, force: true });
  mkdirSync(dest, { recursive: true });
  cpSync(src, dest, { recursive: true });
  for (const name of kept) cpSync(path.join(stash, name), path.join(dest, name), { recursive: true });
  if (kept.length > 0) log(`preserved: ${kept.join(', ')}`);
  writeFileSync(
    path.join(dest, 'installed.json'),
    `${JSON.stringify(
      {
        id: pkgName,
        package: pkgName,
        version: pkg.version,
        sha256: sha,
        registry: registry ?? '(npm default)',
        installedAt: new Date().toISOString(),
      },
      null,
      2,
    )}\n`,
    'utf-8',
  );

  // 4) 注册 + 装依赖 + 机械校验（复用 add：同一套规则，两条入口不许漂）
  await pluginAddCommand(dest);

  // 5) 生效 + 防默坑
  const port = opts.port ?? resolveServerPort();
  if (!opts.noReload && isRunning()) {
    if (await tryReload(port)) log(`reloaded on :${port}`);
    else warn(`reload 失败（:${port}）—— 稍后可手动 pi-server plugin reload -p ${port}`);
  }
  await verifyInstalled(pkgName, dest, port);
  log(`想在会话里用它：把 "${pkgName}" 写进 agent 的 config.plugins`);
  finish();
}

export async function pluginListCommand(): Promise<void> {
  const registry = pluginRegistryFile();
  const data = readRegistry(registry);
  const bundledRoot = bundledPluginsDir();
  const rows: string[] = [];
  const seen = new Set<string>();

  // bundled：目录存在即生效（墓碑挡掉的不列）
  for (const dir of scanPluginDirs(bundledRoot)) {
    const id = path.basename(dir);
    seen.add(id);
    if (isTombstoned(data, id)) {
      rows.push(`${id}  -  removed(bundled)  -  ${dir}  (已卸载；plugin enable 可恢复)`);
      continue;
    }
    const state = describePluginState({ id, dir, enabled: true });
    rows.push(formatRow(id, 'bundled', state));
  }

  for (const entry of data.plugins) {
    seen.add(entry.id);
    const state = describePluginState(entry);
    // source 列区分“从 registry 装的”（有 installed.json 台账）与“手工登记的目录”。
    const source = existsSync(path.join(entry.dir, 'installed.json')) ? 'registry' : 'user';
    rows.push(formatRow(entry.id, source, state));
  }

  // 用户目录里有目录但没登记 → orphan
  for (const dir of scanPluginDirs(pluginsDir())) {
    const id = path.basename(dir);
    if (seen.has(id)) continue;
    rows.push(`${id}  -  orphan  -  -  -  ${dir}  (目录存在但未登记；用 plugin add 重新登记)`);
  }

  if (rows.length === 0) {
    log('no plugins installed');
    return;
  }
  process.stdout.write(`id  version  source  status  facets  dir\n${rows.join('\n')}\n`);
  process.stdout.write(`\nregistry: ${registry}\nbundled:  ${bundledRoot}\n`);
}

function formatRow(
  id: string,
  source: 'bundled' | 'user' | 'registry',
  state: ReturnType<typeof describePluginState>,
): string {
  const facetList =
    Object.entries(state.facets)
      .filter(([, on]) => on)
      .map(([name]) => name)
      .join(',') || '-';
  return [
    id,
    state.manifest?.version ?? '?',
    source,
    state.status,
    facetList,
    state.manifest ? '' : '(no package.json)',
    state.reason ? `(${state.reason})` : '',
  ]
    .filter(Boolean)
    .join('  ');
}

/** bundled 插件是否在盘上（用于决定 enable/disable/remove 走哪条路）。 */
function isBundled(id: string): boolean {
  return existsSync(path.join(bundledPluginsDir(), id, 'package.json'));
}

function setEnabled(id: string, enabled: boolean): void {
  if (isBundled(id)) {
    // bundled 的"停用/启用"= 墓碑的增删：目录不能删（随包分发），登记也不该有。
    const res = withRegistry(pluginRegistryFile(), (data) => ({
      data: enabled ? removeTombstone(data, id) : addTombstone(data, id),
      result: true,
    }));
    if (!res.ok) {
      error(`failed to write registry: ${res.reason}`);
      process.exit(1);
    }
    log(`${id} (bundled) ${enabled ? 'enabled' : 'disabled'}`);
    log('生效：server facet 立即（插件目录变化会被监听）；worker/pi 扩展 facet 待下次 spawn');
    return;
  }

  const res = withRegistry(pluginRegistryFile(), (data) => {
    const entry = data.plugins.find((p) => p.id === id);
    if (!entry) return { data, result: null };
    const next = data.plugins.map((p) => (p.id === id ? { ...p, enabled } : p));
    return { data: { ...data, plugins: next }, result: entry };
  });
  if (!res.ok) {
    error(`failed to write registry: ${res.reason}`);
    process.exit(1);
  }
  if (!res.result) {
    error(`plugin not installed: ${id}`);
    process.exit(1);
  }
  log(`${id} ${enabled ? 'enabled' : 'disabled'}`);
}

export async function pluginEnableCommand(id: string): Promise<void> {
  setEnabled(id, true);
}

export async function pluginDisableCommand(id: string): Promise<void> {
  setEnabled(id, false);
}

/** 读迁移台账，返回该插件登记过的表名（DB 不存在 / 表不存在 → 空）。 */
function pluginTables(id: string): string[] {
  const file = databasePath();
  if (!existsSync(file)) return [];
  try {
    const raw = new Database(file, { readonly: true });
    try {
      const rows = raw
        .prepare('SELECT name FROM plugin_migrations WHERE plugin_id = ? ORDER BY name')
        .all(id) as Array<{ name: string }>;
      return rows.map((r) => r.name);
    } finally {
      raw.close();
    }
  } catch {
    return [];
  }
}

/**
 * `plugin remove` —— 只删登记与墓碑，**数据一律保留**。
 *
 * bundled：写墓碑（目录随包分发，删了下次升级又回来，所以用墓碑表达"用户不要它"）。
 * user：删 registry 条目（`--purge` 才删目录）。
 * 两种都把"留下的表"打出来让用户自己决定 —— 自动删表不可逆，平台不做。
 */
export async function pluginRemoveCommand(
  id: string,
  opts: { purge?: boolean; force?: boolean } = {},
): Promise<void> {
  const bundled = isBundled(id);
  const tables = pluginTables(id);

  if (bundled) {
    const res = withRegistry(pluginRegistryFile(), (data) => ({
      data: addTombstone(data, id),
      result: true,
    }));
    if (!res.ok) {
      error(`failed to write registry: ${res.reason}`);
      process.exit(1);
    }
    log(`${id} (bundled) removed — 目录保留，墓碑已写入（升级不会复活；plugin enable 可恢复）`);
  } else {
    // 记下登记的真实目录：`install` 落在 `local-plugins/<包名>`，`add` 可以指向任意外部目录，
    // 所以 purge 不能靠 `pluginDir(pluginsDir,id)` 猜（猜错就是“说删了但没删”）。
    const registered = readRegistry(pluginRegistryFile()).plugins.find((p) => p.id === id);
    const res = withRegistry(pluginRegistryFile(), (data) => {
      const exists = data.plugins.some((p) => p.id === id);
      return { data: removeEntry(data, id), result: exists };
    });
    if (!res.ok) {
      error(`failed to write registry: ${res.reason}`);
      process.exit(1);
    }
    log(res.result ? `${id} unregistered` : `${id} was not registered (nothing to unregister)`);
    if (opts.purge) {
      if (!registered && !existsSync(pluginDir(pluginsDir(), id))) {
        warn('未登记且 pluginsDir 下没有同名目录 —— 定位不到安装目录（remove 不重记历史）');
        warn('处理：手动删除那个目录；或先 plugin add <dir> 重新登记，再用 remove --purge');
        return;
      }
      const dir = registered?.dir ?? pluginDir(pluginsDir(), id);
      const root = path.resolve(pluginsDir());
      const inside = path.resolve(dir) === root || path.resolve(dir).startsWith(root + path.sep);
      if (!existsSync(dir)) {
        log(`install directory not found: ${dir}`);
      } else if (!inside && !opts.force) {
        warn(`安装目录在 pluginsDir 之外：${dir}`);
        warn('为防误删，默认不动它（确认后加 --force，或手动删）');
      } else {
        rmSync(dir, { recursive: true, force: true });
        log(`deleted ${dir}`);
      }
    } else {
      log('install directory kept (use --purge to delete it)');
    }
  }

  if (tables.length > 0) {
    log('');
    log(`留下的表（数据未删除，需要时自行清理）：${tables.join(', ')}`);
  }
}

/**
 * `pi-server plugin reload` —— 让运行中的 server 按磁盘现状重装插件（**不重启**）。
 *
 * 为什么需要它：插件**代码**变化不会被 registry 监听捕获（本期不监听插件目录）。
 * 生效边界：server facet 立即生效；worker / pi 扩展 facet 等下次 spawn；浏览器刷新。
 */
export async function pluginReloadCommand(opts: { port?: number } = {}): Promise<void> {
  const port = opts.port ?? resolveServerPort();
  const url = `http://localhost:${port}/api/extensions/reload`;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 15_000);
  let body: Record<string, unknown> | null = null;
  try {
    const res = await fetch(url, { method: 'POST', signal: ctrl.signal });
    body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
    if (!res.ok) {
      error(`reload failed (${res.status}): ${body ? JSON.stringify(body) : 'no body'}`);
      process.exit(1);
    }
  } catch (err) {
    error(`cannot reach server at ${url} — is it running? (${String(err)})`);
    process.exit(1);
  } finally {
    clearTimeout(timer);
  }

  const s = body ?? {};
  log(
    `reloaded: plugins=${s.plugins ?? '?'} menus=${s.menus ?? '?'} pages=${s.pages ?? '?'} ` +
      `routes=${s.routes ?? '?'} rejected=${s.rejected ?? '?'} imports=${s.imports ?? '?'}`,
  );
  log('生效范围：server facet 已生效；worker / pi 扩展 facet 待下次 spawn；浏览器刷新即可');
}

/**
 * `pi-server plugin check <dir>` —— 安装前/排障用的机械校验。
 *
 * 与打包自检共用同一套规则（`core/plugins/check.ts`）：存在性 / ESM / 说明符白名单。
 * 顺便把 vendored 类型写进插件目录并比对版本。
 */
export async function pluginCheckCommand(dir: string): Promise<void> {
  const target = path.resolve(dir);
  const { checkPluginDir, formatCheckResult } = await import('@pi-agent-platform/core/plugins');
  const result = checkPluginDir(target);
  for (const line of formatCheckResult(result)) {
    if (line.includes('✗')) error(line);
    else if (line.includes('!')) warn(line);
    else log(line);
  }
  ensureVendoredTypes(target);
  const typesVersion = readVendoredTypesVersion(target);
  if (typesVersion && typesVersion !== PLUGIN_TYPES_VERSION) {
    error(`vendored types are stale (${typesVersion} ≠ ${PLUGIN_TYPES_VERSION})`);
    process.exit(1);
  }
  if (!result.ok) process.exit(1);
  log('check passed');
}
