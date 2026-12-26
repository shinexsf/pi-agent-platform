<script setup lang="ts">
/**
 * Chat input box (per D8 + C1/C2/C3/C4/C5/C6).
 *
 * Layout (per user feedback):
 *   - Outer wrapper with #26282C rounded border (light box around input + toolbar)
 *   - Pill row on top (image attachments with × button — clicking × removes
 *     both the pill AND the corresponding marker from the textarea text)
 *   - Textarea on top of pill row
 *   - Toolbar on bottom: left zone (attach → plugins expanding right) + right zone (plugins expanding left → steer/send)
 *   - Top edge of wrapper is draggable to resize height (CSS resize: vertical)
 *   - Steer button (⚡) only visible when agent is working (sending=true)
 *
 * Image attachments:
 *   - paste on textarea -> upload via `attachmentsUploader.uploadImage` -> cache by id
 *   - drag & drop -> same path
 *   - "+" button opens hidden file input -> same path
 *   - pill above carries × that strips the marker from textarea text
 *   - on send(): emit text (with markers) + cache snapshot
 */

import { ref, onMounted, onUnmounted, nextTick, computed, watch } from 'vue'
import type { SlashCommand, ModelInfo } from '../../composables/useSSE'
import { useSSE } from '../../composables/useSSE'
import type { UploadedAttachment } from '../../composables/useAttachments'
import SlashCommandMenu from './SlashCommandMenu.vue'
import ImagePill from './ImagePill.vue'
import SlotHost from '../plugin/SlotHost.vue'

/**
 * Builtin slash commands — hard-coded fallback so Enter on `/session` / `/hotkeys`
 * etc. executes even when the commands cache hasn't loaded yet (fetch in flight or
 * failed). Must stay in sync with the server's PLACEHOLDER_BUILTIN_COMMANDS.
 */
const BUILTIN_COMMAND_META: Record<string, { description?: string; argumentHint?: string }> = {
  model: { description: 'Select model', argumentHint: '<provider/model>' },
  thinking: { description: 'Set thinking level', argumentHint: '<level>' },
  name: { description: 'Set session display name', argumentHint: '<name>' },
  session: { description: 'Show session info and stats' },
  compact: { description: 'Manually compact the session context' },
  hotkeys: { description: 'Show all keyboard shortcuts' },
}

const props = defineProps<{
  sessionId: string
  agentId: string
  disabled?: boolean
  sending: boolean
  /**
   * 外部草稿（change: session-tree-and-fork）。分支面板「改这句重发」把文本塞进来，
   * 用户改完再发 —— 这就是 pi `/tree` 的语义（leaf 已挪到该消息的 parent）。
   */
  draft?: string
  /** Slash command currently running (owned by ChatView's SSE state; e.g. /compact). */
  commandBusy?: boolean
  commandBusyLabel?: string
  /** Per-tab attachment handler injected by App.vue (Option A — cache 直传). */
  attachmentsUploader: {
    uploadImage: (file: File) => Promise<UploadedAttachment | null>
    forget: (id: string) => void
    clear: () => void
    listForSend: () => UploadedAttachment[]
  }
}>()

const emit = defineEmits<{
  send: [message: string, attachedImages: Array<{ mimeType: string; data: string }>]
  abort: []
  dispatchCommand: [name: string, args: string]
}>()

// Subscribed via useSSE().registerContextHandler (commands + models + session fields).
// SlashCommandMenu subscribes itself and doesn't need props from this component.
const sse = useSSE({ sessionId: props.sessionId })
const commands = computed<SlashCommand[]>(() => sse.contextCache.value?.commands ?? [])
/** A slash command is running (e.g. /compact) — keep input busy & block duplicates. */
const commandBusy = computed(() => Boolean(props.commandBusy))
const commandBusyLabel = computed(() => props.commandBusyLabel || '执行中…')

// ── Resize handle (drag top edge to change height) ──
const MIN_H = 84
const MAX_H = 360
const wrapperHeight = ref<number | null>(null)
let dragStartY = 0
let dragStartH = 0
let dragging = false

function onResizeMouseDown(e: MouseEvent) {
  if (!wrapperEl.value) return
  dragging = true
  dragStartY = e.clientY
  dragStartH = wrapperEl.value.getBoundingClientRect().height
  document.addEventListener('mousemove', onResizeMouseMove)
  document.addEventListener('mouseup', onResizeMouseUp)
  e.preventDefault()
}
function onResizeMouseMove(e: MouseEvent) {
  if (!dragging) return
  const newH = Math.min(MAX_H, Math.max(MIN_H, dragStartH + (dragStartY - e.clientY)))
  wrapperHeight.value = newH
}
function onResizeMouseUp() {
  dragging = false
  document.removeEventListener('mousemove', onResizeMouseMove)
  document.removeEventListener('mouseup', onResizeMouseUp)
}
onUnmounted(() => {
  document.removeEventListener('mousemove', onResizeMouseMove)
  document.removeEventListener('mouseup', onResizeMouseUp)
})

// ── Trigger overlays state ──
const slashOpen = ref(false)
const slashFilter = ref('')
const slashStart = ref(0)
const slashIndex = ref(0)
const atOpen = ref(false)
const atFilter = ref('')
const atStart = ref(0)
const atIndex = ref(0)

function onInput(e: Event) {
  const ta = e.target as HTMLTextAreaElement
  // Sync v-model manually (we use :value + @input instead of v-model
  // to guarantee onInput runs even when v-model is the only binding).
  input.value = ta.value
  const value = ta.value
  const caret = ta.selectionStart ?? value.length

  // Slash command trigger: ONLY at line start (position 0 of input, or right
  // after a newline). Mirrors old plugin's `RawEditorInputArea.kt:188-190`
  // `(slashIdx == 0 || before[slashIdx - 1] == '\n')`. The previous `^|\s`
  // also fired on mid-line spaces, which caused false pops when users typed
  // things like `see /tmp/foo` or wrote a URL.
  const slashMatch = /(?:^|\n)\/([\w-]*)$/.exec(value.slice(0, caret))
  if (slashMatch && slashMatch[1] !== undefined) {
    slashOpen.value = true
    slashFilter.value = slashMatch[1]
    slashStart.value = caret - slashMatch[1].length - 1
    atOpen.value = false
    return
  }
  // @ trigger: any @ followed by non-@/non-space up to caret
  const atMatch = /@([^@\s]*)$/.exec(value.slice(0, caret))
  if (atMatch && atMatch[1] !== undefined) {
    atOpen.value = true
    atFilter.value = atMatch[1]
    atStart.value = caret - atMatch[1].length - 1
    slashOpen.value = false
    return
  }
  slashOpen.value = false
  atOpen.value = false
}

function applySlashCommand(cmd: SlashCommand, mode: 'complete' | 'execute' = 'execute') {
  slashOpen.value = false
  const complete = () => {
    const before = input.value.slice(0, slashStart.value)
    const after = input.value.slice(slashStart.value + 1 + slashFilter.value.length)
    input.value = before + `/${cmd.name} ` + after
    nextTick(() => textareaEl.value?.focus())
  }
  // Tab: always just complete into the box (user then types args, presses Enter).
  if (mode === 'complete') {
    complete()
    return
  }
  // Enter / click: no-arg commands execute immediately; arg commands complete.
  if (!cmd.argumentHint) {
    input.value = ''
    emit('dispatchCommand', cmd.name, '')
    nextTick(() => textareaEl.value?.focus())
    return
  }
  complete()
}

function applyFilePath(label: string, relativePath: string) {
  const before = input.value.slice(0, atStart.value)
  const after = input.value.slice(atStart.value + 1 + atFilter.value.length)
  const insertion = `@${relativePath} `
  input.value = before + insertion + after
  atOpen.value = false
  nextTick(() => textareaEl.value?.focus())
}

function send() {
  if (commandBusy.value) return
  const text = input.value.trim()
  if (!text) return

  // Slash-command fast-path: if the input is an exact known command (/name or
  // /name args), execute it instead of sending it to the model. This fixes the
  // "Tab-complete then Enter sends /session as a user prompt" bug — after Tab
  // the menu is closed (slashOpen=false) so the old code fell through to send().
  const m = /^\/([\w:-]+)(?:\s+([\s\S]*))?$/.exec(text)
  if (m && m[1]) {
    const name = m[1]
    const args = m[2] ?? ''
    // Prefer the live cache; fall back to hard-coded builtins so `/session` works
    // even before commandsCache has loaded (or if its fetch failed).
    const cmd = (commands.value ?? []).find((c) => c.name === name)
    const meta = cmd ?? BUILTIN_COMMAND_META[name]
    if (meta) {
      if (!meta.argumentHint || args) {
        // No-arg command, or args already typed → execute immediately
        input.value = ''
        emit('dispatchCommand', name, args)
        nextTick(() => textareaEl.value?.focus())
        return
      }
      // Has argumentHint but no args typed → keep text in box so the user can
      // type args (do NOT send it to the model as a user prompt)
      textareaEl.value?.focus()
      return
    }
  }

  // Option A — collect a snapshot of cached attachments and emit them along
  // with the message text (see design.md "F3 实现选型"). After emit, both the
  // pill row AND the upstream useAttachments.cache are cleared.
  const attached = props.attachmentsUploader.listForSend()
  // Only pass image attachments for optimistic preview — non-image files render via file card
  const attachedImages = attached
    .filter((a) => a.mimeType.startsWith('image/'))
    .map((a) => ({ mimeType: a.mimeType, data: a.dataB64 }))
  emit('send', text, attachedImages)

  // Clear pill render state + textarea content + upstream cache. Wrapping the
  // Map reassignment in a fresh Map() forces Vue ref reactivity (Vue 3 doesn't
  // track Map mutation in-place; reassigning the ref is the supported pattern).
  attachments.value = new Map()
  props.attachmentsUploader.clear()
  input.value = ''
}

function abortSend() {
  emit('abort')
}

function sendSteer() {
  if (commandBusy.value) return
  const text = input.value.trim()
  if (!text) return

  // Same as send() but for steer messages while agent is working
  const attached = props.attachmentsUploader.listForSend()
  const attachedImages = attached
    .filter((a) => a.mimeType.startsWith('image/'))
    .map((a) => ({ mimeType: a.mimeType, data: a.dataB64 }))
  emit('send', text, attachedImages)

  // Clear state
  attachments.value = new Map()
  props.attachmentsUploader.clear()
  input.value = ''
  nextTick(() => textareaEl.value?.focus())
}

function onKeyDown(e: KeyboardEvent) {
  // ── Menu open: navigation keys first ──
  if (slashOpen.value) {
    const cmds = filteredSlashCommands()
    const maxIdx = Math.max(0, cmds.length - 1)
    if (e.key === 'ArrowDown') {
      slashIndex.value = Math.min(maxIdx, slashIndex.value + 1)
      e.preventDefault(); e.stopPropagation(); return
    }
    if (e.key === 'ArrowUp') {
      slashIndex.value = Math.max(0, slashIndex.value - 1)
      e.preventDefault(); e.stopPropagation(); return
    }
    if (e.key === 'Enter') {
      e.preventDefault(); e.stopPropagation()
      const cmds = filteredSlashCommands()
      const cmd = cmds[slashIndex.value]
      if (cmd) applySlashCommand(cmd, 'execute')
      return
    }
    if (e.key === 'Tab') {
      e.preventDefault(); e.stopPropagation()
      const cmds = filteredSlashCommands()
      const cmd = cmds[slashIndex.value]
      if (cmd) applySlashCommand(cmd, 'complete')
      return
    }
    if (e.key === 'Escape') {
      slashOpen.value = false
      e.preventDefault(); e.stopPropagation(); return
    }
  }
  if (atOpen.value) {
    if (e.key === 'ArrowDown') {
      atIndex.value = atIndex.value + 1
      e.preventDefault(); e.stopPropagation(); return
    }
    if (e.key === 'ArrowUp') {
      atIndex.value = Math.max(0, atIndex.value - 1)
      e.preventDefault(); e.stopPropagation(); return
    }
    if (e.key === 'Enter' || e.key === 'Tab') {
      e.preventDefault(); e.stopPropagation()
      window.dispatchEvent(new CustomEvent('__ide_pick_at', { detail: atIndex.value }))
      return
    }
    if (e.key === 'Escape') {
      atOpen.value = false
      e.preventDefault(); e.stopPropagation(); return
    }
  }

  // Image attachment shortcut: pressing Backspace when the caret is right
  // after a `[pi-attachment:att_xxx]` marker (with optional trailing whitespace)
  // deletes the WHOLE marker text in one keystroke. The matching pill above
  // the textarea disappears too because we remove the cache + pill Map rows
  // for the same id. This is a UX shortcut to "press Delete once to remove
  // an image attachment" without committing the user to finding both the
  // marker text inside the input AND the × on the pill row.
  if (e.key === 'Backspace') {
    const ta = textareaEl.value
    if (ta) {
      const cursor = ta.selectionStart ?? 0
      const end = ta.selectionEnd ?? 0
      if (cursor === end) {
        const before = ta.value.slice(0, cursor)
        // Match <file attId="..."> tag followed by optional trailing whitespace.
        const m = before.match(/<file\s[^>]*attId="(att_[a-f0-9]{12})"[^>]*>[^<]*<\/file>\s*$/)
        if (m && m[1] && m[0]) {
          e.preventDefault()
          e.stopPropagation()
          const id = m[1]
          const spanLen = m[0].length
          const newText = ta.value.slice(0, cursor - spanLen) + ta.value.slice(cursor)
          input.value = newText
          // Drop pill + upstream cache.
          attachments.value.delete(id)
          attachments.value = new Map(attachments.value)
          props.attachmentsUploader.forget(id)
          nextTick(() => {
            const next = cursor - spanLen
            ta.setSelectionRange(next, next)
          })
          return
        }
      }
    }
  }

  // Default: Enter sends (or steers if agent is working)
  if (e.key === 'Enter' && !e.shiftKey) {
    e.preventDefault()
    if (commandBusy.value) return
    if (props.sending) {
      sendSteer()  // Agent is working, send as steer message
    } else {
      send()       // Agent is idle, send normally
    }
    return
  }
}

// ── Pill row (image attachments) ──
// Each pill on × → strips the corresponding marker from textarea text + removes
// from the upstream cache.
const attachments = ref(new Map<string, UploadedAttachment>())

function removePill(id: string) {
  attachments.value.delete(id)
  attachments.value = new Map(attachments.value)
  props.attachmentsUploader.forget(id)
  // Strip the <file> tag from textarea text. Match the tag plus surrounding whitespace.
  const escaped = '<file\\s[^>]*attId="' + id + '"[^>]*>[^<]*<\\/file>'
  input.value = input.value
    .replace(new RegExp(`\\s*${escaped}\\s*`, 'g'), ' ')
    .trimStart()
}

// Close menu on global click outside textarea / menu
function filteredSlashCommands(): SlashCommand[] {
  const f = slashFilter.value.toLowerCase()
  const all = allKnownCommands()
  if (!f) return all
  return all.filter((c: SlashCommand) => c.name.toLowerCase().startsWith(f) || c.name.toLowerCase().includes(f))
}

function allKnownCommands(): SlashCommand[] {
  const cached = commands.value ?? []
  const names = new Set(cached.map((c) => c.name))
  const builtins: SlashCommand[] = Object.entries(BUILTIN_COMMAND_META).map(([name, meta]) => ({
    name,
    description: meta.description ?? '',
    argumentHint: meta.argumentHint,
    source: 'builtin' as const,
  }))
  return [...cached, ...builtins.filter((b) => !names.has(b.name))]
}

function onGlobalClick(e: MouseEvent) {
  if (!slashOpen.value && !atOpen.value) return
  if (textareaEl.value && (e.target === textareaEl.value || textareaEl.value.contains(e.target as Node))) return
  slashOpen.value = false
  atOpen.value = false
}

// ── Image attachments: paste / drop / file picker ──
//
// Each path lands files through props.attachmentsUploader.uploadImage(file),
// which uploads server-side + caches a base64 row. On success we insert a
// `<file attId="...">` tag into the textarea at the caret (surrounded
// by whitespace) — worker parses these tags and resolves attachments.
// We do NOT inline the base64 in the textarea (would blow
// up text + lose the size cap); the pill above is the visual representation,
// the marker is the protocol handle.
const input = ref('')

// 外部草稿 → 输入框（并聚焦）。用 watch 而不是初始值：面板是异步回填的。
watch(
  () => props.draft,
  (text) => {
    if (!text) return
    input.value = text
    nextTick(() => {
      const el = textareaEl.value
      if (!el) return
      el.focus()
      el.setSelectionRange(text.length, text.length)
      el.style.height = 'auto'
      el.style.height = `${el.scrollHeight}px`
    })
  },
)
const textareaEl = ref<HTMLTextAreaElement | null>(null)
const wrapperEl = ref<HTMLElement | null>(null)

async function ingestFiles(files: FileList | File[]) {
  for (const f of Array.from(files)) {
    const entry = await props.attachmentsUploader.uploadImage(f)
    if (!entry) continue
    attachments.value.set(entry.id, entry)
    // Force reactivity on Map mutation.
    attachments.value = new Map(attachments.value)
    // Insert <file> tag into textarea at caret. Always wrap with whitespace on
    // both sides so the tag never glues to user prose.
    const ta = textareaEl.value
    const marker = entry.fileTag
    if (ta) {
      const start = ta.selectionStart ?? input.value.length
      const end = ta.selectionEnd ?? start
      const leading = start > 0 && input.value[start - 1] !== ' ' ? ' ' : ''
      const trailing = input.value[start] !== ' ' ? ' ' : ''
      input.value =
        input.value.slice(0, start) + leading + marker + trailing + input.value.slice(end)
      nextTick(() => {
        const caret = start + leading.length + marker.length + trailing.length
        ta.focus()
        ta.setSelectionRange(caret, caret)
      })
    } else {
      // No DOM ref (e.g., mounted-on-client but not yet). Just append at end.
      input.value = `${input.value} ${marker}`.trimStart()
    }
  }
}

function onPaste(e: ClipboardEvent) {
  const items = e.clipboardData?.items
  if (!items || items.length === 0) return
  const files: File[] = []
  for (let i = 0; i < items.length; i++) {
    const it = items[i]
    if (it && it.kind === 'file') {
      const f = it.getAsFile()
      if (f) files.push(f)
    }
  }
  if (files.length > 0) {
    e.preventDefault()
    void ingestFiles(files)
    // Plain text paste still lands: browser inserts text only when no files
    // match. Trade-off: a paste with BOTH images + text drops the text.
    // Acceptable for v1.
  }
}

function onDrop(e: DragEvent) {
  if (!e.dataTransfer) return
  const files = Array.from(e.dataTransfer.files)
  if (files.length > 0) {
    e.preventDefault()
    void ingestFiles(files)
  }
}

function onDragOver(e: DragEvent) {
  if (e.dataTransfer?.types.includes('Files')) e.preventDefault()
}

function onPickerChange(e: Event) {
  const inputEl = e.target as HTMLInputElement
  if (!inputEl.files) return
  void ingestFiles(inputEl.files)
  inputEl.value = '' // allow re-selecting same file
}

const fileInputEl = ref<HTMLInputElement | null>(null)

onMounted(() => {
  textareaEl.value?.focus()
  window.addEventListener('click', onGlobalClick)
})
onUnmounted(() => {
  window.removeEventListener('click', onGlobalClick)
})
</script>

<template>
  <div
    ref="wrapperEl"
    class="input-wrapper"
    :class="{ 'is-busy': commandBusy }"
    :style="wrapperHeight ? { height: wrapperHeight + 'px' } : undefined"
    @dragover="onDragOver"
    @drop="onDrop"
  >
    <!-- Slash command menu overlay (Teleport to body to escape overflow:hidden) -->
    <Teleport v-if="slashOpen" to="body">
      <SlashCommandMenu
        :session-id="sessionId"
        :filter="slashFilter"
        :selected-index="slashIndex"
        :anchor-el="textareaEl"
        @select="applySlashCommand"
        @close="slashOpen = false"
        @index-change="(i: number) => { slashIndex = i }"
      />
    </Teleport>
    <!-- File search menu overlay (Teleport to body) -->
    <Teleport v-if="atOpen" to="body">
      <FileSearchMenu
        :filter="atFilter"
        :selected-index="atIndex"
        :anchor-el="textareaEl"
        @select="applyFilePath"
        @close="atOpen = false"
      />
    </Teleport>

    <!-- Attachment pills (above the textarea). Each row carries an ×. -->
    <div v-if="attachments.size > 0" class="input-pills">
      <ImagePill
        v-for="att in Array.from(attachments.values())"
        :key="att.id"
        :attachment="att"
        @remove="removePill"
      />
    </div>

    <textarea
      ref="textareaEl"
      :value="input"
      class="input-textarea"
      :disabled="disabled"
      placeholder="发消息…"
      title="Enter 发送，Shift+Enter 换行，粘贴/拖入附件"
      rows="2"
      @input="onInput"
      @paste="onPaste"
      @keydown="onKeyDown"
    />

    <div
      class="input-resize-handle"
      aria-hidden="true"
      @mousedown="onResizeMouseDown"
    />

    <div class="input-toolbar">
      <div class="toolbar-left">
        <button
          class="toolbar-icon-btn attach-btn"
          type="button"
          title="Attach image (PNG/JPEG/GIF/WebP, ≤ 25 MB)"
          aria-label="Attach file"
          :disabled="attachmentsUploader ? undefined : true"
          @click="fileInputEl?.click()"
        >
          <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20.5 11.5 12 20a4.5 4.5 0 0 1-6.4-6.4l8.9-8.9a3 3 0 0 1 4.3 4.3l-8.9 8.9a1.5 1.5 0 0 1-2.2-2.2l8.2-8.2"/></svg>
        </button>
        <input
          ref="fileInputEl"
          type="file"
          multiple
          hidden
          @change="onPickerChange"
        />

        <!-- R9 平台槽位：chat.composer.left（插件左侧功能区，向右扩展） -->
        <SlotHost
          class="composer-slot composer-slot--left"
          :class="{ 'is-disabled': disabled || sending }"
          slot="chat.composer.left"
          :session-id="sessionId"
        />
      </div>

      <div class="toolbar-right">
        <!-- R9 平台槽位：chat.composer.right（插件右侧功能区，向左扩展） -->
        <SlotHost
          class="composer-slot composer-slot--right"
          :class="{ 'is-disabled': disabled || sending }"
          slot="chat.composer.right"
          :session-id="sessionId"
        />
        <!-- Busy state for a running slash command (e.g. /compact): duplicate submits blocked -->
        <button
          v-if="commandBusy"
          class="command-busy-btn"
          type="button"
          disabled
          :aria-label="commandBusyLabel"
          :title="commandBusyLabel"
          data-probe="command-busy-btn"
        >
          <span class="command-busy-spinner" aria-hidden="true" />
          <span>{{ commandBusyLabel }}</span>
        </button>
        <!-- Steer button: only visible when agent is working -->
        <button
          v-if="!commandBusy && sending"
          class="steer-btn"
          type="button"
          data-tooltip="Send steer message (Enter)"
          title="Send steer message (Enter)"
          aria-label="Send steer message"
          @click="sendSteer"
        >
          <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M13 2.5 4.5 13.5H10l-1 8 8.5-11H12z"/></svg>
        </button>
        <button
          v-if="!commandBusy && sending"
          class="abort-btn"
          type="button"
          title="Stop agent"
          aria-label="Stop agent"
          @click="abortSend"
        >
          <svg viewBox="0 0 24 24" width="13" height="13" aria-hidden="true"><rect x="6.5" y="6.5" width="11" height="11" rx="2.2" fill="currentColor"/></svg>
        </button>
        <button
          v-else-if="!commandBusy"
          class="send-btn"
          type="button"
          :disabled="disabled || !input.trim()"
          title="Send (Enter)"
          aria-label="Send message"
          @click="send"
        >
          <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 19V5M6 11l6-6 6 6"/></svg>
        </button>
      </div>
    </div>
  </div>
</template>

<style scoped>
.input-wrapper {
  position: relative;
  /* 方案 A+B：细描边圆角卡片 + 轻浮层次（柔和投影 + 工具条 hairline 分隔）。 */
  background: var(--surface);
  border: 1px solid var(--border-strong);
  border-radius: 12px;
  box-shadow: var(--shadow-soft);
  overflow: hidden;
  max-height: 360px;
  display: flex;
  flex-direction: column;
  flex-shrink: 0;
  transition: border-color 0.12s, box-shadow 0.12s;
}
.input-wrapper:hover {
  border-color: color-mix(in srgb, var(--accent) 28%, var(--border-strong));
}
.input-wrapper:focus-within {
  border-color: var(--accent);
  box-shadow: 0 0 0 3px color-mix(in srgb, var(--accent) 12%, transparent), var(--shadow-soft);
}

.input-pills {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
  padding: 6px 8px 0;
  /* sit just above the textarea, scroll horizontally if many pills */
  max-width: 100%;
  overflow-x: auto;
}

.input-textarea {
  flex: 1;
  width: 100%;
  min-height: 50px; /* ~2 lines @ 20px line-height */
  padding: 9px 12px 2px;
  border: none;
  outline: none;
  background: transparent;
  color: var(--text);
  font-family: inherit;
  font-size: 13.5px;
  line-height: 1.5;
  resize: none;
  overflow-y: auto;
  display: block;
}

.input-textarea::placeholder {
  color: var(--text-tertiary);
}

.input-textarea:disabled {
  opacity: 0.5;
}

/* No inline chip styles — committed back to plain markers in textarea.
 * Use Array.from(values()) in v-for (avoid .values() iterator reactivity gap). */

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

.input-resize-handle {
  position: absolute;
  top: 0;
  left: 0;
  right: 0;
  height: 4px;
  cursor: ns-resize;
  background: transparent;
  z-index: 2;
}

.input-toolbar {
  display: flex;
  align-items: center;
  padding: 4px 9px 6px 10px;
  flex-shrink: 0;
  gap: 8px;
}

.toolbar-left {
  display: flex;
  align-items: center;
  gap: 6px;
  flex: 1;
  min-width: 0;
}

.toolbar-right {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-shrink: 0;
}

/* 平台槽位由 SlotHost 根节点承载 class：空时不占位；禁用态由宿主统一控制 */
.composer-slot {
  display: inline-flex;
  align-items: center;
  gap: 4px;
}
.composer-slot:empty {
  display: none;
}
.composer-slot.is-disabled {
  opacity: 0.55;
  pointer-events: none;
}
/* 移动端不再隐藏 composer 槽位（插件以紧凑图标按钮展示） */
@media (max-width: 768px) {
  .composer-slot {
    gap: 2px;
  }
}

.toolbar-icon-btn {
  background: transparent;
  border: none;
  color: var(--text-tertiary);
  cursor: pointer;
  font-size: 15px;
  flex: 0 0 auto;
  width: 28px;
  height: 28px;
  padding: 0;
  display: grid;
  place-items: center;
  border-radius: 7px;
  line-height: 1;
}
.toolbar-icon-btn svg {
  display: block;
}
.toolbar-icon-btn:hover {
  background: var(--surface-hover);
  color: var(--text);
}

.input-toolbar-spacer {
  display: none;
}

.send-btn,
.abort-btn,
.steer-btn {
  border: none;
  cursor: pointer;
  border-radius: 8px;
  flex-shrink: 0;
  display: grid;
  place-items: center;
  padding: 0;
}

.send-btn svg,
.abort-btn svg,
.steer-btn svg {
  display: block;
}

.send-btn {
  width: 28px;
  height: 28px;
  background: var(--accent);
  color: #fff;
}

.send-btn:hover:not(:disabled) {
  background: var(--accent-hover);
}

.send-btn:disabled {
  background: var(--surface-hover);
  color: var(--text-tertiary);
  cursor: not-allowed;
}

.abort-btn {
  width: 28px;
  height: 28px;
  color: var(--danger);
  background: var(--danger-soft);
}

.steer-btn {
  width: 28px;
  height: 28px;
  color: var(--accent);
  background: var(--accent-soft);
  position: relative;
}
.input-wrapper.is-busy {
  border-color: var(--accent);
  box-shadow: 0 0 0 2px color-mix(in srgb, var(--accent) 10%, transparent);
}
.command-busy-btn {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 28px;
  padding: 0 9px;
  border: 1px solid var(--accent);
  border-radius: 8px;
  background: var(--accent-soft);
  color: var(--accent-ink);
  font-size: 11.5px;
  font-weight: 600;
  cursor: default;
  flex-shrink: 0;
}
.command-busy-spinner {
  width: 10px;
  height: 10px;
  border-radius: 50%;
  border: 2px solid color-mix(in srgb, var(--accent) 28%, transparent);
  border-top-color: var(--accent);
  animation: command-busy-spin 0.9s linear infinite;
}
@keyframes command-busy-spin {
  to { transform: rotate(360deg); }
}

.steer-btn:hover::after {
  content: attr(data-tooltip);
  position: absolute;
  bottom: calc(100% + 8px);
  right: 0;
  background: var(--surface);
  color: var(--text-secondary);
  border: 1px solid var(--border);
  padding: 2px 6px;
  border-radius: 3px;
  font-size: 11px;
  white-space: nowrap;
  z-index: 1000;
  pointer-events: none;
}
</style>
