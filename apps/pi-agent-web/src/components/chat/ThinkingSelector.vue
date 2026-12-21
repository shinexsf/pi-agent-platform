<script setup lang="ts">
/**
 * Thinking level selector (per C5 / D13).
 *
 * Per user feedback:
 *   - No "thinking" / 🧠 label
 *   - Show current level only
 *   - Empty state: subtle placeholder
 *   - Right-aligned chevron-up SVG icon
 *   - Not bold
 *   - Popup rendered via <Teleport to="body"> so it's not clipped by the
 *     input-wrapper's overflow:hidden.
 */
import { ref, computed, nextTick, onMounted, onUnmounted, watch } from 'vue'
import { useSSE } from '../../composables/useSSE'
import type { ModelInfo } from '@pi-agent-platform/api-types'

const props = defineProps<{
  sessionId: string
}>()

const emit = defineEmits<{
  select: [level: string]
}>()

// All possible thinking levels from pi SDK
const ALL_LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const

// Subscribe ONLY to currentThinkingLevel via registerContextHandler (single handler per key).
// models and currentModel are read directly from contextCache to avoid overwriting
// ModelSelector's handlers (contextHandlers Map is keyed by field name — one handler per key).
const sse = useSSE({ sessionId: props.sessionId })
const current = ref<string | null>(null)
let unsubscribeCurrent: (() => void) | null = null

onMounted(() => {
  unsubscribeCurrent = sse.registerContextHandler('currentThinkingLevel', (l) => {
    current.value = l ?? null
  })
})

onUnmounted(() => {
  unsubscribeCurrent?.()
})

// Compute available levels for current model — read directly from contextCache
// to avoid overwriting ModelSelector's 'models'/'currentModel' handlers.
const availableLevels = computed(() => {
  const ctx = sse.contextCache.value
  const currentModel = ctx?.currentModel ?? null
  const models: ModelInfo[] = ctx?.models ?? []

  if (!currentModel) {
    // No model selected, show defaults
    return ['off', 'low', 'medium', 'high']
  }
  
  // Find current model in models list
  const model = models.find(
    m => m.provider === currentModel.provider && m.modelId === currentModel.modelId
  )
  
  if (!model?.thinkingLevelMap) {
    // No thinkingLevelMap, show defaults
    return ['off', 'low', 'medium', 'high']
  }
  
  // Filter levels based on thinkingLevelMap (null = unsupported)
  return ALL_LEVELS.filter(l => model.thinkingLevelMap![l] !== null)
})

const open = ref(false)
const triggerEl = ref<HTMLElement | null>(null)
const panelEl = ref<HTMLElement | null>(null)
const panelStyle = ref<Record<string, string>>({})

function repositionPanel() {
  if (!triggerEl.value) return
  const rect = triggerEl.value.getBoundingClientRect()
  const panelWidth = panelEl.value?.offsetWidth || 120
  const left = Math.max(8, Math.min(rect.left, window.innerWidth - panelWidth - 8))
  panelStyle.value = {
    position: 'fixed',
    left: `${left}px`,
    top: `${rect.bottom + 4}px`,
    zIndex: '9999',
  }
}

async function toggle() {
  open.value = !open.value
  if (open.value) {
    await nextTick()
    repositionPanel()
  }
}

function pick(l: string) {
  emit('select', l)
  open.value = false
}

function onWindowClick(e: MouseEvent) {
  if (!open.value) return
  if (
    panelEl.value && !panelEl.value.contains(e.target as Node) &&
    triggerEl.value && !triggerEl.value.contains(e.target as Node)
  ) {
    open.value = false
  }
}

function onWindowScroll() {
  if (open.value) repositionPanel()
}

watch(open, (v) => {
  if (v) {
    window.addEventListener('click', onWindowClick)
    window.addEventListener('scroll', onWindowScroll, true)
    window.addEventListener('resize', onWindowScroll)
  } else {
    window.removeEventListener('click', onWindowClick)
    window.removeEventListener('scroll', onWindowScroll, true)
    window.removeEventListener('resize', onWindowScroll)
  }
})

onUnmounted(() => {
  window.removeEventListener('click', onWindowClick)
  window.removeEventListener('scroll', onWindowScroll, true)
  window.removeEventListener('resize', onWindowScroll)
})
</script>

<template>
  <div class="thinking-selector">
    <button
      ref="triggerEl"
      class="thinking-trigger"
      type="button"
      :class="{ 'thinking-empty': !current }"
      @click.stop="toggle"
    >
      <svg class="thinking-glyph" viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" aria-hidden="true"><path d="M12 4v3M12 17v3M4 12h3M17 12h3M6.3 6.3l2.1 2.1M15.6 15.6l2.1 2.1M17.7 6.3l-2.1 2.1M8.4 15.6l-2.1 2.1"/><circle cx="12" cy="12" r="2.4"/></svg>
      <span class="thinking-label">{{ current ?? 'thinking' }}</span>
      <svg class="thinking-chevron" viewBox="0 0 12 12" width="10" height="10" aria-hidden="true">
        <path d="M2 4 L6 8 L10 4" stroke="currentColor" stroke-width="1.5" fill="none" stroke-linecap="round" stroke-linejoin="round" />
      </svg>
    </button>
    <Teleport v-if="open" to="body">
      <div
        ref="panelEl"
        class="thinking-panel"
        :style="panelStyle"
        @click.stop
      >
        <div
          v-for="l in availableLevels"
          :key="l"
          class="thinking-item"
          :class="{ 'thinking-current': current === l }"
          @click="pick(l)"
        >
          <span class="thinking-name">{{ l }}</span>
          <span v-if="current === l" class="thinking-check">✓</span>
        </div>
      </div>
    </Teleport>
  </div>
</template>

<style scoped>
.thinking-selector {
  position: relative;
  flex: 0 0 auto;
}

.thinking-trigger {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  background: transparent;
  border: 1px solid transparent;
  color: var(--text);
  font-size: 12px;
  font-weight: 400;
  padding: 3px 6px;
  cursor: pointer;
  border-radius: 6px;
  flex: 0 0 auto;
  overflow: hidden;
}
.thinking-trigger:hover {
  background: var(--surface-hover);
}
.thinking-glyph {
  flex-shrink: 0;
  color: var(--text-tertiary);
}
.thinking-empty {
  color: var(--text-secondary);
  font-style: italic;
}

.thinking-label {
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  min-width: 0;
}

.thinking-chevron {
  flex-shrink: 0;
  opacity: 0.6;
}
.thinking-trigger:hover .thinking-chevron {
  opacity: 1;
}
</style>

<style>
/* Panel rendered via Teleport — not scoped, lives in <body>. */
.thinking-panel {
  width: max-content;
  min-width: 120px;
  max-width: calc(100vw - 16px);
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: 6px;
  box-shadow: var(--shadow-raised);
  padding: 4px 0;
}

.thinking-item {
  padding: 6px 12px;
  cursor: pointer;
  font-size: 13px;
  display: flex;
  align-items: center;
  justify-content: space-between;
}
.thinking-item:hover {
  background: var(--accent);
  color: white;
}
.thinking-current {
  background: var(--surface-hover);
}
.thinking-check {
  font-size: 11px;
  color: var(--success, #10b981);
}
.thinking-item:hover .thinking-check {
  color: white;
}
</style>