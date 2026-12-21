<script setup lang="ts">
import { computed, ref, watch, nextTick, onMounted, onBeforeUnmount } from 'vue'
import type { MessageDTO } from '@pi-agent-platform/shared-types'
import MessageItem from './MessageItem.vue'
import ProcessGroup from './ProcessGroup.vue'
import StandaloneToolBlock from './StandaloneToolBlock.vue'
import TypingIndicator from './TypingIndicator.vue'
import { buildDisplayItems } from './processGroup'

const props = defineProps<{
  messages: MessageDTO[]
  sending?: boolean
  agentId?: string
  fileAttachmentsByMsg?: Map<string, Array<{ attId: string; name: string; type: string }>>
  /** Older pages still exist server-side (change: session-streaming-runtime, 10.5). */
  hasMore?: boolean
  loadingOlder?: boolean
  /** Live auto-retry progress (pi `auto_retry_*`); null when no retry in flight. */
  retrying?: { attempt: number; maxAttempts: number; delayMs: number; errorMessage?: string } | null
  /** 流式中 / 正在回退时禁用「回到这里」（pi 在跑一轮时拒绝导航）。 */
  rewindDisabled?: boolean
  /** 当前会话 id（传给 R12 消息渲染器）。 */
  sessionId?: string
}>()

const emit = defineEmits<{
  retry: [userMessageText: string, agentId: string]
  dismissError: [messageId: string]
  loadOlder: []
  /** 回到某条用户消息输入之前那一刻。 */
  rewind: [entryId: string]
}>()

/**
 * Retry from an inline provider-failure card: the card knows no user text (the
 * preceding user message is a sibling), so resolve "the last user message" here.
 */
function retryLast() {
  for (let i = props.messages.length - 1; i >= 0; i--) {
    const m = props.messages[i]
    if (m && m.role === 'user' && (m.content ?? '').trim()) {
      emit('retry', m.content, props.agentId ?? '')
      return
    }
  }
}

const messagesEl = ref<HTMLElement | null>(null)
const autoScroll = ref(true)

/** 消息 → 展示项：过程块（thinking + tool 卡片）按连续段成组折叠，assistant 正文不折。 */
const displayItems = computed(() => buildDisplayItems(props.messages, Boolean(props.sending)))

/**
 * 末尾 typing 指示器只在「还没有流式气泡」时显示。
 *
 * 指示器永远排在消息列表最后，而正在流式的 assistant 气泡排在它上面 —— 一直显示
 * 的话，用户看到的输出永远长在「最后一个节点」（那个动画点）的上方，像是插到了
 * 上一个节点里。当最后一条就是正在流式的 assistant 时，气泡本身已经表达了「正在
 * 输出」，指示器没有信息量，藏掉即可。
 */
const showTyping = computed(() => {
  if (!props.sending) return false
  const last = props.messages[props.messages.length - 1]
  return !(last && last.role === 'assistant' && (last as any).__isStreaming === true)
})

/** 滚轮一格滚多少像素。
 *  Windows 的 Chromium 报 deltaMode=1（按行），一格通常是 3 行；macOS 触控板报
 *  deltaMode=0（按像素）。这里统一换算成像素，让一格在所有平台都约等于 3 行正文
 *  （≈78px）——原来直接乘 5 倍（3×5=15 行 ≈240px）就是「一次跳一大截」的原因。 */
const WHEEL_PX_PER_LINE = 26

/** 距离顶部多少像素以内开始拉上一页。 */
const LOAD_OLDER_THRESHOLD = 120

/** 系统开启「减少动态效果」时不做缓动，直接跟手。 */
const REDUCE_MOTION =
  typeof window !== 'undefined' && !!window.matchMedia?.('(prefers-reduced-motion: reduce)').matches

/**
 * 平滑滚动的目标位置。滚轮每次只改这个目标值，由一条 rAF 循环把 scrollTop
 * 缓动过去 —— 关键在于「累加目标」而不是「每格各起一个动画」：快速连续拨轮
 * 时新事件只是把目标推得更远，循环一直在追，不会出现每格动画互相取消导致的
 * 卡顿/抖动（这也是之前注释里担心的那种「smooth 一拨就卡」）。
 */
let wheelTarget = 0
let wheelRaf = 0

/**
 * Scroll anchor for prepended pages: without it, every older page would shift the
 * content the user is reading down by its own height (jumpy history).
 */
let prependAnchor: { height: number; top: number } | null = null

function onScroll() {
  const el = messagesEl.value
  if (!el) return
  // 没有动画在跑的时候（拖滚动条、键盘 PageUp/PageDown、程序化滚动），
  // 由原生滚动决定当前位置，把目标同步过来，避免下一次滚轮从旧目标跳回。
  if (!wheelRaf) wheelTarget = el.scrollTop
  const distance = el.scrollHeight - el.scrollTop - el.clientHeight
  autoScroll.value = distance < 50
  if (el.scrollTop < LOAD_OLDER_THRESHOLD && props.hasMore && !props.loadingOlder) {
    prependAnchor = { height: el.scrollHeight, top: el.scrollTop }
    emit('loadOlder')
  }
}

/** 把滚轮增量统一换算成像素。 */
function wheelDeltaToPx(e: WheelEvent, el: HTMLElement): number {
  if (e.deltaMode === 1) {
    // 按行：至少算作一整行，避免某些驱动报 0.x 时一格几乎不动
    const lines = Math.sign(e.deltaY) * Math.max(1, Math.abs(e.deltaY))
    return lines * WHEEL_PX_PER_LINE
  }
  if (e.deltaMode === 2) return e.deltaY * el.clientHeight
  return e.deltaY
}

function stopWheelAnimation() {
  if (wheelRaf) {
    cancelAnimationFrame(wheelRaf)
    wheelRaf = 0
  }
  const el = messagesEl.value
  if (el) wheelTarget = el.scrollTop
}

/** 缓动循环：0.28 的系数在 60fps 下约 150ms 收敛 95%，跟手且不生硬。 */
function easeScrollTop() {
  const el = messagesEl.value
  if (!el) {
    wheelRaf = 0
    return
  }
  const max = el.scrollHeight - el.clientHeight
  if (wheelTarget > max) wheelTarget = max
  const remaining = wheelTarget - el.scrollTop
  if (Math.abs(remaining) < 0.5) {
    el.scrollTop = wheelTarget
    wheelRaf = 0
    onScroll()
    return
  }
  el.scrollTop += remaining * 0.28
  onScroll()
  wheelRaf = requestAnimationFrame(easeScrollTop)
}

/** After a prepend, keep the previously visible content at the same offset. */
watch(
  () => props.messages.length,
  () => {
    const el = messagesEl.value
    if (!el || !prependAnchor) return
    const anchor = prependAnchor
    prependAnchor = null
    stopWheelAnimation()
    nextTick(() => {
      el.scrollTop = el.scrollHeight - anchor.height + anchor.top
      wheelTarget = el.scrollTop
    })
  },
)

function onWheel(e: WheelEvent) {
  const el = messagesEl.value
  if (!el) return
  // A child already consumed the wheel (e.g. a mermaid diagram in zoom mode):
  // respect it, otherwise the list scrolls by deltaY * SCROLL_LINES_PER_TICK and
  // fights the child for the same gesture.
  if (e.defaultPrevented) return
  // If the wheel target is inside a scrollable child (e.g. .tool-result-block,
  // .arg-value-expanded, <pre>), let the browser handle it natively so the
  // inner scrollable gets the wheel event. Only intercept when the outer
  // message-list itself should scroll.
  const target = e.target as HTMLElement | null
  if (target) {
    let ancestor: HTMLElement | null = target
    while (ancestor && ancestor !== el) {
      const style = getComputedStyle(ancestor)
      if (
        (style.overflowY === 'auto' || style.overflowY === 'scroll') &&
        ancestor.scrollHeight > ancestor.clientHeight
      ) {
        // Inner element is scrollable and has overflow — let it scroll
        return
      }
      ancestor = ancestor.parentElement
    }
  }
  // 增量归一化成像素后累加到目标位置，交给 rAF 缓动；不再直接 scrollTop +=。
  e.preventDefault()
  const delta = wheelDeltaToPx(e, el)
  const max = el.scrollHeight - el.clientHeight
  if (!wheelRaf) wheelTarget = el.scrollTop
  wheelTarget = Math.max(0, Math.min(max, wheelTarget + delta))
  if (REDUCE_MOTION) {
    el.scrollTop = wheelTarget
    onScroll()
    return
  }
  if (!wheelRaf) wheelRaf = requestAnimationFrame(easeScrollTop)
}

onMounted(() => {
  messagesEl.value?.addEventListener('wheel', onWheel, { passive: false })
})

onBeforeUnmount(() => {
  messagesEl.value?.removeEventListener('wheel', onWheel)
  if (wheelRaf) cancelAnimationFrame(wheelRaf)
})

function scrollToBottom(smooth = true) {
  const el = messagesEl.value
  if (!el) return
  // 程序化滚动接管：先掐掉滚轮缓动，避免两个动画抢 scrollTop
  stopWheelAnimation()
  el.scrollTo({ top: el.scrollHeight, behavior: smooth ? 'smooth' : 'auto' })
  autoScroll.value = true
}

watch(
  () => {
    const last = props.messages[props.messages.length - 1]
    return {
      length: props.messages.length,
      content: last?.content ?? '',
      thinking: last?.thinking ?? '',
      // toolCalls 整体替换 + 内部 result streaming 都会变 — 没有这个字段的
      // 追踪，watch 在连续 toolcall 阶段根本不会触发，页面就停留在第一条
      // toolcall 出现之前的位置（典型症状：toolcall 跑完了页面才"突然"滚
      // 到 content 出来的那一行）。深 watch 确保 tc.result 增量更新也被捕到。
      toolCalls: last?.toolCalls ?? null,
    }
  },
  () => {
    if (!autoScroll.value) return
    // 'auto' 而不是 'smooth'：streaming 期间 scrollHeight 持续增长，smooth
    // 动画会被下一次 watch 触发的新 scrollTo 取消，从当前 scrollTop 重新
    // 启动 — 多次取消叠加后用户看到的就是"卡到一半"。即时跳则每次直接
    // 对齐当前 scrollHeight，体验是消息持续贴着底部走。
    nextTick(() => scrollToBottom(false))
  },
  { flush: 'post', deep: true },
)
</script>

<template>
  <div class="message-list-wrapper">
    <div
      ref="messagesEl"
      class="message-list"
      @scroll="onScroll"
    >
      <!-- 内容列：768 居中限宽（可读宽度不变）；滚动容器本身全宽，
           所以滚动条紧贴窗口右缘而不是长在内容列边上。 -->
      <div class="messages-column">
        <div v-if="loadingOlder" class="loading-older">Loading earlier messages…</div>
        <div v-else-if="hasMore" class="load-older-hint">Scroll up to load earlier messages</div>
        <div v-if="messages.length === 0" class="empty-state">
          Send a message to start the conversation.
        </div>
        <template v-for="item in displayItems" :key="item.key">
          <ProcessGroup
            v-if="item.kind === 'process'"
            :blocks="item.blocks"
            :live="item.live"
            :session-id="sessionId"
          />
          <StandaloneToolBlock
            v-else-if="item.kind === 'tool'"
            :block="item"
            :session-id="sessionId"
          />
          <MessageItem
            v-else
            :message="item.message"
            :content-only="item.contentOnly"
            :agent-id="agentId"
            :session-id="sessionId"
            :file-attachments="fileAttachmentsByMsg?.get(item.message.id)"
            @retry="(text: string, agentId: string) => emit('retry', text, agentId)"
            @retry-last="retryLast"
            @dismiss-error="(id: string) => emit('dismissError', id)"
            :rewind-disabled="rewindDisabled"
            @rewind="(entryId: string) => emit('rewind', entryId)"
          />
        </template>
        <!-- Auto-retry banner: the run is still alive, so this is progress, not an error. -->
        <div v-if="retrying" class="retry-banner">
          <span class="retry-spinner" />
          <span>
            {{ retrying.errorMessage ? `${retrying.errorMessage} — ` : '' }}retrying
            {{ retrying.attempt }}/{{ retrying.maxAttempts }}
            <span v-if="retrying.delayMs">(next attempt in {{ Math.round(retrying.delayMs / 1000) }}s)</span>
          </span>
        </div>
        <!-- Typing indicator (per E2) -->
        <TypingIndicator v-if="showTyping" class="typing-indicator" />
      </div>
    </div>
    <button
      v-if="!autoScroll"
      class="jump-to-latest"
      @click="scrollToBottom(true)"
    >
      ⬇ Jump to latest
    </button>
  </div>
</template>

<style scoped>
.loading-older,
.load-older-hint {
  text-align: center;
  font-size: 12px;
  color: var(--text-secondary, #6b7280);
  padding: 8px 0 10px;
}

.message-list-wrapper {
  position: relative;
  flex: 1;
  display: flex;
  flex-direction: column;
  min-height: 0;
}

/* 滚动容器 —— 全宽（滚动条贴窗口右缘）；padding 下沉到 .messages-column */
.message-list {
  flex: 1;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
}

/* 消息内容列 —— 768 居中，行宽与输入框一致；原 .message-list 的 padding 移到这里 */
.messages-column {
  width: 100%;
  max-width: 860px;
  margin: 0 auto;
  padding: 12px 16px;
  display: flex;
  flex-direction: column;
}

.empty-state {
  color: var(--text-secondary);
  text-align: center;
  padding: 40px 20px;
  font-size: 13px;
}

.typing-indicator {
  margin-top: 8px;
}

/* Auto-retry progress: dim one-liner beside the typing indicator. */
.retry-banner {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-top: 8px;
  padding: 6px 10px;
  font-size: 12px;
  color: var(--text-secondary);
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: 6px;
  align-self: flex-start;
  max-width: 80%;
}

.retry-spinner {
  width: 10px;
  height: 10px;
  flex: none;
  border-radius: 50%;
  border: 2px solid var(--border);
  border-top-color: var(--accent);
  animation: retry-spin 0.8s linear infinite;
}

@keyframes retry-spin {
  to { transform: rotate(360deg); }
}

/* 对齐到内容列右缘（wrapper 现在是全宽，直接 right:12px 会飞到窗口边上） */
.jump-to-latest {
  position: absolute;
  bottom: 12px;
  right: max(12px, calc((100% - 768px) / 2 + 12px));
  padding: 6px 12px;
  border-radius: 16px;
  background: var(--surface);
  border: 1px solid var(--border);
  color: var(--text);
  cursor: pointer;
  font-size: 12px;
  box-shadow: var(--shadow-raised);
}

.jump-to-latest:hover {
  background: var(--accent);
  color: white;
  border-color: var(--accent);
}
</style>