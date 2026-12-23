<script setup lang="ts">
/**
 * 过程组外的独立工具块：插件 toolCard 声明 `fold: 'never'` 时由 processGroup
 * 拆出过程组直接渲染（默认内置工具卡不声明、保持可折叠）。
 */
import { computed } from 'vue';
import PluginToolCard from './tool-blocks/PluginToolCard.vue';
import { resolveToolBlock } from './tool-blocks';
import { ruleFor } from './tool-blocks/pluginToolCards';
import type { ToolDisplayItem } from './processGroup';
import { requestFilePreview } from '../../plugins/filePreview';

const props = defineProps<{
  block: ToolDisplayItem;
  sessionId?: string;
}>();

const rule = computed(() => ruleFor(props.block.tc.name));
const replaceRule = computed(() => (rule.value && rule.value.mode === 'replace' ? rule.value : undefined));
const binding = computed(() => resolveToolBlock(props.block.tc.name));

function openFile(path: string) {
  void requestFilePreview({ sessionId: props.sessionId, path });
}
</script>

<template>
  <div class="standalone-tool-block" :data-tool="block.tc.name" data-fold="never">
    <PluginToolCard
      v-if="replaceRule"
      :rule="replaceRule"
      :call="block.tc"
      :streaming="block.streaming"
      :session-id="sessionId"
    />
    <component
      v-else
      :is="binding.component"
      :call="block.tc"
      :streaming="block.streaming"
      :label="binding.label"
      @open-file="openFile"
    />
  </div>
</template>

<style scoped>
.standalone-tool-block {
  clear: both;
  padding: 2px 0 4px;
}
</style>
