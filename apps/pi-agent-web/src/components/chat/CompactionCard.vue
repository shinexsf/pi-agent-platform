<script setup lang="ts">
/**
 * Built-in context compaction record card.
 *
 * Rendered for both live `compaction_end` SSE events and history replay of pi's
 * JSONL `type: "compaction"` entries. Shows ONLY fields actually available from
 * the SDK / JSONL (tokensBefore, estimated tokensAfter, summary, contextWindow,
 * reason, file ops). Missing fields are omitted — never fabricated.
 */
import { computed } from 'vue'
import type { MessageDTO } from '@pi-agent-platform/shared-types'

const props = defineProps<{ message: MessageDTO }>()

interface CompactionDetailsShape {
  source?: 'live' | 'command' | 'history'
  reason?: string
  tokensBefore?: number
  tokensAfter?: number
  contextWindow?: number
  errorMessage?: string
  details?: {
    readFiles?: unknown
    modifiedFiles?: unknown
  }
}

const details = computed<CompactionDetailsShape>(() => {
  const d = props.message.details
  return d && typeof d === 'object' ? (d as CompactionDetailsShape) : {}
})

const isPending = computed(() => props.message.customType === 'compaction_pending')
const isError = computed(() => !isPending.value && typeof details.value.errorMessage === 'string' && !!details.value.errorMessage)

const timestampText = computed(() => {
  const ts = props.message.timestamp
  if (!ts || ts <= 0) return ''
  const d = new Date(ts)
  const hh = String(d.getHours()).padStart(2, '0')
  const mm = String(d.getMinutes()).padStart(2, '0')
  return `${hh}:${mm}`
})

const reasonText = computed(() => {
  switch (details.value.reason) {
    case 'manual': return '手动'
    case 'threshold': return '阈值触发'
    case 'overflow': return '溢出恢复'
    default: return details.value.reason ?? ''
  }
})

function fmtInt(n: number): string {
  return Math.round(n).toLocaleString('en-US')
}

const hasBefore = computed(() => typeof details.value.tokensBefore === 'number' && Number.isFinite(details.value.tokensBefore))
const hasAfter = computed(() => typeof details.value.tokensAfter === 'number' && Number.isFinite(details.value.tokensAfter))
const contextWindow = computed(() =>
  typeof details.value.contextWindow === 'number' && details.value.contextWindow > 0 ? details.value.contextWindow : null,
)

const tokensLine = computed(() => {
  if (hasBefore.value && hasAfter.value) {
    // after = pi SDK CompactionResult.estimatedTokensAfter — keep the ≈ marker so
    // the estimate is not presented as an exact measurement.
    return `${fmtInt(details.value.tokensBefore as number)} → ≈${fmtInt(details.value.tokensAfter as number)} tokens`
  }
  if (hasBefore.value) return `压缩前 ${fmtInt(details.value.tokensBefore as number)} tokens`
  if (hasAfter.value) return `压缩后约 ${fmtInt(details.value.tokensAfter as number)} tokens`
  return ''
})

function pct(tokens: number): string {
  const win = contextWindow.value
  if (!win) return ''
  return `${Math.round((tokens / win) * 100)}%`
}

const percentLine = computed(() => {
  if (!contextWindow.value) return ''
  if (hasBefore.value && hasAfter.value) {
    return `${pct(details.value.tokensBefore as number)} → ${pct(details.value.tokensAfter as number)}`
  }
  if (hasBefore.value) return pct(details.value.tokensBefore as number)
  if (hasAfter.value) return pct(details.value.tokensAfter as number)
  return ''
})

const savedText = computed(() => {
  if (!hasBefore.value || !hasAfter.value) return ''
  const diff = (details.value.tokensBefore as number) - (details.value.tokensAfter as number)
  return diff > 0 ? `节省 ${fmtInt(diff)}` : ''
})

const fileOpsText = computed(() => {
  const d = details.value.details
  if (!d || typeof d !== 'object') return ''
  const readCount = Array.isArray(d.readFiles) ? d.readFiles.length : 0
  const modifiedCount = Array.isArray(d.modifiedFiles) ? d.modifiedFiles.length : 0
  if (readCount === 0 && modifiedCount === 0) return ''
  return `涉及文件：读取 ${readCount} · 修改 ${modifiedCount}`
})
</script>

<template>
  <div
    v-if="isPending"
    class="compaction-card is-pending"
    data-probe="compaction-pending-card"
  >
    <div class="cc-head">
      <span class="cc-icon" aria-hidden="true">
        <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
          <path d="M4 7h16" />
          <path d="M6 7v10a2 2 0 0 0 2 2h8a2 2 0 0 0 2-2V7" />
          <path d="M9 4h6" />
          <path d="M10 11h4M10 14h4" />
        </svg>
      </span>
      <span class="cc-title">正在压缩上下文…</span>
      <span class="cc-spinner" aria-hidden="true" />
    </div>
  </div>

  <div
    v-else
    class="compaction-card"
    :class="{ 'is-error': isError }"
    data-probe="compaction-card"
    :data-compaction-source="details.source ?? 'unknown'"
  >
    <div class="cc-head">
      <span class="cc-icon" :class="{ 'is-error': isError }" aria-hidden="true">
        <svg v-if="isError" viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
          <path d="M12 4 3.5 19h17L12 4z" />
          <path d="M12 10v4M12 17h.01" />
        </svg>
        <svg v-else viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
          <path d="M4 7h16" />
          <path d="M6 7v10a2 2 0 0 0 2 2h8a2 2 0 0 0 2-2V7" />
          <path d="M9 4h6" />
          <path d="M10 11h4M10 14h4" />
        </svg>
      </span>
      <span class="cc-title">
        {{ isError ? '上下文压缩失败' : '上下文已压缩' }}
      </span>
      <span v-if="reasonText && !isError" class="cc-chip">{{ reasonText }}</span>
      <span v-if="timestampText" class="cc-time">{{ timestampText }}</span>
    </div>

    <div v-if="isError && details.errorMessage" class="cc-error-text">{{ details.errorMessage }}</div>

    <div v-if="!isError && (tokensLine || percentLine || savedText)" class="cc-metrics">
      <span v-if="tokensLine" class="cc-metric cc-tokens">{{ tokensLine }}</span>
      <span v-if="percentLine" class="cc-metric">{{ percentLine }}</span>
      <span v-if="savedText" class="cc-metric cc-saved">{{ savedText }}</span>
    </div>

    <div v-if="!isError && fileOpsText" class="cc-meta">{{ fileOpsText }}</div>

    <details v-if="!isError && message.content" class="cc-summary">
      <summary>压缩摘要</summary>
      <div class="cc-summary-text">{{ message.content }}</div>
    </details>
  </div>
</template>

<style scoped>
.compaction-card {
  align-self: stretch;
  max-width: 86%;
  border: 1px solid color-mix(in srgb, var(--success) 55%, var(--border));
  border-radius: 10px;
  background: var(--success-soft);
  color: var(--text);
  padding: 9px 12px;
  font-size: 13px;
  line-height: 1.5;
}
.compaction-card.is-pending {
  border-color: var(--border-strong);
  background: var(--surface-subtle);
}
.compaction-card.is-error {
  border-color: color-mix(in srgb, var(--danger) 55%, var(--border));
  background: var(--danger-soft);
}
.cc-head {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}
.cc-icon {
  display: inline-flex;
  align-items: center;
  color: var(--success);
  line-height: 1;
}
.cc-icon svg {
  display: block;
}
.cc-icon.is-error {
  color: var(--danger);
}
.cc-title {
  font-weight: 650;
  font-size: 13px;
  color: var(--text);
}
.compaction-card.is-error .cc-title {
  color: var(--danger);
}
.cc-chip {
  font-size: 10.5px;
  font-weight: 600;
  padding: 1px 6px;
  border-radius: 999px;
  border: 1px solid color-mix(in srgb, var(--success) 45%, var(--border));
  background: var(--surface);
  color: var(--success);
}
.cc-time {
  margin-left: auto;
  font-size: 11px;
  color: var(--text-secondary);
  font-variant-numeric: tabular-nums;
}
.cc-spinner {
  width: 11px;
  height: 11px;
  border-radius: 50%;
  border: 2px solid var(--border);
  border-top-color: var(--accent);
  animation: cc-spin 0.9s linear infinite;
  flex: 0 0 auto;
}
@keyframes cc-spin {
  to { transform: rotate(360deg); }
}
.cc-metrics {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  margin-top: 6px;
}
.cc-metric {
  display: inline-flex;
  align-items: center;
  font-size: 11.5px;
  font-variant-numeric: tabular-nums;
  padding: 1px 7px;
  border-radius: 6px;
  border: 1px solid var(--border);
  background: var(--surface);
  color: var(--text-secondary);
}
.cc-tokens {
  color: var(--text);
  font-weight: 600;
}
.cc-saved {
  color: var(--success);
  border-color: color-mix(in srgb, var(--success) 40%, var(--border));
}
.cc-meta {
  margin-top: 6px;
  font-size: 11px;
  color: var(--text-secondary);
}
.cc-summary {
  margin-top: 6px;
  font-size: 12px;
  color: var(--text-secondary);
}
.cc-summary summary {
  cursor: pointer;
  user-select: none;
  color: var(--text-secondary);
  font-weight: 600;
  font-size: 11.5px;
}
.cc-summary-text {
  margin-top: 6px;
  padding: 7px 9px;
  max-height: 260px;
  overflow-y: auto;
  border: 1px solid var(--border);
  border-radius: 7px;
  background: var(--surface);
  color: var(--text);
  white-space: pre-wrap;
  word-break: break-word;
  font-size: 12px;
  line-height: 1.55;
}
.cc-error-text {
  margin-top: 6px;
  font-size: 12px;
  color: var(--danger);
  white-space: pre-wrap;
  word-break: break-word;
}
</style>
