/**
 * SSE + bridge control composable.
 *
 * Responsibilities:
 *   - Subscribe to /api/sessions/:id/events (SSE stream)
 *   - Apply MessageDeltaDTO → Vue reactive messages[]
 *   - Send prompt + abort + steer/followUp
 *   - Subscribe to bridge 'session.queue_update' event (steer mode queue)
 *   - Unified context (commands + models + session) via registerContextHandler
 *   - Track error context for inline error item rendering
 *
 * Context model (session-lifecycle-v2):
 *   - contextCache holds the full SessionContextDTO from GET /:id/context
 *   - Components declare which fields they consume via registerContextHandler(key, handler)
 *   - loadContext() fetches and dispatches to all handlers
 *   - This replaces the old per-field cache ref pattern (commandsCache/modelsCache/etc.)
 */

import { ref, computed, onScopeDispose } from 'vue'
import type {
  MessageDTO,
  MessageDeltaDTO,
  RunRetryStartDTO,
} from '@pi-agent-platform/shared-types'
import type { SessionContextDTO, SlashCommandDTO, ModelInfo } from '@pi-agent-platform/api-types'
import { useIdeBridge, onIdeBridgeReady } from './useIdeBridge'
import { createSseTransport, type SseTransport } from './sseTransport'

export interface UseSSEOptions {
  sessionId: string
}

// Re-export shared types so existing component imports keep working
export type SlashCommand = SlashCommandDTO
export type { ModelInfo, SessionContextDTO }

/** Field of SessionContextDTO that a handler wants to subscribe to. */
export type ContextField = keyof SessionContextDTO

type ContextHandler<K extends ContextField> = (
  value: SessionContextDTO[K],
  ctx: SessionContextDTO,
) => void

export interface ErrorContext {
  /** Where the error came from: 'send' | 'sse_connection' | 'sse_event' */
  source: 'send' | 'sse_connection' | 'sse_event'
  /** Optional related user message id (for retry) */
  relatedUserMessageId?: string
  /** Original user message text (for retry) */
  relatedUserMessageText?: string
  message: string
}

/** Live auto-retry progress (pi `auto_retry_start` / `auto_retry_end`).
 *  Non-null only while pi is re-issuing a failed provider call. */
export interface RetryStatus {
  attempt: number
  maxAttempts: number
  delayMs: number
  /** Provider error of the attempt that just failed. */
  errorMessage?: string
}

// ── Module-level singletons (shared across all useSSE() instances) ──
// Required because multiple components (InputBox / SlashCommandMenu / ModelSelector /
// ThinkingSelector) need to subscribe to the same context independently. Each
// useSSE() call returns a thin wrapper around these shared refs.
const contextCache = ref<SessionContextDTO | null>(null)
const contextHandlers = new Map<ContextField, (value: any, ctx: SessionContextDTO) => void>()

function dispatchContext(ctx: SessionContextDTO) {
  for (const [key, handler] of contextHandlers) {
    handler(ctx[key], ctx)
  }
}

/** Page size for `GET /:id/messages` (server clamps to 200). */
const HISTORY_PAGE_SIZE = 50


/** Shape of `GET /api/sessions/:id/messages` (tail window + paging metadata). */
type MessagesPage = {
  messages: MessageDTO[]
  hasMore?: boolean
  nextBefore?: number
}

export function useSSE(options: UseSSEOptions) {
  const bridge = useIdeBridge()
  const connected = ref(false)
  const messages = ref<MessageDTO[]>([])
  const sending = ref(false)
  const error = ref<ErrorContext | null>(null)
  /** Live retry banner state (`auto_retry_*`); null when no retry is in flight. */
  const retryStatus = ref<RetryStatus | null>(null)

  // ── Steer mode (per D8 / C2: only 'steer'; no follow-up) ──
  const steeringQueue = ref<string[]>([])
  const streamingBehavior = ref<'steer'>('steer')

  // ── File attachments for user messages (non-image files) ──
  const fileAttachmentsByMsg = ref<Map<string, Array<{ attId: string; name: string; type: string }>>>(new Map())

  /**
   * Subscribe to a specific context field. The handler is invoked immediately
   * if contextCache already has a value, and on every loadContext() refresh.
   * Returns an unsubscribe function — call it on component unmount.
   */
  function registerContextHandler<K extends ContextField>(
    key: K,
    handler: ContextHandler<K>,
  ): () => void {
    contextHandlers.set(key, handler as (v: any, ctx: SessionContextDTO) => void)
    if (contextCache.value) {
      handler(contextCache.value[key], contextCache.value)
    }
    return () => {
      if (contextHandlers.get(key) === handler) {
        contextHandlers.delete(key)
      }
    }
  }

  function dispatchContext(ctx: SessionContextDTO) {
    for (const [key, handler] of contextHandlers) {
      handler(ctx[key], ctx)
    }
  }

  let eventSource: SseTransport | null = null

  // ── Live delta vs. history-load reconciliation ──
  // 实时流 id (`msg-<instance>-<n>`) 与历史 id (pi entry id) 是两套空间：
  // loadHistory 落地时把实时消息逐条与历史匹配（匹配上→id 别名 + 丢实时副本；
  // 匹配不上→保留）；历史刚加载后的迟到实时帧也走尾部匹配别名，避免同一条
  // 消息两个气泡。别名只在角色一致时生效，避免旧投影器实例的 id 撞车把
  // assistant delta 写进历史 user 消息。
  const liveIdAlias = new Map<string, string>()
  const claimedHistoryIds = new Set<string>()
  let lastHistoryLoadAt = 0
  /** loadHistory 并发保护：旧请求晚到不得覆盖已经应用的新快照。 */
  let historyLoadSeq = 0
  let appliedHistoryLoadSeq = 0
  let liveDeltaSeq = 0
  let unresolvedToolResyncTimer: ReturnType<typeof setTimeout> | null = null

  // toolCallId → 最终结果缓存（防止 message_update / loadHistory 覆盖已到的 result）
  interface ToolResultCacheEntry {
    result?: string
    isError?: boolean
    durationMs?: number
    images?: MessageDTO['images']
  }
  const toolResultCache = new Map<string, ToolResultCacheEntry>()

  function resolveMessageById(messageId: string, role?: MessageDTO['role']): MessageDTO | undefined {
    const direct = messages.value.find((m) => m.id === messageId)
    if (direct && (!role || direct.role === role)) return direct
    const alias = liveIdAlias.get(messageId)
    if (!alias) return undefined
    const aliased = messages.value.find((m) => m.id === alias)
    if (aliased && (!role || aliased.role === role)) return aliased
    return undefined
  }

  function toolCallIdSignature(m: { toolCalls?: Array<{ id: string }> }): string {
    return (m.toolCalls ?? []).map((t) => t.id).sort().join(',')
  }

  /** 实时消息（临时 id）与历史消息（entry id）是否指向同一条消息。 */
  function isSameMessage(a: MessageDTO, b: MessageDTO): boolean {
    if (a.role !== b.role) return false
    if (a.role === 'user') return (a.content ?? '') === (b.content ?? '')
    if (a.role === 'assistant') {
      const aIds = toolCallIdSignature(a)
      const bIds = toolCallIdSignature(b)
      if (aIds || bIds) {
        if (!aIds || !bIds) return false
        if (aIds === bIds) return true
        const aArr = (a.toolCalls ?? []).map((t) => t.id)
        const bArr = (b.toolCalls ?? []).map((t) => t.id)
        const aSet = new Set(aArr)
        const bSet = new Set(bArr)
        return aArr.every((id) => bSet.has(id)) || bArr.every((id) => aSet.has(id))
      }
      const ac = a.content ?? ''
      const bc = b.content ?? ''
      if (ac === bc) return ac.length > 0 || (a.errorMessage ?? '') === (b.errorMessage ?? '')
      if (ac && bc && (ac.startsWith(bc) || bc.startsWith(ac))) return true
      return false
    }
    return false
  }

  /** alias 目标是否确实就是这条 delta 的消息（防旧投影器复用 id 误写别的历史消息）。 */
  function isCompatibleDelta(existing: MessageDTO, delta: MessageDeltaDTO): boolean {
    if (existing.role !== delta.role) return false
    if (delta.role === 'user') {
      return delta.content === undefined || (existing.content ?? '') === delta.content
    }
    if (delta.role === 'assistant') {
      const ec = existing.content ?? ''
      const dc = delta.content ?? ''
      if (ec && dc && !(ec.startsWith(dc) || dc.startsWith(ec))) return false
      const et = existing.thinking ?? ''
      const dt = delta.thinking ?? ''
      if (et && dt && !(et.startsWith(dt) || dt.startsWith(et))) return false
      // toolCalls 是累积快照：并行工具调用流式期间 id 集合会逐步增长，不能要求
      // 严格相等（否则同一条消息被误判撞车、不断造新 id → 工具卡重复/永久 loading）。
      // 只要一方是另一方的子集就是同一条消息；完全不相交才是真冲突。
      const eArr = (existing.toolCalls ?? []).map((t) => t.id)
      const dArr = (delta.toolCalls ?? []).map((t) => t.id)
      if (eArr.length > 0 && dArr.length > 0) {
        const eSet = new Set(eArr)
        const dSet = new Set(dArr)
        const eSubD = eArr.every((id) => dSet.has(id))
        const dSubE = dArr.every((id) => eSet.has(id))
        if (!eSubD && !dSubE) return false
      }
      if (eArr.length > 0 && dArr.length === 0 && ((delta.content ?? '') !== '' || (delta.thinking ?? '') !== '')) {
        return false
      }
      return true
    }
    return true
  }

  /** 历史刚加载后的迟到实时帧：匹配历史尾部已有消息则建别名合并。 */
  function tryAliasToRecentHistory(delta: MessageDeltaDTO): MessageDTO | null {
    if (Date.now() - lastHistoryLoadAt > 5000) return null
    if (delta.role === 'user' && !(delta.content ?? '')) return null
    const candidate: MessageDTO = {
      id: delta.messageId,
      role: delta.role,
      content: delta.content ?? '',
      toolCalls: delta.toolCalls,
      errorMessage: delta.errorMessage,
      stopReason: delta.stopReason,
      timestamp: 0,
    }
    const tail = messages.value.slice(-6)
    for (let i = tail.length - 1; i >= 0; i--) {
      const m = tail[i]!
      if (m.role !== delta.role) continue
      if (claimedHistoryIds.has(m.id)) continue
      if (!isSameMessage(m, candidate)) continue
      liveIdAlias.set(delta.messageId, m.id)
      claimedHistoryIds.add(m.id)
      return m
    }
    return null
  }

  // ── Message delta handling ──

  function applyDelta(delta: MessageDeltaDTO) {
    if (delta.role === 'toolResult' && delta.toolCallId) {
      mergeToolResultToAssistant(delta)
      return
    }

    let targetId = delta.messageId
    let existing: MessageDTO | undefined

    // 1) 别名目标必须存在且角色一致；失效的旧别名直接丢弃。
    const alias = liveIdAlias.get(delta.messageId)
    if (alias) {
      const aliased = messages.value.find((m) => m.id === alias)
      if (aliased && isCompatibleDelta(aliased, delta)) {
        targetId = alias
        existing = aliased
      } else {
        liveIdAlias.delete(delta.messageId)
      }
    }

    // 2) 直接按 id 命中：同样校验角色 + content/thinking 前缀 + toolCall id 集合；
    //    不兼容时另造新 id，绝不静默覆盖已有消息。
    let collidedWithDirect = false
    if (!existing) {
      const direct = messages.value.find((m) => m.id === delta.messageId)
      if (direct) {
        if (isCompatibleDelta(direct, delta)) {
          targetId = delta.messageId
          existing = direct
        } else {
          targetId = `${delta.messageId}~${++liveDeltaSeq}`
          collidedWithDirect = true
        }
      }
    }

    // 3) 历史刚加载后的迟到帧：按内容/工具调用匹配历史尾部。
    if (!existing) {
      const aliasTarget = tryAliasToRecentHistory(delta)
      if (aliasTarget) {
        targetId = aliasTarget.id
        existing = aliasTarget
      }
    }

    if (existing) {
      if ((existing as any).__streamEnded) return
      if (delta.content !== undefined) existing.content = delta.content
      if (delta.thinking !== undefined) existing.thinking = delta.thinking
      if (delta.toolCalls !== undefined) {
        existing.toolCalls = delta.toolCalls
        hydrateToolCallsFromCache(existing)
      }
      if (delta.model) existing.model = delta.model
      if (delta.provider) existing.provider = delta.provider
      if (delta.stopReason) existing.stopReason = delta.stopReason
      if (delta.errorMessage) existing.errorMessage = delta.errorMessage
      if (delta.toolCallId) existing.toolCallId = delta.toolCallId
      if (delta.toolName) existing.toolName = delta.toolName
      ;(existing as any).__liveTouched = ++liveDeltaSeq
    } else {
      // 进入下一条 assistant 消息时仍有上一步未回填结果的 toolCall，延迟从历史补齐
      const shouldHealUnresolvedToolCalls = delta.role === 'assistant' && hasUnresolvedToolCalls()
      const msg: MessageDTO = {
        id: targetId,
        parentId: delta.parentId,
        role: delta.role,
        content: delta.content ?? '',
        thinking: delta.thinking,
        toolCalls: delta.toolCalls,
        toolCallId: delta.toolCallId,
        toolName: delta.toolName,
        model: delta.model,
        provider: delta.provider,
        stopReason: delta.stopReason,
        errorMessage: delta.errorMessage,
        timestamp: Date.now(),
      }
      hydrateToolCallsFromCache(msg)
      ;(msg as any).__liveTouched = ++liveDeltaSeq
      if (collidedWithDirect) liveIdAlias.set(delta.messageId, msg.id)
      messages.value.push(msg)
      if (shouldHealUnresolvedToolCalls) scheduleUnresolvedToolResync()
    }
  }

  function hydrateToolCallsFromCache(msg: Pick<MessageDTO, 'toolCalls'>) {
    if (!msg.toolCalls) return
    for (const tc of msg.toolCalls) {
      const cached = toolResultCache.get(tc.id)
      if (!cached) continue
      if (typeof cached.result === 'string' && tc.result === undefined) tc.result = cached.result
      if (typeof cached.isError === 'boolean') tc.isError = cached.isError
      if (typeof cached.durationMs === 'number' && tc.durationMs === undefined) tc.durationMs = cached.durationMs
      if (cached.images && !tc.images) tc.images = cached.images
    }
  }

  function cacheHistoryToolResults(msgs: MessageDTO[]) {
    for (const msg of msgs) {
      for (const tc of msg.toolCalls ?? []) {
        if (tc.result === undefined && typeof tc.isError !== 'boolean') continue
        const prev = toolResultCache.get(tc.id)
        if (!prev) {
          toolResultCache.set(tc.id, {
            result: tc.result,
            isError: tc.isError,
            durationMs: tc.durationMs,
            images: tc.images,
          })
        } else {
          if (prev.result === undefined && tc.result !== undefined) prev.result = tc.result
          if (prev.isError === undefined && typeof tc.isError === 'boolean') prev.isError = tc.isError
          if (prev.durationMs === undefined && typeof tc.durationMs === 'number') prev.durationMs = tc.durationMs
          if (!prev.images && tc.images) prev.images = tc.images
        }
      }
    }
  }

  function hasUnresolvedToolCalls(): boolean {
    for (const msg of messages.value) {
      if (msg.role !== 'assistant' || !msg.toolCalls) continue
      for (const tc of msg.toolCalls) {
        if (tc.result === undefined && !tc.isError) return true
      }
    }
    return false
  }

  function scheduleUnresolvedToolResync() {
    if (unresolvedToolResyncTimer) return
    unresolvedToolResyncTimer = setTimeout(() => {
      unresolvedToolResyncTimer = null
      if (hasUnresolvedToolCalls()) void resyncNewest()
    }, 300)
  }

  /** Merge a tool result into its card by toolCallId (immediate `tool_result` event). */
  function applyToolResultToCall(
    toolCallId: string,
    patch: { result?: string; isError?: boolean; durationMs?: number },
  ) {
    if (!toolCallId) return
    const next: ToolResultCacheEntry = { ...(toolResultCache.get(toolCallId) ?? {}) }
    if (typeof patch.result === 'string') next.result = patch.result
    if (typeof patch.isError === 'boolean') next.isError = patch.isError
    if (typeof patch.durationMs === 'number') next.durationMs = patch.durationMs
    toolResultCache.set(toolCallId, next)
    // 更新所有携带该 toolCallId 的消息副本，避免漏掉重复副本后永久 loading。
    for (const msg of messages.value) {
      const tc = msg.toolCalls?.find((t) => t.id === toolCallId)
      if (!tc) continue
      if (typeof next.result === 'string') tc.result = next.result
      if (typeof next.isError === 'boolean') tc.isError = next.isError
      if (typeof next.durationMs === 'number') tc.durationMs = next.durationMs
    }
  }

  function mergeToolResultToAssistant(delta: MessageDeltaDTO) {
    if (!delta.toolCallId) return
    const incoming = delta.toolCalls?.find((t) => t.id === delta.toolCallId)
    const cachedResult = toolResultCache.get(delta.toolCallId)?.result
    const result = delta.content ?? (cachedResult !== undefined ? cachedResult : '')
    const isError =
      typeof delta.isError === 'boolean'
        ? delta.isError
        : typeof delta.toolCalls?.[0]?.isError === 'boolean'
          ? delta.toolCalls[0].isError
          : undefined
    const durationMs = typeof incoming?.durationMs === 'number' ? incoming.durationMs : undefined
    applyToolResultToCall(delta.toolCallId, { result, isError, durationMs })
  }

  // ── Provider-failure / auto-retry bookkeeping ──

  /**
   * Mark the newest un-superseded failed assistant message as "pi is retrying it".
   * A failed attempt stays in the transcript (pi keeps the raw entry), so without
   * this the chat would stack one full error card per attempt; the client renders
   * superseded attempts as a one-line dim note and only the final failure expanded.
   */
  function markLastErrorSuperseded(attempt: number) {
    for (let i = messages.value.length - 1; i >= 0; i--) {
      const m = messages.value[i]
      if (!m) continue
      if (m.role === 'assistant' && m.stopReason === 'error' && !(m as any).__retrySuperseded) {
        ;(m as any).__retrySuperseded = attempt
        return
      }
    }
  }

  function clearRetryStatus() {
    if (retryStatus.value) retryStatus.value = null
  }

  /**
   * History replay equivalent of `markLastErrorSuperseded`.
   *
   * pi keeps every failed attempt in the transcript, so a turn that was retried
   * 3 times leaves 3-4 consecutive error assistant messages. On the live stream
   * we learn which ones were superseded from `auto_retry_start`; in history we
   * infer it: inside one user turn, every error assistant message that has a
   * LATER assistant message after it was retried away, leaving only the last one
   * as the real failure. `__retrySuperseded = 0` means "attempt number unknown".
   */
  function markSupersededErrors(msgs: MessageDTO[]): MessageDTO[] {
    let sawLaterAssistant = false
    for (let i = msgs.length - 1; i >= 0; i--) {
      const m = msgs[i]
      if (!m) continue
      if (m.role === 'user') {
        sawLaterAssistant = false
        continue
      }
      if (m.role !== 'assistant') continue
      if (m.stopReason === 'error' && sawLaterAssistant && (m as any).__retrySuperseded === undefined) {
        ;(m as any).__retrySuperseded = 0
      }
      sawLaterAssistant = true
    }
    return msgs
  }

  // ── Streaming state markers ──
  // Per-message `__isStreaming` flag (NOT in MessageDTO type) drives the
  // "collapsed preview when done, expanded while streaming" behavior in
  // MessageItem for thinking + toolResult. History reload doesn't set this
  // field → defaults to undefined/false → old messages stay collapsed (good).
  function markMessageStreaming(messageId: string, role?: MessageDTO['role']) {
    const m = resolveMessageById(messageId, role)
    if (m && !(m as any).__streamEnded) (m as any).__isStreaming = true
  }
  function markMessageEnded(messageId: string, role?: MessageDTO['role']) {
    const m = resolveMessageById(messageId, role)
    if (!m) return
    ;(m as any).__isStreaming = false
    ;(m as any).__streamEnded = true
  }
  function clearAllStreaming() {
    for (const m of messages.value) {
      if ((m as any).__isStreaming) {
        ;(m as any).__isStreaming = false
        ;(m as any).__streamEnded = true
      }
    }
  }

  // ── Error handling ──

  function insertError(ctx: ErrorContext) {
    const errMsg: MessageDTO = {
      id: `err-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      role: 'error' as any, // MessageRole doesn't include 'error' yet — handled in MessageItem
      content: ctx.message,
      timestamp: Date.now(),
    }
    ;(errMsg as any).__errorContext = ctx
    messages.value.push(errMsg)
    error.value = ctx
  }

  function clearError(messageId: string) {
    messages.value = messages.value.filter((m) => m.id !== messageId)
    error.value = null
  }

  function clearConnectionError() {
    if (error.value?.source === 'sse_connection') {
      clearError(messages.value.find((m) => m.role === ('error' as any))?.id ?? '')
    }
  }

  /** Insert an assistant-style message for slash command output (e.g. /session, /hotkeys). */
  function insertAssistant(content: string) {
    const msg: MessageDTO = {
      id: `cmd-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      role: 'assistant',
      content,
      timestamp: Date.now(),
    }
    messages.value.push(msg)
  }

  function parseFileTag(tag: string): { attId?: string; type?: string; name?: string } {
    const attId = tag.match(/attId="(att_[a-f0-9]{12})"/)?.[1]
    const type = tag.match(/type="([^"]*)"/)?.[1]
    const name = tag.match(/name="([^"]*)"/)?.[1]
    return { attId, type, name }
  }
  const FILE_TAG_RE = /<file\s[^>]*>/g

  async function fetchUserMessageAttachments(msg: MessageDTO) {
    const content = msg.content ?? ''
    const allMatches = Array.from(content.matchAll(FILE_TAG_RE))
    if (allMatches.length === 0) return
    const images: Array<{ mimeType: string; data: string }> = []
    const files: Array<{ attId: string; name: string; type: string }> = []
    for (const m of allMatches) {
      const attrs = parseFileTag(m[0])
      if (!attrs.attId || !attrs.type) continue
      const { attId, type: mimeType, name } = attrs
      if (mimeType.startsWith('image/')) {
        try {
          const res = await fetch(`/api/sessions/${options.sessionId}/attachments/${attId}`)
          if (!res.ok) continue
          const blob = await res.blob()
          const b64 = await new Promise<string>((resolve) => {
            const reader = new FileReader()
            reader.onload = () => {
              const r = reader.result as string
              const comma = r.indexOf(',')
              resolve(comma >= 0 ? r.slice(comma + 1) : r)
            }
            reader.onerror = () => resolve('')
            reader.readAsDataURL(blob)
          })
          if (b64) images.push({ mimeType, data: b64 })
        } catch { /* skip */ }
      } else {
        files.push({ attId, name: name || 'file', type: mimeType })
      }
    }
    if (images.length > 0) {
      msg.images = [...(msg.images ?? []), ...images]
    }
    if (files.length > 0) {
      fileAttachmentsByMsg.value.set(msg.id, files)
      fileAttachmentsByMsg.value = new Map(fileAttachmentsByMsg.value)
    }
  }

  // ── SSE subscription ──

  function subscribe() {
    if (eventSource) return
    wireVisibility()
    eventSource = createSseTransport({ sessionId: options.sessionId })

    eventSource.addEventListener('connected', () => {
      connected.value = true
      clearConnectionError()
    })

    // 共享连接（SharedWorker）下，服务端的 `connected` 只发给「建立流那一刻」的
    // 订阅者；后加入的标签页靠 EventSource 自身的 open 事件得知流是通的。
    eventSource.addEventListener('open', (e) => {
      connected.value = true
      clearConnectionError()
      // 只有**真重连**才补齐（首次连接由 loadHistory 负责）。
      // `attach` = 只是把 port 重新挂回还开着的流（切标签页 / 切 app 回来、
      // 或同会话又开一个页面）：流没断、没漏帧，重放历史只会制造重复节点。
      const attach = (e as MessageEvent & { attach?: boolean })?.attach === true
      if (!attach && streamOpenedBefore) void resyncNewest()
      streamOpenedBefore = true
    })

    eventSource.addEventListener('message_update', (e) => {
      try {
        const delta: MessageDeltaDTO = JSON.parse((e as MessageEvent).data)
        applyDelta(delta)
        markMessageStreaming(delta.messageId, delta.role)
      } catch (err) {
        console.error('[SSE] failed to parse message_update:', err)
      }
    })

    eventSource.addEventListener('message_end', (e) => {
      try {
        const delta: MessageDeltaDTO = JSON.parse((e as MessageEvent).data)
        applyDelta(delta)
        markMessageEnded(delta.messageId, delta.role)
        // Fetch attachments for user messages with <file attId> tags
        if (delta.role === 'user' && delta.content) {
          const msg = resolveMessageById(delta.messageId, 'user')
          if (msg && !msg.images?.length && !fileAttachmentsByMsg.value.has(msg.id)) {
            fetchUserMessageAttachments(msg)
          }
        }
      } catch (err) {
        console.error('[SSE] failed to parse message_end:', err)
      }
    })

    // 工具执行即时事件：卡片完成/失败/耗时立即落地，不等 toolResult 消息
    // （pi 的并行工具批次会把结果消息攒到最慢的那个工具结束才发）。
    eventSource.addEventListener('tool_result', (e) => {
      try {
        const delta = JSON.parse((e as MessageEvent).data) as MessageDeltaDTO
        const incoming = delta.toolCalls?.[0]
        if (!incoming?.id) return
        applyToolResultToCall(incoming.id, {
          result: typeof incoming.result === 'string' ? incoming.result : '',
          isError: typeof incoming.isError === 'boolean' ? incoming.isError : undefined,
          durationMs: typeof incoming.durationMs === 'number' ? incoming.durationMs : undefined,
        })
      } catch (err) {
        console.error('[SSE] failed to parse tool_result:', err)
      }
    })

    eventSource.addEventListener('tool_call', (e) => {
      try {
        const delta = JSON.parse((e as MessageEvent).data) as MessageDeltaDTO
        const incoming = delta.toolCalls?.[0]
        if (!incoming?.id) return
        for (const msg of messages.value) {
          const tc = msg.toolCalls?.find((t) => t.id === incoming.id)
          if (!tc) continue
          if (incoming.name) tc.name = incoming.name
          if (incoming.args && Object.keys(incoming.args).length > 0) tc.args = incoming.args
          return
        }
      } catch (err) {
        console.error('[SSE] failed to parse tool_call:', err)
      }
    })

    eventSource.addEventListener('agent_end', () => {
      sending.value = false
      clearAllStreaming()
      // 有工具卡片缺结果时从历史补一次，避免事件丢失后卡片卡在 running。
      if (hasUnresolvedToolCalls()) void resyncNewest()
      // Refresh context so the InputBox's context-usage ring shows the new
      // window occupancy for this turn. Each turn is a natural refresh
      // boundary — between turns the value is stale but not used for
      // user-visible decisions; after each turn we re-sync from server.
      void loadContext()
    })

    eventSource.addEventListener('queue_update', (e) => {
      try {
        const data = JSON.parse((e as MessageEvent).data) as { steering?: string[]; followUp?: string[] }
        steeringQueue.value = data.steering ?? []
      } catch (err) {
        console.error('[SSE] failed to parse queue_update:', err)
      }
    })

    eventSource.addEventListener('error', (e) => {
      console.error('[SSE] connection error:', e)
      connected.value = false
      insertError({ source: 'sse_connection', message: 'Connection lost, retrying…' })
    })

    // pi auto-retry: the provider call failed and will be re-issued with backoff.
    // The failed attempt already produced an assistant message with stopReason
    // 'error' — mark it superseded so it collapses, and show progress instead of
    // a final error (the run is still alive).
    eventSource.addEventListener('auto_retry_start', (e) => {
      try {
        const data = JSON.parse((e as MessageEvent).data) as RunRetryStartDTO
        retryStatus.value = {
          attempt: data.attempt ?? 0,
          maxAttempts: data.maxAttempts ?? 0,
          delayMs: data.delayMs ?? 0,
          errorMessage: data.errorMessage,
        }
        markLastErrorSuperseded(data.attempt ?? 0)
      } catch (err) {
        console.error('[SSE] failed to parse auto_retry_start:', err)
      }
    })

    // Retry budget finished (either a later attempt succeeded or it was exhausted).
    // No payload needed: on `success: false` the final failed message renders as a
    // full error card, on `success: true` the next attempt already delivered normally.
    eventSource.addEventListener('auto_retry_end', () => {
      clearRetryStatus()
    })
  }

  function unsubscribe() {
    if (eventSource) {
      eventSource.close()
      eventSource = null
      connected.value = false
    }
  }

  // ── 重连后补齐 ────────────────────────────────────────────────────────────
  // 传输层自己会重连（共享 worker 里的 EventSource 会重试），这里只在**重连
  // 成功后**把断流期间错过的消息补回来。
  //
  // 不再有空闲断流：共享连接让一个 origin 只占一条流，6 条连接池上限已不成威胁，
  // 为此维护「挂起 / 唤醒 / 胶囊」那套状态并不划算（还带来各标签页挂起态互不
  // 一致的问题）。真要释放连接，在传输层加一个阈值即可，业务层无需知情。
  let streamOpenedBefore = false
  let activityWired = false
  let disposed = false
  /**
   * Merge the newest history page into what we already show.
   *
   * Existing rows are replaced by the server copy (a tool card that finished
   * while the stream was down stops rendering "[running]"), unseen rows append.
   */
  async function resyncNewest(): Promise<void> {
    // 历史页是「已完成消息」的权威视图，直接整页覆盖（复用 loadHistory）。
    //
    // 以前这里做「按 id 合并 + 追加没见过的」，但两边的 id 是**两套空间**：
    // 实时流用 worker 自增的 `msg-N`，历史用 pi 写 jsonl 时的 entry id（8 位 hex，
    // 在 message_end 才生成）——永远匹配不上，于是整页历史被当成新消息追加到末尾，
    // 表现为「切标签页回来输出错位 + 重复节点」。
    //
    // 覆盖会**丢掉正在流式的那条**（pi 只在 message_end 落盘，历史里没有它），
    // 但它不需要抢救：下一条 delta 带的是累计全文，会把它原样重建出来
    // （session-stream-protocol：content 是累积全文，不是增量）。
    await loadHistory()
  }

  /**
   * 标签页从后台冻结中醒来时，幂等重挂一次共享连接 —— SharedWorker 会把长期
   * 静默的 port 当作已回收而剪掉，重挂能把这条 port 接回去。
   */
  function onVisibilityChange(): void {
    if (disposed || document.visibilityState === 'hidden') return
    eventSource?.resubscribe?.()
  }

  /** Attach the visibility listener once; removed when the component scope dies. */
  function wireVisibility(): void {
    if (activityWired || typeof window === 'undefined') return
    activityWired = true
    document.addEventListener('visibilitychange', onVisibilityChange)
    onScopeDispose(() => {
      disposed = true
      document.removeEventListener('visibilitychange', onVisibilityChange)
    })
  }

  // ---------- history paging (change: session-streaming-runtime, group 10) ----------
  /** Cursor for the next (older) page; `null` when the first page is everything. */
  const historyCursor = ref<number | null>(null)
  const historyHasMore = ref(false)
  const loadingOlder = ref(false)

  async function fetchMessagePage(before?: number): Promise<MessagesPage | null> {
    const qs = new URLSearchParams({ limit: String(HISTORY_PAGE_SIZE) })
    if (before !== undefined) qs.set('before', String(before))
    try {
      const res = await fetch(`/api/sessions/${options.sessionId}/messages?${qs.toString()}`)
      if (!res.ok) return null
      return (await res.json()) as MessagesPage
    } catch (err) {
      console.warn('[SSE] fetchMessagePage failed:', err)
      return null
    }
  }

  /**
   * Prepend one older page (scroll-up paging).
   *
   * Each page is merged on its own before prepending: the server aligns page
   * starts to a user message, so a call/result pair is never split across pages.
   */
  async function loadOlder() {
    if (!historyHasMore.value || loadingOlder.value) return
    const cursor = historyCursor.value
    if (cursor === null) return
    loadingOlder.value = true
    try {
      const data = await fetchMessagePage(cursor)
      if (!data) return
      historyHasMore.value = data.hasMore === true
      historyCursor.value = typeof data.nextBefore === 'number' ? data.nextBefore : null
      messages.value = [...markSupersededErrors(mergeToolResultsIntoCalls(data.messages)), ...messages.value]
    } finally {
      loadingOlder.value = false
    }
  }

  /**
   * Load the newest page (tail window) and remember the cursor for older ones.
   * The server returns `hasMore` + `nextBefore`; the IDE used to ignore both and
   * fetch without `limit`, so a long session silently showed only its last 50
   * messages with no way to reach the rest.
   */
  async function loadHistory() {
    try {
      const startSeq = liveDeltaSeq
      const loadSeq = ++historyLoadSeq
      const res = await fetch(`/api/sessions/${options.sessionId}/messages?limit=${HISTORY_PAGE_SIZE}`)
      if (!res.ok) return
      const data = (await res.json()) as MessagesPage
      // 并发加载时以最后**已应用**的快照为准：旧请求晚到不能覆盖新状态。
      if (loadSeq <= appliedHistoryLoadSeq) return
      appliedHistoryLoadSeq = loadSeq
      historyHasMore.value = data.hasMore === true
      historyCursor.value = typeof data.nextBefore === 'number' ? data.nextBefore : null
      // Merge standalone toolResult messages into their parent assistant's
      // matching toolCall, then drop the toolResult entries. Mirrors
      // mergeToolResultToAssistant used in the streaming path.
      // Why: MessageItem renders call + result as ONE card (collapsed
      // preview when done, click to expand). Without the merge, the
      // toolCall card shows '[running]' (tc.result undefined) and the
      // standalone toolResult message renders as an empty assistant row.
      // Webui displays toolResult as its own card and consumes the raw
      // stream, so server keeps the original entries.
      const history = markSupersededErrors(mergeToolResultsIntoCalls(data.messages))
      // 与在途实时消息对账：能匹配到历史同一条 → 建别名、丢实时副本；
      // 匹配不上（正在流式/尚未落盘）→ 保留在尾部。
      const prior = messages.value
      const used = new Set<number>()
      const merged = [...history]
      for (const lm of prior) {
        let matchIdx = -1
        for (let i = history.length - 1; i >= 0; i--) {
          if (used.has(i)) continue
          if (isSameMessage(history[i]!, lm)) {
            matchIdx = i
            break
          }
        }
        if (matchIdx >= 0) {
          used.add(matchIdx)
          const hm = history[matchIdx]!
          if (lm.id !== hm.id) {
            liveIdAlias.set(lm.id, hm.id)
            claimedHistoryIds.add(hm.id)
          }
          continue
        }
        const touched = (lm as any).__liveTouched as number | undefined
        if (lm.id.startsWith('msg-') && (history.length === 0 || (touched ?? 0) > startSeq)) {
          merged.push(lm)
        }
      }
      cacheHistoryToolResults(merged)
      for (const msg of merged) hydrateToolCallsFromCache(msg)
      messages.value = merged
      const liveIds = new Set(messages.value.map((m) => m.id))
      for (const [from, to] of liveIdAlias) {
        if (!liveIds.has(to)) liveIdAlias.delete(from)
      }
      lastHistoryLoadAt = Date.now()
      for (const msg of messages.value) {
        if (msg.role === 'user' && msg.content?.includes('<file ') && !msg.images?.length && !fileAttachmentsByMsg.value.has(msg.id)) {
          fetchUserMessageAttachments(msg)
        }
      }
    } catch (err) {
      console.warn('[SSE] loadHistory failed:', err)
    }
  }

  /**
   * Attach toolResult content + isError onto the matching toolCall, then
   * remove the toolResult entries.
   *
   * isError source: `m.isError` on the toolResult MessageDTO. This is the
   * server-parsed value of pi SDK's `ToolResultMessage.isError` (top-level
   * field on the message). Earlier this read `m.stopReason === 'error'`,
   * but `stopReason` is an assistant-only field — it was always undefined
   * for toolResult messages, so isError was always false in history view.
   */
  function mergeToolResultsIntoCalls(msgs: MessageDTO[]): MessageDTO[] {
    const toolResults = new Map<string, {
      result: string
      isError: boolean
      images: MessageDTO['images']
    }>()
    for (const m of msgs) {
      if (m.role === 'toolResult' && m.toolCallId) {
        toolResults.set(m.toolCallId, {
          result: m.content ?? '',
          isError: m.isError === true,
          images: m.images,
        })
      }
    }
    const out: MessageDTO[] = []
    for (const m of msgs) {
      if (m.role === 'toolResult') continue
      if (m.role === 'assistant' && m.toolCalls) {
        for (const tc of m.toolCalls) {
          const r = toolResults.get(tc.id)
          if (r) {
            tc.result = r.result
            tc.isError = r.isError
            if (r.images) tc.images = r.images
          }
        }
      }
      out.push(m)
    }
    return out
  }

  /**
   * Fetch unified context (commands + models + session metadata).
   * Writes contextCache and dispatches to all registered handlers.
   * Call this on app mount, and after any mutation that may change context
   * (send / setModel / setThinkingLevel).
   */
  async function loadContext(): Promise<void> {
    try {
      const res = await fetch(`/api/sessions/${options.sessionId}/context`)
      if (!res.ok) throw new Error(`context ${res.status}`)
      const data = (await res.json()) as SessionContextDTO
      contextCache.value = data
      dispatchContext(data)
    } catch (err) {
      console.warn('[SSE] loadContext failed:', err)
      insertError({ source: 'sse_connection', message: `Load context failed: ${err}` })
    }
  }

  /**
   * Placeholder fallback: previously fetched agent defaults to populate
   * currentModel/currentThinkingLevel before the first prompt. In the new
   * context-driven model, `context.session` is null for placeholder sessions
   * and components handle null themselves. Kept for API compatibility but
   * does nothing — the real values come from `loadContext()`.
   */
  async function loadAgentDefaults(_agentId: string) {
    // no-op: context.session is null for placeholder; selectors show fallback text.
  }

  // ── Prompt / abort / steer ──

  /**
   * Send a user message. Optional `attachedImages` is filled from
   * `useAttachments.cache` so the user bubble renders thumbnails in chat area
   * (Option A — cache 直传; see design.md Goals §F3 实现选型).
   * Server's `/prompt` endpoint extracts `[pi-attachment:att_xxx]` markers and
   * looks them up server-side; no need to send the bytes back.
   *
   * Steer mode: allows sending while agent is working (sending=true).
   * The message is queued server-side and delivered after current turn.
   */
  async function send(
    agentId: string,
    message: string,
    attachedImages?: Array<{ mimeType: string; data: string }>,
  ) {
    // Steer mode: allow sending even when agent is working
    // Only block if already sending AND not a new steer message
    // (This enables the "queue while working" behavior)
    // Ensure SSE is connected — EventSource may have been closed after long idle
    if (eventSource && !eventSource.open) {
      eventSource.close()
      eventSource = null
    }
    if (!eventSource) subscribe()

    const isSteerMessage = sending.value
    if (!isSteerMessage) {
      sending.value = true
    }

    // No optimistic append — server pushes the user message back via SSE.

    try {
      const body: Record<string, unknown> = { agentId, message, streamingBehavior: 'steer' }
      const res = await fetch(`/api/sessions/${options.sessionId}/prompt`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      })
      if (!res.ok) {
        // Surface the server's reason (e.g. "Agent workspacePath does not exist",
        // "Session not active") — a bare status code tells the user nothing.
        const detail = await res.text().catch(() => '')
        let reason = detail.trim()
        try {
          const parsed = JSON.parse(detail) as { error?: string; message?: string }
          reason = parsed.error ?? parsed.message ?? reason
        } catch { /* plain text / html body — keep as-is */ }
        const errMsg = reason
          ? `Send failed (${res.status}): ${reason.slice(0, 500)}`
          : `Send failed (${res.status})`
        insertError({
          source: 'send',
          relatedUserMessageText: message,
          message: errMsg,
        })
        // Only reset sending if this wasn't a steer message (agent still working)
        if (!isSteerMessage) {
          sending.value = false
        }
      }
      // No loadContext() — currentModel / currentThinkingLevel / commands are already populated
      // by the placeholder worker at tab-open. hasRow flips from false→true server-side,
      // but the client doesn't consume that field for selector rendering.
    } catch (err) {
      insertError({
        source: 'send',
        relatedUserMessageText: message,
        message: String(err),
      })
      // Only reset sending if this wasn't a steer message (agent still working)
      if (!isSteerMessage) {
        sending.value = false
      }
    }
  }

  async function abort() {
    try {
      await fetch(`/api/sessions/${options.sessionId}/abort`, { method: 'POST' })
      sending.value = false
    } catch (err) {
      console.error('[SSE] abort failed:', err)
    }
  }

  async function retry(userMessageText: string, agentId: string) {
    messages.value = messages.value.filter((m) => m.role !== ('error' as any))
    error.value = null
    await send(agentId, userMessageText)
  }

  // ── Slash commands (per C3) ──

  async function dispatchCommand(name: string, args: string) {
    // Echo the slash command as a user bubble so it shows up in the chat area.
    // Without this, the command's response (when any) appears immediately under
    // the previous agent reply with no visible separator — they look fused.
    // Echo is client-only (never sent to the model), so server history replay
    // won't include it. Acceptable trade-off for now; revisit if reload hygiene
    // becomes a complaint.
    // skill / prompt template 由 worker sendUserMessage → pi 会 emit 真实 user 消息，
    // 本地再 echo 会变成两个用户气泡。
    const cmdSource = contextCache.value?.commands?.find((c) => c.name === name)?.source
    if (cmdSource !== 'skill' && cmdSource !== 'prompt') {
      const echoId = `cmd-echo-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
      messages.value.push({
        id: echoId,
        role: 'user',
        content: args ? `/${name} ${args}` : `/${name}`,
        timestamp: Date.now(),
      })
    }

    try {
      const res = await fetch(`/api/sessions/${options.sessionId}/command`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name, args }),
      })
      const data = (await res.json().catch(() => null)) as { error?: string; result?: { kind: string; content?: string } | null } | null
      if (!res.ok) {
        const msg = data?.error ?? `HTTP ${res.status}`
        insertError({ source: 'sse_event', message: `Command /${name} failed: ${msg}` })
        return
      }
      const result = data?.result
      if (result && result.kind === 'text' && result.content) {
        insertAssistant(result.content)
      }
    } catch (err) {
      insertError({ source: 'sse_event', message: `Command /${name} error: ${err}` })
    }
  }

  // ── Model / Thinking mutation (per C4 / C5) ──
  // After mutation, reload context to update the cached session field —
  // handlers subscribed via registerContextHandler('session', ...) get fresh values.

  async function setModel(provider: string, modelId: string) {
    try {
      const res = await fetch(`/api/sessions/${options.sessionId}/model`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ provider, modelId }),
      })
      if (res.ok) {
        await loadContext()
      } else {
        insertError({ source: 'sse_event', message: `Set model failed: ${res.status}` })
      }
    } catch (err) {
      insertError({ source: 'sse_event', message: `Set model error: ${err}` })
    }
  }

  async function setThinkingLevel(level: 'off' | 'low' | 'medium' | 'high') {
    try {
      const res = await fetch(`/api/sessions/${options.sessionId}/think`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ level }),
      })
      if (res.ok) {
        // Refresh context to pick up the server-authoritative currentThinkingLevel
        // (matches setModel's pattern). thinkingLevel is session-only (NOT persisted
        // to DB per OQ-D2), so we can't derive it from session.thinkingLevel alone.
        await loadContext()
      } else {
        insertError({ source: 'sse_event', message: `Set thinking failed: ${res.status}` })
      }
    } catch (err) {
      insertError({ source: 'sse_event', message: `Set thinking error: ${err}` })
    }
  }

  // ── Subscribe to steer queue events from bridge (Kotlin-side SSE → bridge.on) ──

  function subscribeToSteerQueue() {
    onIdeBridgeReady((b) => {
      b.on('session.queue_update', (data: unknown) => {
        const d = data as { steering?: string[]; followUp?: string[] }
        steeringQueue.value = d.steering ?? []
      })
    })
  }

  const lastMessage = computed(() => messages.value[messages.value.length - 1])

  return {
    // state
    connected,
    sending,
    error,
    messages,
    lastMessage,
    steeringQueue,
    streamingBehavior,
    contextCache,
    fileAttachmentsByMsg,
    historyHasMore,
    loadingOlder,
    /** Live auto-retry banner state (`auto_retry_*`), null when none in flight. */
    retryStatus,
    // methods
    subscribe,
    unsubscribe,
    loadHistory,
    loadOlder,
    loadContext,
    loadAgentDefaults,
    registerContextHandler,
    send,
    abort,
    retry,
    dispatchCommand,
    setModel,
    setThinkingLevel,
    insertError,
    clearError,
    subscribeToSteerQueue,
  }
}