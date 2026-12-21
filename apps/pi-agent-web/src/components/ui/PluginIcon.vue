<script setup lang="ts">
/**
 * 插件 UI 图标（`PluginIconRef`）：平台 AppIcon 名，或 `asset:<web 相对 .svg>`。
 *
 * `asset:` 引用通过现有插件资产路由 `/plugins/<key>/web/<file>` 加载，用 CSS mask +
 * `currentColor` 渲染，自动跟随文字颜色与明暗主题；单色 SVG 任意不透明描边/填充均可
 * （mask 取 alpha）。资产路径在服务端注册时已校验存在且不越界。
 */
import { computed } from 'vue';
import AppIcon from './AppIcon.vue';

const props = withDefaults(
  defineProps<{
    icon?: string;
    pluginKey?: string;
    size?: number;
  }>(),
  { size: 16 },
);

const isAsset = computed(() => typeof props.icon === 'string' && props.icon.startsWith('asset:'));

const assetStyle = computed(() => {
  const rel = (props.icon ?? '').slice('asset:'.length).trim().replace(/^\/+/, '');
  const encoded = rel.split('/').map((part) => encodeURIComponent(part)).join('/');
  const url = `url("/plugins/${encodeURIComponent(props.pluginKey ?? '')}/web/${encoded}")`;
  const px = `${props.size}px`;
  return {
    width: px,
    height: px,
    backgroundColor: 'currentColor',
    WebkitMaskImage: url,
    maskImage: url,
    WebkitMaskSize: px,
    maskSize: px,
  };
});
</script>

<template>
  <span
    v-if="isAsset && pluginKey"
    class="plugin-icon-asset"
    aria-hidden="true"
    :style="assetStyle"
  />
  <AppIcon v-else-if="icon && !isAsset" :name="icon" :size="size" />
</template>

<style scoped>
.plugin-icon-asset {
  display: block;
  flex: 0 0 auto;
  -webkit-mask-position: center;
  mask-position: center;
  -webkit-mask-repeat: no-repeat;
  mask-repeat: no-repeat;
  -webkit-mask-mode: alpha;
  mask-mode: alpha;
}
</style>
