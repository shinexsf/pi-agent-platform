<script setup lang="ts">
/**
 * `/`（`/web/` 的 index）默认入口：读 `GET /api/config/server` 的 `defaultRoute` 后跳转。
 *
 * - 未设置 / 非法 / 指向不存在路由 → 回退 `/agents`（旧行为）
 * - 目标可能是无壳插件页（如 `/app-probe`）：先等 `initPluginRoutes` 登记完插件路由再 resolve
 * - 不碰 `syncPluginRoutes` 冷启动的 matched===0 兜底逻辑（那条只认地址栏）
 */
import { onMounted, ref } from 'vue';
import { useRouter } from 'vue-router';
import { initPluginRoutes } from '../plugins/pages';

const router = useRouter();
const message = ref('正在跳转到默认入口…');

async function fetchDefaultRoute(): Promise<string> {
  try {
    const res = await fetch('/api/config/server');
    if (!res.ok) return '/agents';
    const body = (await res.json()) as { defaultRoute?: unknown };
    const raw = typeof body.defaultRoute === 'string' ? body.defaultRoute.trim() : '';
    if (!raw || !raw.startsWith('/') || raw === '/') return '/agents';
    return raw;
  } catch (err) {
    console.warn('[web] load server config failed', err);
    return '/agents';
  }
}

onMounted(async () => {
  const [target] = await Promise.all([
    fetchDefaultRoute(),
    initPluginRoutes(router).catch((err) => {
      console.warn('[web] init plugin routes failed', err);
    }),
  ]);
  const resolved = router.resolve(target);
  const usable =
    target !== '/' && resolved.matched.length > 0 && resolved.name !== 'default-entry';
  const dest = usable ? target : '/agents';
  if (!usable && target !== '/agents') {
    console.warn('[web] defaultRoute did not match any route, fallback /agents', target);
  }
  message.value = `正在跳转到 ${dest}…`;
  await router.replace(dest);
});
</script>

<template>
  <div class="default-entry-view">{{ message }}</div>
</template>

<style scoped>
.default-entry-view {
  display: grid;
  place-items: center;
  min-height: 60vh;
  color: var(--text-secondary);
  font-size: 0.9rem;
}
</style>
