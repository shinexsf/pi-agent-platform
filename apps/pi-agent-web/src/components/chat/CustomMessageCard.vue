<script setup lang="ts">
/** 内置 custom message 卡片（pi custom_message / custom role 的默认展示）。 */
import type { MessageDTO } from '@pi-agent-platform/shared-types';
import ImageGrid from './ImageGrid.vue';

defineProps<{ message: MessageDTO }>();
</script>

<template>
  <div class="custom-message-card" data-probe="custom-message-card">
    <div class="cm-head">
      <span class="cm-badge">custom</span>
      <span class="cm-type">{{ message.customType ?? 'custom' }}</span>
    </div>
    <div v-if="message.content" class="cm-text">{{ message.content }}</div>
    <ImageGrid v-if="message.images && message.images.length > 0" :images="message.images" variant="tool" />
  </div>
</template>

<style scoped>
.custom-message-card {
  max-width: 86%;
  border: 1px dashed var(--border-strong);
  border-radius: 10px;
  background: var(--surface-subtle);
  color: var(--text);
  padding: 9px 12px;
  font-size: 13px;
  line-height: 1.55;
}
.cm-head {
  display: flex;
  align-items: center;
  gap: 6px;
  margin-bottom: 5px;
}
.cm-badge {
  font-size: 10.5px;
  font-weight: 700;
  padding: 1px 6px;
  border-radius: 999px;
  background: var(--surface-hover);
  color: var(--text-secondary);
}
.cm-type {
  font-size: 11px;
  color: var(--text-secondary);
  font-family: var(--font-mono);
}
.cm-text {
  white-space: pre-wrap;
  word-break: break-word;
}
</style>
