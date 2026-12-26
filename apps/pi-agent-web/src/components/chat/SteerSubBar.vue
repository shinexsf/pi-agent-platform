<script setup lang="ts">
/**
 * Steer mode sub-bar (per C2 / D7).
 * Shown above the input box when there are queued steering messages.
 * Each row can be cancelled individually (×) or all at once ("清空全部").
 * Cancellation only removes not-yet-delivered steer messages — it never aborts
 * the current turn; the server/pi queue stays authoritative.
 */

const props = defineProps<{
  steering: string[]
}>()

const emit = defineEmits<{
  cancel: [index: number, text: string]
  clearAll: []
}>()
</script>

<template>
  <div v-if="steering.length > 0" class="steer-bar" data-probe="steer-subbar">
    <div class="steer-section">
      <div class="steer-head">
        <span class="steer-label">⚡ Steering</span>
        <button
          class="steer-clear-all"
          type="button"
          title="取消全部未投递的 steer"
          @click="emit('clearAll')"
        >
          清空全部
        </button>
      </div>
      <div v-for="(msg, i) in steering" :key="'s' + i" class="steer-msg" data-probe="steer-item">
        <span class="steer-tag">interrupt</span>
        <span class="steer-text" :title="msg">{{ msg }}</span>
        <button
          class="steer-cancel"
          type="button"
          :aria-label="`取消这条 steer: ${msg}`"
          title="取消这条 steer（不影响当前 turn）"
          @click="emit('cancel', i, msg)"
        >
          ×
        </button>
      </div>
    </div>
  </div>
</template>

<style scoped>
.steer-bar {
  border-top: 1px solid var(--border);
  background: var(--surface-hover);
  padding: 6px 12px 4px;
  max-height: 120px;
  overflow-y: auto;
}
.steer-section {
  display: flex;
  flex-direction: column;
  gap: 2px;
  margin-bottom: 4px;
}
.steer-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.steer-label {
  font-size: 10px;
  font-weight: 600;
  color: var(--text-secondary);
  text-transform: uppercase;
}
.steer-clear-all {
  border: 0;
  background: transparent;
  color: var(--accent);
  font-size: 11px;
  font-weight: 600;
  padding: 1px 4px;
  border-radius: 4px;
  cursor: pointer;
}
.steer-clear-all:hover {
  background: var(--accent-soft);
  color: var(--accent-ink);
}
.steer-msg {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  padding: 2px 4px;
  background: var(--surface-hover);
  border-radius: 3px;
}
.steer-tag {
  font-size: 9px;
  padding: 1px 4px;
  background: var(--accent);
  color: white;
  border-radius: 2px;
  text-transform: uppercase;
  letter-spacing: 0.3px;
  flex: 0 0 auto;
}
.steer-text {
  color: var(--text);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  flex: 1 1 auto;
  min-width: 0;
}
.steer-cancel {
  flex: 0 0 auto;
  width: 18px;
  height: 18px;
  display: grid;
  place-items: center;
  border: 1px solid var(--border);
  border-radius: 5px;
  background: var(--surface);
  color: var(--danger);
  font-size: 13px;
  line-height: 1;
  padding: 0;
  cursor: pointer;
}
.steer-cancel:hover {
  border-color: var(--danger);
  background: var(--danger-soft);
}
</style>
