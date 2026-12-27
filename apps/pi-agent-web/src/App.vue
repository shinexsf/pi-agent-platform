<script setup lang="ts">
import { computed } from 'vue';
import { useRoute } from 'vue-router';
import AppShell from './components/layout/AppShell.vue';

const route = useRoute();

// Chat页面（/chat/:id）不需要AppShell包裹
const isChatPage = computed(() => route.path.startsWith('/chat/'));
// 无壳插件页（chrome:'none'）整页渲染插件自己的壳；子页面继承无壳（服务端已解析进 meta）
const isBareLayout = computed(() => isChatPage.value || route.meta.chrome === 'none');
</script>

<template>
  <AppShell v-if="!isBareLayout">
    <router-view />
  </AppShell>
  <router-view v-else />
</template>