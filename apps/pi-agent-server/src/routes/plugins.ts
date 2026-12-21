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
import { getPluginRuntimeContributions } from '@pi-agent-platform/core';
export interface PluginsRouterDeps {
  pluginsDir: string;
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

  // 单插件详情：声明 + 入口探测（不再有 requires.plugins / 依赖安装状态）
  app.get('/:id', (c) => {
    const id = resolvePluginId(c.req.param('id'));
    if (!id) return c.json({ error: 'plugin not found' }, 404);
    const detail = describePluginDetail(deps.pluginsDir, id);
    if (!detail) return c.json({ error: 'plugin not found' }, 404);
    const body: GetPluginDetailResponse = { detail };
    return c.json(body);
  });

  /**
   * `/:id/extensions` —— 统一运行期注册中心对单插件的完整贡献。
   *
   * server 进程事实（UI/routes/actions/interop/reverseMethods/static/rejected/registerError）
   * 直接来自 `PluginRuntimeRegistry`；worker/extension 只有可选 describe() 静态声明，
   * 真实注册采集不到（需实际运行会话后看会话资源）。
   * 未装载的插件返回空集合（不是 404）——"还没跑"与"没有这个插件"是两回事。
   */
  app.get('/:id/extensions', (c) => {
    const id = resolvePluginId(c.req.param('id'));
    if (!id) return c.json({ error: 'plugin not found' }, 404);
    const plugin = getPluginSnapshot(deps.pluginsDir).plugins.find((p) => p.entry.id === id);
    const contributions = getPluginRuntimeContributions(id);
    if (!contributions) {
      const body: PluginExtensionsResponse = {
        pluginId: id,
        key: plugin?.key ?? '',
        loaded: false,
        extensions: { menus: [], pages: [], headerActions: [], sessionHeaderActions: [], routes: [], surfaces: [], toolCards: [], messageRenderers: [], rejected: [] },
        interop: { topics: [], services: [] },
        actions: [],
        reverseMethods: [],
        static: null,
        declared: {},
        rejected: [],
      };
      return c.json(body);
    }
    const body: PluginExtensionsResponse = {
      pluginId: id,
      key: contributions.key,
      loaded: contributions.loaded,
      extensions: contributions.extensions,
      interop: contributions.interop,
      actions: contributions.actions,
      reverseMethods: contributions.reverseMethods,
      static: contributions.static
        ? {
            ...contributions.static,
            actionDescriptors: contributions.static.actionDescriptors.map((d) => ({
              action: d.action,
              params: d.params,
              tool: {
                name: d.tool.name,
                description: d.tool.description,
                ...(d.tool.exposure ? { exposure: d.tool.exposure } : {}),
                ...(d.tool.namespace
                  ? {
                      namespace:
                        typeof d.tool.namespace === 'string'
                          ? d.tool.namespace
                          : {
                              name: d.tool.namespace.name,
                              ...(d.tool.namespace.instructions
                                ? { instructions: d.tool.namespace.instructions }
                                : {}),
                            },
                    }
                  : {}),
              },
            })),
          }
        : null,
      declared: contributions.declared,
      rejected: contributions.rejected,
      ...(contributions.registerError ? { registerError: contributions.registerError } : {}),
    };
    return c.json(body);
  });

  return app;
}
