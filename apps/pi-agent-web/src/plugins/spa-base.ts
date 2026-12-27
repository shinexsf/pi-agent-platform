/**
 * SPA base 与全站地址拼装（`host.url` / `host.route` 共用）。
 *
 * 平台是唯一知道部署 base 的地方：生产由 server 托管在 `/web/`，vite dev 为 `/`。
 * 插件 web 只拿到 `host.url(path?)`，不要自己硬编码 `/web/`。
 */

/** 规范化 SPA base：始终以 `/` 结尾（`/` 或 `/web/`）。 */
export function spaBase(): string {
  const base = import.meta.env.BASE_URL || '/';
  return base.endsWith('/') ? base : `${base}/`;
}

/** 去掉 SPA base 前缀，得到应用内路径（`/web/app-probe` → `/app-probe`）。 */
export function stripSpaBase(pathname: string): string {
  const baseNoTrail = spaBase().replace(/\/+$/, '');
  let p = pathname || '/';
  if (baseNoTrail && (p === baseNoTrail || p.startsWith(`${baseNoTrail}/`))) {
    p = p.slice(baseNoTrail.length) || '/';
  }
  if (!p.startsWith('/')) p = `/${p}`;
  if (p.length > 1) p = p.replace(/\/+$/, '');
  return p || '/';
}

/**
 * 给应用内 path 拼上 SPA base（`host.url` 的实现）。
 *
 * - `url('/agents')` → base `/` 时 `/agents`；base `/web/` 时 `/web/agents`
 * - `url()` / `url('/')` → base 根（`/` 或 `/web/`）；`url('/?x=1')` → `/web/?x=1`
 * - 保留 query / hash；path 不以 `/` 开头按 `/` 处理
 * - 已带 base 前缀（如 base `/web/` 时传 `/web/agents`）不重复拼（幂等）
 * - 非法 / 空 / 非字符串 → 返回 base 根
 */
export function withSpaBase(path?: string): string {
  const base = spaBase();
  if (typeof path !== 'string') return base;
  const raw = path.trim();
  if (!raw) return base;
  const match = raw.match(/^([^?#]*)([\s\S]*)$/);
  const rawPath = match?.[1] ?? '';
  const suffix = match?.[2] ?? '';
  const normalized = rawPath ? (rawPath.startsWith('/') ? rawPath : `/${rawPath}`) : '/';
  if (normalized === '/') return `${base}${suffix}`;

  const baseNoTrail = base.replace(/\/+$/, '');
  if (baseNoTrail && (normalized === baseNoTrail || normalized.startsWith(`${baseNoTrail}/`))) {
    // 已带 base 前缀：幂等返回（保留原 query/hash）。
    return `${normalized}${suffix}`;
  }
  if (!baseNoTrail) return `${normalized}${suffix}`;
  return `${baseNoTrail}${normalized}${suffix}`;
}
