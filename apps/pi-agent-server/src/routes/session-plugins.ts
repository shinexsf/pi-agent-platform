/**
 * 会话作用域的插件查询入口（会话级闸门结果 + rail 槽位/工具卡片）。
 *
 * 浏览器↔worker 不再有上行 `data.emit` 链路：需要触发插件逻辑时，浏览器调插件自己的
 * server HTTP 端点（`/api/p/<key>/*`），由 server facet 用
 * `host.sessions.call(sessionId, '<key>.<method>')` 转发到 worker。
 */

import { Hono } from 'hono';
import type { WorkerPool } from '@pi-agent-platform/core';
import { childLogger } from '@pi-agent-platform/core';
import { config } from '../config.js';
import { sessionRegistry } from '@pi-agent-platform/core';
import { getPluginSnapshot, resolveSessionPlugins, toPluginEntryDTO } from '@pi-agent-platform/core';
import { listSessionExtensions, pluginWebRevisions } from '@pi-agent-platform/core';
import type { AgentRepo } from '@pi-agent-platform/core';
import type { SessionRepo } from '@pi-agent-platform/core';

const logger = childLogger('plugin-emit');

export interface SessionPluginsRouterDeps {
  workerPool: WorkerPool;
  agentRepo: AgentRepo;
  sessionRepo: SessionRepo;
}

export function createSessionPluginsRouter(deps: SessionPluginsRouterDeps): Hono {
  const app = new Hono();

  /**
   * `GET /api/sessions/:id/plugins` —— 该会话**会话级闸门**的解析结果。
   *
   * 为什么需要它：`GET /api/plugins` 是全局视图（配置页用），跟"这个会话到底加载了哪些插件"无关。
   * web 槽位必须按会话渲染，否则 agent 没启用插件的会话也会冒出图标/面板（spec: plugin-facets 会话级闸门）。
   *
   * 占位会话（库里还没有行、agent 未定）返回全局可用集合：此时还谈不上闸门。
   */
  app.get('/:id/plugins', async (c) => {
    const sessionId = c.req.param('id');
    const snapshot = getPluginSnapshot(config.pluginsDir);
    if (snapshot.disabledByFlag) {
      return c.json({ disabledByFlag: true, plugins: [] });
    }

    const row = deps.sessionRepo.get(sessionId);
    const agent = row?.agentId ? deps.agentRepo.get(row.agentId) : null;
    if (!row) {
      return c.json({
        disabledByFlag: false,
        placeholder: true,
        plugins: snapshot.plugins.filter((p) => p.status === 'active').map(toPluginEntryDTO),
      });
    }

    try {
      // 与会话 worker 实际装载**同源**：优先用 spawn 时下发的那份快照；
      // 只有在没有存活会话对象（worker 已回收）时才回落到会话行的 config 重新推导。
      // 绝不使用 agent 的当前 extensions —— 那是"现在"的配置，会话是"当时"的快照。
      const live = sessionRegistry().get(sessionId);
      // Workerless tracked sessions（SSE / 冷会话锚点）的 `plugins` 还是空默认值，不能当真；
      // 只有存活 worker 的会话对象才持有 spawn 时的真实快照（alive=false 时回落会话行配置）。
      const resolved = live && live.alive
        ? live.plugins
        : resolveSessionPlugins({
            snapshot,
            // 启用列表与会话 worker 同源：会话行是 spawn 时的快照，没有该字段才回落到 agent。
            // 漏传的后果是 **全部插件被判"该 agent 未启用"**（见 `/extensions` 同款注释）。
            enabledPlugins: row.config?.plugins ?? agent?.config?.plugins ?? [],
          });
      const byId = new Map(snapshot.plugins.map((p) => [p.entry.id, p]));
      return c.json({
        disabledByFlag: false,
        placeholder: false,
        plugins: resolved
          .filter((r) => r.enabled)
          .map((r) => {
            const loaded = byId.get(r.id);
            return loaded ? toPluginEntryDTO(loaded) : { id: r.id, enabled: true, facets: {} };
          }),
      });
    } catch (err) {
      logger.warn({ sessionId, err: String(err) }, 'session plugin resolution failed');
      return c.json({ disabledByFlag: false, plugins: [] });
    }
  });

  /**
   * `GET /api/sessions/:id/extensions` —— 该会话生效的 rail 槽位与工具卡片。
   *
   * 与 `/:id/plugins` 的分工：那个只说"哪些插件对这个会话启用"，这个说"启用的插件贡献了什么界面"。
   */
  app.get('/:id/extensions', async (c) => {
    const sessionId = c.req.param('id');
    const snapshot = getPluginSnapshot(config.pluginsDir);
    if (snapshot.disabledByFlag) {
      return c.json({ surfaces: [], toolCards: [], headerActions: [], messageRenderers: [], disabled: {}, disabledByFlag: true });
    }

    const session = deps.sessionRepo.get(sessionId);
    const agent = session?.agentId ? deps.agentRepo.get(session.agentId) : null;
    if (!session) {
      const all = new Set(snapshot.plugins.filter((p) => p.status === 'active').map((p) => p.entry.id));
      const { surfaces, toolCards, headerActions, messageRenderers } = listSessionExtensions(all);
      return c.json({
        surfaces: surfaces.map(({ pluginId, key, def }) => ({ pluginId, key, ...def })),
        toolCards: toolCards.map(({ pluginId, key, def }) => ({ pluginId, key, ...def })),
        headerActions: headerActions.map(({ pluginId, key, def }) => ({ pluginId, key, ...def })),
        messageRenderers: messageRenderers.map(({ pluginId, key, def }) => ({ pluginId, key, ...def })),
        disabled: {},
        disabledByFlag: false,
        placeholder: true,
        revs: pluginWebRevisions(config.pluginsDir),
      });
    }

    try {
      // 优先用存活会话对象里那份 spawn 时下发的快照（与 worker 实际装载同源）；
      // 回落时才按会话行（没有该字段再用 agent）重新推导。
      const live = sessionRegistry().get(sessionId);
      // Workerless tracked sessions（SSE / 冷会话锚点）的 `plugins` 还是空默认值，不能当真；
      // 只有存活 worker 的会话对象才持有 spawn 时的真实快照（alive=false 时回落会话行配置）。
      const resolved = live && live.alive
        ? live.plugins
        : resolveSessionPlugins({
            snapshot,
            // ⚠️ 别漏这个参数：`resolveSessionPlugins` 的 `enabledPlugins` 缺省是空集合，
            // 漏传会让**所有**插件都被判成"该 agent 未启用此插件"，
            // 于是会话作用域的 rail 槽位 / 工具卡片永远渲染不出来（2026-11-20 实测踩到）。
            enabledPlugins: session.config?.plugins ?? agent?.config?.plugins ?? [],
          });
      const enabled = new Set(resolved.filter((r) => r.enabled).map((r) => r.id));
      const { surfaces, toolCards, headerActions, messageRenderers } = listSessionExtensions(enabled);
      // 有 always 贡献的插件即使未在会话启用列表里也仍然在会话页生效，不列入 disabled 提示。
      const alwaysVisible = new Set(
        [
          ...surfaces.map((x) => x.pluginId),
          ...toolCards.map((x) => x.pluginId),
          ...headerActions.map((x) => x.pluginId),
          ...messageRenderers.map((x) => x.pluginId),
        ].filter((id) => !enabled.has(id)),
      );
      const disabled: Record<string, string> = {};
      for (const r of resolved) {
        if (!r.enabled && !alwaysVisible.has(r.id)) disabled[r.id] = r.reason ?? '未启用';
      }
      return c.json({
        surfaces: surfaces.map(({ pluginId, key, def }) => ({ pluginId, key, ...def })),
        toolCards: toolCards.map(({ pluginId, key, def }) => ({ pluginId, key, ...def })),
        headerActions: headerActions.map(({ pluginId, key, def }) => ({ pluginId, key, ...def })),
        messageRenderers: messageRenderers.map(({ pluginId, key, def }) => ({ pluginId, key, ...def })),
        disabled,
        disabledByFlag: false,
        placeholder: false,
        revs: pluginWebRevisions(config.pluginsDir),
      });
    } catch (err) {
      logger.warn({ sessionId, err: String(err) }, 'session extension resolution failed');
      return c.json({ surfaces: [], toolCards: [], headerActions: [], messageRenderers: [], disabled: {}, disabledByFlag: false });
    }
  });

  return app;
}
