<script setup lang="ts">
import { onMounted, onUnmounted, ref, computed, nextTick, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { useSSE, publishSessionTitle } from '../composables/useSSE'
import { useAttachments } from '../composables/useAttachments'
import MessageList from '../components/chat/MessageList.vue'
import InputBox from '../components/chat/InputBox.vue'
import SteerSubBar from '../components/chat/SteerSubBar.vue'
import SessionInfoModal from '../components/chat/SessionInfoModal.vue'
import ModelSelector from '../components/chat/ModelSelector.vue'
import ThinkingSelector from '../components/chat/ThinkingSelector.vue'
import ContextUsage from '../components/chat/ContextUsage.vue'
import AppIcon from '../components/ui/AppIcon.vue'
import PluginIcon from '../components/ui/PluginIcon.vue'
import SlotHost from '../components/plugin/SlotHost.vue'
import ToolbarActionButton from '../components/plugin/ToolbarActionButton.vue'
import ToolbarCustomItem from '../components/plugin/ToolbarCustomItem.vue'
import { listSidebarSurfaces, listSessionHeaderActions, showToast as showHostToast } from '../plugins/host'
import {
  closeHeaderPanel,
  executeToolbarAction,
  flattenToolbarActions,
  installPanelDismiss,
  useActionBadges,
  type ToolbarActionRecord,
} from '../plugins/headerActions'
import { refreshToolCardRules } from '../components/chat/tool-blocks/pluginToolCards'
import { refreshMessageRendererRules } from '../plugins/messageRenderers'
import type { OpenSidebarResult, PluginSidebarSurfaceContext } from '@shinexsf/pi-plugin-types/web'
import { onSidebarOpenRequest, type SidebarOpenRequest } from '../plugins/sidebarNavigation'
import { onFilePreviewRequest, type FilePreviewRequest, type FilePreviewResult } from '../plugins/filePreview'
import { useMediaQuery } from '../composables/useMediaQuery'
const route = useRoute()
const router = useRouter()

// 从URL读取sessionId和agentId
const sessionId = ref(route.params.id as string)
const agentId = ref((route.query.agentId as string) ?? '')

// Session和Agent信息
const sessionTitle = ref<string>('')
const agentName = ref<string>('')
const isEditingTitle = ref(false)
const editingTitle = ref('')
const titleInputRef = ref<HTMLInputElement | null>(null)

// SSE + context (commands + models + session) + history + steer
const sse = useSSE({ sessionId: sessionId.value })

/**
 * Authoritative "a turn is running" for the chat UI (change: session-streaming-runtime).
 * `sse.sending` remains optimistic UI only; this merges it so a stale local flag
 * never hides the stop button while the worker is actually running.
 */
const isRunning = computed(() => sse.run.running.value || sse.sending.value)

/**
 * 分支面板「改这句重发」回填的文本（change: session-tree-and-fork, 6.3）。
 * pi 的 `/tree` 语义：选中 user 消息 → leaf 挪到它的 parent + 文本回填输入框，
 * 用户改完发送就形成新分支。这里只负责把文本送进 InputBox 的草稿。
 */
const pendingEditorText = ref('')

/**
 * 跳到另一个会话（fork 之后用）。
 *
 * 用整页跳转而不是 `router.push`：ChatView 的 `sessionId` / `useSSE` 是**初始化时**
 * 从路由取的（本组件不支持同一实例内换会话），push 会把旧会话的标题、消息、SSE
 * 订阅一起带过去 —— 表现为"新会话显示的是旧会话内容"。分叉是低频操作，整页加载
 * 换来的是状态绝对干净。
 */
function gotoSession(newSessionId: string): void {
  closeDrawer()
  const qs = agentId.value ? `?agentId=${encodeURIComponent(agentId.value)}` : ''
  window.location.assign(`/web/chat/${newSessionId}${qs}`)
}

// User-attachment handler
const attachments = useAttachments(
  { sessionId: sessionId.value },
  {
    notify: (msg, level) => {
      console[level === 'error' ? 'error' : 'warn'](`[attachments] ${msg}`)
    },
  },
)

// ── 右侧 sidebar（Phase 1）──────────────────────────────────────────────
//
// Layout: desktop `[chat-main][rail][chat-sidebar]` (push, no overlay);
// mobile (`<= 768px`): right sidebar slides in over the conversation with a
// left icon rail still visible. Open state is NOT persisted; sidebar width is
// only kept for the lifetime of this page (no localStorage).

const CHAT_MOBILE_QUERY = '(max-width: 768px)'
const isMobile = useMediaQuery(CHAT_MOBILE_QUERY)

type BuiltinSidebarTab = 'run' | 'context' | 'info'
const BASE_DRAWER_TITLES: Record<BuiltinSidebarTab, string> = {
  run: '运行状态',
  context: '上下文',
  info: '会话信息',
}

interface SidebarSurfaceItem {
  surfaceKey: string
  pluginId: string
  key: string
  surfaceId: string
  title: string
  icon?: string
  order: number
}

const builtinTab = ref<BuiltinSidebarTab | null>(null)
const activeSurface = ref<SidebarSurfaceItem | null>(null)
const activeSidebarContext = ref<PluginSidebarSurfaceContext | null>(null)
let sidebarActivationSeq = 0
const sidebarOpen = computed(() => builtinTab.value !== null || activeSurface.value !== null)
const drawerTitle = computed(() => {
  if (activeSurface.value) return activeSurface.value.title
  return builtinTab.value ? BASE_DRAWER_TITLES[builtinTab.value] : ''
})

const SIDEBAR_MIN_WIDTH = 280
const SIDEBAR_DEFAULT_WIDTH = 380
const CHAT_MIN_WIDTH = 420
const CHAT_RAIL_WIDTH = 34

type SidebarWidthMode = 'default' | 'half' | 'docked' | 'full' | 'custom'
const sidebarWidthMode = ref<SidebarWidthMode>('default')
const manualSidebarWidth = ref(SIDEBAR_DEFAULT_WIDTH)
const viewportWidth = ref(typeof window !== 'undefined' ? window.innerWidth : 1280)
const maxSidebarWidth = computed(() =>
  Math.max(SIDEBAR_MIN_WIDTH, viewportWidth.value - CHAT_RAIL_WIDTH - CHAT_MIN_WIDTH),
)
const effectiveSidebarWidth = computed(() => {
  if (sidebarWidthMode.value === 'full') {
    // 完全展开：占满除 rail 外的整行，会话区让位（点击其它模式按钮或关闭恢复）
    return Math.max(SIDEBAR_MIN_WIDTH, viewportWidth.value - CHAT_RAIL_WIDTH)
  }
  if (sidebarWidthMode.value === 'docked') {
    // 最大停靠：推到拖拽上限（会话区刚好保留最小宽度），不盖住对话区
    return maxSidebarWidth.value
  }
  if (sidebarWidthMode.value === 'half') {
    // 半屏：视口一半宽，但不超过保留会话区最小宽度的上限
    return Math.min(Math.max(Math.round(viewportWidth.value * 0.5), SIDEBAR_MIN_WIDTH), maxSidebarWidth.value)
  }
  if (sidebarWidthMode.value === 'custom') {
    return Math.min(Math.max(manualSidebarWidth.value, SIDEBAR_MIN_WIDTH), maxSidebarWidth.value)
  }
  return Math.min(SIDEBAR_DEFAULT_WIDTH, maxSidebarWidth.value)
})
const resizingSidebar = ref(false)

function setSidebarWidthMode(mode: SidebarWidthMode): void {
  sidebarWidthMode.value = mode
}

function onWindowResize(): void {
  viewportWidth.value = window.innerWidth
}

function startSidebarResize(e: MouseEvent) {
  e.preventDefault()
  resizingSidebar.value = true
  const startX = e.clientX
  const startWidth = Math.min(effectiveSidebarWidth.value, maxSidebarWidth.value)
  let moved = false

  // The sidebar is anchored to the right edge, so dragging left makes it wider.
  function onMove(ev: MouseEvent) {
    const next = startWidth + (startX - ev.clientX)
    if (!moved) {
      moved = true
      sidebarWidthMode.value = 'custom'
    }
    manualSidebarWidth.value = Math.min(maxSidebarWidth.value, Math.max(SIDEBAR_MIN_WIDTH, next))
  }

  function onUp() {
    resizingSidebar.value = false
    window.removeEventListener('mousemove', onMove)
    window.removeEventListener('mouseup', onUp)
    document.body.style.userSelect = ''
  }

  document.body.style.userSelect = 'none'
  window.addEventListener('mousemove', onMove)
  window.addEventListener('mouseup', onUp)
}

// 插件 sidebar 入口（Phase 1）：一个 surface = 一个 rail 按钮 + 一块面板容器。
// 平台只提供布局容器；面板内部要不要 tabs / 多视图由插件自己决定。
const sidebarSurfaces = ref<SidebarSurfaceItem[]>([])

// 会话顶栏插件动作（Phase 2）：按服务端返回的会话启用列表 + activation 过滤。
const sessionHeaderActions = ref<ToolbarActionRecord[]>([])
const { badgeOf: sessionActionBadgeOf } = useActionBadges(sessionHeaderActions)
const compactInlineActions = computed(() =>
  sessionHeaderActions.value.filter((a) => a.compact === 'inline').slice(0, 1),
)
const compactInlineActionKeys = computed(
  () => new Set(compactInlineActions.value.map((a) => `${a.pluginId}:${a.id}`)),
)
const compactMenuActions = computed(() =>
  sessionHeaderActions.value.filter(
    (a) => a.compact !== 'hide' && !compactInlineActionKeys.value.has(`${a.pluginId}:${a.id}`),
  ),
)
const compactMenuRows = computed(() => flattenToolbarActions(compactMenuActions.value))

async function onCompactAction(action: ToolbarActionRecord): Promise<void> {
  headerMenuOpen.value = false
  await executeToolbarAction(action, {
    scope: 'session',
    sessionId: sessionId.value,
    placement: 'sheet',
  })
}

const KNOWN_RAIL_ICONS = new Set([
  'brand','agents','sessions','automation','bell','architecture','wechat','qq','sun','moon',
  'plus','edit','trash','folder','model','tools','templates','refresh','menu','more',
  'chevron-down','chevron-left','chevron-right','arrow-left','send','check','close','alert',
  'code','clock','im','settings','webhook','play','stop',
])

function isKnownRailIcon(icon: string | undefined): boolean {
  return !!icon && KNOWN_RAIL_ICONS.has(icon)
}

function isAssetRailIcon(icon: string | undefined): boolean {
  return !!icon && icon.startsWith('asset:')
}

async function loadSidebarSurfaces() {
  try {
    const sid = route.params.id as string | undefined
    // 工具卡片规则 / 消息渲染器规则与会话绑定：切会话时重新拉，避免把上一个会话的插件规则带过来
    void refreshToolCardRules(sid)
    void refreshMessageRendererRules(sid)
    const items = await listSidebarSurfaces(sid)
    const actions = await listSessionHeaderActions(sid)
    sessionHeaderActions.value = actions
    sidebarSurfaces.value = items.map(({ pluginId, key, surface }) => ({
      surfaceKey: `${pluginId}:${surface.id}`,
      pluginId,
      key,
      surfaceId: surface.id,
      title: surface.title || surface.id,
      icon: surface.icon,
      order: surface.order ?? 100,
    }))
    if (activeSurface.value) {
      const found = sidebarSurfaces.value.find((s) => s.surfaceKey === activeSurface.value!.surfaceKey)
      activeSurface.value = found ?? null
      if (!found) activeSidebarContext.value = null
    }
  } catch (err) {
    console.warn('[plugin] sidebar surfaces load failed', err)
  }
}

function activateSidebarSurface(item: SidebarSurfaceItem, payload?: unknown) {
  builtinTab.value = null
  activeSurface.value = item
  sidebarActivationSeq += 1
  activeSidebarContext.value = {
    surfaceId: item.surfaceId,
    ...(payload !== undefined ? { payload } : {}),
    activationKey: sidebarActivationSeq,
  }
}

function toggleBuiltinSidebar(tab: BuiltinSidebarTab) {
  if (builtinTab.value === tab && !activeSurface.value) {
    builtinTab.value = null
    return
  }
  activeSurface.value = null
  activeSidebarContext.value = null
  builtinTab.value = tab
}

function toggleSidebarSurface(item: SidebarSurfaceItem) {
  if (activeSurface.value?.surfaceKey === item.surfaceKey && !builtinTab.value) {
    closeSidebar()
    return
  }
  activateSidebarSurface(item)
}

async function openSidebarFromPlugin(request: SidebarOpenRequest): Promise<OpenSidebarResult> {
  const target = request.target
  const match = (s: SidebarSurfaceItem) => {
    if (s.surfaceId !== target.surfaceId) return false
    if (target.pluginId && s.pluginId !== target.pluginId) return false
    if (target.key && s.key !== target.key) return false
    // 字符串简写（只有 surfaceId）在 host 里已被填成调用方 pluginId
    return true
  }
  let found = sidebarSurfaces.value.find(match)
  if (!found) {
    // surfaces 可能还在首帧加载中：拉一次再试；仍未注册（插件未启用 / 无此 surface）返回失败
    await loadSidebarSurfaces()
    found = sidebarSurfaces.value.find(match)
  }
  if (!found) {
    const label = target.key || target.pluginId || request.pluginId
    return {
      ok: false,
      reason: 'surface_not_found',
      message: `无法打开侧边栏：找不到 ${label}/${target.surfaceId}（可能插件未启用或没有该面板）`,
    }
  }
  activateSidebarSurface(found, request.payload)
  return { ok: true }
}

function closeSidebar() {
  builtinTab.value = null
  activeSurface.value = null
  activeSidebarContext.value = null
}

const FILE_PREVIEW_CONFIRM_BYTES = 10 * 1024 * 1024

function formatFileSize(bytes: number): string {
  if (!Number.isFinite(bytes)) return ''
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`
  return `${(bytes / 1024 / 1024 / 1024).toFixed(2)} GB`
}

/** 内置 read/write/edit 卡片点击路径 → 查文件信息（>10MB 确认）→ 以临时预览打开。 */
async function handleFilePreviewRequest(request: FilePreviewRequest): Promise<FilePreviewResult> {
  const filePath = typeof request.path === 'string' ? request.path.trim() : ''
  if (!filePath) {
    const message = '无法预览：缺少文件路径'
    showHostToast(message, 'info')
    return { ok: false, reason: 'invalid_path', message }
  }
  const findSurface = () =>
    sidebarSurfaces.value.find((s) => s.key === 'preview' && s.surfaceId === 'preview.rail')
  let surface = findSurface()
  if (!surface) {
    await loadSidebarSurfaces()
    surface = findSurface()
  }
  if (!surface) {
    const message = '无法打开预览：preview 插件未安装或未启用'
    showHostToast(message, 'info')
    return { ok: false, reason: 'preview_unavailable', message }
  }
  let info: {
    ok?: boolean
    error?: string
    fileName?: string
    size?: number
    sizeText?: string
    title?: string
  }
  try {
    const res = await fetch(`/api/p/preview/file-info?path=${encodeURIComponent(filePath)}`)
    info = (await res.json().catch(() => ({}))) as typeof info
    if (!res.ok || !info.ok) throw new Error(info.error || `HTTP ${res.status}`)
  } catch (err) {
    const message = `无法预览文件：${err instanceof Error ? err.message : String(err)}`
    showHostToast(message, 'info')
    return { ok: false, reason: 'file_info_failed', message }
  }
  const size = Number(info.size) || 0
  if (size > FILE_PREVIEW_CONFIRM_BYTES) {
    const sizeText = info.sizeText || formatFileSize(size)
    const name = info.fileName || filePath
    const ok = window.confirm(
      `文件「${name}」大小为 ${sizeText}，超过 10 MB。\n打开预览需要从后端加载较多数据，是否继续？`,
    )
    if (!ok) return { ok: false, reason: 'cancelled' }
  }
  activateSidebarSurface(surface, {
    temporary: true,
    path: filePath,
    title: request.title || info.title || '',
  })
  return { ok: true }
}

function closeDrawer() {
  closeSidebar()
}

function onSelectModel(provider: string, modelId: string): void {
  void sse.setModel(provider, modelId)
}

function onSelectThinking(level: string): void {
  void sse.setThinkingLevel(level as 'off' | 'low' | 'medium' | 'high')
}


/** Context-window usage for the drawer's context tab (null until first load). */
const contextUsage = computed(() => sse.contextCache.value?.contextUsage ?? null)

/** Last assistant message that carries usage (for the run tab). */
const lastUsage = computed(() => {
  const msgs = sse.messages.value
  for (let i = msgs.length - 1; i >= 0; i -= 1) {
    const u = msgs[i]?.usage
    if (u) return u
  }
  return null
})

function formatTokens(n: number | null | undefined): string {
  if (n === null || n === undefined) return '—'
  return n.toLocaleString()
}

function formatDuration(ms: number | null): string {
  if (!ms || ms < 0) return '—'
  const totalSec = Math.floor(ms / 1000)
  const m = Math.floor(totalSec / 60)
  const s = totalSec % 60
  return m > 0 ? `${m}m ${s}s` : `${s}s`
}

// 显示的标题
const displayTitle = computed(() => {
  return sessionTitle.value || `Session ${sessionId.value.slice(0, 8)}`
})

// 标题下方副信息：agent 名 · 当前模型供应商 · 当前思考等级（移动端顶栏折叠后也能看到）
const currentModelProvider = computed(() => {
  const cur = sse.contextCache.value?.currentModel
  if (!cur) return ''
  return cur.provider || cur.modelId || ''
})
const currentThinkingLevel = computed(() => sse.contextCache.value?.currentThinkingLevel ?? '')
const titleSubline = computed(() =>
  [agentName.value, currentModelProvider.value, currentThinkingLevel.value]
    .filter((part) => Boolean(part))
    .join(' · '),
)
const titleSublineTitle = computed(() => {
  const ctx = sse.contextCache.value
  const cur = ctx?.currentModel
  const found = cur
    ? (ctx?.models ?? []).find((m) => m.provider === cur.provider && m.modelId === cur.modelId)
    : undefined
  const modelLabel = cur
    ? `${found?.displayName || cur.modelId}${found?.provider || cur.provider ? ` / ${found?.provider || cur.provider}` : ''}`
    : ''
  return [agentName.value, modelLabel, currentThinkingLevel.value].filter(Boolean).join(' · ')
})

// Live title updates (pi-side rename / HTTP rename) — keep header + tab title in sync.
watch(
  () => sse.sessionTitle.value,
  (title) => {
    if (title === null) return
    sessionTitle.value = title
  },
)

let baseDocumentTitle = 'pi-agent-platform'
watch(
  displayTitle,
  (title) => {
    if (typeof document === 'undefined') return
    document.title = title ? `${title} · ${baseDocumentTitle}` : baseDocumentTitle
  },
  { immediate: true },
)

// 加载session和agent信息
async function loadSessionInfo() {
  try {
    // 加载session信息
    const sessionRes = await fetch(`/api/sessions/${sessionId.value}`)
    if (sessionRes.ok) {
      const session = await sessionRes.json()
      // Don't clobber a newer live title frame that arrived while this GET was in flight.
      if (sse.sessionTitle.value === null) sessionTitle.value = session.title || ''
      if (session.agentId && !agentId.value) {
        agentId.value = session.agentId
      }
    }
    
    // 加载agent信息
    if (agentId.value) {
      const agentRes = await fetch(`/api/agents/${agentId.value}`)
      if (agentRes.ok) {
        const agent = await agentRes.json()
        agentName.value = agent.name || ''
      }
    }
  } catch (err) {
    console.warn('[ChatView] loadSessionInfo failed:', err)
  }
}

// 开始编辑标题
function startEditTitle() {
  editingTitle.value = sessionTitle.value
  isEditingTitle.value = true
  setTimeout(() => {
    titleInputRef.value?.focus()
    titleInputRef.value?.select()
  }, 50)
}

// 保存标题
async function saveTitle() {
  const newTitle = editingTitle.value.trim()
  if (newTitle === sessionTitle.value) {
    isEditingTitle.value = false
    return
  }
  
  try {
    const res = await fetch(`/api/sessions/${sessionId.value}/rename`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: newTitle || undefined }),
    })
    if (res.ok) {
      sessionTitle.value = newTitle
      publishSessionTitle(sessionId.value, newTitle || null)
    }
  } catch (err) {
    console.error('[ChatView] rename failed:', err)
  }
  
  isEditingTitle.value = false
}

// 取消编辑
function cancelEditTitle() {
  isEditingTitle.value = false
}

const commandBusy = computed(() => sse.runningCommand.value !== null)
const commandBusyLabel = computed(() =>
  sse.runningCommand.value?.name.toLowerCase() === 'compact' ? '压缩中…' : '执行中…',
)

// ── 会话页顶栏右侧菜单（⋯）────────────────────────────────────────────────
//
// **这是扩展点**：平台自己的项（分叉 / 关闭会话）和一个"未来由插件追加"的项
// 共用同一个数组。以后要开放给插件只需求把 `headerMenuItems` 里追加的动作换成
// 从 `plugins/host` 读到的动作声明（`listHeaderMenuActions()` 之类），模板不用动。
const headerMenuOpen = ref(false)

/** fork 失败时的提示（不打断页面，就地显示）。 */
const headerMenuError = ref('')
const forking = ref(false)

async function forkCurrent(): Promise<void> {
  headerMenuError.value = ''
  forking.value = true
  try {
    // 不带 entryId = clone：从当前 leaf 整条路径复制成新会话（fail-closed）
    const res = await fetch(`/api/sessions/${encodeURIComponent(sessionId.value)}/fork`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    })
    const body = (await res.json().catch(() => ({}))) as { error?: string; code?: string; id?: string; sessionId?: string }
    const newId = body.id ?? body.sessionId
    if (!res.ok || !newId) {
      headerMenuError.value =
        body.code === 'fork_has_no_conversation' ? '这个会话还没有对话内容，无法分叉' : (body.error ?? `分叉失败 (${res.status})`)
      return
    }
    headerMenuOpen.value = false
    gotoSession(newId)
  } catch (err) {
    headerMenuError.value = `分叉失败：${(err as Error).message}`
  } finally {
    forking.value = false
  }
}

/**
 * 回退：把 leaf 挪回到某条 user 消息**输入之前**那一刻，并把它的文本放回输入框。
 *
 * pi 的语义（`navigateTree(userMessage)`）：`newLeaf = target.parentId` +
 * `editorText = 文本`，用户改完发送就形成新分支。这是树能力里唯一保留到页面上的
 * 功能 —— 不做任意节点跳转。
 */
const rewinding = ref(false)

async function rewindTo(entryId: string): Promise<void> {
  if (isRunning.value || rewinding.value) return
  rewinding.value = true
  try {
    const res = await fetch(`/api/sessions/${encodeURIComponent(sessionId.value)}/tree/navigate`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ entryId }),
    })
    const body = (await res.json().catch(() => ({}))) as { error?: string; code?: string; editorText?: string }
    if (!res.ok) {
      console.warn('[rewind] failed', body.code, body.error)
      return
    }
    // 历史由 `session_branch` 事件重载（导航成功宿主会广播），这里只负责回填草稿。
    // 先清空再赋值：InputBox 是 `watch(draft)`，两次回到同一句话（文本相同）时
    // 值没变 → watcher 不触发 → 输入框看起来"没反应"。
    if (body.editorText) {
      pendingEditorText.value = ''
      await nextTick()
      pendingEditorText.value = body.editorText
    }
  } catch (err) {
    console.warn('[rewind] failed', err)
  } finally {
    rewinding.value = false
  }
}

/**
 * 插件想把文本塞进输入框时发这个事件（如 session-tree 面板的「回到这句」）。
 *
 * 插件拿不到输入框，宿主目前也没有给"写草稿"的宿主 API —— 先走一个约定事件，
 * 等哪天开正式 API（`host.chat.setDraft`）再换掉这里。
 */
/**
 * 会话内容/分支变化 → 通知插件（如 session-tree 面板要重读树）。
 *
 * 插件拿不到宿主 SSE，也没有"订阅会话事件"的宿主 API —— 先走约定事件；
 * 面板据此重载，避免"发了新消息但图还停在旧状态"。
 */
let chatChangedTimer: ReturnType<typeof setTimeout> | null = null

function notifyPluginsChatChanged(): void {
  if (chatChangedTimer) clearTimeout(chatChangedTimer)
  chatChangedTimer = setTimeout(() => {
    chatChangedTimer = null
    window.dispatchEvent(new CustomEvent('pi:chat-changed'))
  }, 300)
}

function onEditorDraftEvent(ev: Event): void {
  const text = (ev as CustomEvent<{ text?: unknown }>).detail?.text
  if (typeof text === 'string' && text) pendingEditorText.value = text
}

/** 点菜单外面收起（挂 window 监听，模板里不塞遮罩层）。 */
function onDocClick(ev: MouseEvent): void {
  if (!headerMenuOpen.value) return
  const el = ev.target as HTMLElement | null
  if (el?.closest('.header-menu-wrap')) return
  headerMenuOpen.value = false
}

// 关闭session
async function closeSession() {
  if (!confirm('确定要关闭这个会话吗？Worker将被停止。')) {
    return
  }
  
  try {
    await fetch(`/api/sessions/${sessionId.value}/close`, { method: 'POST' })
  } catch (err) {
    console.error('[ChatView] close failed:', err)
  }
  
  // 关闭标签页
  window.close()
}

async function handleSend(
  message: string,
  attachedImages?: Array<{ mimeType: string; data: string }>,
) {
  if (!agentId.value) {
    console.error('[ChatView] agentId is missing')
    return
  }
  await sse.send(agentId.value, message, attachedImages)
}

watch(
  [() => sse.branchRevision.value, () => sse.messages.value.length],
  () => notifyPluginsChatChanged(),
)

let uninstallPanelDismiss: (() => void) | null = null
let uninstallSidebarOpenRequest: (() => void) | null = null
let uninstallFilePreviewRequest: (() => void) | null = null

onMounted(async () => {
  if (typeof document !== 'undefined') baseDocumentTitle = 'pi-agent-platform'
  uninstallPanelDismiss = installPanelDismiss()
  uninstallSidebarOpenRequest = onSidebarOpenRequest(openSidebarFromPlugin)
  uninstallFilePreviewRequest = onFilePreviewRequest(handleFilePreviewRequest)
  window.addEventListener('click', onDocClick)
  window.addEventListener('resize', onWindowResize)
  window.addEventListener('pi:editor-draft', onEditorDraftEvent)
  onWindowResize()
  void loadSidebarSurfaces()
  await loadSessionInfo()
  sse.subscribe()
  sse.subscribeToSteerQueue()
  await sse.loadHistory()
  await sse.loadContext()
})

onUnmounted(() => {
  if (typeof document !== 'undefined') document.title = baseDocumentTitle
  if (chatChangedTimer) clearTimeout(chatChangedTimer)
  uninstallPanelDismiss?.()
  uninstallPanelDismiss = null
  uninstallSidebarOpenRequest?.()
  uninstallSidebarOpenRequest = null
  uninstallFilePreviewRequest?.()
  uninstallFilePreviewRequest = null
  void closeHeaderPanel()
  window.removeEventListener('click', onDocClick)
  window.removeEventListener('resize', onWindowResize)
  window.removeEventListener('pi:editor-draft', onEditorDraftEvent)
  sse.unsubscribe()
})
</script>

<template>
  <div class="chat-page">
    <!-- 顶部状态栏 —— 整页宽，不参与右侧挤压 -->
    <header class="chat-header">
      <div class="header-inner">
        <div class="header-left">
          <div class="title-block">
            <!-- 会话名称 -->
            <div v-if="!isEditingTitle" class="title-display" @dblclick="startEditTitle">
              <span class="title-text">{{ displayTitle }}</span>
              <span class="title-hint">双击编辑</span>
            </div>
            <input
              v-else
              ref="titleInputRef"
              v-model="editingTitle"
              class="title-input"
              type="text"
              maxlength="200"
              placeholder="输入会话名称..."
              @blur="saveTitle"
              @keydown.enter="saveTitle"
              @keydown.escape="cancelEditTitle"
            />
            <!-- 副信息：Agent 名称 · 模型供应商 · 思考等级（小字放在标题下方，不占横向空间） -->
            <span v-if="titleSubline" class="agent-name" :title="titleSublineTitle">{{ titleSubline }}</span>
          </div>
        </div>

        <div class="header-right">
          <!-- 平台内置 toolbar items（Phase 1）：模型 / 思考等级 / 上下文占用 -->
          <div v-if="!isMobile" class="header-tools">
            <ModelSelector :session-id="sessionId" @select="onSelectModel" />
            <ThinkingSelector :session-id="sessionId" @select="onSelectThinking" />
          </div>

          <!-- 会话顶栏插件动作（Phase 2）：桌面全部 inline；紧凑端仅 compact:'inline'（最多 1 个），其余进 ⋯ -->
          <template v-for="action in isMobile ? compactInlineActions : sessionHeaderActions" :key="`${action.pluginId}:${action.id}`">
            <ToolbarCustomItem v-if="action.kind === 'custom'" :action="action" :session-id="sessionId" />
            <ToolbarActionButton
              v-else
              :action="action"
              scope="session"
              :session-id="sessionId"
              :badge="sessionActionBadgeOf(action)"
              variant="chat"
            />
          </template>

          <!-- 上下文占用：从折叠区挪出，常驻顶栏（原主题切换按钮位置；主题切换已移到抽屉/其它入口） -->
          <ContextUsage :session-id="sessionId" />
          <!-- 连接状态 -->
          <span :class="['status-dot', sse.connected.value ? 'connected' : 'disconnected']"></span>
          <!-- 会话动作菜单（⋯）：平台动作 + 移动端内置控件 -->
          <div class="header-menu-wrap">
            <button
              class="close-btn"
              type="button"
              title="更多操作"
              :aria-expanded="headerMenuOpen"
              @click.stop="headerMenuOpen = !headerMenuOpen"
            >
              <svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor">
                <circle cx="5" cy="12" r="1.7" />
                <circle cx="12" cy="12" r="1.7" />
                <circle cx="19" cy="12" r="1.7" />
              </svg>
            </button>
            <div v-if="headerMenuOpen" class="header-menu" role="menu">
              <template v-if="isMobile">
                <div class="header-menu-controls">
                  <div class="header-menu-control-row">
                    <span class="header-menu-label">模型</span>
                    <ModelSelector :session-id="sessionId" @select="onSelectModel" />
                  </div>
                  <div class="header-menu-control-row">
                    <span class="header-menu-label">思考</span>
                    <ThinkingSelector :session-id="sessionId" @select="onSelectThinking" />
                  </div>
                </div>
                <div class="header-menu-sep" />
              </template>
              <template v-if="isMobile && compactMenuRows.length > 0">
                <template v-for="row in compactMenuRows" :key="row.key">
                  <div v-if="row.kind === 'label'" class="header-menu-group-title">{{ row.title }}</div>
                  <button
                    v-else-if="row.action"
                    class="header-menu-item"
                    type="button"
                    role="menuitem"
                    data-toolbar-action
                    :data-plugin-id="row.action.pluginId"
                    :data-action-id="row.action.id"
                    :data-action-kind="row.action.kind"
                    @click="onCompactAction(row.action)"
                  >
                    <PluginIcon v-if="row.action.icon" :icon="row.action.icon" :plugin-key="row.action.key" :size="15" />
                    <span>{{ row.action.title }}</span>
                    <span v-if="sessionActionBadgeOf(row.action) > 0" class="header-menu-badge">
                      {{ sessionActionBadgeOf(row.action) > 99 ? '99+' : sessionActionBadgeOf(row.action) }}
                    </span>
                  </button>
                </template>
                <div class="header-menu-sep" />
              </template>
              <button class="header-menu-item" type="button" role="menuitem" :disabled="forking" @click="forkCurrent">
                <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
                  <circle cx="6" cy="6" r="2" />
                  <circle cx="6" cy="18" r="2" />
                  <circle cx="18" cy="12" r="2" />
                  <path d="M6 8v8" />
                  <path d="M8 6h4a4 4 0 0 1 4 4v0" />
                </svg>
                <span>{{ forking ? '分叉中…' : '分叉' }}</span>
              </button>
              <button class="header-menu-item danger" type="button" role="menuitem" @click="closeSession">
                <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round">
                  <path d="M18 6L6 18M6 6l12 12" />
                </svg>
                <span>关闭会话</span>
              </button>
              <div v-if="headerMenuError" class="header-menu-error">{{ headerMenuError }}</div>
            </div>
          </div>
        </div>
      </div>
    </header>

    <!-- 会话内容区：桌面 [chat-main][rail][sidebar]；移动端关闭态 rail 悬浮右上角，展开态覆盖会话区 + rail 贴左 -->
    <div class="chat-body" :class="{ 'is-mobile': isMobile, 'sidebar-open': sidebarOpen }">
      <main class="chat-main">
        <MessageList
          :messages="sse.messages.value"
          :sending="isRunning"
          :agent-id="agentId"
          :session-id="sessionId"
          :file-attachments-by-msg="sse.fileAttachmentsByMsg.value"
          :has-more="sse.historyHasMore.value"
          :rewind-disabled="isRunning || rewinding"
          @rewind="rewindTo"
          :loading-older="sse.loadingOlder.value"
          :retrying="sse.retryStatus.value"
          @load-older="sse.loadOlder"
          @retry="(text: string, aid: string) => sse.retry(text, aid)"
          @dismiss-error="(id: string) => sse.clearError(id)"
        />
        <!-- 底部区（steer + 输入框）与消息列同宽、一起随 chat-main 居中收窄 -->
        <div class="chat-footer">
          <SteerSubBar
            :steering="sse.steeringQueue.value"
            @cancel="(index: number, text: string) => sse.cancelSteer(index, text)"
            @clear-all="sse.cancelSteer()"
          />
          <InputBox
            :session-id="sessionId"
            :agent-id="agentId"
            :disabled="!sse.connected.value"
            :sending="isRunning"
            :command-busy="commandBusy"
            :command-busy-label="commandBusyLabel"
            :draft="pendingEditorText"
            :attachments-uploader="attachments"
            @send="handleSend"
            @abort="sse.abort"
            @dispatch-command="(name: string, args: string) => sse.dispatchCommand(name, args)"
          />
        </div>
      </main>

      <!-- 悬浮 icon 列表：桌面透明布局 gutter；移动端关闭态悬浮右上角，展开态贴覆盖层左侧 -->
      <aside class="chat-rail" :class="{ 'rail-active': sidebarOpen }">
        <button
          class="rail-btn"
          :class="{ active: builtinTab === 'run' }"
          type="button"
          title="运行状态"
          @click="toggleBuiltinSidebar('run')"
        >
          <svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
            <path d="M3 12h4l2.5-6 4 12 2.5-6h5" />
          </svg>
        </button>
        <button
          class="rail-btn"
          :class="{ active: builtinTab === 'context' }"
          type="button"
          title="上下文"
          @click="toggleBuiltinSidebar('context')"
        >
          <svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
            <circle cx="12" cy="12" r="9" />
            <path d="M12 12V7" />
            <path d="M12 12l3.5 2" />
          </svg>
        </button>
        <button
          class="rail-btn"
          :class="{ active: builtinTab === 'info' }"
          type="button"
          title="会话信息"
          @click="toggleBuiltinSidebar('info')"
        >
          <svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
            <circle cx="12" cy="12" r="9" />
            <line x1="12" y1="16" x2="12" y2="12" />
            <line x1="12" y1="8" x2="12.01" y2="8" />
          </svg>
        </button>
        <!-- 插件槽位 chat.sidebar.right：一个 surface = 一个 rail 入口 + 一块面板容器 -->
        <button
          v-for="item in sidebarSurfaces"
          :key="item.surfaceKey"
          class="rail-btn"
          :class="{ active: activeSurface?.surfaceKey === item.surfaceKey }"
          type="button"
          :title="item.title"
          :aria-label="item.title"
          :data-plugin-id="item.pluginId"
          :data-surface-id="item.surfaceId"
          @click="toggleSidebarSurface(item)"
        >
          <PluginIcon
            v-if="item.icon && (isKnownRailIcon(item.icon) || isAssetRailIcon(item.icon))"
            :icon="item.icon"
            :plugin-key="item.key"
            :size="16"
          />
          <span v-else class="rail-plugin-mark">{{ item.title.slice(0, 1) }}</span>
        </button>
      </aside>

      <!-- 右侧停靠 sidebar（桌面挤压 / 移动端覆盖并保留左侧 icon 列表） -->
      <section
        v-if="sidebarOpen"
        class="chat-sidebar"
        :class="{ 'drawer-resizing': resizingSidebar }"
        :style="isMobile ? undefined : { width: effectiveSidebarWidth + 'px' }"
        @keydown.escape="closeSidebar"
      >
        <div
          v-if="!isMobile"
          class="drawer-resize"
          role="separator"
          aria-orientation="vertical"
          title="拖动调整宽度"
          @mousedown="startSidebarResize"
        />
        <header class="drawer-head">
          <span class="drawer-title">{{ drawerTitle }}</span>
          <div class="drawer-head-actions">
            <template v-if="!isMobile">
              <button
                class="drawer-mode-btn"
                :class="{ 'is-active': sidebarWidthMode === 'default' }"
                type="button"
                title="默认宽度"
                aria-label="默认宽度"
                :aria-pressed="sidebarWidthMode === 'default'"
                @click="setSidebarWidthMode('default')"
              >
                <svg viewBox="0 0 24 24" aria-hidden="true">
                  <rect x="3" y="4" width="18" height="16" rx="2" />
                  <path d="M15 4v16" />
                </svg>
              </button>
              <button
                class="drawer-mode-btn"
                :class="{ 'is-active': sidebarWidthMode === 'half' }"
                type="button"
                title="半屏宽度"
                aria-label="半屏宽度"
                :aria-pressed="sidebarWidthMode === 'half'"
                @click="setSidebarWidthMode('half')"
              >
                <svg viewBox="0 0 24 24" aria-hidden="true">
                  <rect x="3" y="4" width="18" height="16" rx="2" />
                  <path d="M12 4v16" />
                </svg>
              </button>
              <button
                class="drawer-mode-btn"
                :class="{ 'is-active': sidebarWidthMode === 'docked' }"
                type="button"
                title="最大停靠（对话最窄）"
                aria-label="最大停靠（对话最窄）"
                :aria-pressed="sidebarWidthMode === 'docked'"
                @click="setSidebarWidthMode('docked')"
              >
                <svg viewBox="0 0 24 24" aria-hidden="true">
                  <rect x="3" y="4" width="18" height="16" rx="2" />
                  <path d="M9 4v16" />
                </svg>
              </button>
              <button
                class="drawer-mode-btn"
                :class="{ 'is-active': sidebarWidthMode === 'full' }"
                type="button"
                title="完全展开"
                aria-label="完全展开"
                :aria-pressed="sidebarWidthMode === 'full'"
                @click="setSidebarWidthMode('full')"
              >
                <svg viewBox="0 0 24 24" aria-hidden="true">
                  <path d="M8 3H5a2 2 0 0 0-2 2v3M21 8V5a2 2 0 0 0-2-2h-3M16 21h3a2 2 0 0 0 2-2v-3M3 16v3a2 2 0 0 0 2 2h3" />
                </svg>
              </button>
              <span class="drawer-head-sep" aria-hidden="true" />
            </template>
            <button class="drawer-close" type="button" title="关闭" aria-label="关闭" @click="closeSidebar">
              <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2">
                <path d="M18 6L6 18M6 6l12 12" />
              </svg>
            </button>
          </div>
        </header>

        <SessionInfoModal
          v-if="builtinTab === 'info'"
          :session-id="sessionId"
          embedded
        />

        <div v-if="builtinTab === 'run'" class="drawer-body">
          <div class="drawer-row">
            <span class="drawer-key">状态</span>
            <span class="drawer-val" :class="sse.run.running.value ? 'val-running' : 'val-idle'">
              {{ sse.run.running.value ? '运行中' : '空闲' }}
            </span>
          </div>
          <div class="drawer-row">
            <span class="drawer-key">已用时</span>
            <span class="drawer-val">{{ formatDuration(sse.run.elapsedMs.value) }}</span>
          </div>
          <div class="drawer-row">
            <span class="drawer-key">待处理 steer</span>
            <span class="drawer-val">{{ sse.run.pendingSteer.value }}</span>
          </div>
          <div class="drawer-row">
            <span class="drawer-key">待处理 follow-up</span>
            <span class="drawer-val">{{ sse.run.pendingFollowUp.value }}</span>
          </div>
          <div class="drawer-sep" />
          <div class="drawer-row">
            <span class="drawer-key">最近用量</span>
            <span class="drawer-val">{{ lastUsage ? '有' : '—' }}</span>
          </div>
          <template v-if="lastUsage">
            <div class="drawer-row drawer-sub">
              <span class="drawer-key">input / output</span>
              <span class="drawer-val">{{ formatTokens(lastUsage.input) }} / {{ formatTokens(lastUsage.output) }}</span>
            </div>
            <div class="drawer-row drawer-sub">
              <span class="drawer-key">cache read / write</span>
              <span class="drawer-val">{{ formatTokens(lastUsage.cacheRead) }} / {{ formatTokens(lastUsage.cacheWrite) }}</span>
            </div>
          </template>
        </div>

        <div v-else-if="builtinTab === 'context'" class="drawer-body">
          <div class="drawer-row">
            <span class="drawer-key">已用上下文</span>
            <span class="drawer-val">{{ formatTokens(contextUsage?.tokens) }}</span>
          </div>
          <div class="drawer-row">
            <span class="drawer-key">窗口上限</span>
            <span class="drawer-val">{{ formatTokens(contextUsage?.contextWindow) }}</span>
          </div>
          <div class="drawer-row">
            <span class="drawer-key">占比</span>
            <span class="drawer-val">{{ contextUsage?.percent === null || contextUsage?.percent === undefined ? '—' : `${Math.round(contextUsage.percent)}%` }}</span>
          </div>
          <div class="drawer-bar">
            <div class="drawer-bar-fill" :style="{ width: `${Math.max(0, Math.min(100, contextUsage?.percent ?? 0))}%` }" />
          </div>
          <div class="drawer-note">百分比为 SDK 估算值；压缩（compaction）刚发生时可能暂为未知。</div>
        </div>

        <!-- 插件槽位 chat.sidebar.right：按 (pluginId, surfaceId) 精确挂载 -->
        <div
          v-else-if="activeSurface"
          class="drawer-body sidebar-plugin-body"
          :data-plugin-id="activeSurface.pluginId"
          :data-surface-id="activeSurface.surfaceId"
        >
          <SlotHost
            slot="chat.sidebar.right"
            :session-id="sessionId"
            :plugin-id="activeSurface.pluginId"
            :surface-id="activeSurface.surfaceId"
            :sidebar="activeSidebarContext ?? undefined"
          />
        </div>
      </section>
    </div>
  </div>
</template>

<style scoped>
/* 整体页面：占满视口，纵向 flex。
 * 注意：chat 页不走 AppShell（App.vue 里 isChatPage 分支直接渲染 router-view），
 * 所以没有 .app-main 提供确定高度 —— 这里必须用 100dvh 而不是 height:100%。
 * 字号基准比全局小一档 —— 消息内容（markdown-body 无显式 font-size）
 * 从这里继承，因此整体比全局小一档（16px → 15px）。 */
.chat-page {
  display: flex;
  flex-direction: column;
  height: 100dvh;
  min-height: 0;
  overflow: hidden;
  font-size: 15px;
  /* 用 --bg（页面背景）而不是 --surface：会话区不再是白卡片，
   * 而是与整页背景同一色 → 无边框、无阴影的“融为一体”效果。 */
  background: var(--bg, #f4f6f9);
  color: var(--text, #1a1a1a);
}

/* 顶部标题栏 —— 整页宽（背景/分隔线），内层 860 居中与内容列对齐 */
.chat-header {
  display: flex;
  align-items: center;
  flex-shrink: 0;
  width: 100%;
  height: 48px;
  padding: 0 16px;
  border-bottom: 1px solid var(--border, #e5e5e5);
  background: var(--surface, #ffffff);
}

/* 页头是页面级 chrome（不是会话内容）：横跨整页、左右贴边，
 * 不受内容列 860px 约束 —— 内容限宽只作用于消息列与输入框。 */
.header-inner {
  display: flex;
  align-items: center;
  justify-content: space-between;
  width: 100%;
}

/* 会话内容区：桌面三列 [chat-main][rail][chat-sidebar]（右栏挤压，消息列与输入区
 * 在 chat-main 内居中收窄）；移动端 sidebar 覆盖会话区（保留左侧 icon 列表）。
 * 限宽下沉到 MessageList 的 .messages-column 与 .chat-footer。 */
.chat-body {
  display: flex;
  flex-direction: row;
  flex: 1;
  min-height: 0;
  width: 100%;
  overflow: hidden;
  position: relative;
}

.chat-main {
  flex: 1 1 0;
  min-width: 0;
  min-height: 0;
  display: flex;
  flex-direction: column;
  overflow: hidden;
}

/* ── 右侧 icon 列表：悬浮样式（透明 gutter、无长条边框/背景栏） ──
 * 作为透明布局列位于 chat-main 与 chat-sidebar 之间；只占 34px gutter，
 * 图标栈默认半透明、hover/展开时变清晰。面板展开时随边界一起左移。 */
.chat-rail {
  width: 34px;
  flex: 0 0 34px;
  align-self: flex-start;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 4px;
  margin-top: 4px;
  padding: 8px 3px;
  border-radius: 10px;
  background: transparent;
  opacity: 0.38;
  transition: opacity 0.18s ease, background-color 0.18s ease, box-shadow 0.18s ease;
}

.chat-rail:hover,
.chat-rail.rail-active {
  opacity: 1;
  background: color-mix(in srgb, var(--surface, #fff) 78%, transparent);
  box-shadow: 0 2px 10px rgb(0 0 0 / 0.08);
}

.rail-plugin-mark {
  font-size: 12px;
  font-weight: 700;
  line-height: 1;
}

.rail-btn {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 28px;
  height: 28px;
  border: none;
  border-radius: 7px;
  background: transparent;
  color: var(--text-secondary, #6b7280);
  cursor: pointer;
  transition: background-color 0.15s, color 0.15s;
}

.rail-btn:hover {
  background: var(--surface-hover, #f3f4f6);
  color: var(--text, #111827);
}

.rail-btn.active {
  background: color-mix(in srgb, var(--accent, #3b82f6) 14%, transparent);
  color: var(--accent, #3b82f6);
}

/* ── 右侧停靠 sidebar（宿主渲染外框；插件只挂内容） ── */
.chat-sidebar {
  position: relative;
  flex: 0 0 auto;
  height: 100%;
  min-height: 0;
  display: flex;
  flex-direction: column;
  overflow: hidden;
  background: var(--surface, #fff);
  border-left: 1px solid var(--border, #e5e7eb);
}

/* Left-edge resize handle: a 6px strip straddling the sidebar border. */
.drawer-resize {
  position: absolute;
  top: 0;
  bottom: 0;
  left: -3px;
  width: 6px;
  cursor: col-resize;
  z-index: 2;
}

.drawer-resize:hover,
.chat-sidebar.drawer-resizing .drawer-resize {
  background: var(--accent, #3b82f6);
  opacity: 0.45;
}

.chat-sidebar.drawer-resizing {
  user-select: none;
}

.drawer-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  height: 42px;
  padding: 0 10px 0 14px;
  border-bottom: 1px solid var(--border, #e5e7eb);
  flex-shrink: 0;
}

.drawer-title {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 13px;
  font-weight: 650;
  color: var(--text, #111827);
}

.drawer-head-actions {
  flex: 0 0 auto;
  display: flex;
  align-items: center;
  gap: 2px;
}

.drawer-close,
.drawer-mode-btn {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 24px;
  height: 24px;
  padding: 0;
  border: none;
  border-radius: 6px;
  background: transparent;
  color: var(--text-secondary, #6b7280);
  cursor: pointer;
}

.drawer-close:hover,
.drawer-mode-btn:hover {
  background: var(--surface-hover, #f3f4f6);
  color: var(--text, #111827);
}

.drawer-mode-btn.is-active {
  background: var(--accent-soft, #e9efff);
  color: var(--accent, #3b82f6);
}

.drawer-mode-btn svg {
  width: 15px;
  height: 15px;
  display: block;
  fill: none;
  stroke: currentColor;
  stroke-width: 1.8;
  stroke-linecap: round;
  stroke-linejoin: round;
}

.drawer-head-sep {
  width: 1px;
  height: 16px;
  margin: 0 3px;
  background: var(--border, #e5e7eb);
}

.drawer-body {
  padding: 12px 14px;
  overflow-y: auto;
  font-size: 13px;
  flex: 1;
  min-height: 0;
}

.sidebar-plugin-body {
  padding: 12px 14px;
}

.drawer-row {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 12px;
  padding: 5px 0;
}

.drawer-key {
  color: var(--text-secondary, #6b7280);
  white-space: nowrap;
}

.drawer-val {
  color: var(--text, #111827);
  font-variant-numeric: tabular-nums;
  text-align: right;
}

.drawer-val.val-running { color: var(--accent, #2563eb); font-weight: 600; }
.drawer-val.val-idle { color: var(--text-secondary, #6b7280); }

.drawer-sub .drawer-key { font-size: 12px; padding-left: 8px; }
.drawer-sub .drawer-val { font-size: 12px; }

.drawer-sep {
  height: 1px;
  margin: 8px 0;
  background: var(--border, #e5e7eb);
}

.drawer-bar {
  height: 6px;
  margin: 10px 0 8px;
  border-radius: 999px;
  background: var(--surface-hover, #f3f4f6);
  overflow: hidden;
}

.drawer-bar-fill {
  height: 100%;
  border-radius: 999px;
  background: var(--accent, #3b82f6);
  transition: width 0.25s ease;
}

.drawer-note {
  font-size: 11.5px;
  line-height: 1.5;
  color: var(--text-secondary, #6b7280);
}

.chat-footer {
  width: 100%;
  /* 内容宽保持与消息列一致；padding 用于底部留白（含移动端 safe-area） */
  max-width: 888px;
  margin: 0 auto;
  padding: 0 14px calc(14px + env(safe-area-inset-bottom));
  flex-shrink: 0;
}

.header-left {
  display: flex;
  align-items: center;
  gap: 12px;
  min-width: 0;
  flex: 1;
}

.header-right {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-shrink: 0;
}

.header-tools {
  display: flex;
  align-items: center;
  gap: 2px;
  min-width: 0;
}

/* 标题块：标题在上、Agent 名在下（小字），整体占满 header 左侧可用宽度 */
.title-block {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  justify-content: center;
  gap: 1px;
  min-width: 0;
  flex: 1;
}

/* 会话名称 */
.title-display {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  max-width: 100%;
  min-width: 0;
  cursor: pointer;
  padding: 1px 8px;
  border-radius: 6px;
  transition: background-color 0.15s;
}

.title-display:hover {
  background: var(--surface-hover, #f5f5f5);
}

.title-text {
  font-size: 14px;
  font-weight: 600;
  line-height: 1.25;
  color: var(--text, #1a1a1a);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  min-width: 0;
  max-width: 100%;
}

.title-hint {
  font-size: 11px;
  color: var(--text-secondary, #666);
  opacity: 0;
  transition: opacity 0.15s;
  flex-shrink: 0;
}

.title-display:hover .title-hint {
  opacity: 1;
}

.title-input {
  font-size: 14px;
  font-weight: 600;
  color: var(--text, #1a1a1a);
  padding: 2px 8px;
  border: 1px solid var(--accent, #3b82f6);
  border-radius: 6px;
  outline: none;
  background: var(--surface, #ffffff);
  width: 100%;
  min-width: 0;
  max-width: 300px;
}

/* Agent 名称：标题下方的小字（无胶囊背景，尽量不占空间） */
.agent-name {
  font-size: 10.5px;
  line-height: 1.2;
  color: var(--text-tertiary, #657188);
  padding: 0 8px;
  max-width: 100%;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

/* 连接状态点 */
.status-dot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
}

.status-dot.connected {
  background: #10b981;
}

.status-dot.disconnected {
  background: #ef4444;
}

/* Session Info 按钮 */
.info-btn {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 32px;
  height: 32px;
  border: none;
  border-radius: 6px;
  background: transparent;
  color: var(--text-secondary, #666);
  cursor: pointer;
  transition: all 0.15s;
}

.info-btn:hover {
  background: var(--surface-hover, #f5f5f5);
  color: var(--text, #1a1a1a);
}

/* 关闭按钮 */
.close-btn {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 32px;
  height: 32px;
  border: none;
  border-radius: 6px;
  background: transparent;
  color: var(--text-secondary, #666);
  cursor: pointer;
  transition: all 0.15s;
}

.close-btn:hover {
  background: var(--surface-hover);
  color: var(--text);
}

/* ── 顶栏动作菜单（⋯）────────────────────────────────────────────────── */
.header-menu-wrap {
  position: relative;
}

.header-menu {
  position: absolute;
  top: calc(100% + 6px);
  right: 0;
  z-index: 60;
  min-width: 168px;
  padding: 4px;
  border: 1px solid var(--border);
  border-radius: var(--radius-md);
  background: var(--surface-raised);
  box-shadow: var(--shadow-raised, 0 10px 28px rgb(0 0 0 / 0.18));
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.header-menu-item {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  padding: 7px 9px;
  border: none;
  border-radius: 7px;
  background: transparent;
  color: var(--text);
  font-size: 13px;
  text-align: left;
  cursor: pointer;
}

.header-menu-item:hover:not(:disabled) {
  background: var(--surface-hover);
}

.header-menu-item:disabled {
  opacity: 0.55;
  cursor: default;
}

.header-menu-item.danger:hover {
  background: var(--danger-soft);
  color: var(--danger);
}

.header-menu-controls {
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding: 2px 2px 5px;
}

.header-menu-control-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 5px 7px;
  font-size: 12.5px;
  color: var(--text);
}

.header-menu-label {
  flex: none;
  font-size: 12px;
  color: var(--text-secondary);
}

.header-menu-sep {
  height: 1px;
  margin: 4px 0;
  background: var(--border-subtle);
}

.header-menu-error {
  padding: 6px 9px 4px;
  color: var(--danger, #ef4444);
  font-size: 12px;
  line-height: 1.4;
}

.header-menu-group-title {
  padding: 6px 9px 2px;
  font-size: 11px;
  font-weight: 600;
  letter-spacing: 0.03em;
  text-transform: uppercase;
  color: var(--text-tertiary, #9ca3af);
}

.header-menu-badge {
  margin-left: auto;
  min-width: 16px;
  padding: 0 5px;
  border-radius: 999px;
  background: var(--danger-soft, #fee2e2);
  color: var(--danger, #b91c1c);
  font-size: 11px;
  line-height: 16px;
  text-align: center;
}

@media (max-width: 768px) {
  .chat-header {
    padding: 0 10px;
  }

  .header-right {
    gap: 4px;
  }

  .chat-footer {
    max-width: 100%;
    padding: 0 10px calc(12px + env(safe-area-inset-bottom));
  }

  /* 移动端关闭态：icon 列表悬浮在会话区右上角（与旧样式一致，不占顶栏按钮）。
   * 点击图标后 sidebar 全宽覆盖会话区，icon 列表贴到覆盖层左侧。 */
  .chat-body.is-mobile .chat-rail {
    display: flex;
    position: absolute;
    top: 8px;
    right: 6px;
    left: auto;
    bottom: auto;
    z-index: 20;
    width: 34px;
    flex: none;
    margin: 0;
    padding: 4px 3px;
    align-self: auto;
    border-radius: 10px;
    opacity: 0.78;
  }

  .chat-body.is-mobile.sidebar-open .chat-rail {
    display: flex;
    position: absolute;
    top: 0;
    bottom: 0;
    left: 0;
    right: auto;
    z-index: 32;
    width: 34px;
    flex: none;
    margin: 0;
    padding: 10px 3px;
    align-self: auto;
    border-radius: 0;
    opacity: 1;
    background: transparent;
    box-shadow: none;
    overflow-y: auto;
  }

  .chat-body.is-mobile .chat-sidebar {
    position: absolute;
    inset: 0;
    z-index: 30;
    width: auto !important;
    padding-left: 34px;
    border-left: 0;
    box-shadow: 0 0 28px rgb(0 0 0 / 0.16);
  }

  .chat-body.is-mobile .chat-sidebar .drawer-resize {
    display: none;
  }

  .title-block {
    gap: 0;
  }

  .title-text {
    max-width: 100%;
  }

  .title-hint {
    display: none;
  }

  .agent-name {
    font-size: 10px;
  }
}
</style>