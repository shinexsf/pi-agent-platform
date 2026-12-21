/**
 * 工作过程折叠（方案 A）的分组逻辑。
 *
 * 一个 agent loop（一次用户输入到最终回复）里 pi 会产出多条 assistant message，
 * 每条都可能带 thinking / text / toolCalls。这里把「过程块」（thinking + tool
 * 卡片）连续累积成组，而**任何 assistant 的正文文本都单独渲染、不折进组里**：
 *
 *   - 同一轮里多个只有 thinking/toolCalls 的 assistant message → 合并成一组成员
 *   - assistant message 有正文（content 非空）→ 先结束当前过程组，再单独显示正文
 *   - 用户消息 / 错误消息 → 结束当前过程组
 *
 * 组的 live 状态：只有当前位于列表末尾、且整个 run 仍在进行时才保持展开（输出中
 * 不折叠）；一旦后面出现了 assistant 正文（closed）或 run 结束，就变成可折叠的
 * 摘要条（由 ProcessGroup 自动收起，用户点开则 pin 住）。
 *
 * 纯 Thinking 组（pending 里只有 thinking、没有任何 toolCalls）仍会成组，但
 * ProcessGroup 对这种组不渲染摘要/运行条，直接内联展示 Thinking 块（块内仍按
 * 流式展开、结束后一行预览的规则折叠）。
 */

import type { MessageDTO } from '@pi-agent-platform/shared-types'
import type { ToolCall } from './tool-blocks/types'
import { ruleFor } from './tool-blocks/pluginToolCards'

export type ProcessBlock =
  | {
      key: string
      type: 'thinking'
      messageId: string
      text: string
      streaming: boolean
      /** Wall-clock start of the owning assistant message (epoch ms), when known. */
      startedAt?: number
      /** Assistant message wall-clock duration (epoch ms), when known. */
      durationMs?: number
    }
  | {
      key: string
      type: 'tool'
      messageId: string
      tc: ToolCall
      streaming: boolean
      /** Wall-clock start of the owning assistant message (epoch ms), when known. */
      startedAt?: number
      durationMs?: number
    }

export interface ProcessGroupItem {
  kind: 'process'
  key: string
  blocks: ProcessBlock[]
  /** 仍在当前 run 尾部、需保持展开 */
  live: boolean
}

export interface MessageDisplayItem {
  kind: 'message'
  key: string
  message: MessageDTO
  /** true = 只渲染 assistant 正文（thinking/tool 已进过程组） */
  contentOnly: boolean
}

/** 工具卡声明 `fold: 'never'` 时从过程组拆出、独立展示的单个工具块。 */
export interface ToolDisplayItem {
  kind: 'tool'
  key: string
  messageId: string
  tc: ToolCall
  streaming: boolean
}

export type DisplayItem = ProcessGroupItem | MessageDisplayItem | ToolDisplayItem

export function buildDisplayItems(messages: MessageDTO[], sending: boolean): DisplayItem[] {
  const items: DisplayItem[] = []
  let pending: ProcessBlock[] = []

  function flush(openAtEnd: boolean) {
    if (pending.length === 0) return
    items.push({
      kind: 'process',
      key: pending[0]!.key,
      blocks: pending,
      live: openAtEnd && sending,
    })
    pending = []
  }

  for (const msg of messages) {
    const isAssistant = msg.role === 'assistant'
    const isAssistantError = isAssistant && msg.stopReason === 'error'
    if (isAssistant && !isAssistantError) {
      const streaming = Boolean((msg as any).__isStreaming)
      const startedAt = typeof msg.startedAt === 'number' && msg.startedAt > 0 ? msg.startedAt : msg.timestamp
      const durationMs = typeof msg.durationMs === 'number' ? msg.durationMs : undefined
      if ((msg.thinking ?? '').trim().length > 0) {
        pending.push({
          key: `${msg.id}:thinking`,
          type: 'thinking',
          messageId: msg.id,
          text: msg.thinking ?? '',
          streaming,
          startedAt,
          durationMs,
        })
      }
      // assistant 正文永远单独显示，不折进过程组。
      if ((msg.content ?? '').trim().length > 0) {
        flush(false)
        items.push({
          kind: 'message',
          key: `${msg.id}:content`,
          message: msg,
          contentOnly: true,
        })
      }
      for (const tc of msg.toolCalls ?? []) {
        if (ruleFor(tc.name)?.fold === 'never') {
          // 工具卡自身声明不折叠：先结束当前过程组，再把它独立展示。
          flush(false)
          items.push({
            kind: 'tool',
            key: `${msg.id}:tool:${tc.id}`,
            messageId: msg.id,
            tc,
            streaming,
          })
          continue
        }
        pending.push({
          key: `${msg.id}:tool:${tc.id}`,
          type: 'tool',
          messageId: msg.id,
          tc,
          streaming,
          startedAt,
          durationMs,
        })
      }
      continue
    }

    // 用户消息 / 错误卡片 / provider 失败消息：都是过程组的边界。
    flush(false)
    items.push({ kind: 'message', key: msg.id, message: msg, contentOnly: false })
  }

  flush(true)
  return items
}
