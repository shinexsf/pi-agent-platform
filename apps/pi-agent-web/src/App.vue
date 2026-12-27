<script setup lang="ts">
import { computed, onBeforeUnmount, watch } from 'vue';
import { useRoute } from 'vue-router';
import AppShell from './components/layout/AppShell.vue';

const route = useRoute();

// Chat页面（/chat/:id）不需要AppShell包裹
const isChatPage = computed(() => route.path.startsWith('/chat/'));
// 无壳插件页（chrome:'none'）整页渲染插件自己的壳；子页面继承无壳（服务端已解析进 meta）
// 同源 iframe 嵌入模式：query `embed=1` 时同样走 bare layout（系统页不套 AppShell）
const isEmbedded = computed(() => route.query.embed === '1');
const isBareLayout = computed(
  () => isChatPage.value || route.meta.chrome === 'none' || isEmbedded.value,
);

// 嵌入标记：<html data-embed="1"> 供插件/页面样式识别；不影响普通访问与 route.query 原语义
watch(
  isEmbedded,
  (embedded) => {
    if (embedded) document.documentElement.dataset.embed = '1';
    else delete document.documentElement.dataset.embed;
  },
  { immediate: true },
);
onBeforeUnmount(() => {
  delete document.documentElement.dataset.embed;
});
</script>

<template>
  <AppShell v-if="!isBareLayout">
    <router-view />
  </AppShell>
  <router-view v-else />
</template>