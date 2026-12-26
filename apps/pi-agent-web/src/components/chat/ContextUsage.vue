<script setup lang="ts">
/**
 * ContextUsage — shows how much of the model's context window is used.
 *
 * Renders as one compact ring (~24px) with the integer percentage embedded in
 * the ring center — no separate label outside, so it stays narrow in the mobile
 * top bar (390px) as well as on desktop. Hovering / focusing / tapping shows the
 * custom tooltip with per-row details (used / limit / remaining / percent) using
 * comma-grouped integers — keeps precision so a developer can see e.g.
 * "12,543 / 200,000 (6.27%)" at a glance.
 *
 * Data source: `sse.contextCache.contextUsage` (filled by loadContext and
 * throttled usage refreshes on tool/message/compaction/command boundaries —
 * see useSSE.ts).
 *
 * Edge cases:
 *   - contextUsage === null  → model has no registered contextWindow, or no
 *     worker is alive → render an em-dash, no ring; tooltip says "unknown"
 *   - tokens === null (SDK returns null right after a compaction, before the
 *     next LLM response) → ring shows 0% + "—%", tooltip says "estimating…"
 *   - percent > 100 → clamped visually, tooltip shows the actual number with
 *     a warning color so the user knows they're past the window
 */
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useSSE } from '../../composables/useSSE'

const props = defineProps<{ sessionId: string }>()

const sse = useSSE({ sessionId: props.sessionId })

const usage = computed(() => sse.contextCache.value?.contextUsage ?? null)

const RING_SIZE = 24
const RING_STROKE = 2
const RING_R = (RING_SIZE - RING_STROKE) / 2
const RING_CIRCUMFERENCE = 2 * Math.PI * RING_R

/** Integer percent shown inside the ring (clamped to 0–100; 100% max). */
const percentDisplay = computed<string>(() => {
  const u = usage.value
  if (!u || u.percent === null) return '—'
  const clamped = Math.min(100, Math.max(0, Math.round(u.percent)))
  return `${clamped}%`
})

const ringOffset = computed<string>(() => {
  const u = usage.value
  if (!u || u.percent === null) return RING_CIRCUMFERENCE.toString()
  // percent: 0–100, but cap at 100 for the visual (overflow state uses color)
  const clamped = Math.max(0, Math.min(100, u.percent))
  return (RING_CIRCUMFERENCE * (1 - clamped / 100)).toString()
})

/** Color tiers — green / amber / red as the window fills up. */
const ringColor = computed<string>(() => {
  const u = usage.value
  if (!u || u.percent === null) return 'var(--text-secondary)'
  if (u.percent >= 90) return 'var(--danger)'
  if (u.percent >= 70) return 'var(--warning)'
  return 'var(--accent)'
})

// ── Tooltip ──
// Custom tooltip instead of native `title`: JCEF delays native tooltips
// hundreds of ms and sometimes swallows them entirely. A Vue-controlled
// overlay opens instantly on hover and lets us format multi-line detail.

const showTip = ref(false)
const pinned = ref(false)
let hideTimer: number | null = null

function openTip() {
  if (hideTimer !== null) {
    clearTimeout(hideTimer)
    hideTimer = null
  }
  showTip.value = true
}

function closeTip() {
  if (pinned.value) return
  // small grace period so quick mouse-overs don't flicker the tooltip
  hideTimer = window.setTimeout(() => {
    showTip.value = false
    hideTimer = null
  }, 80)
}

function toggleTip() {
  pinned.value = !pinned.value
  if (pinned.value) openTip()
  else showTip.value = false
}

function onDocumentPointer(e: MouseEvent) {
  if (!pinned.value) return
  const target = e.target as HTMLElement | null
  if (target?.closest('.context-usage') || target?.closest('.context-tip')) return
  pinned.value = false
  showTip.value = false
}

function onDocumentKey(e: KeyboardEvent) {
  if (e.key === 'Escape' && pinned.value) {
    pinned.value = false
    showTip.value = false
  }
}

interface DetailRow {
  label: string
  value: string
  warn?: boolean
}

const tooltipRows = computed<{ title: string; rows: DetailRow[] } | null>(() => {
  const u = usage.value
  if (!u) {
    return {
      title: 'Context window',
      rows: [{ label: 'status', value: 'unknown', warn: true }],
    }
  }

  const limit = u.contextWindow
  const hasLimit = limit > 0
  const tokensKnown = u.tokens !== null
  const percentKnown = u.percent !== null

  const rows: DetailRow[] = []

  // Used tokens (or "estimating…")
  if (tokensKnown) {
    rows.push({ label: 'used', value: formatInt(u.tokens as number) })
  } else {
    rows.push({ label: 'used', value: 'estimating…', warn: true })
  }

  // Limit (or "—" if model has no registered contextWindow)
  if (hasLimit) {
    rows.push({ label: 'limit', value: formatInt(limit) })
  } else {
    rows.push({ label: 'limit', value: '—', warn: true })
  }

  // Remaining = limit - used (only meaningful when both known)
  if (hasLimit && tokensKnown) {
    const remaining = Math.max(0, limit - (u.tokens as number))
    rows.push({ label: 'remaining', value: formatInt(remaining) })
  }

  // Percent — with overflow warning if > 100
  if (percentKnown) {
    const pct = u.percent as number
    const formatted = pct >= 100 ? `${pct.toFixed(1)}% (over)` : `${pct.toFixed(2)}%`
    rows.push({ label: 'usage', value: formatted, warn: pct > 100 })
  } else {
    rows.push({ label: 'usage', value: '—', warn: true })
  }

  return { title: 'Context window', rows }
})

function formatInt(n: number): string {
  // Locale-grouped integer (e.g. 12,543) — keeps full precision so the
  // developer can see actual token counts, not rounded "12.5k" approximations.
  return Math.round(n).toLocaleString('en-US')
}

// Position the tooltip BELOW the chat top bar, with a small arrow pointing at
// the trigger. Teleport renders into <body>, so compute fixed coordinates and
// the arrow offset after the tooltip is laid out.
const triggerEl = ref<HTMLElement | null>(null)
const tipEl = ref<HTMLElement | null>(null)
const tipAnchor = ref<{ left: number; top: number; width: number; height: number } | null>(null)
const arrowLeft = ref(0)

const tipStyle = computed(() => {
  const r = tipAnchor.value
  if (!r) return { left: '0px', top: '0px' }
  return {
    left: `${r.left}px`,
    top: `${r.top}px`,
  }
})

watch(showTip, async (open) => {
  if (!open) return
  await nextTick()
  const trigger = triggerEl.value
  if (!trigger) return
  const rect = trigger.getBoundingClientRect()
  const header = document.querySelector('.chat-header')?.getBoundingClientRect()
  const half = 110
  const triggerCenter = rect.left + rect.width / 2
  const center = Math.min(Math.max(triggerCenter, half), window.innerWidth - half)
  tipAnchor.value = {
    left: center,
    // Stay below the top bar so the card never covers it; arrow points back at trigger.
    top: (header ? header.bottom : rect.bottom) + 8,
    width: rect.width,
    height: rect.height,
  }
  await nextTick()
  const tipRect = tipEl.value?.getBoundingClientRect()
  if (tipRect) {
    // Clamp horizontally within viewport using actual tooltip width, then re-measure
    // for the arrow offset relative to the tooltip's final left edge.
    const clampedLeft = Math.min(
      Math.max(triggerCenter - tipRect.width / 2, 8),
      Math.max(8, window.innerWidth - tipRect.width - 8),
    )
    tipAnchor.value = { ...tipAnchor.value, left: clampedLeft }
    await nextTick()
    const finalRect = tipEl.value?.getBoundingClientRect()
    if (finalRect) {
      arrowLeft.value = Math.min(Math.max(triggerCenter - finalRect.left, 14), Math.max(14, finalRect.width - 14))
    }
  }
})

onMounted(() => {
  document.addEventListener('mousedown', onDocumentPointer)
  document.addEventListener('keydown', onDocumentKey)
})

onBeforeUnmount(() => {
  if (hideTimer !== null) clearTimeout(hideTimer)
  document.removeEventListener('mousedown', onDocumentPointer)
  document.removeEventListener('keydown', onDocumentKey)
})
</script>

<template>
  <span
    ref="triggerEl"
    class="context-usage"
    role="button"
    tabindex="0"
    aria-label="Context window usage"
    @mouseenter="openTip"
    @mouseleave="closeTip"
    @click.stop="toggleTip"
    @keydown.enter.space.prevent="toggleTip"
  >
    <span class="context-ring-wrap">
      <svg
        class="context-ring"
        :width="RING_SIZE"
        :height="RING_SIZE"
        :viewBox="`0 0 ${RING_SIZE} ${RING_SIZE}`"
        aria-hidden="true"
      >
        <!-- Track -->
        <circle
          :cx="RING_SIZE / 2"
          :cy="RING_SIZE / 2"
          :r="RING_R"
          class="ring-track"
          :stroke-width="RING_STROKE"
          fill="none"
        />
        <!-- Progress -->
        <circle
          :cx="RING_SIZE / 2"
          :cy="RING_SIZE / 2"
          :r="RING_R"
          :stroke="ringColor"
          :stroke-width="RING_STROKE"
          fill="none"
          stroke-linecap="round"
          :stroke-dasharray="RING_CIRCUMFERENCE"
          :stroke-dashoffset="ringOffset"
          :transform="`rotate(-90 ${RING_SIZE / 2} ${RING_SIZE / 2})`"
        />
      </svg>
      <span class="context-pct" :style="{ color: ringColor }">{{ percentDisplay }}</span>
    </span>

    <!-- Teleport to body so the tooltip escapes the top-bar/menu container.
         Positioned below the trigger via fixed + transform in tipStyle. -->
    <Teleport v-if="showTip && tooltipRows" to="body">
      <div
        ref="tipEl"
        class="context-tip"
        :style="{ ...tipStyle, '--arrow-left': `${arrowLeft}px` }"
        role="tooltip"
      >
        <div class="context-tip-title">{{ tooltipRows.title }}</div>
        <div
          v-for="row in tooltipRows.rows"
          :key="row.label"
          class="context-tip-row"
        >
          <span class="context-tip-label">{{ row.label }}</span>
          <span
            class="context-tip-value"
            :class="{ 'context-tip-warn': row.warn }"
          >{{ row.value }}</span>
        </div>
      </div>
    </Teleport>
  </span>
</template>

<style scoped>
.context-usage {
  position: relative;
  display: inline-flex;
  align-items: center;
  gap: 0;
  flex: 0 0 auto;
  color: var(--text-secondary);
  padding: 2px;
  user-select: none;
  cursor: default;
}

.context-ring-wrap {
  position: relative;
  width: 24px;
  height: 24px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
}

.context-ring {
  flex-shrink: 0;
  display: block;
}

.ring-track {
  stroke: var(--border);
}

.context-pct {
  position: absolute;
  inset: 0;
  display: grid;
  place-items: center;
  font-variant-numeric: tabular-nums;
  font-size: 8px;
  font-weight: 700;
  letter-spacing: -0.35px;
  line-height: 1;
  pointer-events: none;
}

.context-tip {
  position: fixed;
  background: var(--surface-raised);
  border: 1px solid var(--border);
  border-radius: 6px;
  padding: 8px 10px;
  font-size: 11px;
  color: var(--text);
  box-shadow: var(--shadow-raised);
  z-index: 1000;
  min-width: 160px;
  pointer-events: none;
}
.context-tip::before {
  content: '';
  position: absolute;
  top: -6px;
  left: var(--arrow-left, 50%);
  width: 10px;
  height: 10px;
  background: var(--surface-raised);
  border-left: 1px solid var(--border);
  border-top: 1px solid var(--border);
  transform: translateX(-50%) rotate(45deg);
}

.context-tip-title {
  font-weight: 600;
  font-size: 11px;
  color: var(--text-secondary);
  margin-bottom: 4px;
  padding-bottom: 4px;
  border-bottom: 1px solid var(--border);
}

.context-tip-row {
  display: flex;
  justify-content: space-between;
  gap: 12px;
  font-variant-numeric: tabular-nums;
  line-height: 1.6;
}

.context-tip-label {
  color: var(--text-secondary);
}

.context-tip-value {
  color: var(--text);
}

.context-tip-warn {
  color: var(--danger);
}
</style>