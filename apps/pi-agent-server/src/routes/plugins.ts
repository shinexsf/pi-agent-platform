/**
 * `GET /api/plugins` — 平台插件目录视图（change: plugin-mechanism / platform-plugins-catalog）。
 *
 * **只读**：安装/卸载/启停只能走 `pi-server plugin`，这里刻意不提供任何写端点。
 * 目录视图同样只读：不写 `registry.json`、不改目录；详情里的磁盘探测每次现读。
 */

import { Hono } from 'hono';
import type { GetPluginDetailResponse, ListPluginsResponse, PluginExtensionsResponse } from '@pi-agent-platform/api-types';
import {
  describePluginDetail,
  facetSupportMap,
  findPluginByKey,
  getPluginSnapshot,
  loadPlugins,
  toPluginEntryDTO,
} from '@pi-agent-platform/core';
import { getPluginExtensions } from '@pi-agent-platform/core';
import { pluginActionsOf, pluginInteropFor } from '../host-api-impl.js';
export interface PluginsRouterDeps {
  pluginsDir: string;
  /** pi 的 agent 目录（判定依赖安装时读它的 `settings.json` 与 `npm/node_modules`）。 */
  agentDir: string;
}

export function createPluginsRouter(deps: PluginsRouterDeps): Hono {
  const app = new Hono();

  app.get('/', (c) => {
    const snapshot = getPluginSnapshot(deps.pluginsDir);
    const body: ListPluginsResponse = {
      plugins: snapshot.plugins.map(toPluginEntryDTO),
      disabledByFlag: snapshot.disabledByFlag,
      pluginsDir: deps.pluginsDir,
      facetSupport: facetSupportMap(),
    };
    return c.json(body);
  });

  // 调试：强制重读（不重启 server）
  app.get('/reload', (c) => {
    const snapshot = loadPlugins(deps.pluginsDir);
    return c.json({ reloaded: true, count: snapshot.plugins.length });
  });

  /** 路由段 `:key` 是插件内部 key（`piServer.key`），反查真实 pluginId。 */
  const resolvePluginId = (key: string): string | undefined => findPluginByKey(deps.pluginsDir, key)?.entry.id;

  // 单插件详情：声明 + 入口探测 + 依赖安装状态
  app.get('/:id', (c) => {
    const id = resolvePluginId(c.req.param('id'));
    if (!id) return c.json({ error: 'plugin not found' }, 404);
    const detail = describePluginDetail(deps.pluginsDir, id, deps.agentDir);
    if (!detail) return c.json({ error: 'plugin not found' }, 404);
    const body: GetPluginDetailResponse = { detail };
    return c.json(body);
  });

  /**
   * `/:id/extensions` —— 该插件的运行期注册项（含被拒项与注册错误）。
   *
   * 与静态详情分开的原因：`/` 回答"装了什么"，这个回答"跑起来之后声明了什么"。
   * 未装载的插件返回空集合（不是 404）——"还没跑"与"没有这个插件"是两回事。
   */
  app.get('/:id/extensions', (c) => {
    const id = resolvePluginId(c.req.param('id'));
    if (!id) return c.json({ error: 'plugin not found' }, 404);
    const body: PluginExtensionsResponse = {
      pluginId: id,
      extensions: getPluginExtensions(id),
      interop: pluginInteropFor(id),
      // 动作面与 interop 并列：同一个插件声明了什么 topic/service/动作，
      // 页面一处能看全（否则排查"模型为什么没有这个工具"要跨三个端点）。
      actions: pluginActionsOf(id),
    };
    return c.json(body);
  });

  return app;
}
