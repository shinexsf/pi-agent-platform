/**
 * 内置工具卡（read/write/edit）点击文件路径 → 打开预览的请求通道。
 *
 * 平台内置卡不认识插件；这里只把 `{ sessionId, path, title? }` 交给当前 ChatView。
 * ChatView 会查 preview 插件的 file-info（>10MB 先确认）、确保 preview surface 可用，
 * 然后以临时预览（`temporary:true`）打开右侧 sidebar。
 */

export interface FilePreviewRequest {
  sessionId?: string
  path: string
  title?: string
}

export interface FilePreviewResult {
  ok: boolean
  reason?: string
  message?: string
}

type FilePreviewHandler = (request: FilePreviewRequest) => Promise<FilePreviewResult>

let handler: FilePreviewHandler | null = null

export function onFilePreviewRequest(fn: FilePreviewHandler): () => void {
  handler = fn
  return () => {
    if (handler === fn) handler = null
  }
}

export async function requestFilePreview(request: FilePreviewRequest): Promise<FilePreviewResult> {
  const current = handler
  if (!current) {
    return { ok: false, reason: 'no_chat_view', message: '当前页面不支持文件预览' }
  }
  try {
    return await current(request)
  } catch (err) {
    return {
      ok: false,
      reason: 'error',
      message: `打开预览失败：${err instanceof Error ? err.message : String(err)}`,
    }
  }
}
