<script setup lang="ts">
/**
 * R11 `kind: 'custom'` 内联顶栏组件宿主。
 * 组件入口 `web/<component>.js` 导出 `mount(el, host)`；宿主只提供容器与清理/失败隔离。
 */
import { onBeforeUnmount, onMounted, ref, watch } from 'vue';
import type { ToolbarActionRecord } from '../../plugins/headerActions';
import { mountToolbarCustomAction } from '../../plugins/host';

const props = defineProps<{
  action: ToolbarActionRecord;
  sessionId?: string;
}>();

const hostEl = ref<HTMLElement | null>(null);
let cleanup: (() => void) | null = null;

async function mount(): Promise<void> {
  cleanup?.();
  cleanup = null;
  if (!hostEl.value) return;
  hostEl.value.innerHTML = '';
  cleanup = await mountToolbarCustomAction(hostEl.value, props.action, props.sessionId);
}

onMounted(() => {
  void mount();
});
watch(
  () => [props.action.pluginId, props.action.key, props.action.component, props.sessionId],
  () => void mount(),
);
onBeforeUnmount(() => {
  cleanup?.();
  cleanup = null;
});
</script>

<template>
  <div
    ref="hostEl"
    class="toolbar-custom-host"
    :data-plugin-id="action.pluginId"
    :data-action-id="action.id"
    data-action-kind="custom"
  />
</template>

<style scoped>
.toolbar-custom-host {
  display: inline-flex;
  align-items: center;
  flex: none;
}

.toolbar-custom-host:empty {
  display: none;
}
</style>
