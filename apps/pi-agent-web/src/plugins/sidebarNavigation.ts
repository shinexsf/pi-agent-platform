/**
 * 插件请求打开右侧 sidebar surface 的轻量通道（R9）。
 *
 * 工具卡 / 消息渲染器 / 面板等组件拿不到 ChatView 的响应式状态，不能直接操作 sidebar；
 * 宿主的 `host.ui.openSidebar(target, payload)` 只发一个请求，由当前挂载的 ChatView
 * 校验目标 surface（可跨插件，但必须在当前会话已注册/启用）后打开，并把 payload 以
 * `host.sidebar` 交给面板。失败时返回 `{ ok:false, reason, message }`，调用方可忽略，
 * 平台会自己显示弱提示。
 */

import type { OpenSidebarResult } from '@shinexsf/pi-plugin-types/web'

export interface SidebarOpenRequest {
  /** 发起请求的插件（完整包名）。 */
  pluginId: string
  /** 归一化后的目标：未给 pluginId/key 时已填调用方自己的 pluginId。 */
  target: { pluginId?: string; key?: string; surfaceId: string }
  payload?: unknown
}

type SidebarOpenHandler = (
  request: SidebarOpenRequest,
) => OpenSidebarResult | Promise<OpenSidebarResult> | void | Promise<void>

const handlers = new Set<SidebarOpenHandler>()

export function onSidebarOpenRequest(handler: SidebarOpenHandler): () => void {
  handlers.add(handler)
  return () => {
    handlers.delete(handler)
  }
}

export async function requestOpenSidebar(request: SidebarOpenRequest): Promise<OpenSidebarResult> {
  const active = [...handlers]
  if (active.length === 0) {
    return {
      ok: false,
      reason: 'no_chat_view',
      message: '当前不在会话页，无法打开右侧侧边栏',
    }
  }
  let last: OpenSidebarResult = {
    ok: false,
    reason: 'unhandled',
    message: '右侧侧边栏请求未被处理',
  }
  for (const handler of active) {
    try {
      const result = await handler(request)
      if (result && typeof result === 'object') {
        if (result.ok) return result
        last = result
      } else if (result === undefined) {
        // 兼容旧 handler 不返回值：视为已受理
        return { ok: true }
      }
    } catch (err) {
      console.warn('[plugin] sidebar open handler failed', err)
    }
  }
  return last
}
