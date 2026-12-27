<script setup lang="ts">
/**
 * APP 与桌面 — 系统级 APP / 桌面相关配置区（v1：默认入口 defaultRoute）。
 *
 * 默认入口写入 `~/.pi/server/config.json` 的 `defaultRoute`，打开 `/`（`/web/`）
 * 时由 `DefaultEntryView` 读取并跳转；空值 = 未设置（回退 `/agents`）。
 * 后续桌面/窗口相关开关也会放在这一区。
 */
import { computed, onMounted, ref } from 'vue';
import { toast } from '../../composables/useFeedback';
import InfoTip from '../../components/ui/InfoTip.vue';
import { pluginPages, pluginPagePath, refreshPluginPages } from '../../plugins/pages';

const defaultRoute = ref('');
const loading = ref(true);
const saving = ref(false);

const builtinRoots = [
  { value: '/agents', label: 'Agents (/agents)' },
  { value: '/sessions', label: 'Sessions (/sessions)' },
  { value: '/config', label: '配置 (/config)' },
];

/**
 * 默认入口候选**只列根页面**：
 * - 内置 `/agents` `/sessions` `/config`
 * - 插件根页：无 `parent`，且自身路径不是任何其他页面（内置或插件）的子路径
 *   （排除 `/app-probe/child`、`/config/app-probe` 这类子页）
 * - 当前值不在候选里时保留一项（不丢自定值）
 */
const defaultRouteOptions = computed(() => {
  const options: Array<{ value: string; label: string }> = builtinRoots.map((o) => ({ ...o }));
  const seen = new Set(options.map((o) => o.value));
  const allPaths = new Set(options.map((o) => o.value));
  for (const page of pluginPages.value) {
    if (page.directory || !page.label) continue;
    const path = pluginPagePath(page);
    if (path.startsWith('/')) allPaths.add(path);
  }
  const isUnderOtherPage = (path: string): boolean =>
    [...allPaths].some(
      (other) => other !== path && path.startsWith(other === '/' ? '/' : `${other}/`),
    );
  for (const page of pluginPages.value) {
    if (page.directory || !page.label || page.parent) continue;
    const path = pluginPagePath(page);
    if (!path.startsWith('/') || seen.has(path) || isUnderOtherPage(path)) continue;
    seen.add(path);
    options.push({
      value: path,
      label: `${page.label} (${path})${page.chrome === 'none' ? ' · 无壳页' : ''}`,
    });
  }
  if (defaultRoute.value && !seen.has(defaultRoute.value)) {
    options.push({ value: defaultRoute.value, label: `${defaultRoute.value}（当前值）` });
  }
  return options;
});

onMounted(async () => {
  await loadData();
});

async function loadData(): Promise<void> {
  loading.value = true;
  try {
    const [serverRes] = await Promise.all([
      fetch('/api/config/server'),
      refreshPluginPages(),
    ]);
    const serverCfg = serverRes.ok
      ? ((await serverRes.json()) as { defaultRoute?: unknown })
      : {};
    defaultRoute.value = typeof serverCfg.defaultRoute === 'string' ? serverCfg.defaultRoute : '';
  } catch (err) {
    console.error('Failed to load app/desktop settings:', err);
    toast('加载 APP 与桌面设置失败', 'error');
  } finally {
    loading.value = false;
  }
}

async function saveSettings(): Promise<void> {
  saving.value = true;
  try {
    const res = await fetch('/api/config/server', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ defaultRoute: defaultRoute.value || '' }),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    toast('默认入口已保存', 'success');
  } catch (err) {
    toast('保存失败: ' + (err as Error).message, 'error');
  } finally {
    saving.value = false;
  }
}
</script>

<template>
  <div class="app-desktop-settings" data-testid="app-desktop-settings">
    <h2 class="page-title">APP 与桌面</h2>

    <div v-if="loading" class="loading">加载中...</div>

    <div v-else class="settings-form">
      <p class="section-desc">
        系统级 APP / 桌面相关配置。打开根路径 <code>/</code>（<code>/web/</code>）时跳转到下面选择的默认入口；后续桌面与窗口相关开关也会放在这一区。
      </p>

      <div class="form-group">
        <label class="field-label-line" for="default-route-select">
          默认入口
          <InfoTip
            text="打开站点根路径（/ → /web/）时自动跳转到的根页面；写入 ~/.pi/server/config.json 的 defaultRoute。空值 = 未设置（回退 /agents）。候选只列根页面。"
            :width="360"
          />
        </label>
        <select
          id="default-route-select"
          v-model="defaultRoute"
          class="form-select"
          data-testid="default-route-select"
        >
          <option value="">-- 未设置（回退 /agents） --</option>
          <option v-for="opt in defaultRouteOptions" :key="opt.value" :value="opt.value">
            {{ opt.label }}
          </option>
        </select>
      </div>

      <div class="form-actions">
        <button
          class="btn btn-primary"
          type="button"
          data-testid="default-route-save"
          :disabled="saving"
          @click="saveSettings"
        >
          {{ saving ? '保存中...' : '保存设置' }}
        </button>
      </div>
    </div>
  </div>
</template>

<style scoped>
.app-desktop-settings {
  max-width: 1240px;
  margin: 0 auto;
  width: 100%;
}

.page-title {
  font-size: 1.25rem;
  font-weight: 600;
  color: var(--text);
  margin-bottom: 24px;
}

.loading {
  color: var(--text-secondary);
  padding: 40px;
  text-align: center;
}

.settings-form {
  display: flex;
  flex-direction: column;
  gap: 16px;
}

.section-desc {
  margin: 0;
  padding: 12px 14px;
  border: 1px solid var(--border);
  border-radius: 8px;
  background: var(--surface-subtle);
  color: var(--text-secondary);
  font-size: 0.85rem;
  line-height: 1.65;
}

.section-desc code {
  font-family: var(--font-mono);
  font-size: 0.8rem;
  color: var(--text);
}

.form-group {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.form-group label {
  font-size: 0.9rem;
  font-weight: 500;
  color: var(--text);
}

.field-label-line {
  display: inline-flex;
  align-items: center;
  gap: 6px;
}

.form-select {
  width: 100%;
  padding: 10px 12px;
  border: 1px solid var(--border);
  border-radius: 6px;
  font-size: 0.9rem;
  background: var(--bg);
  color: var(--text);
}

.form-select:focus {
  outline: none;
  border-color: var(--accent);
}

.form-select:disabled {
  opacity: 0.5;
}

.form-actions {
  padding-top: 16px;
  border-top: 1px solid var(--border);
}

.btn {
  padding: 8px 16px;
  border: none;
  border-radius: 6px;
  font-size: 0.9rem;
  font-weight: 500;
  cursor: pointer;
  transition: all 150ms ease;
}

.btn-primary {
  background: var(--accent);
  color: white;
}

.btn-primary:hover {
  opacity: 0.9;
}

.btn:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

@media (max-width: 767px) {
  .app-desktop-settings {
    max-width: none;
  }

  .form-select {
    min-height: 36px;
    font-size: 14px;
  }
}
</style>
