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
import { useSessionRun, type SessionSnapshotFrame } from './useSessionRun'
import { createSseTransport, type SseTransport } from './sseTransport'
import { forwardPluginFrame } from '../plugins/host'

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

/** Projected `compaction_end` SSE payload (only fields pi actually reported). */
export interface CompactionEndPayload {
  reason?: string
  aborted?: boolean
  errorMessage?: string
  tokensBefore?: number
  tokensAfter?: number
  summary?: string
  usage?: unknown
  details?: unknown
}

// ── Module-level singletons (shared across all useSSE() instances) ──
// Required because multiple components (InputBox / SlashCommandMenu / ModelSelector /
// ThinkingSelector) need to subscribe to the same context independently. Each
// useSSE() call returns a thin wrapper around these shared refs.
const contextCache = ref<SessionContextDTO | null>(null)

/** Page size for `GET /:id/messages` (server clamps to 200). */
const HISTORY_PAGE_SIZE = 50

// ── Cross-component / cross-tab session title updates ─────────────────────
// ChatView receives `session_info_changed` over SSE; SessionsListView (which
// has no per-session SSE stream) listens to this channel + window event.
const TITLE_CHANNEL_NAME = 'pi-session-title'
let titleBroadcastChannel: BroadcastChannel | null = null

export interface SessionTitleUpdate {
  sessionId: string
  title: string | null
}

/** Broadcast a session title change to other tabs / the sessions list view. */
export function publishSessionTitle(sessionId: string, title: string | null): void {
  const detail: SessionTitleUpdate = { sessionId, title }
  try {
    if (typeof BroadcastChannel !== 'undefined') {
      if (!titleBroadcastChannel) titleBroadcastChannel = new BroadcastChannel(TITLE_CHANNEL_NAME)
      titleBroadcastChannel.postMessage(detail)
    }
  } catch { /* BroadcastChannel may be unavailable (JCEF/older embedders) */ }
  try {
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent<SessionTitleUpdate>('pi:session-title-changed', { detail }))
    }
  } catch { /* ignore */ }
}

const CONTEXT_USAGE_REFRESH_MIN_INTERVAL_MS = 2000

const contextHandlers = new Map<ContextField, (value: any, ctx: SessionContextDTO) => void>()

function dispatchContext(ctx: SessionContextDTO) {
  for (const [key, handler] of contextHandlers) {
    handler(ctx[key], ctx)
  }
}

export function useSSE(options: UseSSEOptions) {
  const connected = ref(false)
  const messages = ref<MessageDTO[]>([])
  const sending = ref(false)
  const error = ref<ErrorContext | null>(null)
  /** Live retry banner state (`auto_retry_*`); null when no retry is in flight. */
  const retryStatus = ref<RetryStatus | null>(null)

  // ── Steer mode (per D8 / C2: only 'steer'; no follow-up) ──
  const steeringQueue = ref<string[]>([])
  const streamingBehavior = ref<'steer'>('steer')

  // ── Session title (live, from `session_info_changed`) ──
  // null = no live frame seen yet (ChatView falls back to its initial GET).
  const sessionTitle = ref<string | null>(null)

  // ── Slash command execution state (`/compact` spinner / input busy) ──
  const runningCommand = ref<{ id: string | null; name: string; args: string; startedAt: number } | null>(null)

  /**
   * Authoritative run state (change: session-streaming-runtime). Fed by
   * `session_snapshot` / `agent_start` / `agent_settled` / `session_disposed`.
   * `sending` below stays as optimistic UI; when both are known this wins.
   */
  const run = useSessionRun()

  // ── Pending user message dedup (multi-device support) ──
  // When user sends from this client, we optimistically append a user bubble
  // with a temp ID. When the server echoes the same user message back via SSE,


  // ── File attachments for user messages (non-image files) ──
  // Keyed by messageId. Populated at message_end for user messages with <file attId> tags.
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

  /**
   * 传输层：优先走 SharedWorker（整个 origin 共用一条 SSE），不可用时回退到
   * 直连 EventSource。对外契约与 EventSource 一致（open / addEventListener /
   * close），下面的业务逻辑无需感知差异。
   */
  let eventSource: SseTransport | null = null

  // ── Live delta vs. history-load reconciliation ──
  //
  // 实时流消息 id 是投影器分配的 `msg-<instance>-<n>`（带 per-instance nonce），
  // 历史消息 id 是 pi 落盘的 entry id —— 两套 id 空间永远对不上。在拉历史/重连
  // 与发送重叠时，同一条消息可能在历史快照和实时流里各出现一次（两个气泡）。
  // 对账规则：
  //   - loadHistory 落地时把当前实时消息逐条与历史匹配：匹配上的建立 id 别名
  //     并丢弃实时副本；匹配不上的（正在流式/尚未落盘）保留在尾部。
  //   - 历史刚加载完后若有迟到的实时帧匹配历史尾部，同样走别名合并。
  //   - 别名只在角色一致时生效：投影器实例重建后即使再有 id 复用（旧服务端），
  //     也绝不把 assistant delta 写进历史里的 user 消息（反之亦然）。
  const liveIdAlias = new Map<string, string>()
  const claimedHistoryIds = new Set<string>()
  let lastHistoryLoadAt = 0
  /** loadHistory 并发保护：旧请求晚到不得覆盖已经应用的新快照。 */
  let historyLoadSeq = 0
  let appliedHistoryLoadSeq = 0
  /** 实时 delta 递增序号：历史对账时据此判断哪些实时消息在拉取期间有新进展。 */
  let liveDeltaSeq = 0
  /** 新 assistant 消息开始时发现上一步 toolCall 仍未完成时的补偿 resync 定时器。 */
  let unresolvedToolResyncTimer: ReturnType<typeof setTimeout> | null = null

  // ── Throttled context-usage refresh ──
  // Long runs used to update context usage only on `agent_end`; refresh on
  // message/tool/compaction/command boundaries but cap the request rate.
  let contextUsageRefreshTimer: ReturnType<typeof setTimeout> | null = null
  let contextUsageRefreshLastAt = 0
  let contextUsageRefreshInFlight = false
  let contextUsageRefreshPending = false
  onScopeDispose(() => {
    if (contextUsageRefreshTimer !== null) {
      clearTimeout(contextUsageRefreshTimer)
      contextUsageRefreshTimer = null
    }
  })

  // ── Tool result 缓存（toolCallId → 最终结果） ──
  // tool_result / toolResult message_end 到达时先写这里，再回填到消息的 toolCall。
  // 作用：assistant 的 message_update 会用最新快照整组替换 toolCalls（快照里没有
  // result/duration），历史重载也会用服务端副本替换消息——没有缓存的话，已经到达
  // 的结果会被抹掉，卡片就永远停在执行中。
  interface ToolResultCacheEntry {
    result?: string
    isError?: boolean
    durationMs?: number
    startedAt?: number
    endedAt?: number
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
    if (a.role === 'custom') return a.customType === b.customType && (a.content ?? '') === (b.content ?? '')
    if (a.role === 'assistant') {
      const aIds = toolCallIdSignature(a)
      const bIds = toolCallIdSignature(b)
      if (aIds || bIds) {
        if (!aIds || !bIds) return false
        if (aIds === bIds) return true
        // 流式快照的 toolCalls 会逐步增长：历史完整版 vs 实时半成品允许子集关系。
        const aArr = (a.toolCalls ?? []).map((t) => t.id)
        const bArr = (b.toolCalls ?? []).map((t) => t.id)
        const aSet = new Set(aArr)
        const bSet = new Set(bArr)
        return aArr.every((id) => bSet.has(id)) || bArr.every((id) => aSet.has(id))
      }
      const ac = a.content ?? ''
      const bc = b.content ?? ''
      if (ac === bc) return ac.length > 0 || (a.errorMessage ?? '') === (b.errorMessage ?? '')
      // 流式半成品（前缀）与完整历史消息视为同一条。
      if (ac && bc && (ac.startsWith(bc) || bc.startsWith(ac))) return true
      return false
    }
    return false
  }

  /**
   * alias 指向的历史消息是否真的就是这条 delta 的那条消息（防止上一代投影器
   * 复用 `msg-N` 时，把新消息的 delta 写进另一个角色的历史消息）。
   * content/thinking 都是累积快照，允许前缀关系；toolCalls 比 id 集合的兼容性
   * （允许子集/超集，因为并行工具调用流式期间集合会逐步增长）。
   */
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
      // toolCalls 是累积快照：并行工具调用流式期间 id 集合会**逐步增长**
      // （[id1] → [id1,id2] → …），绝不能要求严格相等，否则后续 update 会被误判
      // 为撞车、给同一条消息不断造新 id（表现为工具卡重复且部分永久 loading）。
      // 只要两个集合有一方是另一方的子集，就认为仍是同一条消息；完全不相交
      // （例如 [id1] vs [id2]）才是真的 id 冲突。
      const eArr = (existing.toolCalls ?? []).map((t) => t.id)
      const dArr = (delta.toolCalls ?? []).map((t) => t.id)
      if (eArr.length > 0 && dArr.length > 0) {
        const eSet = new Set(eArr)
        const dSet = new Set(dArr)
        const eSubD = eArr.every((id) => dSet.has(id))
        const dSubE = dArr.every((id) => eSet.has(id))
        if (!eSubD && !dSubE) return false
      }
      // 已有 toolCalls 的消息，后续快照不应丢掉 toolCalls 却带着正文/思考
      // （那说明是另一条 assistant 消息恰好撞到了这个 id）。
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

    // 1) 先看已有别名。目标必须存在且角色一致，否则视为上一代投影器遗留的
    //    失效别名直接丢弃（不能让它改写别的消息）。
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

    // 2) 直接按 id 命中：也必须通过兼容性校验（角色 + content/thinking 前缀 +
    //    toolCall id 集合）。极端情况下 orphan id 被复用或投影器状态异常时，
    //    同角色但内容不兼容的 delta 不能静默覆盖已有消息，而是另造新 id 建消息。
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
      // 已经 message_end 的消息不再接受迟到快照（否则会用旧的半成品覆盖完整内容，
      // 且可能把 __isStreaming 又顶回 true）。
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
      if (delta.customType) existing.customType = delta.customType
      if (delta.display !== undefined) existing.display = delta.display
      if (delta.details !== undefined) existing.details = delta.details
      if (delta.errorMessage) existing.errorMessage = delta.errorMessage
      if (delta.toolCallId) existing.toolCallId = delta.toolCallId
      if (delta.toolName) existing.toolName = delta.toolName
      // Usage / wall time arrive only on the live stream (pi's JSONL does not
      // persist them), so they are copied onto the message here rather than in
      // the history path (9.1 / 9.4 render only when present).
      if (delta.usage) existing.usage = delta.usage
      if (typeof delta.durationMs === 'number') existing.durationMs = delta.durationMs
      ;(existing as any).__liveTouched = ++liveDeltaSeq
    } else {
      // 进入下一条 assistant 消息时，上一步的 toolCall 本应已经完成。如果此时仍有
      // 未回填结果的 toolCall（例如 SSE 断开/重连窗口内丢了 tool_result 事件），
      // 稍后从历史补一次，避免长任务中卡片一直停在 loading 直到整轮结束才自愈。
      const shouldHealUnresolvedToolCalls = delta.role === 'assistant' && hasUnresolvedToolCalls()
      const now = Date.now()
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
        customType: delta.customType,
        display: delta.display,
        details: delta.details,
        errorMessage: delta.errorMessage,
        usage: delta.usage,
        durationMs: delta.durationMs,
        timestamp: now,
        startedAt: now,
      }
      hydrateToolCallsFromCache(msg)
      ;(msg as any).__liveTouched = ++liveDeltaSeq
      // 真冲突（角色不同/工具集合不相交）时记住 origin id → 新 id 的映射，
      // 否则后续同一 delta.messageId 的快照会继续判定撞车、无限造新消息。
      if (collidedWithDirect) liveIdAlias.set(delta.messageId, msg.id)
      messages.value.push(msg)
      if (shouldHealUnresolvedToolCalls) scheduleUnresolvedToolResync()
    }
  }

  /** 把缓存里的工具结果回填到消息的 toolCalls（只补缺，不盖已有值）。 */
  function hydrateToolCallsFromCache(msg: Pick<MessageDTO, 'toolCalls'>) {
    if (!msg.toolCalls) return
    for (const tc of msg.toolCalls) {
      const cached = toolResultCache.get(tc.id)
      if (!cached) continue
      if (typeof cached.result === 'string' && tc.result === undefined) tc.result = cached.result
      if (typeof cached.isError === 'boolean') tc.isError = cached.isError
      if (typeof cached.durationMs === 'number' && tc.durationMs === undefined) tc.durationMs = cached.durationMs
      if (typeof cached.startedAt === 'number' && tc.startedAt === undefined) tc.startedAt = cached.startedAt
      if (typeof cached.endedAt === 'number' && tc.endedAt === undefined) tc.endedAt = cached.endedAt
      if (cached.images && !tc.images) tc.images = cached.images
    }
  }

  /** 把历史里已经合并好的 tool result 写进缓存，供后续覆盖/重载保留。 */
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
            startedAt: tc.startedAt,
            endedAt: tc.endedAt,
            images: tc.images,
          })
        } else {
          if (prev.result === undefined && tc.result !== undefined) prev.result = tc.result
          if (prev.isError === undefined && typeof tc.isError === 'boolean') prev.isError = tc.isError
          if (prev.durationMs === undefined && typeof tc.durationMs === 'number') prev.durationMs = tc.durationMs
          if (prev.startedAt === undefined && typeof tc.startedAt === 'number') prev.startedAt = tc.startedAt
          if (prev.endedAt === undefined && typeof tc.endedAt === 'number') prev.endedAt = tc.endedAt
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

  /** 延迟一小段时间再检查：给并行的 toolResult 消息帧一个先到的机会，避免多余拉历史。 */
  function scheduleUnresolvedToolResync() {
    if (unresolvedToolResyncTimer) return
    unresolvedToolResyncTimer = setTimeout(() => {
      unresolvedToolResyncTimer = null
      if (hasUnresolvedToolCalls()) void resyncNewest()
    }, 300)
  }

  /**
   * Merge a tool result into its card by toolCallId.
   *
   * Called by the immediate `tool_result` SSE event (projected from pi's
   * `tool_execution_end`) — without it a card only leaves `[running]` when pi
   * emits the toolResult *message*, and for a parallel tool batch pi emits all
   * of those only after the slowest tool in the batch finishes.
   */
  function applyToolResultToCall(
    toolCallId: string,
    patch: { result?: string; isError?: boolean; durationMs?: number; startedAt?: number; endedAt?: number },
  ) {
    if (!toolCallId) return
    const next: ToolResultCacheEntry = { ...(toolResultCache.get(toolCallId) ?? {}) }
    if (typeof patch.result === 'string') next.result = patch.result
    if (typeof patch.isError === 'boolean') next.isError = patch.isError
    if (typeof patch.durationMs === 'number') next.durationMs = patch.durationMs
    if (typeof patch.startedAt === 'number') next.startedAt = patch.startedAt
    if (typeof patch.endedAt === 'number' && next.endedAt === undefined) next.endedAt = patch.endedAt
    if (next.startedAt === undefined && typeof next.endedAt === 'number' && typeof next.durationMs === 'number') {
      next.startedAt = Math.max(0, next.endedAt - next.durationMs)
    }
    toolResultCache.set(toolCallId, next)
    // 更新所有携带该 toolCallId 的消息副本（不要命中第一条就 return：
    // 历史/实时对账极端情况下可能有重复副本，漏掉任何一条都会永久 loading）。
    for (const msg of messages.value) {
      const tc = msg.toolCalls?.find((t) => t.id === toolCallId)
      if (!tc) continue
      if (typeof next.result === 'string') tc.result = next.result
      if (typeof next.isError === 'boolean') tc.isError = next.isError
      if (typeof next.durationMs === 'number') tc.durationMs = next.durationMs
      if (typeof next.startedAt === 'number') tc.startedAt = next.startedAt
      if (typeof next.endedAt === 'number') tc.endedAt = next.endedAt
    }
  }

  function mergeToolResultToAssistant(delta: MessageDeltaDTO) {
    if (!delta.toolCallId) return
    const incoming = delta.toolCalls?.find((t) => t.id === delta.toolCallId)
    // Tool results with no text content (image-only / empty result) still mean
    // "finished" — use '' so toolStatus stops rendering running.
    const cachedResult = toolResultCache.get(delta.toolCallId)?.result
    const result = delta.content ?? (cachedResult !== undefined ? cachedResult : '')
    const isError =
      typeof delta.isError === 'boolean'
        ? delta.isError
        : typeof delta.toolCalls?.[0]?.isError === 'boolean'
          ? delta.toolCalls[0].isError
          : undefined
    // 注意：不要拿 delta.durationMs 盖 tc.durationMs —— 那是 toolResult 消息
    // 自身的墙钟，不是工具执行耗时；工具耗时只认 toolCalls[].durationMs。
    const durationMs = typeof incoming?.durationMs === 'number' ? incoming.durationMs : undefined
    applyToolResultToCall(delta.toolCallId, { result, isError, durationMs, endedAt: Date.now() })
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
  // `__streamEnded` guards against a late `message_update` arriving after
  // `message_end`: without it the flag flips back to true and the block gets
  // stuck expanded with clicks ignored (toggle was a no-op while streaming).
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
  /** 兜底：一轮结束/worker 消失/重连时，任何残留的 streaming 标记一律落盘。 */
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

  /** Parse <file> tag attributes from a tag string. */
  function parseFileTag(tag: string): { attId?: string; type?: string; name?: string } {
    const attId = tag.match(/attId="(att_[a-f0-9]{12})"/)?.[1]
    const type = tag.match(/type="([^"]*)"/)?.[1]
    const name = tag.match(/name="([^"]*)"/)?.[1]
    return { attId, type, name }
  }
  const FILE_TAG_RE = /<file\s[^>]*>/g

  /** Fetch attachments for a user message.
   *  Images → populates msg.images for ImageGrid.
   *  Non-image files → populates fileAttachmentsByMsg for file card rendering. */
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
        // Image → fetch and add to msg.images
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
        // Non-image file → track for file card rendering
        files.push({ attId, name: name || 'file', type: mimeType })
      }
    }

    if (images.length > 0) {
      msg.images = [...(msg.images ?? []), ...images]
    }
    if (files.length > 0) {
      fileAttachmentsByMsg.value.set(msg.id, files)
      // Trigger reactivity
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

    // Run-state frames (change: session-streaming-runtime). The server writes one
    // snapshot right after `connected`, so a mid-run page load learns the state
    // without relying on the context fetch having landed first.
    eventSource.addEventListener('session_snapshot', (e) => {
      try {
        const frame = JSON.parse((e as MessageEvent).data) as SessionSnapshotFrame
        run.applySnapshot(frame)
        // A snapshot is authoritative for run state: if the turn is no longer
        // running, any retry banner left over from before the reconnect is stale.
        if (!frame.running) clearRetryStatus()
      } catch (err) {
        console.error('[SSE] failed to parse session_snapshot:', err)
      }
    })

    eventSource.addEventListener('agent_start', (e) => {
      let startedAt: number | undefined
      try {
        startedAt = (JSON.parse((e as MessageEvent).data) as { startedAt?: number }).startedAt
      } catch {
        /* payload is optional */
      }
      run.markStart(startedAt)
    })

    eventSource.addEventListener('agent_settled', () => {
      run.markSettled()
      sending.value = false
      clearRetryStatus()
      clearAllStreaming()
      scheduleContextUsageRefresh()
    })

    // 会话标题变化（server 投影的最小载荷 `{ name }`）。
    eventSource.addEventListener('session_info_changed', (e) => {
      try {
        const data = JSON.parse((e as MessageEvent).data) as { name?: string | null }
        const title = typeof data.name === 'string' ? data.name.trim() : ''
        sessionTitle.value = title || null
        // Keep the shared context cache's session row in sync for consumers.
        if (contextCache.value?.session) {
          contextCache.value = {
            ...contextCache.value,
            session: { ...contextCache.value.session, title: title || undefined },
          }
        }
        publishSessionTitle(options.sessionId, title || null)
      } catch (err) {
        console.warn('[SSE] failed to parse session_info_changed:', err)
      }
    })

    // 上下文压缩（pi 原生 compaction_start / compaction_end）。
    eventSource.addEventListener('compaction_start', (e) => {
      try {
        const data = JSON.parse((e as MessageEvent).data) as { reason?: string; tokensBefore?: number }
        // 手动 /compact 由命令气泡显示运行态；自动压缩（threshold/overflow）没有
        // 命令气泡，这里补一个临时 pending 卡片，compaction_end 时替换为结果卡。
        if (runningCommand.value?.name.toLowerCase() !== 'compact') {
          messages.value = messages.value.filter((m) => m.id !== 'compaction-pending')
          messages.value.push({
            id: 'compaction-pending',
            role: 'custom' as any,
            customType: 'compaction_pending',
            content: '正在压缩上下文…',
            details: { source: 'live', ...(data.reason ? { reason: data.reason } : {}) },
            timestamp: Date.now(),
          } as any)
        }
      } catch (err) {
        console.warn('[SSE] failed to parse compaction_start:', err)
      }
    })

    eventSource.addEventListener('compaction_end', (e) => {
      try {
        const data = JSON.parse((e as MessageEvent).data) as CompactionEndPayload
        removePendingCompactionCard()
        scheduleContextUsageRefresh(true)
        const hasResult = typeof data.summary === 'string' || typeof data.tokensBefore === 'number' || typeof data.tokensAfter === 'number'
        if (hasResult) {
          appendCompactionCard(data, 'live')
        } else if (data.errorMessage && runningCommand.value?.name.toLowerCase() !== 'compact') {
          insertError({ source: 'sse_event', message: `上下文压缩失败：${data.errorMessage}` })
        }
      } catch (err) {
        console.warn('[SSE] failed to parse compaction_end:', err)
      }
    })

    eventSource.addEventListener('session_disposed', () => {
      // Worker gone: never leave the UI claiming a run is active.
      run.markDisposed()
      sending.value = false
      clearRetryStatus()
      clearAllStreaming()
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
        scheduleContextUsageRefresh()
      } catch (err) {
        console.error('[SSE] failed to parse message_end:', err)
      }
    })

    /**
     * 分支变化（宿主合成）：所有订阅者都要重载历史。
     *
     * pi 的 `session_tree` 只发给扩展，订阅者收不到；宿主在"导航成功"和
     * "worker 消失"两种情况下自己发这条。客户端只做一件事：重新拉一次历史
     * （事件本身不带消息列表，避免两条真相）。
     */
    eventSource.addEventListener('session_branch', (e) => {
      try {
        const payload = JSON.parse((e as MessageEvent).data) as {
          leafId?: string | null
          oldLeafId?: string | null
          reason?: 'navigate' | 'worker-gone'
        }
        console.info('[SSE] session_branch', payload.reason, payload.leafId, '→ reload history')
        branchRevision.value += 1
        lastBranchChange.value = payload
        // worker 消失：这一轮不可能还在跑，清掉 sending 免得输入框一直转。
        if (payload.reason === 'worker-gone') sending.value = false
        void loadHistory()
      } catch (err) {
        console.warn('[SSE] failed to parse session_branch:', err)
      }
    })

    // 工具执行即时事件（projected from pi tool_execution_*）：卡片完成/失败/耗时
    // 立刻落地，不等 toolResult 消息（并行工具批次的结果消息会攒到整批结束）。
    eventSource.addEventListener('tool_result', (e) => {
      try {
        const delta = JSON.parse((e as MessageEvent).data) as MessageDeltaDTO
        const incoming = delta.toolCalls?.[0]
        if (!incoming?.id) return
        applyToolResultToCall(incoming.id, {
          result: typeof incoming.result === 'string' ? incoming.result : '',
          isError: typeof incoming.isError === 'boolean' ? incoming.isError : undefined,
          durationMs: typeof incoming.durationMs === 'number' ? incoming.durationMs : undefined,
          endedAt: Date.now(),
        })
        scheduleContextUsageRefresh()
      } catch (err) {
        console.error('[SSE] failed to parse tool_result:', err)
      }
    })

    // tool_call carries the finalized args at execution start; keep the card's
    // args in sync (the streaming snapshot may have been partial).
    eventSource.addEventListener('tool_call', (e) => {
      try {
        scheduleContextUsageRefresh()
        const delta = JSON.parse((e as MessageEvent).data) as MessageDeltaDTO
        const incoming = delta.toolCalls?.[0]
        if (!incoming?.id) return
        for (const msg of messages.value) {
          const tc = msg.toolCalls?.find((t) => t.id === incoming.id)
          if (!tc) continue
          if (incoming.name) tc.name = incoming.name
          if (incoming.args && Object.keys(incoming.args).length > 0) tc.args = incoming.args
          if (tc.startedAt === undefined) tc.startedAt = Date.now()
          return
        }
      } catch (err) {
        console.error('[SSE] failed to parse tool_call:', err)
      }
    })

    eventSource.addEventListener('agent_end', () => {
      sending.value = false
      clearAllStreaming()
      // 有工具卡片还缺最终结果（事件丢失/被快照覆盖）时，从历史补一次，
      // 避免卡片永远停在执行中。
      if (hasUnresolvedToolCalls()) void resyncNewest()
      // Refresh context usage so the top-bar ring settles on the final value
      // for this turn (throttled helper also updates mid-run on tool/message).
      scheduleContextUsageRefresh()
    })

    eventSource.addEventListener('queue_update', (e) => {
      try {
        const data = JSON.parse((e as MessageEvent).data) as { steering?: string[]; followUp?: string[] }
        steeringQueue.value = data.steering ?? []
        run.setPending({
          steer: data.steering?.length ?? 0,
          followUp: data.followUp?.length ?? 0,
        })
      } catch (err) {
        console.error('[SSE] failed to parse queue_update:', err)
      }
    })

    eventSource.addEventListener('error', (e) => {
      console.error('[SSE] connection error:', e)
      connected.value = false
      insertError({ source: 'sse_connection', message: 'Connection lost, retrying…' })
    })

    // 插件事件（change: plugin-mechanism 5.4）：server 用固定事件名 `plugin`
    // 承载 `{pluginId, name, data}`，这里只做转发，语义在插件宿主里。
    eventSource.addEventListener('plugin', (e) => {
      forwardPluginFrame(e.data)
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
  /** 每次收到 `session_branch` 自增：树面板据此刷新（历史由 loadHistory 自己重载）。 */
  const branchRevision = ref(0)
  /** 最近一次分支变化载荷（树面板/滚动策略可读）。 */
  const lastBranchChange = ref<{ leafId?: string | null; oldLeafId?: string | null; reason?: string } | null>(null)
  const historyCursor = ref<number | null>(null)
  const historyHasMore = ref(false)
  const loadingOlder = ref(false)

  async function fetchMessagePage(before?: number): Promise<{
    messages: MessageDTO[]
    hasMore?: boolean
    nextBefore?: number
  } | null> {
    const qs = new URLSearchParams({ limit: String(HISTORY_PAGE_SIZE) })
    if (before !== undefined) qs.set('before', String(before))
    try {
      const res = await fetch(`/api/sessions/${options.sessionId}/messages?${qs.toString()}`)
      if (!res.ok) return null
      return (await res.json()) as { messages: MessageDTO[]; hasMore?: boolean; nextBefore?: number }
    } catch (err) {
      console.warn('[SSE] fetchMessagePage failed:', err)
      return null
    }
  }

  async function loadHistory() {
    try {
      const startSeq = liveDeltaSeq
      const loadSeq = ++historyLoadSeq
      const data = await fetchMessagePage()
      if (!data) return
      // 并发加载时以最后**已应用**的快照为准：如果更晚发起的请求已经先应用，
      // 这个较早请求的响应直接丢弃；如果更晚请求失败未应用，则仍允许本响应落地。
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
      // 与在途实时消息对账：历史是已落盘消息的权威快照。实时消息能匹配到历史
      // 里的同一条 → 建立 id 别名（迟到帧也能找到它）并丢弃实时副本；匹配不上
      // 的（正在流式/尚未落盘）保留在尾部，不能丢。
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
        // 只抢救拉取期间有新进展的实时消息（正在流式/刚完成但尚未落盘）；
        // 旧的已加载历史页（entry id）或拉取前就静止的实时消息随快照丢弃
        // （分页截断时不至于被重新排到末尾）。
        const touched = (lm as any).__liveTouched as number | undefined
        if (lm.id.startsWith('msg-') && (history.length === 0 || (touched ?? 0) > startSeq)) {
          merged.push(lm)
        }
      }
      cacheHistoryToolResults(merged)
      for (const msg of merged) hydrateToolCallsFromCache(msg)
      messages.value = merged
      // 清理指向已被挤出当前窗口 / 已消失消息的旧别名。
      const liveIds = new Set(messages.value.map((m) => m.id))
      for (const [from, to] of liveIdAlias) {
        if (!liveIds.has(to)) liveIdAlias.delete(from)
      }
      lastHistoryLoadAt = Date.now()
      // Fetch file attachments for user messages with <file attId> tags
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
   * Load one older page and prepend it (scroll-up paging, 10.5).
   *
   * Each page is merged on its own before prepending: the server aligns page
   * starts to a user message, so a call/result pair is never split across pages,
   * and already-merged messages are not re-merged.
   */
  async function loadOlder(): Promise<void> {
    if (loadingOlder.value || !historyHasMore.value || historyCursor.value === null) return
    loadingOlder.value = true
    try {
      const data = await fetchMessagePage(historyCursor.value)
      if (!data) return
      const older = markSupersededErrors(mergeToolResultsIntoCalls(data.messages))
      messages.value = [...older, ...messages.value]
      historyHasMore.value = data.hasMore === true
      historyCursor.value = typeof data.nextBefore === 'number' ? data.nextBefore : null
      for (const msg of older) {
        if (msg.role === 'user' && msg.content?.includes('<file ') && !msg.images?.length && !fileAttachmentsByMsg.value.has(msg.id)) {
          fetchUserMessageAttachments(msg)
        }
      }
    } finally {
      loadingOlder.value = false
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
      durationMs?: number
      startedAt?: number
      endedAt?: number
    }>()
    for (const m of msgs) {
      if (m.role === 'toolResult' && m.toolCallId) {
        toolResults.set(m.toolCallId, {
          result: m.content ?? '',
          isError: m.isError === true,
          images: m.images,
          durationMs: m.durationMs,
          startedAt: m.startedAt,
          endedAt: m.timestamp > 0 ? m.timestamp : undefined,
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
            if (tc.durationMs === undefined && typeof r.durationMs === 'number') tc.durationMs = r.durationMs
            if (tc.startedAt === undefined && typeof r.startedAt === 'number') tc.startedAt = r.startedAt
            if (tc.endedAt === undefined && typeof r.endedAt === 'number') tc.endedAt = r.endedAt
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
    if (contextUsageRefreshTimer !== null) {
      clearTimeout(contextUsageRefreshTimer)
      contextUsageRefreshTimer = null
    }
    contextUsageRefreshLastAt = Date.now()
    try {
      const res = await fetch(`/api/sessions/${options.sessionId}/context`)
      if (!res.ok) throw new Error(`context ${res.status}`)
      const data = (await res.json()) as SessionContextDTO
      contextCache.value = data
      // Seed run state from the payload (covers the reload-mid-run case before the
      // SSE snapshot lands — the two agree, so applying both is idempotent).
      run.applyContextRun(data.run)
      dispatchContext(data)
    } catch (err) {
      console.warn('[SSE] loadContext failed:', err)
      insertError({ source: 'sse_connection', message: `Load context failed: ${err}` })
    }
  }

  /**
   * Lightweight context-usage refresh (`/context?usageOnly=1`). Avoids re-fetching
   * commands/models/system prompt on every tool/message/compaction boundary.
   */
  async function loadContextUsage(): Promise<void> {
    if (contextUsageRefreshInFlight) {
      contextUsageRefreshPending = true
      return
    }
    contextUsageRefreshInFlight = true
    contextUsageRefreshLastAt = Date.now()
    try {
      const res = await fetch(`/api/sessions/${options.sessionId}/context?usageOnly=1`)
      if (!res.ok) throw new Error(`context ${res.status}`)
      const data = (await res.json()) as Partial<SessionContextDTO>
      if (!contextCache.value) {
        contextUsageRefreshInFlight = false
        await loadContext()
        return
      }
      const prev = contextCache.value
      const merged: SessionContextDTO = {
        ...prev,
        ...(data.session !== undefined ? { session: data.session } : {}),
        ...(data.contextUsage !== undefined ? { contextUsage: data.contextUsage } : {}),
        ...(data.currentModel !== undefined ? { currentModel: data.currentModel } : {}),
        ...(data.currentThinkingLevel !== undefined ? { currentThinkingLevel: data.currentThinkingLevel } : {}),
        ...(data.run !== undefined ? { run: data.run } : {}),
      }
      contextCache.value = merged
      if (data.run) run.applyContextRun(data.run)
      dispatchContext(merged)
    } catch (err) {
      console.warn('[SSE] loadContextUsage failed:', err)
    } finally {
      contextUsageRefreshInFlight = false
      if (contextUsageRefreshPending) {
        contextUsageRefreshPending = false
        scheduleContextUsageRefresh(true)
      }
    }
  }

  /**
   * Throttled usage refresh. All boundaries (tool/message/compaction/command/
   * agent_end) share one timer and always respect the minimum interval, so a
   * burst of events near turn end coalesces into a single request.
   */
  function scheduleContextUsageRefresh(_priority = false): void {
    if (contextUsageRefreshTimer !== null) return
    const elapsed = Date.now() - contextUsageRefreshLastAt
    const delay = Math.max(0, CONTEXT_USAGE_REFRESH_MIN_INTERVAL_MS - elapsed)
    contextUsageRefreshTimer = setTimeout(() => {
      contextUsageRefreshTimer = null
      void loadContextUsage()
    }, delay)
  }

  // ── Compaction cards (live SSE + command response dedup) ──
  function removePendingCompactionCard(): void {
    if (messages.value.some((m) => m.id === 'compaction-pending')) {
      messages.value = messages.value.filter((m) => m.id !== 'compaction-pending')
    }
  }

  function hasCompactionCard(payload: CompactionEndPayload): boolean {
    const summary = typeof payload.summary === 'string' ? payload.summary : ''
    const tb = typeof payload.tokensBefore === 'number' ? payload.tokensBefore : undefined
    return messages.value.some((m) => {
      if (m.role !== 'custom' || m.customType !== 'compaction') return false
      const d = (m.details ?? {}) as { tokensBefore?: number }
      const sameSummary = (m.content ?? '') === summary
      const sameTokens = tb === undefined || d.tokensBefore === tb
      return sameSummary && sameTokens
    })
  }

  function appendCompactionCard(payload: CompactionEndPayload, source: 'live' | 'command'): void {
    if (hasCompactionCard(payload)) return
    const contextWindow = contextCache.value?.contextUsage?.contextWindow
    const details: Record<string, unknown> = {
      source,
      ...(payload.reason ? { reason: payload.reason } : {}),
      ...(typeof payload.tokensBefore === 'number' ? { tokensBefore: payload.tokensBefore } : {}),
      ...(typeof payload.tokensAfter === 'number' ? { tokensAfter: payload.tokensAfter } : {}),
      ...(typeof contextWindow === 'number' && contextWindow > 0 ? { contextWindow } : {}),
      ...(payload.usage !== undefined ? { usage: payload.usage } : {}),
      ...(payload.details !== undefined ? { details: payload.details } : {}),
    }
    messages.value.push({
      id: `compaction-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      role: 'custom' as any,
      customType: 'compaction',
      content: typeof payload.summary === 'string' ? payload.summary : '',
      details,
      timestamp: Date.now(),
    } as any)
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
    // Ensure SSE is connected — EventSource may have been closed by browser
    // after long idle (IM session timeout kills worker → no events → browser closes).
    if (eventSource && !eventSource.open) {
      eventSource.close()
      eventSource = null
    }
    if (!eventSource) subscribe()

    // Steer mode: allow sending even when agent is working
    // Only block if already sending AND not a new steer message
    const isSteerMessage = sending.value
    
    // Don't set sending=true for steer messages - let agent_end handle it
    if (!isSteerMessage) {
      sending.value = true
    }

    // No optimistic append — server pushes the user message back via SSE.
    // This avoids fragile content-matching dedup logic.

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

  /**
   * Cancel queued (not-yet-delivered) steer messages.
   * - `index` provided → cancel that single queue item (matched with its text so
   *   a concurrently delivered earlier item cannot shift and cancel the wrong one).
   * - omitted → clear all queued steering messages.
   * Never aborts the current run; server/pi queue is authoritative.
   */
  async function cancelSteer(index?: number, textOverride?: string): Promise<void> {
    const text = index !== undefined ? (textOverride ?? steeringQueue.value[index]) : undefined
    try {
      const res = await fetch(`/api/sessions/${options.sessionId}/steer/cancel`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(index !== undefined ? { index, text } : { all: true }),
      })
      const data = (await res.json().catch(() => null)) as {
        error?: string
        removed?: number
        queue?: { steering?: string[]; followUp?: string[] }
      } | null
      if (!res.ok) {
        insertError({ source: 'sse_event', message: `Cancel steer failed: ${data?.error ?? res.status}` })
        return
      }
      const q = data?.queue
      if (q) {
        const steering = Array.isArray(q.steering) ? q.steering : []
        const followUp = Array.isArray(q.followUp) ? q.followUp : []
        steeringQueue.value = steering
        run.setPending({ steer: steering.length, followUp: followUp.length })
      }
    } catch (err) {
      insertError({ source: 'sse_event', message: `Cancel steer error: ${err}` })
    }
  }

  async function retry(userMessageText: string, agentId: string) {
    messages.value = messages.value.filter((m) => m.role !== ('error' as any))
    error.value = null
    await send(agentId, userMessageText)
  }

  // ── Slash commands (per C3) ──

  async function dispatchCommand(name: string, args: string) {
    // One command at a time (prevents duplicate /compact submissions).
    if (runningCommand.value) return

    // Echo the slash command as a user bubble so it shows up in the chat area.
    // Without this, the command's response (when any) appears immediately under
    // the previous agent reply with no visible separator — they look fused.
    // Echo is client-only (never sent to the model), so server history replay
    // won't include it. Acceptable trade-off for now; revisit if reload hygiene
    // becomes a complaint.
    //
    // 例外：skill / prompt template 命令由 worker 调 sendUserMessage，pi 会自己
    // emit 一条真实用户消息（SSE 推回来）。再本地 echo 就会出现两个用户气泡。
    const isCompact = name.toLowerCase() === 'compact'
    const beforeCompactionCount = messages.value.filter(
      (m) => m.role === 'custom' && m.customType === 'compaction',
    ).length
    const cmdSource = contextCache.value?.commands?.find((c) => c.name === name)?.source
    let echoId: string | null = null
    if (cmdSource !== 'skill' && cmdSource !== 'prompt') {
      echoId = `cmd-echo-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
      const echo: Record<string, unknown> = {
        id: echoId,
        role: 'user',
        content: args ? `/${name} ${args}` : `/${name}`,
        timestamp: Date.now(),
      }
      if (isCompact) echo.__commandRunning = true
      messages.value.push(echo as any)
    }

    runningCommand.value = { id: echoId, name, args, startedAt: Date.now() }

    try {
      const res = await fetch(`/api/sessions/${options.sessionId}/command`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name, args }),
      })
      const data = (await res.json().catch(() => null)) as {
        error?: string
        result?: {
          kind: string
          content?: string
          data?: CompactionEndPayload & { kind?: string }
        } | null
      } | null
      if (!res.ok) {
        const msg = data?.error ?? `HTTP ${res.status}`
        insertError({ source: 'sse_event', message: `Command /${name} failed: ${msg}` })
      } else {
        const result = data?.result
        if (isCompact) {
          const payload = result?.data
          const hasCompactionPayload = payload && typeof payload === 'object' && (
            payload.kind === 'compaction'
            || typeof payload.tokensBefore === 'number'
            || typeof payload.summary === 'string'
          )
          if (hasCompactionPayload) {
            appendCompactionCard(payload as CompactionEndPayload, 'command')
          }
          // Fallback when neither SSE frame nor command response carried details.
          const afterCount = messages.value.filter(
            (m) => m.role === 'custom' && m.customType === 'compaction',
          ).length
          if (afterCount === beforeCompactionCount && result?.kind === 'text' && result.content) {
            insertAssistant(result.content)
          }
          scheduleContextUsageRefresh()
        } else if (result && result.kind === 'text' && result.content) {
          insertAssistant(result.content)
        }
        if (name === 'model' || name === 'think' || name === 'thinking') void loadContext()
      }
    } catch (err) {
      insertError({ source: 'sse_event', message: `Command /${name} error: ${err}` })
    } finally {
      runningCommand.value = null
      if (echoId) {
        const echo = messages.value.find((m) => m.id === echoId)
        if (echo) (echo as any).__commandRunning = false
      }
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
    // Web端通过SSE的queue_update事件接收steer队列，不需要bridge
    // queue_update事件已在subscribe()中处理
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
    sessionTitle,
    runningCommand,
    contextCache,
    fileAttachmentsByMsg,
    /** Authoritative run state (see useSessionRun). */
    run,
    /** Live auto-retry banner state (`auto_retry_*`), null when none in flight. */
    retryStatus,
    historyHasMore,
    loadingOlder,
    /** 分支变化序号 / 载荷（树面板用）。 */
    branchRevision,
    lastBranchChange,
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
    cancelSteer,
    retry,
    dispatchCommand,
    setModel,
    setThinkingLevel,
    insertError,
    clearError,
    subscribeToSteerQueue,
  }
}