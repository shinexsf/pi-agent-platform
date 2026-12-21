<script setup lang="ts">
/**
 * Model selector (per C4 / C7).
 *
 * Per user feedback:
 *   - No "Model…" label; just show current model display name
 *   - Empty state: subtle placeholder ("model")
 *   - Right-aligned chevron-up SVG icon (clickable affordance)
 *   - Not bold by default
 *   - Popup rendered via <Teleport to="body"> so it's not clipped by the
 *     header/toolbar overflow. Used in the chat top bar, so it opens below
 *     the trigger and clamps to the viewport horizontally.
 */
import { ref, computed, nextTick, onMounted, onUnmounted, watch } from 'vue'
import type { ModelInfo } from '../../composables/useSSE'
import { useSSE } from '../../composables/useSSE'

const props = defineProps<{
  sessionId: string
}>()

const emit = defineEmits<{
  select: [provider: string, modelId: string]
}>()

// Subscribe to context: models list + currentModel field (works for both placeholder
// and active sessions — server computes from workerPool entry or session row).
const sse = useSSE({ sessionId: props.sessionId })
const models = ref<ModelInfo[]>([])
const currentModel = ref<{ provider: string; modelId: string } | null>(null)
let unsubscribe: Array<() => void> = []

onMounted(() => {
  unsubscribe.push(
    sse.registerContextHandler('models', (m) => { models.value = m }),
  )
  unsubscribe.push(
    sse.registerContextHandler('currentModel', (m) => { currentModel.value = m }),
  )
})

onUnmounted(() => {
  for (const off of unsubscribe) off()
  unsubscribe = []
})

const open = ref(false)
const triggerEl = ref<HTMLElement | null>(null)
const panelEl = ref<HTMLElement | null>(null)
const panelStyle = ref<Record<string, string>>({})

const display = computed(() => {
  if (!currentModel.value) return null
  const found = models.value.find(
    (m) => m.provider === currentModel.value!.provider && m.modelId === currentModel.value!.modelId,
  )
  if (found) return { name: found.displayName, provider: found.provider }
  if (currentModel.value.provider) {
    return { name: currentModel.value.modelId, provider: currentModel.value.provider }
  }
  return { name: currentModel.value.modelId, provider: null }
})

function repositionPanel() {
  if (!triggerEl.value) return
  const rect = triggerEl.value.getBoundingClientRect()
  const panelWidth = panelEl.value?.offsetWidth || 220
  const left = Math.max(8, Math.min(rect.left, window.innerWidth - panelWidth - 8))
  // Opens below the trigger (top-bar selector); clamp inside viewport.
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

function pick(m: ModelInfo) {
  emit('select', m.provider, m.modelId)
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
  <div class="model-selector">
    <button
      ref="triggerEl"
      class="model-trigger"
      type="button"
      :class="{ 'model-empty': !display }"
      @click.stop="toggle"
    >
      <svg class="model-glyph" viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round" aria-hidden="true"><path d="m12 3 8 4.5-8 4.5-8-4.5zM4 12l8 4.5 8-4.5M4 16.5l8 4.5 8-4.5"/></svg>
      <span class="model-label">{{ display?.name ?? 'model' }}<span v-if="display?.provider" class="model-label-provider"> / {{ display.provider }}</span></span>
      <svg class="model-chevron" viewBox="0 0 12 12" width="10" height="10" aria-hidden="true">
        <path d="M2 4 L6 8 L10 4" stroke="currentColor" stroke-width="1.5" fill="none" stroke-linecap="round" stroke-linejoin="round" />
      </svg>
    </button>
    <Teleport v-if="open" to="body">
      <div
        ref="panelEl"
        class="model-panel"
        :style="panelStyle"
        @click.stop
      >
        <div v-if="models.length === 0" class="model-empty-row">Loading…</div>
        <div
          v-for="m in models"
          :key="m.provider + ':' + m.modelId"
          class="model-item"
          :class="{
            'model-current': currentModel?.provider === m.provider && currentModel?.modelId === m.modelId,
            'model-disabled': !m.hasAuth,
          }"
          @click="m.hasAuth && pick(m)"
        >
          <span class="model-name">{{ m.displayName }}<span class="model-provider"> / {{ m.provider }}</span></span>
          <span v-if="!m.hasAuth" class="model-noauth">no auth</span>
          <span v-if="currentModel?.provider === m.provider && currentModel?.modelId === m.modelId" class="model-check">✓</span>
        </div>
      </div>
    </Teleport>
  </div>
</template>

<style scoped>
.model-selector {
  position: relative;
  flex: 0 1 auto;
  min-width: 0;
  max-width: 100%;
  overflow: hidden;
}

.model-trigger {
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
  min-width: 0;
  max-width: 100%;
  overflow: hidden;
}
.model-trigger:hover {
  background: var(--surface-hover);
}
.model-glyph {
  flex-shrink: 0;
  color: var(--text-tertiary);
}
.model-empty {
  color: var(--text-secondary);
  font-style: italic;
}

.model-label {
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  min-width: 0;
}

.model-label-provider {
  font-size: 10px;
  color: var(--text-secondary);
  font-weight: 400;
  overflow: hidden;
  text-overflow: ellipsis;
  min-width: 0;
  white-space: nowrap;
}

.model-chevron {
  flex-shrink: 0;
  opacity: 0.6;
}
.model-trigger:hover .model-chevron {
  opacity: 1;
}
</style>

<style>
/* Panel rendered via Teleport — not scoped, lives in <body>. */
.model-panel {
  width: max-content;
  min-width: 220px;
  max-width: min(340px, calc(100vw - 16px));
  max-height: 280px;
  overflow-y: auto;
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: 6px;
  box-shadow: var(--shadow-raised);
  padding: 4px 0;
}

.model-empty-row {
  padding: 12px 16px;
  color: var(--text-secondary);
  font-size: 12px;
}

.model-item {
  padding: 6px 12px;
  cursor: pointer;
  font-size: 13px;
  display: flex;
  align-items: center;
  justify-content: space-between;
}
.model-item:hover:not(.model-disabled) {
  background: var(--accent);
  color: white;
}
.model-current {
  background: var(--surface-hover);
}
.model-disabled {
  opacity: 0.5;
  cursor: not-allowed;
}
.model-provider {
  font-size: 11px;
  color: var(--text-secondary);
  font-weight: 400;
}
.model-item:hover:not(.model-disabled) .model-provider {
  color: white;
  opacity: 0.8;
}

.model-noauth {
  font-size: 11px;
  color: var(--danger);
}
.model-item:hover:not(.model-disabled) .model-noauth {
  color: white;
}
.model-check {
  font-size: 11px;
  color: var(--success, #10b981);
}
.model-item:hover:not(.model-disabled) .model-check {
  color: white;
}
</style>