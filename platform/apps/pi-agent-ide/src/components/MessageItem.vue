<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue'
import type { MessageDTO } from '@pi-agent-platform/shared-types'
import { useIdeBridge } from '../composables/useIdeBridge'
import { Methods } from '../bridge/methods'
import MarkdownView from './MarkdownView.vue'
import ErrorMessageItem from './ErrorMessageItem.vue'
import ImageGrid from './ImageGrid.vue'

const props = defineProps<{ message: MessageDTO; agentId?: string; fileAttachments?: Array<{ attId: string; name: string; type: string }> }>()
const emit = defineEmits<{
  retry: [userMessageText: string, agentId: string]
  /** Retry the last user message — emitted by the inline provider-failure card,
   *  which does not know the preceding user text itself (siblings are MessageList's). */
  retryLast: []
  dismissError: [messageId: string]
}>()

const bridge = useIdeBridge()
const isUser = computed(() => props.message.role === 'user')
const isError = computed(() => props.message.role === 'error')
const showCopyBtn = ref(false)

// ── Provider/API failure rendering ──
// pi reports a failed provider call as a normal assistant message with
// `stopReason: 'error'` + `errorMessage` and NO content blocks. Rendering it as a
// plain assistant row leaves an invisible empty bubble, which is how API failures
// used to disappear silently. Instead: a compact failure card with the provider
// text and a retry affordance.
//
// pi keeps every failed attempt in the transcript (auto-retry re-issues the call),
// so a turn can carry several of these. `__retrySuperseded` is set by useSSE
// (live: on `auto_retry_start`, history: inferred) for attempts that a later
// attempt replaced — those collapse to a one-line note instead of stacking cards.
const hasAssistantError = computed(
  () => props.message.role === 'assistant' && props.message.stopReason === 'error',
)
const supersededAttempt = computed<number | undefined>(() => (props.message as any).__retrySuperseded)
const isSupersededError = computed(() => hasAssistantError.value && supersededAttempt.value !== undefined)
const providerErrorText = computed(
  () => props.message.errorMessage?.trim() || 'The model request failed (no error detail from provider).',
)

// ── User bubble long-message collapse ──
// User-sent messages can be arbitrarily long (logs, code dumps, multi-line
// prompts). Collapse the bubble to N lines with a toggle when the line count
// exceeds the threshold. State is per-message (keyed by id) — collapsing one
// doesn't affect siblings. Like thinking/toolresult, no streaming override:
// once a message is persisted it's already finalized.
const USER_BUBBLE_LINE_LIMIT = 10

const userBubbleExpanded = ref(new Set<string>())

const userLineCount = computed(() =>
  props.message.role === 'user'
    ? (props.message.content ?? '').split('\n').length
    : 0,
)

const userOverflow = computed(() => userLineCount.value > USER_BUBBLE_LINE_LIMIT)

const userBubbleExpandedNow = computed(() =>
  userBubbleExpanded.value.has(props.message.id),
)

const userDisplayContent = computed(() => {
  const stripped = (props.message.content ?? '')
    .replace(/\s*<file\s[^>]*>[^<]*<\/file>\s*/g, ' ')
    .trim()
  if (!userOverflow.value) return stripped
  if (userBubbleExpandedNow.value) return stripped
  const lines = stripped.split('\n')
  return lines.slice(0, USER_BUBBLE_LINE_LIMIT).join('\n')
})

function toggleUserBubble() {
  if (userBubbleExpanded.value.has(props.message.id)) {
    userBubbleExpanded.value.delete(props.message.id)
  } else {
    userBubbleExpanded.value.add(props.message.id)
  }
  // Vue 3 ref+Set needs explicit re-assignment for reactivity.
  userBubbleExpanded.value = new Set(userBubbleExpanded.value)
}

// ── Collapse-when-done behavior for thinking + toolResult ──
// Each message has a runtime `__isStreaming` flag set by useSSE during SSE
// updates. While streaming, the row is force-expanded (user sees content
// being generated). After `message_end` the flag flips false → defaults to
// a single-line preview; click toggles to full view; click again collapses.
// Click handler is a no-op while streaming so the row can't be accidentally
// collapsed mid-generation.

const isStreaming = computed(() => Boolean((props.message as any).__isStreaming))

const thinkingExpanded = ref(false)
const thinkingPinned = ref(false)
const toolResultExpanded = ref(new Set<string>())
// Per-arg collapse state, keyed by `${tcId}.${argKey}`.
// Each toolCall arg may itself be a multi-line string (e.g. grep/cat output);
// treat as collapsible block with the same streaming vs done semantics as
// thinking + toolResult. Click to toggle; click-while-streaming is a no-op.
const argsExpanded = ref(new Set<string>())

const showThinkingExpanded = computed(
  () => thinkingExpanded.value || (isStreaming.value && !thinkingPinned.value),
)

/**
 * Single-line thinking (no newline) renders directly without any collapse
 * affordance — no point in folding a one-line block into a one-line block.
 * Only multi-line thinking gets the click-to-collapse preview.
 */
const thinkingIsMultiLine = computed(() => {
  const t = (props.message.thinking ?? '').trim()
  if (!t) return false
  return t.split('\n').filter((l) => l.trim().length > 0).length > 1
})

function isToolResultExpanded(tcId: string): boolean {
  return isStreaming.value || toolResultExpanded.value.has(tcId)
}

function toggleThinking() {
  thinkingPinned.value = true
  thinkingExpanded.value = !showThinkingExpanded.value
}

function toggleToolResult(tcId: string) {
  if (isStreaming.value) return
  const next = new Set(toolResultExpanded.value)
  if (next.has(tcId)) next.delete(tcId)
  else next.add(tcId)
  // Set reassignment (Vue 3 ref+Set needs explicit re-set for reactivity).
  toolResultExpanded.value = next
}

function isArgExpanded(tcId: string, argKey: string): boolean {
  return isStreaming.value || argsExpanded.value.has(`${tcId}.${argKey}`)
}

function toggleArg(tcId: string, argKey: string) {
  if (isStreaming.value) return
  const k = `${tcId}.${argKey}`
  const next = new Set(argsExpanded.value)
  if (next.has(k)) next.delete(k)
  else next.add(k)
  argsExpanded.value = next
}

// ── Sticky-bottom for growing scroll boxes (tool args while streaming,
// tool result while it arrives) ──
// These blocks are `max-height: 300px; overflow-y: auto` and their content is
// replaced wholesale on every delta, which resets `scrollTop` to 0 — a growing
// output therefore looked frozen on its first line. Pin to the bottom while the
// user hasn't scrolled up; once they scroll away, stop following until they
// come back.
type AutoScrollKey = string
const autoScrollEls = new Map<AutoScrollKey, HTMLElement>()
const autoScrollStickBottom = new Map<AutoScrollKey, boolean>()

function setAutoScrollEl(key: AutoScrollKey, el: unknown): void {
  if (el instanceof HTMLElement) autoScrollEls.set(key, el)
  else autoScrollEls.delete(key)
}

function onAutoScroll(key: AutoScrollKey, event: Event): void {
  const el = event.target as HTMLElement
  autoScrollStickBottom.set(key, el.scrollHeight - el.scrollTop - el.clientHeight < 24)
}

// Cheap change signal: total length of every arg value + result on this message.
watch(
  () => {
    let n = 0
    for (const tc of props.message.toolCalls ?? []) {
      n += tc.result?.length ?? 0
      n += JSON.stringify(tc.args ?? {}).length
    }
    return n
  },
  async () => {
    if (!isStreaming.value) return
    await nextTick()
    for (const [key, el] of autoScrollEls) {
      if (autoScrollStickBottom.get(key) === false) continue
      el.scrollTop = el.scrollHeight
    }
  },
)

/** Return the first non-empty line of a multi-line string for collapsed preview. */
function firstNonEmptyLine(s: string): string {
  const lines = s.replace(/^\s+|\s+$/g, '').split('\n')
  for (const line of lines) {
    if (line.trim().length > 0) return line
  }
  return ''
}

/**
 * Last non-empty line — used by the collapsed result preview.
 *
 * A long tool output (400 lines of `seq`, a build log) collapsed to a
 * head-preview always reads as "it stopped on its first line": during a live
 * run the interesting end of the output is the *newest* line, not the first one.
 * Showing the tail makes the collapsed row act like a progress ticker.
 */
function lastNonEmptyLine(s: string): string {
  const lines = s.replace(/^\s+|\s+$/g, '').split('\n')
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i] ?? ''
    if (line.trim().length > 0) return line.trimEnd()
  }
  return ''
}

/**
 * Flatten newlines into a literal `\n` (2 chars) so multi-line tool output
 * still fits on one preview row alongside ellipsis. The expanded block
 * renders the original text via MarkdownView, preserving real newlines.
 */
function flattenForPreview(s: string): string {
  return s.replace(/\r?\n/g, '\\n')
}

/**
 * Drag-vs-click detection for tool-result toggle. Using `@mousedown` +
 * `@mouseup` with a 4px distance threshold instead of `@click` so that a
 * text-selection drag (start in block, end anywhere in block, with movement)
 * does NOT collapse the row.
 */
const dragOrigins = new Map<string, { x: number; y: number }>()
const DRAG_THRESHOLD = 4

function onResultMouseDown(tcId: string, e: MouseEvent) {
  dragOrigins.set(tcId, { x: e.clientX, y: e.clientY })
}

function onResultMouseUp(tcId: string, e: MouseEvent) {
  const orig = dragOrigins.get(tcId)
  dragOrigins.delete(tcId)
  if (!orig || isStreaming.value) return
  const dx = e.clientX - orig.x
  const dy = e.clientY - orig.y
  if (Math.hypot(dx, dy) < DRAG_THRESHOLD) {
    toggleToolResult(tcId)
  }
}

async function openFile(path: string) {
  try {
    await bridge.invoke<void>(Methods.OPEN_FILE, { path })
  } catch (err) {
    console.warn('[MessageItem] openFile failed:', err)
  }
}

/** Download a file attachment by attId. */
async function downloadFile(attId: string, fileName: string) {
  const segments = window.location.pathname.split('/').filter(Boolean)
  const sessionId = segments[segments.length - 1]
  if (!sessionId) return
  try {
    const res = await fetch(`/api/sessions/${sessionId}/attachments/${attId}`)
    if (!res.ok) return
    const blob = await res.blob()
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = fileName
    a.click()
    URL.revokeObjectURL(url)
  } catch { /* ignore */ }
}

/** Copy entire assistant message content (no thinking / tool calls) to clipboard. */
async function copyMessage() {
  const text = props.message.content ?? ''
  try {
    await navigator.clipboard.writeText(text)
    showCopyBtn.value = false
    // brief feedback — re-show on next hover
  } catch {
    console.warn('[MessageItem] clipboard write failed')
  }
}

/** Stringify arg value uniformly. Strings pass through (preserve newlines for collapse preview);
 *  objects/arrays/numbers/booleans become single-line JSON (no newlines → renders inline). */
function formatArgValue(value: unknown): string {
  if (typeof value === 'string') return value
  if (value === null || value === undefined) return String(value)
  try {
    return JSON.stringify(value)
  } catch {
    return String(value)
  }
}

/** Single-line strings this long or longer collapse into the preview row
 *  even without newlines (long read payloads, full-file bash output, JSON
 *  blobs in a single arg). Same expand-to-full behavior as the multi-line
 *  branch — just a length threshold instead of a newline check. */
  const ARG_LONG_THRESHOLD = 200

  function isMultiLine(s: string): boolean {
    return /\r?\n/.test(s)
  }

  function isLong(s: string): boolean {
    return s.length > ARG_LONG_THRESHOLD
  }

  function formatArgs(args: Record<string, unknown>): { key: string; value: string; isFile: boolean; isMultiLine: boolean; isLong: boolean }[] {
    return Object.entries(args).map(([key, value]) => {
      const str = formatArgValue(value)
      return {
        key,
        value: str,
        // File-link affordance only for single-line path strings. A multi-line
        // string named `path` is almost certainly content, not a filesystem
        // path — avoid turning it into a clickable link.
        isFile: key === 'path' && typeof value === 'string' && !isMultiLine(str),
        isMultiLine: isMultiLine(str),
        isLong: !isMultiLine(str) && isLong(str),
      }
    })
  }

function toolStatus(tc: { result?: string; isError?: boolean }): { label: string; cls: string } {
  if (tc.isError) return { label: '[failed]', cls: 'status-error' }
  if (tc.result === undefined) return { label: '[running]', cls: 'status-running' }
  return { label: '[completed]', cls: 'status-completed' }
}

function toolIcon(name: string): string {
  switch (name) {
    case 'read':
      return '<svg viewBox="0 0 16 16" width="14" height="14"><path d="M3 2h7l3 3v9H3V2z" fill="none" stroke="currentColor" stroke-width="1.2"/><path d="M10 2v3h3" fill="none" stroke="currentColor" stroke-width="1.2"/><path d="M5 8h6M5 10h4" stroke="currentColor" stroke-width="1" stroke-linecap="round"/></svg>'
    case 'write':
      return '<svg viewBox="0 0 16 16" width="14" height="14"><path d="M3 2h7l3 3v9H3V2z" fill="none" stroke="currentColor" stroke-width="1.2"/><path d="M10 2v3h3" fill="none" stroke="currentColor" stroke-width="1.2"/><path d="M6 9l2 2 3-4" fill="none" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round"/></svg>'
    case 'edit':
      return '<svg viewBox="0 0 16 16" width="14" height="14"><path d="M11.5 2.5l2 2L5 13H3v-2l8.5-8.5z" fill="none" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round"/></svg>'
    case 'bash':
      return '<svg viewBox="0 0 16 16" width="14" height="14"><path d="M3 4l4 4-4 4" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/><path d="M9 12h4" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg>'
    default:
      return '<svg viewBox="0 0 16 16" width="14" height="14"><circle cx="8" cy="8" r="5" fill="none" stroke="currentColor" stroke-width="1.2"/><path d="M8 6v4M6 8h4" stroke="currentColor" stroke-width="1.2" stroke-linecap="round"/></svg>'
  }
}
</script>

<template>
  <!--
    Visual style matches old plugin JcefChatPanel LIGHT_CSS / DARK_CSS:
    - user message: blue bubble, no bottom-right radius, right-aligned
    - assistant message: no background, text + thinking + merged tool cards
    - tool call + result merged into single card (not split)
    - args shown as key-value (path clickable)
    - result inside card with max-height + scrollbar
  -->

  <!-- User 消息 -->
  <div v-if="isUser" class="message-user">
    <div class="message-user-bubble">
      <span class="message-user-text">{{ userDisplayContent }}</span>
      <!-- Render image attachments below the user bubble.
           Server-rendered (history) + client-attached (live useSSE.send)
           both reach this template with the same `message.images` shape. -->
      <ImageGrid
        v-if="message.images && message.images.length > 0"
        :images="message.images"
        variant="user"
      />
      <!-- Non-image file attachments -->
      <div v-if="fileAttachments && fileAttachments.length > 0" class="file-attachments">
        <button
          v-for="f in fileAttachments"
          :key="f.attId"
          type="button"
          class="file-card"
          @click="downloadFile(f.attId, f.name)"
        >
          <span class="file-icon">📄</span>
          <span class="file-name">{{ f.name }}</span>
          <span class="file-hint">点击下载</span>
        </button>
      </div>
      <button
        v-if="userOverflow"
        class="message-user-toggle"
        type="button"
        @click="toggleUserBubble"
      >
        {{ userBubbleExpandedNow
          ? '收起'
          : `展开剩余 ${userLineCount - USER_BUBBLE_LINE_LIMIT} 行` }}
      </button>
    </div>
  </div>

  <!-- Error 消息（per E1：插入聊天区中间） -->
  <div v-else-if="isError" class="message-error">
    <ErrorMessageItem
      :message="message"
      :agent-id="agentId ?? ''"
      @retry="(text: string, agentId: string) => emit('retry', text, agentId)"
      @dismiss="emit('dismissError', message.id)"
    />
  </div>

  <!-- Assistant 消息：provider 调用失败（pi 用 stopReason:'error' + errorMessage 表达，
       不会有 content block）。被重试替换掉的尝试压缩成一行淡色提示，只有最后一次
       失败才展开成错误卡片。 -->
  <div v-else-if="hasAssistantError" class="message-assistant">
    <div v-if="isSupersededError" class="retry-note">
      <span class="retry-note-icon">⚠</span>
      <span>
        {{ supersededAttempt ? `Attempt ${supersededAttempt}` : 'Earlier attempt' }} failed:
        {{ providerErrorText }}
      </span>
    </div>
    <div v-else class="api-error">
      <div class="api-error-header">
        <span class="api-error-icon">⚠</span>
        <span class="api-error-title">Model request failed</span>
      </div>
      <div class="api-error-msg">{{ providerErrorText }}</div>
      <div v-if="message.model || message.provider" class="api-error-meta">
        {{ message.provider ? `${message.provider}/` : '' }}{{ message.model }}
      </div>
      <div class="api-error-actions">
        <button class="api-error-retry" type="button" @click="emit('retryLast')">↻ Retry</button>
      </div>
    </div>
  </div>

  <!-- Assistant 消息 -->
  <div v-else class="message-assistant" @mouseenter="showCopyBtn = true" @mouseleave="showCopyBtn = false">
    <!-- Hover Copy button (top-right) -->
    <button v-show="showCopyBtn" class="message-copy-btn" type="button" @click="copyMessage">Copy</button>

    <!-- Thinking：单行直接完整渲染（不折叠，省一个无意义的交互）；
          多行才走折叠预览 + click 切换；流式时强制展开。 -->
    <div v-if="message.thinking" class="thinking-area">
      <template v-if="thinkingIsMultiLine">
        <div
          v-if="!showThinkingExpanded"
          class="thinking-preview"
          @click="toggleThinking"
        >Thinking: {{ firstNonEmptyLine(message.thinking) }}<span class="thinking-collapsed-suffix">...(collapsed)</span></div>
        <div
          v-else
          class="thinking-expanded"
          @click="toggleThinking"
        >
          <MarkdownView :source="'Thinking: ' + message.thinking" class="message-thinking" />
        </div>
      </template>
      <MarkdownView
        v-else
        :source="'Thinking: ' + message.thinking"
        class="message-thinking"
      />
    </div>

    <!-- 主体内容：始终完整展示 -->
    <MarkdownView :source="message.content || ''" class="message-content" />

    <!-- Tool calls：call + result 合并为一个卡片 -->
    <div v-if="message.toolCalls && message.toolCalls.length > 0" class="message-toolcalls">
      <div
        v-for="tc in message.toolCalls"
        :key="tc.id"
        class="tool-card"
        :class="toolStatus(tc).cls"
      >
        <div class="tool-line1">
          <span class="tool-icon" v-html="toolIcon(tc.name)"></span>
          <span class="tool-name">{{ tc.name }}</span>
          <span class="tool-call-id">({{ tc.id.slice(0, 8) }})</span>
          <span
            v-if="toolStatus(tc).cls === 'status-running'"
            class="tool-status status-running"
            :title="toolStatus(tc).label"
            :aria-label="toolStatus(tc).label"
          >
            <span class="tool-spinner" />
          </span>
          <span
            v-else-if="toolStatus(tc).cls === 'status-error'"
            class="tool-status status-error"
            :title="toolStatus(tc).label"
            :aria-label="toolStatus(tc).label"
          >
            <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M10.3 4.2 2.7 18a2 2 0 0 0 1.75 3h15.1a2 2 0 0 0 1.75-3L13.7 4.2a2 2 0 0 0-3.4 0Z" /><path d="M12 9v4M12 17h.01" /></svg>
          </span>
          <span
            v-else
            class="tool-status status-completed"
            :title="toolStatus(tc).label"
            :aria-label="toolStatus(tc).label"
          >
            <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m5 12 4.3 4.3L19 6.7" /></svg>
          </span>
        </div>

        <!-- Args -->
        <div class="tool-args">
          <div
            v-for="arg in formatArgs(tc.args)"
            :key="arg.key"
            class="tool-arg-row"
          >
            <span class="arg-key">{{ arg.key }}:</span>
            <!-- Single-line, short: render as-is (file path becomes a clickable link). -->
            <a
              v-if="arg.isFile"
              class="arg-value-link"
              href="#"
              @click.prevent="openFile(arg.value)"
            >{{ arg.value }}</a>
            <span v-else-if="!arg.isMultiLine && !arg.isLong" class="arg-value">{{ arg.value }}</span>
            <!-- Multi-line OR long single-line: collapsed single-line preview or
                 expanded pre block. Long strings get the same flatten + ellipsis
                 treatment as multi-line (no \n to replace, but CSS ellipsis
                 truncates). While streaming, force expanded. -->
            <template v-else>
              <span
                v-if="!isArgExpanded(tc.id, arg.key)"
                class="arg-value-preview"
                @click="toggleArg(tc.id, arg.key)"
              >
                <span class="tool-result-toggle">▶</span>{{ flattenForPreview(arg.value) }}
              </span>
              <pre
                v-else
                class="arg-value-expanded"
                :ref="(el: unknown) => setAutoScrollEl(`${tc.id}.arg.${arg.key}`, el)"
                @scroll="onAutoScroll(`${tc.id}.arg.${arg.key}`, $event)"
                @click="toggleArg(tc.id, arg.key)"
              >{{ arg.value }}</pre>
            </template>
          </div>
        </div>

        <!-- Result：默认折叠成单行预览（▶ + flatten 把换行合并到一行用 \n 转义）；
             流式时强制展开。
             Click 用 mousedown+mouseup + 距离阈值判断（不用 @click），
             防止拖选选中文字时触发折叠。 -->
        <template v-if="tc.result !== undefined">
          <div
            v-if="!isToolResultExpanded(tc.id)"
            class="tool-result-preview"
            @click="toggleToolResult(tc.id)"
          >
            <span class="tool-result-toggle">▶</span>
            <span class="tool-result-tail">…</span>{{ lastNonEmptyLine(tc.result) }}
          </div>
          <div
            v-else
            class="tool-result-block"
            :ref="(el: unknown) => setAutoScrollEl(`${tc.id}.result`, el)"
            @scroll="onAutoScroll(`${tc.id}.result`, $event)"
            @mousedown="onResultMouseDown(tc.id, $event)"
            @mouseup="onResultMouseUp(tc.id, $event)"
          >
            <MarkdownView :source="tc.result" />
          </div>
        </template>
        <!-- Image attachments carried by the toolResult message.
             For read-tool on images: server extracted base64 in history-load
             and merged into tc.images via useSSE.mergeToolResultsIntoCalls.
             Live streaming (F6) still drops these — known v1 limitation. -->
        <ImageGrid
          v-if="tc.images && tc.images.length > 0"
          :images="tc.images"
          variant="tool"
        />
      </div>
    </div>
  </div>
</template>

<style scoped>
.message-user {
  display: flex;
  justify-content: flex-end;
  clear: both;
  /* Extra vertical padding separates user prompts from the surrounding agent
     turns (above: last tool card / message; below: next assistant turn).
     Assistant messages use 4px; user bubble needs more breathing room because
     its content is typically one logical unit the user wants to scan as a
     block. */
  padding: 8px 0 12px;
}

.message-user-bubble {
  display: flex;
  flex-direction: column;
  align-items: stretch;
  max-width: 80%;
  background: var(--user-bubble-bg);
  color: var(--user-bubble-text);
  border-radius: 12px 12px 12px 4px;
  padding: 8px 12px;
  /* The blue bubble now wraps text + image grid as a single visual unit.
     This matches what users expect from chat apps (Telegram/iMessage-style)
     and gives image thumbnails the same context as the text they were sent with. */
}

.message-user-text {
  display: block;
  /* No more background on the span — the bubble handles it now. */
  word-wrap: break-word;
  white-space: pre-wrap;
  text-align: left;
}

.message-user-toggle {
  background: transparent;
  border: none;
  color: var(--user-bubble-text);
  opacity: 0.65;
  font-size: 11px;
  cursor: pointer;
  margin-top: 4px;
  padding: 0 12px;
  align-self: flex-end;
}
.message-user-toggle:hover {
  opacity: 1;
  text-decoration: underline;
}

/* File attachment cards */
.file-attachments {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  margin-top: 6px;
}
.file-card {
  display: flex;
  align-items: center;
  gap: 6px;
  background: rgba(255, 255, 255, 0.15);
  border: 1px solid rgba(255, 255, 255, 0.25);
  border-radius: 8px;
  padding: 6px 10px;
  cursor: pointer;
  transition: background 0.15s;
  color: white;
  font-size: 13px;
}
.file-card:hover {
  background: rgba(255, 255, 255, 0.25);
}
.file-icon {
  font-size: 16px;
}
.file-name {
  max-width: 160px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.file-hint {
  font-size: 11px;
  opacity: 0.6;
}

.message-assistant {
  position: relative;
  clear: both;
  padding: 4px 0;
}

/* ── Provider/API failure (stopReason: 'error') ── */
.retry-note {
  display: flex;
  align-items: baseline;
  gap: 6px;
  font-size: 12px;
  color: var(--text-secondary);
  padding: 4px 10px;
  border-left: 3px solid var(--border);
  background: var(--hover-bg);
  border-radius: 4px;
  max-width: 80%;
  white-space: pre-wrap;
  word-break: break-word;
}

.retry-note-icon {
  opacity: 0.7;
}

.api-error {
  background: var(--error-bg);
  border-left: 3px solid var(--error-border);
  border-radius: 4px;
  padding: 8px 12px;
  max-width: 80%;
}

.api-error-header {
  display: flex;
  align-items: center;
  gap: 6px;
  font-weight: 600;
  font-size: 13px;
}

.api-error-icon {
  color: var(--error-border);
  font-size: 14px;
}

.api-error-title {
  color: var(--text-primary);
}

.api-error-msg {
  color: var(--text-secondary);
  font-size: 12px;
  margin: 4px 0;
  white-space: pre-wrap;
  word-break: break-word;
  /* Provider errors can be long multi-line dumps (stack / request id / JSON). */
  max-height: 220px;
  overflow: auto;
}

.api-error-meta {
  color: var(--text-secondary);
  font-size: 11px;
  opacity: 0.75;
  margin-bottom: 4px;
}

.api-error-actions {
  display: flex;
  gap: 6px;
}

.api-error-retry {
  background: var(--error-border);
  color: var(--on-error);
  border: none;
  padding: 4px 10px;
  font-size: 12px;
  font-weight: 500;
  border-radius: 3px;
  cursor: pointer;
}

.api-error-retry:hover {
  opacity: 0.85;
}

.message-copy-btn {
  position: absolute;
  top: 2px;
  right: 4px;
  font-size: 11px;
  padding: 2px 8px;
  border: 1px solid var(--border);
  border-radius: 4px;
  background: var(--bg-primary);
  color: var(--text-secondary);
  cursor: pointer;
  z-index: 1;
}
.message-copy-btn:hover {
  background: var(--user-bubble-bg);
  color: var(--user-bubble-text);
  border-color: var(--user-bubble-bg);
}

.message-thinking {
  color: var(--text-secondary);
  font-style: italic;
  font-size: 13px;
}

/* `MarkdownView` has TWO root nodes (body + teleported mermaid viewer), so a
 * class passed from the parent is silently dropped by attribute inheritance —
 * `.message-thinking` never reached the DOM. Style through `.thinking-area`
 * with :deep() instead, which cannot be lost that way. */
.thinking-area :deep(.markdown-body),
.thinking-area :deep(.markdown-body p),
.thinking-area :deep(.markdown-body li),
.thinking-area :deep(.markdown-body blockquote) {
  color: var(--text-secondary);
  font-style: italic;
  font-size: 13px;
  line-height: 1.55;
}
/* Code inside thinking stays upright — italic monospace is unreadable. */
.thinking-area :deep(pre),
.thinking-area :deep(code) {
  font-style: normal;
  font-size: 12px;
}

/* Thinking row: the hover tint, permanently on. No frame — the block should
 * read as a soft background patch, not as a boxed card (the status-coloured
 * tool cards are the only framed things in the message). */
.thinking-area {
  margin: 6px 0 8px;
  padding: 4px 8px;
  border-radius: 4px;
  background: var(--hover-bg);
}
.thinking-preview {
  color: var(--text-secondary);
  font-style: italic;
  font-size: 13px;
  padding: 2px 4px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  cursor: pointer;
  user-select: none;
  border-radius: 3px;
  /* No negative margin: the row now lives inside the framed thinking block,
   * so the hover tint must not bleed past the frame. */
}
.thinking-preview:hover {
  background: var(--hover-bg);
}
/* 折叠态末尾的 hyperlink-style 提示文字：链接色 + 下划线，仅作用于
 * `...(collapsed)` 这一段，整行其他文字保持灰色无下划线不变。
 * 用 var(--link) 而不是硬编码 #93C5FD：后者在亮色白底上只有 2:1 对比度
 * 几乎不可见，跟 var(--link) (4.5:1+) 一致。 */
.thinking-collapsed-suffix {
  color: var(--link);
  text-decoration: underline;
  text-decoration-color: var(--link);
  text-underline-offset: 2px;
}
.thinking-expanded {
  cursor: pointer;
  padding: 2px 4px;
  /* No max-height per user request: full thinking stays fully visible. */
}
/* The block itself is already tinted; hovering the inner row must not double
 * the tint into a darker patch. */
.thinking-expanded:hover,
.thinking-preview:hover {
  background: transparent;
}

.message-content {
  /* no extra styling — MarkdownView handles typography */
}

.message-toolcalls {
  margin-top: 4px;
}

.tool-card {
  background: var(--tool-done-bg);
  border-left: 3px solid var(--tool-done-border);
  padding: 6px 10px;
  margin: 4px 0;
  font-size: 13px;
}

.tool-card.status-running {
  background: var(--tool-running-bg);
  border-left-color: var(--tool-running-border);
  /* 跟 .tool-card.status-error 同模式：把内部块引用的 --tool-result-bg
   * 在 running scope 内重绑为同色系浅黄，否则 .tool-result-block /
   * .tool-result-preview / .arg-value-preview / .arg-value-expanded
   * 仍会拿到全局的绿色 done 调（亮色下中性灰、暗色下 `#274427` 深绿），
   * 跟外层黄背景撞色。 */
  --tool-result-bg: var(--tool-result-bg-running);
}

.tool-card.status-error {
  background: var(--tool-error-bg);
  border-left-color: var(--tool-error-border);
  /* Inner blocks (.tool-result-block / .tool-result-preview /
   * .arg-value-preview / .arg-value-expanded) all reference
   * var(--tool-result-bg), which defaults to the done-state shade (green
   * in dark theme, neutral gray in light). Re-bind it inside the error
   * scope so the inner blocks share the outer card's red palette instead
   * of staying green/gray — visually the card reads as one coherent "failed"
   * unit instead of a red shell with a green interior. */
  --tool-result-bg: var(--tool-result-bg-error);
}

.tool-line1 {
  display: flex;
  align-items: center;
  gap: 6px;
}

.tool-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 14px;
  height: 14px;
  flex-shrink: 0;
}
.tool-icon :deep(svg) {
  display: block;
}

.tool-name {
  font-weight: 600;
}

.tool-call-id {
  color: var(--text-secondary);
  font-family: 'JetBrains Mono', monospace;
  font-size: 11px;
}

.tool-status {
  margin-left: auto;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 16px;
  height: 16px;
  flex: 0 0 auto;
}

.tool-spinner {
  width: 12px;
  height: 12px;
  border-radius: 50%;
  border: 1.6px solid color-mix(in srgb, var(--tool-running-text) 25%, transparent);
  border-top-color: var(--tool-running-text);
  animation: tool-spin 0.7s linear infinite;
}

@keyframes tool-spin {
  to {
    transform: rotate(360deg);
  }
}

.tool-status.status-completed {
  color: var(--text-secondary);
  opacity: 0.55;
}
.tool-status.status-running { color: var(--tool-running-text); }
.tool-status.status-error { color: var(--tool-error-text); }

@media (prefers-reduced-motion: reduce) {
  .tool-spinner {
    animation-duration: 1.8s !important;
    animation-iteration-count: infinite !important;
  }
}

.tool-args {
  margin-top: 2px;
}

.tool-arg-row {
  /* Flex with `min-width: 0` on the value child so a long single-line string
     can shrink and trigger the preview's `text-overflow: ellipsis`. Default
     `min-width: auto` on flex items prevents shrinking → ellipsis never
     fires even though the rule is set. */
  display: flex;
  align-items: baseline;
  margin: 1px 0;
  min-width: 0;
}
.tool-arg-row > .arg-value,
.tool-arg-row > .arg-value-link,
.tool-arg-row > .arg-value-preview,
.tool-arg-row > .arg-value-expanded {
  /* Belt-and-suspenders with the row's flex: any shrinkable child needs
  `min-width: 0` for `overflow: hidden` + `text-overflow: ellipsis` to
  actually clip. */
  min-width: 0;
  flex: 1 1 0;
}

.arg-key {
  color: var(--text-secondary);
  font-size: 12px;
  margin-right: 4px;
}

.arg-value {
  font-family: 'JetBrains Mono', 'Fira Code', monospace;
  font-size: 12px;
  white-space: pre-wrap;
  word-break: break-all;
}

.arg-value-link {
  font-family: 'JetBrains Mono', 'Fira Code', monospace;
  font-size: 12px;
  color: var(--link);
  text-decoration: none;
  cursor: pointer;
}

.arg-value-link:hover {
  text-decoration: underline;
}

/* Multi-line arg value: collapsed preview row + expanded pre. Mirrors the
   tool-result collapse pattern so multi-line args (e.g. grep/cat content)
   don't blow up the card height when there are many of them. */
.arg-value-preview {
  font-family: 'JetBrains Mono', 'Fira Code', monospace;
  font-size: 12px;
  color: var(--text-secondary);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  cursor: pointer;
  user-select: none;
  background: var(--tool-result-bg);
  padding: 2px 6px;
  border-radius: 3px;
  /* inline-block + flex-basis:0 + min-width:0 lets the parent (.tool-arg-row)
  determine the actual width, triggering ellipsis on overflow. The previous
  `display: inline-block; max-width: 100%` set the inside-of-block context
  to the row, but the row itself was `display: block` with auto width → row
  shrunk-to-fit its content → ellipsis never fired. */
  display: inline-block;
  max-width: 100%;
}
.arg-value-preview:hover {
  box-shadow: inset 0 0 0 1px var(--border);
}

.arg-value-expanded {
  font-family: 'JetBrains Mono', 'Fira Code', monospace;
  font-size: 12px;
  color: var(--text-primary);
  white-space: pre-wrap;
  word-break: break-all;
  margin: 2px 0 0;
  padding: 6px 8px;
  background: var(--tool-result-bg);
  border-radius: 4px;
  max-height: 300px;
  overflow-y: auto;
  cursor: pointer;
}

.tool-result-block {
  margin-top: 6px;
  padding: 6px 8px;
  background: var(--tool-result-bg);
  border-radius: 4px;
  max-height: 300px;
  overflow-y: auto;
  cursor: pointer;
}

/* Collapsed result preview: the TAIL of the output, not its head — a long
   output collapsed to a head-preview reads as "stuck on the first line". */
.tool-result-tail {
  color: var(--text-secondary);
  margin-right: 2px;
}

/* Collapsed result preview: single-line ellipsis in the same color block
   as the expanded state so the visual footprint is comparable. */
.tool-result-preview {
  margin-top: 6px;
  padding: 6px 8px;
  background: var(--tool-result-bg);
  border-radius: 4px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  cursor: pointer;
  font-family: 'JetBrains Mono', 'Fira Code', monospace;
  font-size: 12px;
  color: var(--text-secondary);
  user-select: none;
}
.tool-result-preview:hover {
  /* Tint via filter would be cleanest; box-shadow outline is simpler. */
  box-shadow: inset 0 0 0 1px var(--border);
}
.tool-result-toggle {
  display: inline-block;
  margin-right: 6px;
  font-size: 10px;
  color: var(--text-secondary);
}

.message-error {
  clear: both;
  padding: 4px 0;
  display: flex;
  justify-content: flex-start;
}
</style>