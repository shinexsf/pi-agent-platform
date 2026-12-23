<!--
  ProcessGroup — 工作过程折叠（方案 A：轻摘要条）。

  - live：当前 run 末尾的过程组，展开显示 thinking + tool 卡片，顶部显示转圈与实时计数
  - settled：折成一行摘要（轮数 / 成功 / 失败 / 耗时），点击展开；展开后 pin 住，
    不会被后续更新自动收起
  - 纯 Thinking 组（没有任何 toolCall）：不渲染摘要头/运行条、不做整组折叠，
    直接把 Thinking 块内联展示（流式展开、结束后一行预览，仍可单块点击展开）
  - 所有块始终保持挂载（用 grid 0fr/1fr 折叠），tool 卡片本地展开状态不会丢
-->
<script setup lang="ts">
import { computed, ref, watch, onBeforeUnmount } from 'vue'
import MarkdownView from './MarkdownView.vue'
import PluginToolCard from './tool-blocks/PluginToolCard.vue'
import { resolveToolBlock } from './tool-blocks'
import { ruleFor } from './tool-blocks/pluginToolCards'
import type { ProcessBlock } from './processGroup'
import { requestFilePreview } from '../../plugins/filePreview'

const props = defineProps<{
  blocks: ProcessBlock[]
  live: boolean
  sessionId?: string
}>()

const pinnedExpanded = ref(false)
const hasTools = computed(() => props.blocks.some((b) => b.type === 'tool'))
// 无工具的纯 Thinking 组没有摘要头，因此恒展开（内容靠 Thinking 单块状态控制）。
const expanded = computed(() => !hasTools.value || props.live || pinnedExpanded.value)

function toggle() {
  if (props.live) return
  pinnedExpanded.value = !pinnedExpanded.value
}

function openFile(path: string) {
  void requestFilePreview({ sessionId: props.sessionId, path })
}

// Thinking 块：流式输出时默认展开全文，输出结束后自动折成一行；
// 用户手动点过之后以用户选择为准（pinned）。展开过程组时以工具卡片为主。
const thinkingOverrides = ref(new Map<string, boolean>())

function firstNonEmptyLine(text: string): string {
  const lines = text.replace(/^\s+|\s+$/g, '').split('\n')
  for (const line of lines) {
    if (line.trim().length > 0) return line
  }
  return ''
}

function isThinkingExpanded(key: string, streaming: boolean): boolean {
  const override = thinkingOverrides.value.get(key)
  return override !== undefined ? override : streaming
}

function toggleThinking(key: string, streaming: boolean) {
  const next = new Map(thinkingOverrides.value)
  next.set(key, !isThinkingExpanded(key, streaming))
  thinkingOverrides.value = next
}

type ToolBlock = Extract<ProcessBlock, { type: 'tool' }>
interface ResolvedToolBlock extends ToolBlock {
  binding: ReturnType<typeof resolveToolBlock>
  replaceRule: ReturnType<typeof ruleFor>
}
type ResolvedBlock = Extract<ProcessBlock, { type: 'thinking' }> | ResolvedToolBlock

const resolvedBlocks = computed<ResolvedBlock[]>(() =>
  props.blocks.map((b) => {
    if (b.type === 'thinking') return b
    const rule = ruleFor(b.tc.name)
    return {
      ...b,
      binding: resolveToolBlock(b.tc.name),
      replaceRule: rule && rule.mode === 'replace' ? rule : undefined,
    }
  }),
)

const turns = computed(() => new Set(props.blocks.map((b) => b.messageId)).size)

const toolBlocks = computed(() =>
  props.blocks.filter((b): b is ToolBlock => b.type === 'tool'),
)
const toolTotal = computed(() => toolBlocks.value.length)
const toolOk = computed(
  () => toolBlocks.value.filter((b) => !b.tc.isError && b.tc.result !== undefined).length,
)
const toolFailed = computed(
  () => toolBlocks.value.filter((b) => b.tc.isError === true).length,
)
// 摘要头耗时 = 过程组的墙钟区间（首次开始 → 现在 / 最后一次结束），
// 不是把并行/多次工具调用的 durationMs 直接相加。
const now = ref(Date.now())
let tickTimer: ReturnType<typeof setInterval> | null = null
function syncTicker() {
  if (props.live) {
    if (tickTimer !== null) return
    now.value = Date.now()
    tickTimer = setInterval(() => {
      now.value = Date.now()
    }, 250)
  } else if (tickTimer !== null) {
    clearInterval(tickTimer)
    tickTimer = null
  }
}
watch(() => props.live, syncTicker, { immediate: true })
onBeforeUnmount(() => {
  if (tickTimer !== null) clearInterval(tickTimer)
  tickTimer = null
})

const durationLabel = computed(() => {
  const valid = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v > 0
  let start = Infinity
  let end = 0
  for (const block of props.blocks) {
    if (block.type === 'thinking') {
      if (valid(block.startedAt)) start = Math.min(start, block.startedAt)
      if (valid(block.startedAt) && typeof block.durationMs === 'number') {
        end = Math.max(end, block.startedAt + Math.max(0, block.durationMs))
      } else if (valid(block.startedAt)) {
        end = Math.max(end, block.startedAt)
      }
      continue
    }
    const tc = block.tc
    const started = valid(tc.startedAt) ? tc.startedAt : valid(block.startedAt) ? block.startedAt : undefined
    if (started !== undefined) start = Math.min(start, started)
    let blockEnd: number | undefined
    if (valid(tc.endedAt)) blockEnd = tc.endedAt
    else if (started !== undefined && typeof tc.durationMs === 'number') blockEnd = started + Math.max(0, tc.durationMs)
    else if (started !== undefined) blockEnd = started
    if (valid(blockEnd)) end = Math.max(end, blockEnd)
  }
  if (!Number.isFinite(start)) return null
  const finalEnd = props.live ? Math.max(end, now.value) : end
  const total = Math.max(0, finalEnd - start)
  if (total <= 0) return null
  if (total >= 60_000) {
    const mins = Math.floor(total / 60_000)
    const secs = Math.round((total % 60_000) / 1000)
    return secs > 0 ? `${mins}m${secs}s` : `${mins}m`
  }
  return total >= 1000 ? `${(total / 1000).toFixed(1)}s` : `${Math.round(total)}ms`
})
</script>

<template>
  <div class="process-group" :class="{ 'is-live': live, 'is-thinking-only': !hasTools }">
    <template v-if="hasTools">
      <div v-if="live" class="pg-running">
      <span class="pg-spinner" role="status" aria-label="running" />
      <span class="pg-live">正在执行</span>
      <span class="pg-sep" />
      <span class="pg-metric">{{ turns }} 轮</span>
      <span v-if="toolTotal > 0" class="pg-metric mut" :title="`已调用 ${toolTotal} 个工具`">
        <svg
          viewBox="0 0 24 24"
          width="11"
          height="11"
          fill="none"
          stroke="currentColor"
          stroke-width="1.8"
          stroke-linecap="round"
          stroke-linejoin="round"
          aria-hidden="true"
        >
          <path d="M14.5 5.5a4 4 0 0 0-5 5L4 16l4 4 5.5-5.5a4 4 0 0 0 5-5l-2.6 2.6-4-4z" />
        </svg>
        {{ toolTotal }}
      </span>
      <span v-if="toolOk > 0" class="pg-metric ok" :title="`成功 ${toolOk} 次`">
        <svg
          viewBox="0 0 24 24"
          width="11"
          height="11"
          fill="none"
          stroke="currentColor"
          stroke-width="2.4"
          stroke-linecap="round"
          stroke-linejoin="round"
          aria-hidden="true"
        >
          <path d="M20 6L9 17l-5-5" />
        </svg>
        {{ toolOk }}
      </span>
      <span v-if="toolFailed > 0" class="pg-metric bad" :title="`失败 ${toolFailed} 次`">
        <svg
          viewBox="0 0 24 24"
          width="11"
          height="11"
          fill="none"
          stroke="currentColor"
          stroke-width="2"
          stroke-linecap="round"
          stroke-linejoin="round"
          aria-hidden="true"
        >
          <path d="M12 4l9 16H3z" />
          <path d="M12 10v4M12 17v.01" />
        </svg>
        {{ toolFailed }}
      </span>
      <span class="pg-spacer" />
      <span v-if="durationLabel" class="pg-metric mut">{{ durationLabel }}</span>
    </div>
    <button
      v-else
      class="pg-summary"
      type="button"
      :aria-expanded="expanded"
      :title="expanded ? '收起工作过程' : '展开工作过程'"
      @click="toggle"
    >
      <span class="pg-glyph">
        <svg
          viewBox="0 0 24 24"
          width="13"
          height="13"
          fill="none"
          stroke="currentColor"
          stroke-width="1.8"
          stroke-linecap="round"
          stroke-linejoin="round"
          aria-hidden="true"
        >
          <path d="M3 12h4l2.5-6 4 12 2.5-6h5" />
        </svg>
      </span>
      <span class="pg-title">工作过程</span>
      <span class="pg-sep" />
      <span class="pg-metric mut">{{ turns }} 轮</span>
      <span v-if="toolOk > 0" class="pg-metric ok" :title="`成功 ${toolOk} 次`">
        <svg
          viewBox="0 0 24 24"
          width="11"
          height="11"
          fill="none"
          stroke="currentColor"
          stroke-width="2.4"
          stroke-linecap="round"
          stroke-linejoin="round"
          aria-hidden="true"
        >
          <path d="M20 6L9 17l-5-5" />
        </svg>
        {{ toolOk }}
      </span>
      <span v-if="toolFailed > 0" class="pg-metric bad" :title="`失败 ${toolFailed} 次`">
        <svg
          viewBox="0 0 24 24"
          width="11"
          height="11"
          fill="none"
          stroke="currentColor"
          stroke-width="2"
          stroke-linecap="round"
          stroke-linejoin="round"
          aria-hidden="true"
        >
          <path d="M12 4l9 16H3z" />
          <path d="M12 10v4M12 17v.01" />
        </svg>
        {{ toolFailed }}
      </span>
      <span class="pg-spacer" />
      <span v-if="durationLabel" class="pg-metric mut">{{ durationLabel }}</span>
      <span class="pg-chev" :class="{ open: expanded }">
        <svg
          viewBox="0 0 24 24"
          width="14"
          height="14"
          fill="none"
          stroke="currentColor"
          stroke-width="2"
          stroke-linecap="round"
          stroke-linejoin="round"
          aria-hidden="true"
        >
          <path d="M6 9l6 6 6-6" />
        </svg>
      </span>
      </button>
    </template>

    <div class="pg-collapse" :class="{ open: expanded }">
      <div class="pg-collapse-inner">
        <div class="pg-body">
          <template v-for="b in resolvedBlocks" :key="b.key">
            <div v-if="b.type === 'thinking'" class="pg-thinking">
              <div
                v-if="!isThinkingExpanded(b.key, b.streaming)"
                class="pg-thinking-preview"
                title="点击展开 Thinking"
                @click="toggleThinking(b.key, b.streaming)"
              >
                <span class="pg-thinking-preview-text">Thinking: {{ firstNonEmptyLine(b.text) }}</span>
                <span class="pg-thinking-suffix">...(collapsed)</span>
              </div>
              <div
                v-else
                class="pg-thinking-expanded"
                title="点击收起 Thinking"
                @click="toggleThinking(b.key, b.streaming)"
              >
                <MarkdownView :source="'Thinking: ' + b.text" class="pg-thinking-md" />
              </div>
            </div>
            <template v-else>
              <PluginToolCard
                v-if="b.replaceRule"
                :rule="b.replaceRule"
                :call="b.tc"
                :streaming="b.streaming"
                :session-id="sessionId"
              />
              <component
                :is="b.binding.component"
                v-else
                :call="b.tc"
                :streaming="b.streaming"
                :label="b.binding.label"
                @open-file="openFile"
              />
            </template>
          </template>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.process-group {
  clear: both;
  margin: 2px 0 4px;
}

/* 摘要/运行状态条：sticky 在当前分组顶部；滚到下一个分组时自然被下一个条替换。 */
.pg-summary,
.pg-running {
  position: sticky;
  top: 0;
  z-index: 5;
  /* sticky 时需要实底背景，否则滚动内容会透到条下面 */
  background: var(--bg);
}

/* 轻摘要条 */
.pg-summary {
  display: flex;
  align-items: center;
  gap: 8px;
  box-sizing: border-box;
  width: 100%;
  max-width: 100%;
  min-width: 0;
  overflow: hidden;
  min-height: 36px;
  padding: 5px 8px;
  border: 0;
  border-radius: 8px;
  color: var(--text-secondary);
  font-family: inherit;
  font-size: 12.5px;
  text-align: left;
  cursor: pointer;
  transition: background 0.15s;
}

.pg-summary:hover {
  background: var(--surface-hover);
}

.pg-running {
  display: flex;
  align-items: center;
  gap: 8px;
  box-sizing: border-box;
  width: 100%;
  max-width: 100%;
  min-width: 0;
  overflow: hidden;
  min-height: 36px;
  padding: 5px 8px;
  font-size: 12.5px;
  color: var(--text-secondary);
}

.pg-glyph {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 22px;
  height: 22px;
  border-radius: 6px;
  background: var(--surface-subtle);
  border: 1px solid var(--border-subtle);
  color: var(--text-tertiary);
  flex-shrink: 0;
}

.pg-title {
  color: var(--text);
  font-weight: 560;
  flex-shrink: 0;
}

.pg-live {
  color: var(--accent);
  font-weight: 560;
  flex-shrink: 0;
}

.pg-sep {
  width: 1px;
  height: 11px;
  background: var(--border);
  flex-shrink: 0;
}

.pg-metric {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  flex-shrink: 0;
  font-variant-numeric: tabular-nums;
}

.pg-metric.mut {
  color: var(--text-tertiary);
}
.pg-metric.ok {
  color: var(--success);
}
.pg-metric.bad {
  color: var(--danger);
}

.pg-spacer {
  flex: 1 1 auto;
  min-width: 0;
}

@media (max-width: 480px) {
  .pg-summary,
  .pg-running {
    gap: 5px;
    padding: 5px 6px;
    font-size: 12px;
  }
}

.pg-chev {
  display: inline-flex;
  color: var(--text-tertiary);
  padding-right: 2px;
  transition: transform 0.2s ease;
}
.pg-chev.open {
  transform: rotate(180deg);
}

.pg-spinner {
  width: 12px;
  height: 12px;
  flex-shrink: 0;
  border-radius: 50%;
  border: 1.6px solid color-mix(in srgb, var(--accent) 25%, transparent);
  border-top-color: var(--accent);
  animation: pg-spin 0.7s linear infinite;
}

@keyframes pg-spin {
  to {
    transform: rotate(360deg);
  }
}

@media (prefers-reduced-motion: reduce) {
  .pg-spinner {
    animation-duration: 1.8s !important;
    animation-iteration-count: infinite !important;
  }
}

/* 折叠体：保持块挂载，仅高度收放 */
.pg-collapse {
  display: grid;
  grid-template-rows: 0fr;
  transition: grid-template-rows 0.24s ease;
}
.pg-collapse.open {
  grid-template-rows: 1fr;
}
.pg-collapse-inner {
  overflow: hidden;
  min-height: 0;
}

.pg-body {
  padding: 2px 8px 4px;
}

/* 纯 Thinking 组没有头部，让首块和消息正文左缘对齐 */
.is-thinking-only .pg-body {
  padding-top: 0;
}
.is-thinking-only .pg-thinking:last-child {
  margin-bottom: 4px;
}

.pg-thinking {
  border-left: 2px solid var(--border-strong);
  padding: 2px 0 2px 10px;
  margin: 2px 0 10px;
  font-size: 12.5px;
  color: var(--text-tertiary);
}
.pg-thinking :deep(.pg-thinking-md) {
  color: var(--text-tertiary);
  font-size: 12.5px;
}
.pg-thinking :deep(p) {
  margin: 0 0 6px;
}
.pg-thinking :deep(p:last-child) {
  margin-bottom: 0;
}

.pg-thinking-preview {
  display: flex;
  align-items: baseline;
  gap: 2px;
  color: var(--text-tertiary);
  font-size: 12.5px;
  white-space: nowrap;
  overflow: hidden;
  cursor: pointer;
  user-select: none;
}
.pg-thinking-preview-text {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.pg-thinking-suffix {
  flex-shrink: 0;
  color: var(--accent);
  text-decoration: underline;
  text-decoration-color: var(--accent);
  text-underline-offset: 2px;
}
.pg-thinking-expanded {
  cursor: pointer;
  border-radius: 3px;
  padding: 2px 6px;
  margin: 0 -6px;
}
.pg-thinking-expanded:hover {
  background: var(--surface-hover);
}
</style>
