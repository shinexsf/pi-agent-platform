<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import type { ToolbarActionItem } from '@shinexsf/pi-plugin-types';
import PluginIcon from '../ui/PluginIcon.vue';
import {
  activeToolbarActionKey,
  closeHeaderPanel,
  executeToolbarAction,
  type ToolbarActionRecord,
} from '../../plugins/headerActions';

const props = defineProps<{
  action: ToolbarActionRecord;
  scope: 'global' | 'session';
  sessionId?: string;
  badge?: number;
  variant?: 'global' | 'chat';
}>();

const wrapEl = ref<HTMLElement | null>(null);
const btnEl = ref<HTMLButtonElement | null>(null);
const menuOpen = ref(false);

const actionKey = computed(() => `${props.action.pluginId}:${props.action.id}`);
const isExpanded = computed(
  () => menuOpen.value || activeToolbarActionKey.value === actionKey.value,
);

async function onClick(): Promise<void> {
  if (props.action.kind === 'menu') {
    menuOpen.value = !menuOpen.value;
    if (menuOpen.value) await closeHeaderPanel();
    return;
  }
  menuOpen.value = false;
  await executeToolbarAction(props.action, {
    scope: props.scope,
    sessionId: props.sessionId,
    anchor: btnEl.value,
    placement: 'anchor',
  });
}

function menuChild(item: ToolbarActionItem): ToolbarActionRecord {
  return {
    pluginId: props.action.pluginId,
    key: props.action.key,
    id: `${props.action.id}:${item.id}`,
    title: item.title,
    icon: item.icon,
    kind: item.kind,
    path: item.path,
    component: item.component,
  };
}

async function onMenuItem(item: ToolbarActionItem): Promise<void> {
  menuOpen.value = false;
  await executeToolbarAction(menuChild(item), {
    scope: props.scope,
    sessionId: props.sessionId,
    placement: 'sheet',
  });
}

function onDocMouseDown(e: MouseEvent): void {
  if (!menuOpen.value) return;
  const target = e.target as Node | null;
  if (wrapEl.value && target && !wrapEl.value.contains(target)) menuOpen.value = false;
}

function onDocKey(e: KeyboardEvent): void {
  if (e.key === 'Escape') menuOpen.value = false;
}

onMounted(() => {
  document.addEventListener('mousedown', onDocMouseDown);
  document.addEventListener('keydown', onDocKey);
});
onBeforeUnmount(() => {
  document.removeEventListener('mousedown', onDocMouseDown);
  document.removeEventListener('keydown', onDocKey);
});
</script>

<template>
  <div ref="wrapEl" class="toolbar-action-wrap">
    <button
      ref="btnEl"
      class="toolbar-action-btn"
      :class="[
        `toolbar-action-btn--${variant ?? 'global'}`,
        { 'toolbar-action-btn--text': !action.icon, 'is-active': isExpanded },
      ]"
      type="button"
      data-toolbar-action
      :data-plugin-id="action.pluginId"
      :data-action-id="action.id"
      :data-action-kind="action.kind"
      :title="action.title"
      :aria-label="action.title"
      :aria-haspopup="action.kind === 'menu' ? 'menu' : undefined"
      :aria-expanded="isExpanded"
      @click="onClick"
    >
      <PluginIcon v-if="action.icon" :icon="action.icon" :plugin-key="action.key" :size="variant === 'global' ? 18 : 16" />
      <span v-else class="toolbar-action-text">{{ action.title }}</span>
      <span v-if="(badge ?? 0) > 0" class="toolbar-action-badge">
        {{ (badge ?? 0) > 99 ? '99+' : badge }}
      </span>
    </button>
    <div v-if="menuOpen && action.kind === 'menu'" class="toolbar-action-menu" role="menu">
      <button
        v-for="item in action.items ?? []"
        :key="item.id"
        class="toolbar-action-menu-item"
        type="button"
        role="menuitem"
        data-toolbar-action
        :data-plugin-id="action.pluginId"
        :data-action-id="`${action.id}:${item.id}`"
        :data-action-kind="item.kind"
        :title="item.title"
        @click="onMenuItem(item)"
      >
        <PluginIcon v-if="item.icon" :icon="item.icon" :plugin-key="action.key" :size="15" />
        <span>{{ item.title }}</span>
      </button>
    </div>
  </div>
</template>

<style scoped>
.toolbar-action-wrap {
  position: relative;
  display: inline-flex;
}

.toolbar-action-btn {
  position: relative;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 5px;
  cursor: pointer;
  color: var(--text-secondary);
  transition: background-color 160ms ease, border-color 160ms ease, color 160ms ease;
}

.toolbar-action-btn--global {
  width: 40px;
  height: 40px;
  flex: none;
  border: 1px solid var(--border);
  border-radius: 11px;
  background: var(--surface-subtle);
}

.toolbar-action-btn--global.toolbar-action-btn--text {
  width: auto;
  padding: 0 10px;
  font-size: 12.5px;
  white-space: nowrap;
}

.toolbar-action-btn--global:hover,
.toolbar-action-btn--global.is-active {
  border-color: var(--border-strong);
  background: var(--surface-hover);
  color: var(--text);
}

.toolbar-action-btn--chat {
  height: 28px;
  min-width: 28px;
  padding: 0 5px;
  border: 1px solid transparent;
  border-radius: 6px;
  background: transparent;
}

.toolbar-action-btn--chat.toolbar-action-btn--text {
  padding: 0 7px;
  font-size: 12px;
  white-space: nowrap;
}

.toolbar-action-btn--chat:hover,
.toolbar-action-btn--chat.is-active {
  background: var(--surface-hover);
  color: var(--text);
}

.toolbar-action-text {
  line-height: 1;
}

.toolbar-action-badge {
  position: absolute;
  top: -4px;
  right: -4px;
  z-index: 1;
  min-width: 16px;
  padding: 0 4px;
  border-radius: 999px;
  background: #dc2626;
  color: #fff;
  font-size: 0.62rem;
  font-variant-numeric: tabular-nums;
  font-weight: 700;
  line-height: 16px;
  text-align: center;
}

.toolbar-action-menu {
  position: absolute;
  top: calc(100% + 6px);
  right: 0;
  z-index: 80;
  min-width: 180px;
  padding: 6px;
  border-radius: 10px;
  border: 1px solid var(--border);
  background: var(--surface);
  box-shadow: 0 10px 28px rgb(0 0 0 / 0.12);
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.toolbar-action-menu-item {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  padding: 7px 9px;
  border: 0;
  border-radius: 7px;
  background: transparent;
  color: inherit;
  font-size: 13px;
  text-align: left;
  cursor: pointer;
}

.toolbar-action-menu-item:hover {
  background: var(--surface-hover);
}

@media (max-width: 767px) {
  .toolbar-action-btn--global {
    width: 32px;
    min-width: 32px;
    height: 32px;
    border-radius: 8px;
  }

  .toolbar-action-btn--global.toolbar-action-btn--text {
    width: auto;
  }
}
</style>
