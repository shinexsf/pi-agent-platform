<script setup lang="ts">
/**
 * R12 用户消息气泡替换宿主。
 *
 * 只有会话返回了 `messageRenderers`（target=user-bubble）时才渲染本组件；
 * 无插件注册时 MessageItem 保持原有 `.message-user-bubble` 默认样式不变。
 */
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import type { WithPlugin } from '@pi-agent-platform/api-types';
import type { MessageRendererRegistration } from '@shinexsf/pi-plugin-types';
import type { PluginMessageRendererContext } from '@shinexsf/pi-plugin-types/web';
import { parseSystemEvent } from './systemEvent';
import type { MessageDTO } from '@pi-agent-platform/shared-types';
import { mountMessageRenderer } from '../../plugins/host';

const props = defineProps<{
  rule: WithPlugin<MessageRendererRegistration>;
  message: MessageDTO;
  fileAttachments?: Array<{ attId: string; name: string; type: string }>;
  sessionId?: string;
}>();

const hostEl = ref<HTMLElement | null>(null);
let cleanup: (() => void) | null = null;
let disposed = false;

/** 与默认气泡一致：剥离 `<file ...>...</file>` 信封标签。 */
function stripFileTags(content: string): string {
  return content.replace(/\s*<file\s[^>]*>[^<]*<\/file>\s*/g, ' ').trim();
}

function buildSnapshot(): PluginMessageRendererContext['snapshot'] {
  const target = props.rule.target;
  if (target === 'system-event') {
    const parsed = parseSystemEvent(props.message.content ?? '');
    return {
      id: props.message.id,
      raw: props.message.content ?? '',
      attrs: parsed?.attrs ?? {},
      ...(parsed?.kind ? { kind: parsed.kind } : {}),
      ...(parsed?.source ? { source: parsed.source } : {}),
      ...(parsed?.name ? { name: parsed.name } : {}),
      ...(parsed?.fired ? { fired: parsed.fired } : {}),
      ...(parsed?.run ? { run: parsed.run } : {}),
      ...(parsed?.instruction !== undefined ? { instruction: parsed.instruction } : {}),
      ...(parsed?.data !== undefined ? { data: parsed.data } : {}),
      ...(typeof props.message.timestamp === 'number' ? { timestamp: props.message.timestamp } : {}),
    };
  }
  if (target === 'custom-message') {
    const content = props.message.content ?? '';
    return {
      id: props.message.id,
      customType: props.message.customType ?? 'custom',
      content,
      text: stripFileTags(content),
      ...(props.message.details !== undefined ? { details: props.message.details } : {}),
      images: (props.message.images ?? []).map((img) => ({ ...img })),
      ...(typeof props.message.timestamp === 'number' ? { timestamp: props.message.timestamp } : {}),
    };
  }
  return {
    id: props.message.id,
    content: props.message.content ?? '',
    text: stripFileTags(props.message.content ?? ''),
    images: (props.message.images ?? []).map((img) => ({ ...img })),
    fileAttachments: (props.fileAttachments ?? []).map((file) => ({ ...file })),
    ...(typeof props.message.timestamp === 'number' ? { timestamp: props.message.timestamp } : {}),
  };
}

async function mount(): Promise<void> {
  cleanup?.();
  cleanup = null;
  if (!hostEl.value) return;
  hostEl.value.innerHTML = '';
  const unmount = await mountMessageRenderer(hostEl.value, props.rule, {
    sessionId: props.sessionId,
    snapshot: buildSnapshot(),
  });
  if (disposed) {
    unmount();
    return;
  }
  cleanup = unmount;
}

const mountKey = computed(() =>
  JSON.stringify({
    rule: [props.rule.pluginId, props.rule.key, props.rule.id, props.rule.entry, props.rule.target, props.rule.match ?? ''],
    sessionId: props.sessionId,
    messageId: props.message.id,
    content: props.message.content ?? '',
    images: props.message.images ?? [],
    files: props.fileAttachments ?? [],
    customType: props.message.customType ?? '',
    details: props.message.details,
    timestamp: props.message.timestamp,
  }),
);

onMounted(() => {
  void mount();
});
watch(mountKey, () => {
  void mount();
});
onBeforeUnmount(() => {
  disposed = true;
  cleanup?.();
  cleanup = null;
});
</script>

<template>
  <div
    ref="hostEl"
    class="plugin-user-bubble-host"
    :data-renderer-id="rule.id"
    :data-plugin-id="rule.pluginId"
  />
</template>

<style scoped>
.plugin-user-bubble-host {
  display: flex;
  flex-direction: column;
  align-items: flex-end;
  min-width: 0;
  max-width: 80%;
}
</style>
