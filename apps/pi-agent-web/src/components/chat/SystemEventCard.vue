<script setup lang="ts">
/** 内置 system-event 卡片（未注册 R12 system-event 渲染器时的默认展示）。 */
import { computed } from 'vue';
import type { ParsedSystemEvent } from './systemEvent';

const props = defineProps<{ event: ParsedSystemEvent }>();

const prettyData = computed(() => {
  if (props.event.data === undefined) return '';
  try {
    return JSON.stringify(props.event.data, null, 2);
  } catch {
    return String(props.event.data);
  }
});

const meta = computed(() =>
  [props.event.source, props.event.name, props.event.fired].filter(Boolean).join(' · '),
);
</script>

<template>
  <div class="system-event-card" data-probe="system-event-card">
    <div class="se-head">
      <span class="se-badge">系统事件</span>
      <span v-if="event.kind" class="se-kind">{{ event.kind }}</span>
      <span v-if="meta" class="se-meta">{{ meta }}</span>
    </div>
    <div v-if="event.instruction" class="se-instruction">{{ event.instruction }}</div>
    <details v-if="prettyData" class="se-data">
      <summary>data</summary>
      <pre>{{ prettyData }}</pre>
    </details>
  </div>
</template>

<style scoped>
.system-event-card {
  max-width: 86%;
  border: 1px solid var(--border);
  border-left: 3px solid var(--accent);
  border-radius: 10px;
  background: var(--surface);
  color: var(--text);
  padding: 9px 12px;
  font-size: 13px;
  line-height: 1.55;
}
.se-head {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
  margin-bottom: 5px;
}
.se-badge {
  font-size: 10.5px;
  font-weight: 700;
  padding: 1px 6px;
  border-radius: 999px;
  background: var(--accent-soft);
  color: var(--accent-ink);
}
.se-kind {
  font-size: 11px;
  font-weight: 600;
  color: var(--text-secondary);
}
.se-meta {
  font-size: 11px;
  color: var(--text-tertiary);
}
.se-instruction {
  white-space: pre-wrap;
  word-break: break-word;
}
.se-data {
  margin-top: 6px;
  font-size: 11.5px;
  color: var(--text-secondary);
}
.se-data summary {
  cursor: pointer;
}
.se-data pre {
  margin: 6px 0 0;
  padding: 8px;
  border-radius: 6px;
  background: var(--code-bg);
  border: 1px solid var(--code-border);
  overflow: auto;
  max-height: 220px;
  font-family: var(--font-mono);
}
</style>
