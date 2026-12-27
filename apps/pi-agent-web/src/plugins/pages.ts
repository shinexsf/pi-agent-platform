/**
 * 插件页面（响应式缓存）—— 导航与路由的**唯一**数据源。
 *
 * 为什么不再有 `menus.ts`：`ui.page({ path, label, icon, component })` 是**一次注册**，
 * 服务端的 `/api/extensions` 已经把菜单字段摊到页面上，前端再 join 两遍就是双源。
 *
 * 为什么页面不进 `router.getRoutes()` 的静态表：插件页是运行期注册的，而 `nav-tree`
 * 是 `computed`（依赖 router 的响应式版本），动态 `addRoute` 时它不会自己重算 ——
 * 所以导航读这个 `shallowRef`，路由用 `syncPluginRoutes()` 增量登记。
 */

import { shallowRef, type ShallowRef } from 'vue';
import type { Router } from 'vue-router';
import type { RegistryPageDTO } from '@pi-agent-platform/api-types';
import { loadGlobalExtensions } from './host';

const pages: ShallowRef<RegistryPageDTO[]> = shallowRef([]);

export const pluginPages = pages;

/** 拉一次注册表（启动、插件启停后调用）。失败时清空，不让导航崩。 */
export async function refreshPluginPages(): Promise<void> {
  try {
    const body = await loadGlobalExtensions(true);
    pages.value = body.disabledByFlag ? [] : body.pages;
  } catch (err) {
    console.warn('[plugin] refresh pages failed', err);
    pages.value = [];
  }
}

/** 旧的兜底路径：没有自报 `path` 的插件页走这条静态路由。 */
export function legacyPluginPagePath(page: { key: string; id: string }): string {
  return `/plugin-page/${page.key}/${encodeURIComponent(page.id)}`;
}

/** 该页面的可点击路径（优先用作者声明的 `path`）。 */
export function pluginPagePath(page: RegistryPageDTO): string {
  return page.path && page.path.startsWith('/') ? page.path : legacyPluginPagePath(page);
}

/** 进导航的页面（有 label 且非 `nav:false`；`nav:false` 页仍保留 label/icon/order 供设置候选用）。 */
export function navPages(): RegistryPageDTO[] {
  return pages.value.filter((page) => typeof page.label === 'string' && page.label && page.nav !== false);
}

const PREFIX = 'plugin-page:';

let initialSync: Promise<void> | null = null;
let initialSyncRouter: Router | null = null;

/**
 * 冷启动初始化：拉全局注册表并登记插件路由（幂等，返回同一 promise）。
 * `/` 默认入口页也要等它完成，否则 defaultRoute 指向无壳插件页时路由还没登记。
 */
export function initPluginRoutes(router: Router): Promise<void> {
  if (initialSync && initialSyncRouter === router) return initialSync;
  initialSyncRouter = router;
  initialSync = refreshPluginPages().then(() => syncPluginRoutes(router));
  return initialSync;
}

/**
 * 把插件的真实路径登记进路由（`/im/channels` 这类）。
 *
 * 与内置路由冲突时**不抢**：退回兜底路径，避免插件把平台页面覆盖掉。
 * 先删上一轮登记的，`refreshPluginPages()` 之后调用即可。
 */
export function syncPluginRoutes(router: Router): void {
  for (const existing of router.getRoutes()) {
    if (typeof existing.name === 'string' && existing.name.startsWith(PREFIX)) {
      router.removeRoute(existing.name);
    }
  }
  const taken = new Set(router.getRoutes().map((r) => r.path));
  for (const page of pages.value) {
    if (page.directory) continue;
    const path = pluginPagePath(page);
    if (taken.has(path)) continue;
    const chrome = page.chrome === 'none' ? 'none' : 'host';
    // 无壳页：根路径 + 任意子路径都进同一个插件页（同页子路径变化不 remount，由 PluginPageView 复用实例）。
    const routePath = chrome === 'none' ? `${path}/:rest(.*)*` : path;
    taken.add(path);
    taken.add(routePath);
    router.addRoute({
      path: routePath,
      name: `${PREFIX}${page.key}:${page.id}`,
      component: () => import('../views/PluginPageView.vue'),
      meta: {
        fullWidth: true,
        pluginId: page.pluginId,
        key: page.key,
        pageId: page.id,
        chrome,
        pluginBasePath: path,
      },
    });
  }

  // 冷启动直接访问插件页（如刷新 /notifications）时，路由是**后加**的：
  // 首帧匹配不到任何路由 → `<main>` 空白。这里补一次重新解析。
  //
  // 坑（踩过一次）：不能拿 `currentRoute.fullPath` 当目标 —— 首次导航还没完成时
  // 它仍是初始的 `/`（START_LOCATION），重解析就会把 `/chat/<id>` 覆盖成 `/` →
  // 重定向到 `/agents`，表现得像"打开会话按钮回默认路由"。
  // 目标只认**地址栏**（去掉 base），这样重解析永远是幂等的。
  const current = router.currentRoute.value;
  if (current.matched.length === 0) {
    const base = import.meta.env.BASE_URL || '/';
    const pathname = window.location.pathname;
    const path = pathname.startsWith(base) ? `/${pathname.slice(base.length)}` : pathname;
    // 即使和目标地址相同也要 replace 一次：插件路由是刚 addRoute 进来的，
    // 同一路径此前是"未匹配"，不重解析就不会重新算 matched。
    void router.replace(`${path}${window.location.search}`);
  }
}
