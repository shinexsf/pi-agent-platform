<script setup lang="ts">
/**
 * 插件页面。
 *
 * 两种入口：
 * - 插件声明了自己的 `path`（`/probe`）→ 运行期 `router.addRoute` 登记，参数在 `meta`
 * - 旧式插件没有 `path` → 落到静态路由 `/plugin-page/:key/:pageId`
 *
 * `chrome:'none'` 的无壳页不套 AppShell，整页占满视口；路由段 `<path>/:rest(.*)*` 都复用同一个
 * 组件实例（同页子路径变化只通知 `host.route` 订阅者，不 remount 插件）。
 */
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { useRoute } from 'vue-router';
import { mountPluginPage } from '../plugins/host';
import { createPluginRouteController, type PluginRouteController } from '../plugins/route';

const route = useRoute();
const hostEl = ref<HTMLElement | null>(null);
const isBare = computed(() => route.meta.chrome === 'none');
let unmount: (() => void) | null = null;
let routeController: PluginRouteController | null = null;

async function load(): Promise<void> {
  unmount?.();
  unmount = null;
  routeController?.dispose();
  routeController = null;
  const el = hostEl.value;
  if (!el) return;
  el.innerHTML = '';
  const pluginKey = String(route.meta.key ?? route.params.key ?? '');
  const pageId = String(route.meta.pageId ?? route.params.pageId ?? '');
  const basePath = typeof route.meta.pluginBasePath === 'string' ? route.meta.pluginBasePath : route.path;
  const controller = createPluginRouteController(basePath);
  routeController = controller;
  unmount = await mountPluginPage(el, pluginKey, pageId, { route: controller.host });
}

onMounted(load);
// 只认「插件 key + pageId」字符串本身：route 对象在子路径/hash/popstate 变化时会更新，
// 若 watch 返回数组会每次新引用而误触发 load() → remount 插件（插件内部状态被刷掉）。
const pageIdentity = computed(
  () =>
    `${String(route.meta.key ?? route.params.key ?? '')}\u0000${String(
      route.meta.pageId ?? route.params.pageId ?? '',
    )}`,
);
watch(pageIdentity, load);
// 同页内子路径 / query 变化：不重新 mount，只刷新 host.route 并通知订阅者。
watch(
  () => route.fullPath,
  () => routeController?.notify(),
);
onBeforeUnmount(() => {
  unmount?.();
  unmount = null;
  routeController?.dispose();
  routeController = null;
});
</script>

<template>
  <div ref="hostEl" class="plugin-page" :class="{ 'plugin-page--bare': isBare }" />
</template>

<style scoped>
.plugin-page {
  padding: 20px 24px;
}
.plugin-page--bare {
  padding: 0;
  min-height: 100dvh;
}
@media (max-width: 640px) {
  .plugin-page {
    padding: 12px 14px;
  }
  .plugin-page--bare {
    padding: 0;
  }
}
</style>
