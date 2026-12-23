<!--
  ToolCard — shared chrome for every tool card.

  Dispatch is **by tool name** (see `registry.ts`): `read` → ReadCard, `edit` →
  EditCard, `bash` → BashCard, … — there is no semantic "kind" category, because
  only first-party tools have a knowable category; a third-party tool (and a
  future user script) is matched by its name alone.

  This component owns only the behaviour every card shares:
    - header: icon + tool name + one-line summary + duration + status pill
    - expand/collapse: failed calls start expanded, streaming forces expanded,
      the run settling folds back unless the user pinned it by hand
    - drag-vs-click guard so selecting text inside the card doesn't collapse it
    - images attached by the tool (`view_image` etc.) render under the body

  Cards provide three slots: `summary` (header detail), `preview` (collapsed
  one-liner), `body` (expanded content), optional `foot`.
-->
<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import ImageGrid from '../ImageGrid.vue'
import AppIcon from '../../ui/AppIcon.vue'
import PluginToolRegion from './PluginToolRegion.vue'
import { ruleFor } from './pluginToolCards'
import type { ToolCall } from './types'
import { toolIcon, toolStatus } from './format'

const props = defineProps<{
  call: ToolCall
  streaming: boolean
  /** Display name — the raw tool name unless a card overrides it. */
  label?: string
}>()

/** 插件对本工具的区域接管（`mode: 'regions'` 时才有） */
const regionRule = computed(() => {
  const rule = ruleFor(props.call.name)
  return rule && rule.mode === 'regions' ? rule : undefined
})

const status = computed(() => toolStatus(props.call))
const icon = computed(() => toolIcon(props.call.name))

/** Wall-clock duration, shown only when the worker reported it. */
const durationLabel = computed(() => {
  const ms = props.call.durationMs
  if (typeof ms !== 'number' || ms <= 0) return null
  return ms >= 1000 ? `${(ms / 1000).toFixed(1)}s` : `${ms}ms`
})

const expanded = ref(Boolean(props.call.isError))
const pinned = ref(false)

watch(
  () => props.call.isError,
  (isErr) => {
    if (isErr && !pinned.value) expanded.value = true
  },
)

watch(
  () => props.streaming,
  (now, before) => {
    if (!(before && !now)) return
    if (!pinned.value && !props.call.isError) expanded.value = false
  },
)

function toggle() {
  if (props.streaming) return
  pinned.value = true
  expanded.value = !expanded.value
}

const dragOrigin = ref<{ x: number; y: number } | null>(null)
const DRAG_THRESHOLD = 4

function isInteractiveTarget(target: EventTarget | null): boolean {
  const el = target as HTMLElement | null
  return Boolean(el?.closest('button, a, input, textarea, select, label'))
}

function onHeadMouseDown(e: MouseEvent) {
  if (isInteractiveTarget(e.target)) return
  dragOrigin.value = { x: e.clientX, y: e.clientY }
}

function onHeadMouseUp(e: MouseEvent) {
  const origin = dragOrigin.value
  dragOrigin.value = null
  if (isInteractiveTarget(e.target)) return
  if (!origin || props.streaming) return
  if (Math.hypot(e.clientX - origin.x, e.clientY - origin.y) < DRAG_THRESHOLD) {
    toggle()
  }
}

const pillState = computed(() => {
  if (status.value.cls === 'status-error') return 'bad'
  if (status.value.cls === 'status-running') return 'run'
  return 'ok'
})
</script>

<template>
  <div class="tool-card" :class="status.cls">
    <div
      class="tc-head"
      role="button"
      tabindex="0"
      :title="streaming ? '流式进行中，结束后可展开' : '点击展开/收起'"
      @mousedown="onHeadMouseDown"
      @mouseup="onHeadMouseUp"
      @keydown.enter="toggle"
    >
      <span class="tc-icon" v-html="icon" />
      <span class="tc-name">{{ label ?? call.name }}</span>
      <span class="tc-summary">
        <slot name="summary" />
        <PluginToolRegion
          v-if="regionRule?.regions?.header"
          region="header"
          :rule="regionRule"
          :call="call"
          :streaming="streaming"
        />
      </span>
      <span
        v-if="pillState === 'run'"
        class="tc-status tc-spinner"
        role="status"
        aria-label="running"
        title="running"
      />
      <span
        v-else-if="pillState === 'bad'"
        class="tc-status tc-bad"
        role="img"
        aria-label="failed"
        title="failed"
      >
        <AppIcon name="alert" :size="13" :stroke-width="2" />
      </span>
      <span
        v-else
        class="tc-status tc-ok"
        role="img"
        aria-label="completed"
        title="completed"
      >
        <AppIcon name="check" :size="13" :stroke-width="2" />
      </span>
    </div>

    <div v-if="expanded" class="tc-body">
      <slot name="body" />
      <PluginToolRegion
        v-if="regionRule?.regions?.body"
        region="body"
        :rule="regionRule"
        :call="call"
        :streaming="streaming"
      />
    </div>
    <div v-else class="tc-preview">
      <slot name="preview" />
    </div>

    <ImageGrid v-if="call.images?.length" :images="call.images" variant="tool" />

    <div v-if="$slots.foot || regionRule?.regions?.footer || durationLabel" class="tc-foot">
      <slot name="foot" />
      <PluginToolRegion
        v-if="regionRule?.regions?.footer"
        region="footer"
        :rule="regionRule"
        :call="call"
        :streaming="streaming"
      />
      <span v-if="durationLabel" class="tc-dur">{{ durationLabel }}</span>
    </div>
  </div>
</template>

<style scoped>
.tool-card {
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--surface);
  overflow: hidden;
  margin: 8px 0;
}

.tc-head {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 7px 10px;
  font-size: 12.5px;
  color: var(--text-secondary);
  background: var(--surface-hover);
  cursor: pointer;
  user-select: none;
}

.tc-icon {
  display: inline-flex;
  color: var(--text-tertiary);
  flex: 0 0 auto;
}

.tc-name {
  color: var(--text);
  font-weight: 550;
  font-family: var(--font-mono);
  font-size: 12px;
  flex: 0 0 auto;
}

.tc-summary {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-family: var(--font-mono);
  font-size: 12px;
  color: var(--text-secondary);
}

.tc-dur {
  flex: 0 0 auto;
  margin-left: auto;
  font-size: 11.5px;
  color: var(--text-tertiary);
  font-variant-numeric: tabular-nums;
}

/* 状态不用文字 pill：running 转圈、completed 淡灰对号、failed 红色警示。 */
.tc-status {
  flex: 0 0 auto;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 16px;
  height: 16px;
}

.tc-spinner {
  width: 12px;
  height: 12px;
  border-radius: 50%;
  border: 1.6px solid color-mix(in srgb, var(--accent) 25%, transparent);
  border-top-color: var(--accent);
  animation: tc-spin 0.7s linear infinite;
}

@keyframes tc-spin {
  to {
    transform: rotate(360deg);
  }
}

.tc-ok {
  color: var(--text-tertiary);
  opacity: 0.55;
}

.tc-bad {
  color: var(--danger);
}

@media (prefers-reduced-motion: reduce) {
  .tc-spinner {
    animation-duration: 1.8s !important;
    animation-iteration-count: infinite !important;
  }
}

.tc-body {
  padding: 9px 11px;
  font-family: var(--font-mono);
  font-size: 12px;
  line-height: 1.65;
  color: var(--text-secondary);
}

.tc-preview {
  padding: 6px 11px;
  font-family: var(--font-mono);
  font-size: 12px;
  line-height: 1.5;
  color: var(--text-tertiary);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.tc-foot {
  padding: 5px 10px;
  border-top: 1px solid var(--border);
  font-size: 11.5px;
  color: var(--text-tertiary);
  display: flex;
  gap: 10px;
  align-items: center;
}

.tool-card.status-error {
  border-color: color-mix(in srgb, var(--danger) 45%, var(--border));
}
</style>
