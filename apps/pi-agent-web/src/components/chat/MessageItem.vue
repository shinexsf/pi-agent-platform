<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import type { MessageDTO } from '@pi-agent-platform/shared-types'
import MarkdownView from './MarkdownView.vue'
import ImageGrid from './ImageGrid.vue'
import PluginUserMessageBubble from './PluginUserMessageBubble.vue'
import SystemEventCard from './SystemEventCard.vue'
import CustomMessageCard from './CustomMessageCard.vue'
import CompactionCard from './CompactionCard.vue'
import { parseSystemEvent } from './systemEvent'
import { resolveToolBlock } from './tool-blocks'
import PluginToolCard from './tool-blocks/PluginToolCard.vue'
import { ruleFor } from './tool-blocks/pluginToolCards'
import { rendererFor } from '../../plugins/messageRenderers'
import { requestFilePreview } from '../../plugins/filePreview'

const props = defineProps<{
  message: MessageDTO
  agentId?: string
  fileAttachments?: Array<{ attId: string; name: string; type: string }>
  /** 流式中 / 正在回退时禁用「回到这里」（pi 在跑一轮时拒绝导航）。 */
  rewindDisabled?: boolean
  /** true = 只渲染 assistant 正文（thinking/tool 卡片已由 ProcessGroup 接管）。 */
  contentOnly?: boolean
  /** 当前会话 id（传给 R12 消息渲染器 host.sessionId）。 */
  sessionId?: string
}>()
const emit = defineEmits<{
  retry: [userMessageText: string, agentId: string]
  /** Retry the last user message — emitted by the inline provider-failure card,
   *  which does not know the preceding user text itself (siblings are MessageList's). */
  retryLast: []
  dismissError: [messageId: string]
  /** 回到这条用户消息输入之前的那一刻（pi `/tree` 的 user-message 语义）。 */
  rewind: [entryId: string]
}>()

const isUser = computed(() => props.message.role === 'user')
const isCustom = computed(() => props.message.role === 'custom')
const isCompactionCard = computed(
  () => isCustom.value && (props.message.customType === 'compaction' || props.message.customType === 'compaction_pending'),
)
const isCommandEcho = computed(() => isUser.value && props.message.id.startsWith('cmd-echo-'))
const commandRunning = computed(() => isUser.value && Boolean((props.message as any).__commandRunning))
const commandRunningLabel = computed(() => {
  const text = (props.message.content ?? '').trim().toLowerCase()
  return text.startsWith('/compact') ? '正在压缩上下文…' : '执行中…'
})
const parsedSystemEvent = computed(() => (isUser.value ? parseSystemEvent(props.message.content ?? '') : null))
const isSystemEvent = computed(() => parsedSystemEvent.value !== null)
const systemEventRule = computed(() => (isSystemEvent.value ? rendererFor('system-event') : undefined))
const customRule = computed(() => (isCustom.value ? rendererFor('custom-message', { customType: props.message.customType }) : undefined))
const userBubbleRule = computed(() => (isUser.value && !isSystemEvent.value ? rendererFor('user-bubble') : undefined))
const userImagesRule = computed(() => (isUser.value && !isSystemEvent.value ? rendererFor('user-images') : undefined))
const userFilesRule = computed(() => (isUser.value && !isSystemEvent.value ? rendererFor('user-files') : undefined))
const isError = computed(() => props.message.role === 'error')
const showCopyBtn = ref(false)
/** user 消息的悬停操作（回到这里）显示位。 */
const showUserActions = ref(false)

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
  // Strip all <file> tags from user bubble — images render via ImageGrid,
  // non-image files have no visual representation yet (future: file card).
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

/**
 * Thinking collapse state (change: session-streaming-runtime, 9.3).
 *
 * `thinkingPinned` records a manual toggle: without it the block would re-collapse
 * the moment a run settles, throwing away the text the user just expanded.
 */
const thinkingExpanded = ref(false)
const thinkingPinned = ref(false)

/**
 * Tool calls + their resolved block binding (change: session-streaming-runtime).
 * Resolution happens once per render pass; each entry carries the label the
 * registry derived so the template does not call it repeatedly.
 */
const toolBlocks = computed(() => {
  if (props.contentOnly) return []
  return (props.message.toolCalls ?? []).map((tc) => {
    const rule = ruleFor(tc.name)
    return {
      tc,
      block: resolveToolBlock(tc.name),
      // `replace` 模式整卡交给插件；`regions` 模式由 ToolCard 内部挂载
      replaceRule: rule && rule.mode === 'replace' ? rule : undefined,
    }
  })
})

// 流式时默认展开；手动点过之后以用户选择为准（即使 __isStreaming 短暂/异常残留，
// 点击仍然有效，不会“没反应”）。
const showThinkingExpanded = computed(
  () => thinkingExpanded.value || (isStreaming.value && !thinkingPinned.value),
)

function toggleThinking() {
  thinkingPinned.value = true
  // 以当前实际展示状态取反：流式展开时第一次点击 = 折叠，再点 = 展开。
  thinkingExpanded.value = !showThinkingExpanded.value
}

/**
 * Auto-collapse when the run settles (9.3): streaming forces the block open, and
 * on completion it folds back to the one-line preview unless the user pinned it.
 */
watch(
  () => isStreaming.value,
  (now, before) => {
    if (before && !now && !thinkingPinned.value) thinkingExpanded.value = false
  },
)

/** 默认工具卡的路径点击：交给平台文件预览通道（preview 插件临时预览）。 */
function openFile(path: string) {
  void requestFilePreview({ sessionId: props.sessionId, path })
}

/** Return the first non-empty line of a multi-line string for collapsed preview. */
function firstNonEmptyLine(s: string): string {
  const lines = s.replace(/^\s+|\s+$/g, '').split('\n')
  for (const line of lines) {
    if (line.trim().length > 0) return line
  }
  return ''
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

/** Download a file attachment by attId. */
async function downloadFile(attId: string, fileName: string) {
  // sessionId is the first path segment (URL: /:id or /web/:id)
  const segments = window.location.pathname.split('/').filter(Boolean)
  const sessionId = segments[segments.length - 1] // last segment is always sessionId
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

  <!-- System-event 信封（默认内置卡片；R12 system-event 渲染器可替换） -->
  <div v-if="isSystemEvent" class="message-system-event">
    <PluginUserMessageBubble
      v-if="systemEventRule"
      :rule="systemEventRule"
      :message="message"
      :file-attachments="fileAttachments"
      :session-id="sessionId"
    />
    <SystemEventCard v-else :event="parsedSystemEvent!" />
  </div>

  <!-- pi custom message / custom role（默认内置卡片；R12 custom-message 渲染器可替换） -->
  <div v-else-if="isCustom" class="message-custom">
    <CompactionCard v-if="isCompactionCard" :message="message" />
    <PluginUserMessageBubble
      v-else-if="customRule"
      :rule="customRule"
      :message="message"
      :file-attachments="fileAttachments"
      :session-id="sessionId"
    />
    <CustomMessageCard v-else :message="message" />
  </div>

  <!-- User 消息 -->
  <div v-else-if="isUser" class="message-user" @mouseenter="showUserActions = true" @mouseleave="showUserActions = false">
    <!-- 悬停操作：回到这条消息输入之前那一刻（leaf 回退 + 文本回填输入框） -->
    <button
      v-show="showUserActions && !rewindDisabled"
      class="message-rewind-btn"
      type="button"
      title="回到这里：撤销这之后的内容，把这句话放回输入框"
      @click="emit('rewind', message.id)"
    >
      ↺ 回到这里
    </button>
    <PluginUserMessageBubble
      v-if="userBubbleRule"
      :rule="userBubbleRule"
      :message="message"
      :file-attachments="fileAttachments"
      :session-id="sessionId"
    />
    <div v-else class="message-user-bubble" :class="{ 'is-command': isCommandEcho, 'is-command-running': commandRunning }">
      <span class="message-user-text">{{ userDisplayContent }}</span>
      <span v-if="commandRunning" class="command-running-row">
        <span class="command-spinner" aria-hidden="true" />
        <span>{{ commandRunningLabel }}</span>
      </span>
      <!-- 内置图片渲染（R12 user-images 可替换） -->
      <PluginUserMessageBubble
        v-if="userImagesRule && message.images && message.images.length > 0"
        :rule="userImagesRule"
        :message="message"
        :file-attachments="fileAttachments"
        :session-id="sessionId"
      />
      <ImageGrid
        v-else-if="message.images && message.images.length > 0"
        :images="message.images"
        variant="user"
      />
      <!-- 内置文件卡片渲染（R12 user-files 可替换） -->
      <PluginUserMessageBubble
        v-if="userFilesRule && fileAttachments && fileAttachments.length > 0"
        :rule="userFilesRule"
        :message="message"
        :file-attachments="fileAttachments"
        :session-id="sessionId"
      />
      <div v-else-if="fileAttachments && fileAttachments.length > 0" class="file-attachments">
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

    <!-- Thinking：统一折成一行预览（不按换行符判断，长单行也会被截断成一行）；
          点击展开/收起；流式时默认展开。
          contentOnly 时 thinking 已进 ProcessGroup，这里只渲染正文。 -->
    <div v-if="message.thinking && !contentOnly" class="thinking-area">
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
    </div>

    <!-- 主体内容：始终完整展示 -->
    <MarkdownView :source="message.content || ''" class="message-content" :streaming="isStreaming" />

    <!-- Tool calls：每张卡片由 tool-blocks 注册表解析（未知工具一律回落到默认卡片） -->
    <div v-if="!contentOnly && toolBlocks.length > 0" class="message-toolcalls">
      <template v-for="entry in toolBlocks" :key="entry.tc.id">
        <PluginToolCard
          v-if="entry.replaceRule"
          :rule="entry.replaceRule"
          :call="entry.tc"
          :streaming="isStreaming"
          :session-id="sessionId"
        />
        <component
          :is="entry.block.component"
          v-else
          :call="entry.tc"
          :streaming="isStreaming"
          :label="entry.block.label"
          @open-file="openFile"
        />
      </template>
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

.message-rewind-btn {
  align-self: center;
  margin-right: 8px;
  padding: 3px 8px;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--surface-raised);
  color: var(--text-secondary);
  font-size: 11px;
  line-height: 1.4;
  cursor: pointer;
  white-space: nowrap;
  transition: all 0.15s;
}

.message-rewind-btn:hover {
  border-color: var(--accent);
  color: var(--accent);
}

.message-user-bubble {
  display: flex;
  flex-direction: column;
  align-items: stretch;
  max-width: 80%;
  background: var(--accent);
  color: white;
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
.message-user-bubble.is-command {
  background: var(--surface);
  color: var(--text);
  border: 1px solid var(--accent);
}
.message-user-bubble.is-command-running {
  background: var(--accent-soft);
  border-color: var(--accent);
}
.command-running-row {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  margin-top: 5px;
  font-size: 11.5px;
  color: var(--accent-ink);
}
.command-spinner {
  width: 10px;
  height: 10px;
  border-radius: 50%;
  border: 2px solid color-mix(in srgb, var(--accent) 30%, transparent);
  border-top-color: var(--accent);
  animation: command-spin 0.9s linear infinite;
  flex: 0 0 auto;
}
@keyframes command-spin {
  to { transform: rotate(360deg); }
}

.message-user-toggle {
  background: transparent;
  border: none;
  color: white;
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
  background: var(--surface);
  border-radius: 4px;
  max-width: 80%;
  white-space: pre-wrap;
  word-break: break-word;
}

.retry-note-icon {
  opacity: 0.7;
}

.api-error {
  background: var(--danger-soft);
  border-left: 3px solid var(--danger);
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
  color: var(--danger);
  font-size: 14px;
}

.api-error-title {
  color: var(--text);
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
  background: var(--danger);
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
  background: var(--surface);
  color: var(--text-secondary);
  cursor: pointer;
  z-index: 1;
}
.message-copy-btn:hover {
  background: var(--accent);
  color: white;
  border-color: var(--accent);
}

.message-thinking {
  color: var(--text-tertiary);
  font-size: 12.5px;
}

/* Thinking row: prototype style — faint text hung on a 2px left rule,
   collapsed to one line while running, expandable by click. */
.thinking-area {
  border-left: 2px solid var(--border-strong);
  padding: 2px 0 2px 10px;
  margin: 0 0 10px;
  font-size: 12.5px;
  color: var(--text-tertiary);
}
.thinking-area :deep(.message-thinking) {
  color: var(--text-tertiary);
  font-size: 12.5px;
}
.thinking-area :deep(.message-thinking p) {
  margin: 0 0 6px;
}
.thinking-area :deep(.message-thinking p:last-child) {
  margin-bottom: 0;
}
.thinking-preview {
  color: var(--text-tertiary);
  font-size: 12.5px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  cursor: pointer;
  user-select: none;
}
.thinking-collapsed-suffix {
  color: var(--text-tertiary);
  opacity: 0.7;
}
/* 折叠态末尾的 hyperlink-style 提示文字：链接色 + 下划线，仅作用于
 * `...(collapsed)` 这一段，整行其他文字保持灰色无下划线不变。
 * 用 var(--accent) 而不是硬编码 #93C5FD：后者在亮色白底上只有 2:1 对比度
 * 几乎不可见，跟 var(--accent) (4.5:1+) 一致。 */
.thinking-collapsed-suffix {
  color: var(--accent);
  text-decoration: underline;
  text-decoration-color: var(--accent);
  text-underline-offset: 2px;
}
.thinking-expanded {
  cursor: pointer;
  border-radius: 3px;
  padding: 2px 6px;
  margin: 0 -6px;
  /* No max-height per user request: full thinking stays fully visible. */
}
.thinking-expanded:hover {
  background: var(--surface-hover);
}

.message-content {
  /* no extra styling — MarkdownView handles typography */
}

.message-toolcalls {
  margin-top: 4px;
}

.message-error {
  clear: both;
  padding: 4px 0;
  display: flex;
  justify-content: flex-start;
}

.message-system-event,
.message-custom {
  clear: both;
  padding: 4px 0;
  display: flex;
  justify-content: flex-start;
}
</style>