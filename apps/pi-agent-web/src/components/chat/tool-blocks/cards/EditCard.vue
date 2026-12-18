<!--
  EditCard — `edit` tool: diff-style body (removed lines in red with `-`, added
  lines in green with `+`) plus the file path in the header.
-->
<script setup lang="ts">
import { computed } from 'vue'
import ToolCard from '../ToolCard.vue'
import { argString, countLines } from '../format'
import type { ToolBlockProps } from '../types'

const props = defineProps<ToolBlockProps>()
const emit = defineEmits<{ 'open-file': [path: string] }>()

interface EditPair {
  oldText: string
  newText: string
}

const path = computed(() => {
  const p = argString(props.call.args, 'path')
  return p || argString(props.call.args, 'file_path')
})

/**
 * pi 1.x 的 edit 参数形状是 `{ path, edits: [{ oldText, newText }] }`（一次调用可带多
 * 个不相交的替换）。旧模型/旧版本还会发顶层 `{ oldText, newText }`，个别模型把
 * `edits` 发成 JSON 字符串或单个对象 —— 全部归一化成数组。只读顶层 oldText/newText
 * 会让新形状的卡片恒显示 -0 +0。
 */
const edits = computed<EditPair[]>(() => {
  const args = props.call.args ?? {}
  const out: EditPair[] = []
  const pushPair = (value: unknown) => {
    if (!value || typeof value !== 'object') return
    const v = value as { oldText?: unknown; newText?: unknown }
    if (typeof v.oldText === 'string' && typeof v.newText === 'string') {
      out.push({ oldText: v.oldText, newText: v.newText })
    }
  }
  let raw: unknown = args.edits
  if (typeof raw === 'string') {
    try {
      raw = JSON.parse(raw)
    } catch {
      raw = undefined
    }
  }
  if (Array.isArray(raw)) {
    for (const item of raw) pushPair(item)
  } else if (raw && typeof raw === 'object') {
    pushPair(raw)
  }
  if (out.length === 0) pushPair(args)
  return out
})

const removedLines = computed(() =>
  edits.value.reduce((n, e) => n + countLines(e.oldText), 0),
)
const addedLines = computed(() =>
  edits.value.reduce((n, e) => n + countLines(e.newText), 0),
)

/** Plain line diff: every removed line, then every added line, per edit pair. */
const rows = computed(() => {
  const out: Array<{ sign: '-' | '+' | ' '; text: string }> = []
  edits.value.forEach((edit, index) => {
    if (index > 0) out.push({ sign: ' ', text: '' })
    for (const line of edit.oldText.split('\n')) out.push({ sign: '-', text: line })
    for (const line of edit.newText.split('\n')) out.push({ sign: '+', text: line })
  })
  return out
})
</script>

<template>
  <ToolCard :call="call" :streaming="streaming" :label="label">
    <template #summary>
      <button class="path-link" type="button" @click.stop="emit('open-file', path)">
        {{ path || '(no path)' }}
      </button>
    </template>
    <template #preview>-{{ removedLines }} +{{ addedLines }}</template>
    <template #body>
      <pre v-if="rows.length > 0" class="diff"><span
        v-for="(row, i) in rows"
        :key="i"
        :class="row.sign === '-' ? 'del' : row.sign === '+' ? 'add' : 'gap'"
      >{{ row.sign }} {{ row.text }}
</span></pre>
      <div v-else class="empty">(no edits)</div>
    </template>
    <template #foot>
      <span class="del">-{{ removedLines }}</span>
      <span class="add">+{{ addedLines }}</span>
    </template>
  </ToolCard>
</template>

<style scoped>
.path-link {
  background: none;
  border: 0;
  padding: 0;
  font-family: var(--font-mono);
  font-size: 12px;
  color: var(--accent);
  cursor: pointer;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  max-width: 100%;
}

.diff {
  margin: 0;
  max-height: 340px;
  overflow: auto;
  white-space: pre-wrap;
  word-break: break-word;
}

.del {
  color: var(--danger);
}

.add {
  color: var(--success);
}

.gap {
  display: block;
  height: 8px;
}

.empty {
  color: var(--text-tertiary);
}
</style>
