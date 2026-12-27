/**
 * 页面路由宿主（`host.route`）—— 无壳页/普通插件页的地址原语。
 *
 * 平台只做「整片路由归你 + 告知当前地址 + 地址变化通知 + 两个薄 helper」；
 * 内部子路由完全归插件（pushState/popstate 或 hash 由插件自己决定）。
 * 同页子路径变化不 remount 插件：`PluginPageView` 复用同一挂载，只调用 `notify()`。
 */

import type { PluginRouteHost, PluginRouteSnapshot } from '@shinexsf/pi-plugin-types/web';

function normalizeBasePath(basePath: string): string {
  let p = (basePath || '/').trim();
  if (!p.startsWith('/')) p = `/${p}`;
  if (p.length > 1) p = p.replace(/\/+$/, '');
  return p || '/';
}

function spaBase(): string {
  const base = import.meta.env.BASE_URL || '/';
  return base.endsWith('/') ? base : `${base}/`;
}

/** 当前浏览器地址去掉 SPA base（`/web/` 或 dev 的 `/`）后的应用内路径。 */
function appPathFromLocation(): string {
  const base = spaBase();
  const baseNoTrail = base.replace(/\/+$/, '');
  let pathname = window.location.pathname || '/';
  if (baseNoTrail && (pathname === baseNoTrail || pathname.startsWith(`${baseNoTrail}/`))) {
    pathname = pathname.slice(baseNoTrail.length) || '/';
  }
  if (!pathname.startsWith('/')) pathname = `/${pathname}`;
  if (pathname.length > 1) pathname = pathname.replace(/\/+$/, '');
  return pathname || '/';
}

function parseQuery(search: string): Record<string, string> {
  const query: Record<string, string> = {};
  const params = new URLSearchParams(search);
  params.forEach((value, key) => {
    query[key] = value;
  });
  return query;
}

function computeSubpath(path: string, basePath: string): string {
  if (path === basePath) return '';
  if (basePath !== '/' && path.startsWith(`${basePath}/`)) return path.slice(basePath.length);
  return path;
}

function readSnapshot(basePath: string): PluginRouteSnapshot {
  const path = appPathFromLocation();
  return {
    basePath,
    path,
    subpath: computeSubpath(path, basePath),
    query: parseQuery(window.location.search),
  };
}

function snapshotKey(snapshot: PluginRouteSnapshot): string {
  return `${snapshot.path}?${JSON.stringify(snapshot.query)}`;
}

function joinPath(basePath: string, subpath = ''): string {
  const base = normalizeBasePath(basePath);
  const raw = (subpath ?? '').trim();
  if (!raw) return base;
  if (raw.startsWith('?') || raw.startsWith('#')) return `${base}${raw}`;
  const cleaned = raw.replace(/^\/+/, '');
  const match = cleaned.match(/^([^?#]*)([?#].*)?$/);
  const segment = (match?.[1] ?? '').replace(/\/+$/, '');
  const suffix = match?.[2] ?? '';
  if (!segment) return `${base}${suffix}`;
  return base === '/' ? `/${segment}${suffix}` : `${base}/${segment}${suffix}`;
}

/** 拼出完整可分享地址（含 SPA base 与页面 basePath）。 */
export function pluginRouteHref(basePath: string, subpath = ''): string {
  const full = joinPath(basePath, subpath);
  const base = spaBase();
  if (base === '/') return full;
  return `${base.replace(/\/+$/, '')}${full.startsWith('/') ? full : `/${full}`}`;
}

export interface PluginRouteController {
  /** 传给插件 web 入口的 `host.route`。 */
  host: PluginRouteHost;
  /** 平台路由变化时调用（PluginPageView 的 route.fullPath watcher）；有变化才通知订阅者。 */
  notify(): void;
  dispose(): void;
}

export function createPluginRouteController(basePath: string): PluginRouteController {
  const rootPath = normalizeBasePath(basePath);
  const listeners = new Set<(route: PluginRouteSnapshot) => void>();
  let lastKey = snapshotKey(readSnapshot(rootPath));

  const dispatch = (force: boolean): void => {
    const next = readSnapshot(rootPath);
    const key = snapshotKey(next);
    if (!force && key === lastKey) return;
    lastKey = key;
    for (const listener of [...listeners]) {
      try {
        listener(next);
      } catch (err) {
        console.warn('[plugin] route subscriber failed', err);
      }
    }
  };

  const onPopState = (): void => dispatch(false);
  window.addEventListener('popstate', onPopState);

  const host: PluginRouteHost = {
    get basePath() {
      return rootPath;
    },
    get path() {
      return appPathFromLocation();
    },
    get subpath() {
      return computeSubpath(appPathFromLocation(), rootPath);
    },
    get query() {
      return parseQuery(window.location.search);
    },
    subscribe(fn) {
      listeners.add(fn);
      return () => {
        listeners.delete(fn);
      };
    },
    go(subpath = '', options) {
      const url = pluginRouteHref(rootPath, subpath);
      if (options?.replace) window.history.replaceState(null, '', url);
      else window.history.pushState(null, '', url);
      dispatch(true);
    },
    href(subpath = '') {
      return pluginRouteHref(rootPath, subpath);
    },
  };

  return {
    host,
    notify: () => dispatch(false),
    dispose() {
      window.removeEventListener('popstate', onPopState);
      listeners.clear();
    },
  };
}
