/**
 * 顶栏动作统一运行时（R11 Phase 2）。
 *
 * 管理页 global（`/api/extensions` 的 headerActions）与会话页 session
 * （`/api/sessions/:id/extensions` 的 headerActions）共用同一套动作模型 / 渲染 / 浮层：
 * - navigate / panel / modal / command / menu
 * - `command` 走入口模块的 `run(host)`；panel / modal 走 `mount(el, host)`
 * - 宿主统一管理面板 / sheet / modal / 菜单定位、单实例、点外 / Esc 关闭、角标轮询
 * - 完全 DOM 逃逸允许：插件可自己操作 document / 浮层；宿主不设沙箱
 */

import {
  onBeforeUnmount,
  onMounted,
  ref,
  shallowRef,
  watch,
  type Ref,
  type ShallowRef,
} from 'vue';
import type { RegistryToolbarActionDTO, WithPlugin } from '@pi-agent-platform/api-types';
import type { ToolbarActionDefinition } from '@shinexsf/pi-plugin-types';
import {
  createPluginHost,
  importPluginModule,
  loadGlobalExtensions,
  runPluginCommand,
} from './host';

/** 带来源插件的统一动作记录（global DTO 与 session WithPlugin 同形）。 */
export type ToolbarActionRecord = ToolbarActionDefinition & { pluginId: string; key: string };

const BADGE_POLL_MS = 60_000;

/** 顶栏一次性拉到的管理页动作清单（响应式：插件启停后 `refresh()` 即可）。 */
const actions: ShallowRef<RegistryToolbarActionDTO[]> = shallowRef([]);
/** 角标计数：`<pluginId>:<actionId>` → count。 */
const badges = shallowRef<Record<string, number>>({});

export const headerActions = actions;
export const headerBadges = badges;

/** 当前打开的宿主浮层 action key（`<pluginId>:<actionId>`）；没有则 null。 */
export const activeToolbarActionKey = shallowRef<string | null>(null);

function badgeKey(pluginId: string, actionId: string): string {
  return `${pluginId}:${actionId}`;
}

async function fetchBadgeCounts(list: ToolbarActionRecord[]): Promise<Record<string, number>> {
  const next: Record<string, number> = {};
  await Promise.allSettled(
    list
      .filter((a) => a.badge?.endpoint)
      .map(async (a) => {
        const url = `/api/p/${a.key}${a.badge!.endpoint}`;
        try {
          const res = await fetch(url);
          if (!res.ok) return;
          const body = (await res.json()) as { count?: unknown };
          const count = typeof body.count === 'number' ? body.count : 0;
          if (count > 0) next[badgeKey(a.pluginId, a.id)] = count;
        } catch {
          // 角标失败静默（不阻断顶栏）
        }
      }),
  );
  return next;
}

/** 拉一次管理页动作清单并刷新角标。 */
export async function refreshHeaderActions(): Promise<void> {
  try {
    const body = await loadGlobalExtensions(true);
    actions.value = body.disabledByFlag ? [] : (body.headerActions ?? []);
  } catch (err) {
    console.warn('[plugin] refresh header actions failed', err);
    actions.value = [];
  }
  badges.value = await fetchBadgeCounts(actions.value);
}

/** 拉一轮角标（只问声明了 `badge.endpoint` 的动作）。 */
export async function refreshBadges(): Promise<void> {
  badges.value = await fetchBadgeCounts(actions.value);
}

/** 给任意动作列表做角标轮询（会话页用；全局侧由 useHeaderActions 自己管）。 */
export function useActionBadges(actionsRef: Ref<ToolbarActionRecord[]>): {
  badges: Ref<Record<string, number>>;
  badgeOf: (action: { pluginId: string; id: string }) => number;
  refresh: () => Promise<void>;
} {
  const map = ref<Record<string, number>>({});
  async function refresh(): Promise<void> {
    map.value = await fetchBadgeCounts(actionsRef.value);
  }
  let timer: number | undefined;
  onMounted(() => {
    void refresh();
    timer = window.setInterval(() => void refresh(), BADGE_POLL_MS);
  });
  onBeforeUnmount(() => {
    if (timer) window.clearInterval(timer);
  });
  watch(actionsRef, () => {
    void refresh();
  });
  return {
    badges: map,
    badgeOf: (action) => map.value[badgeKey(action.pluginId, action.id)] ?? 0,
    refresh,
  };
}

// ---------- 浮层（panel / sheet / modal 单实例） ----------

interface OpenOverlay {
  key: string;
  root: HTMLElement;
  dispose: () => void;
}

let openOverlay: OpenOverlay | null = null;

function closeOverlay(): void {
  const current = openOverlay;
  if (!current) return;
  openOverlay = null;
  activeToolbarActionKey.value = null;
  try {
    current.dispose();
  } catch (err) {
    console.warn('[plugin] toolbar overlay dispose failed', err);
  }
  current.root.remove();
}

/** 关掉当前宿主浮层（路由跳转 / 组件卸载 / 外部调用）。 */
export async function closeHeaderPanel(): Promise<void> {
  closeOverlay();
}

function shellHeader(title: string, close: () => void): HTMLElement {
  const head = document.createElement('div');
  head.className = 'plugin-action-shell-head';
  const titleEl = document.createElement('span');
  titleEl.className = 'plugin-action-shell-title';
  titleEl.textContent = title;
  const closeBtn = document.createElement('button');
  closeBtn.type = 'button';
  closeBtn.className = 'plugin-action-shell-close';
  closeBtn.title = '关闭';
  closeBtn.setAttribute('aria-label', '关闭');
  closeBtn.textContent = '✕';
  closeBtn.addEventListener('click', close);
  head.append(titleEl, closeBtn);
  return head;
}

async function mountActionContent(
  bodyEl: HTMLElement,
  action: ToolbarActionRecord,
  sessionId: string | undefined,
  key: string,
  isDisposed: () => boolean,
): Promise<() => void> {
  try {
    const mod = await importPluginModule(action.pluginId, action.key, action.component!);
    if (isDisposed()) return () => {};
    const cleanup = mod.mount(
      bodyEl,
      createPluginHost({ pluginId: action.pluginId, key: action.key, sessionId }),
    );
    return () => {
      if (typeof cleanup === 'function') cleanup();
    };
  } catch (err) {
    if (!isDisposed()) {
      bodyEl.textContent = `插件 ${action.pluginId} 加载失败`;
      bodyEl.classList.add('plugin-action-panel--error');
      console.error('[plugin] toolbar action mount failed', action.pluginId, key, err);
    }
    return () => {};
  }
}

function openAnchoredPanel(
  action: ToolbarActionRecord,
  anchor: HTMLElement,
  sessionId: string | undefined,
  key: string,
): void {
  const root = document.createElement('div');
  root.className = 'plugin-action-panel plugin-action-panel--anchored';
  root.dataset.pluginId = action.pluginId;
  root.dataset.actionId = action.id;
  root.dataset.actionKind = action.kind;
  document.body.appendChild(root);

  const rect = anchor.getBoundingClientRect();
  const width = Math.min(420, Math.max(220, window.innerWidth - 24));
  root.style.width = `${width}px`;
  const left = Math.min(Math.max(8, rect.right - width), Math.max(8, window.innerWidth - width - 8));
  const top = rect.bottom + 6;
  root.style.left = `${left}px`;
  root.style.top = `${top}px`;
  root.style.maxHeight = `${Math.max(160, window.innerHeight - top - 12)}px`;

  let disposed = false;
  let cleanup: () => void = () => {};
  const close = (): void => {
    if (disposed) return;
    disposed = true;
    try {
      cleanup();
    } catch (err) {
      console.warn('[plugin] toolbar panel cleanup failed', err);
    }
    root.remove();
  };
  openOverlay = { key, root, dispose: close };
  activeToolbarActionKey.value = key;
  void mountActionContent(root, action, sessionId, key, () => disposed).then((fn) => {
    if (disposed) {
      fn();
      return;
    }
    cleanup = fn;
  });
}

function openSheet(
  action: ToolbarActionRecord,
  sessionId: string | undefined,
  key: string,
): void {
  const overlay = document.createElement('div');
  overlay.className = 'plugin-action-overlay plugin-action-sheet-overlay';
  const sheet = document.createElement('div');
  sheet.className = 'plugin-action-sheet';
  sheet.dataset.pluginId = action.pluginId;
  sheet.dataset.actionId = action.id;
  sheet.dataset.actionKind = action.kind;

  let disposed = false;
  let cleanup: () => void = () => {};
  const close = (): void => {
    if (disposed) return;
    disposed = true;
    try {
      cleanup();
    } catch (err) {
      console.warn('[plugin] toolbar sheet cleanup failed', err);
    }
    overlay.remove();
  };
  const body = document.createElement('div');
  body.className = 'plugin-action-shell-body';
  sheet.append(shellHeader(action.title, close), body);
  overlay.appendChild(sheet);
  overlay.addEventListener('mousedown', (e) => {
    if (e.target === overlay) close();
  });
  document.body.appendChild(overlay);
  openOverlay = { key, root: overlay, dispose: close };
  activeToolbarActionKey.value = key;
  void mountActionContent(body, action, sessionId, key, () => disposed).then((fn) => {
    if (disposed) {
      fn();
      return;
    }
    cleanup = fn;
  });
}

function openModal(
  action: ToolbarActionRecord,
  sessionId: string | undefined,
  key: string,
): void {
  const overlay = document.createElement('div');
  overlay.className = 'plugin-action-overlay plugin-action-modal-overlay';
  const modal = document.createElement('div');
  modal.className = 'plugin-action-modal';
  modal.dataset.pluginId = action.pluginId;
  modal.dataset.actionId = action.id;
  modal.dataset.actionKind = action.kind;

  let disposed = false;
  let cleanup: () => void = () => {};
  const close = (): void => {
    if (disposed) return;
    disposed = true;
    try {
      cleanup();
    } catch (err) {
      console.warn('[plugin] toolbar modal cleanup failed', err);
    }
    overlay.remove();
  };
  const body = document.createElement('div');
  body.className = 'plugin-action-shell-body';
  modal.append(shellHeader(action.title, close), body);
  overlay.appendChild(modal);
  overlay.addEventListener('mousedown', (e) => {
    if (e.target === overlay) close();
  });
  document.body.appendChild(overlay);
  openOverlay = { key, root: overlay, dispose: close };
  activeToolbarActionKey.value = key;
  void mountActionContent(body, action, sessionId, key, () => disposed).then((fn) => {
    if (disposed) {
      fn();
      return;
    }
    cleanup = fn;
  });
}

export interface ToolbarActionOptions {
  scope: 'global' | 'session';
  sessionId?: string;
  /** 内联触发点元素；panel 用它做锚定定位。 */
  anchor?: HTMLElement | null;
  /** 从 overflow / 紧凑菜单触发时 panel 不锚定，改为 sheet。 */
  placement?: 'anchor' | 'sheet';
}

/** 执行 / 切换一个顶栏动作（所有入口共用：内联按钮、菜单项、overflow 行）。 */
export async function executeToolbarAction(
  action: ToolbarActionRecord,
  options: ToolbarActionOptions,
): Promise<void> {
  const key = badgeKey(action.pluginId, action.id);
  if (action.kind === 'navigate') {
    if (options.scope === 'session') {
      console.warn('[plugin] session toolbar action cannot navigate', action.pluginId, action.id);
      return;
    }
    closeOverlay();
    if (!action.path) return;
    const { navigate } = await import('../router-navigate');
    navigate(action.path);
    return;
  }
  if (action.kind === 'command') {
    closeOverlay();
    if (!action.component) return;
    try {
      await runPluginCommand(action.pluginId, action.key, action.component, options.sessionId);
    } catch (err) {
      console.error('[plugin] toolbar command failed', action.pluginId, action.id, err);
      const host = createPluginHost({
        pluginId: action.pluginId,
        key: action.key,
        sessionId: options.sessionId,
      });
      const msg = err instanceof Error ? err.message : String(err);
      host.ui.toast(`插件动作「${action.title}」失败：${msg}`, 'error');
    }
    return;
  }
  if (action.kind === 'menu') return;
  if (action.kind === 'custom') {
    closeOverlay();
    if (!action.component) return;
    openSheet(action, options.sessionId, key);
    return;
  }

  if (openOverlay?.key === key) {
    closeOverlay();
    return;
  }
  closeOverlay();

  if (action.kind === 'modal') {
    openModal(action, options.sessionId, key);
    return;
  }
  if (action.kind === 'panel') {
    if (options.placement === 'sheet' || !options.anchor) {
      openSheet(action, options.sessionId, key);
    } else {
      openAnchoredPanel(action, options.anchor, options.sessionId, key);
    }
  }
}

/** 面板外层点击 / Esc 关闭（在组件里挂一次即可）。 */
export function installPanelDismiss(): () => void {
  const onKey = (e: KeyboardEvent): void => {
    if (e.key === 'Escape') closeOverlay();
  };
  const onClick = (e: MouseEvent): void => {
    const target = e.target as HTMLElement | null;
    if (!target) return;
    if (
      target.closest('[data-toolbar-action]') ||
      target.closest('.plugin-action-panel') ||
      target.closest('.plugin-action-modal') ||
      target.closest('.plugin-action-sheet') ||
      target.closest('.plugin-action-overlay')
    ) {
      return;
    }
    closeOverlay();
  };
  document.addEventListener('keydown', onKey);
  document.addEventListener('mousedown', onClick);
  return () => {
    document.removeEventListener('keydown', onKey);
    document.removeEventListener('mousedown', onClick);
  };
}

export interface ToolbarOverflowRow {
  key: string;
  kind: 'label' | 'item';
  title: string;
  action?: ToolbarActionRecord;
}

/**
 * 把动作列表摊平为 overflow 菜单行：`menu` 展开成一层子项（title 作为分组标题），
 * 其余动作原样作为可执行行。
 */
export function flattenToolbarActions(list: ToolbarActionRecord[]): ToolbarOverflowRow[] {
  const rows: ToolbarOverflowRow[] = [];
  for (const action of list) {
    if (action.kind === 'menu') {
      if (action.title) {
        rows.push({
          key: `label:${action.pluginId}:${action.id}`,
          kind: 'label',
          title: action.title,
        });
      }
      for (const item of action.items ?? []) {
        const child: ToolbarActionRecord = {
          pluginId: action.pluginId,
          key: action.key,
          id: `${action.id}:${item.id}`,
          title: item.title,
          icon: item.icon,
          kind: item.kind,
          path: item.path,
          component: item.component,
        };
        rows.push({
          key: `item:${action.pluginId}:${child.id}`,
          kind: 'item',
          title: item.title,
          action: child,
        });
      }
      continue;
    }
    rows.push({
      key: `item:${action.pluginId}:${action.id}`,
      kind: 'item',
      title: action.title,
      action,
    });
  }
  return rows;
}

/** 组件里用的组合式封装：挂载时拉清单 + 起角标轮询，卸载时清干净。 */
export function useHeaderActions(): {
  actions: ShallowRef<RegistryToolbarActionDTO[]>;
  badges: ShallowRef<Record<string, number>>;
  activeKey: ShallowRef<string | null>;
  badgeOf: (action: { pluginId: string; id: string }) => number;
} {
  let timer: number | undefined;
  let uninstall: (() => void) | undefined;

  onMounted(() => {
    void refreshHeaderActions();
    timer = window.setInterval(() => void refreshBadges(), BADGE_POLL_MS);
    uninstall = installPanelDismiss();
  });
  onBeforeUnmount(() => {
    if (timer) window.clearInterval(timer);
    uninstall?.();
    closeOverlay();
  });

  return {
    actions,
    badges,
    activeKey: activeToolbarActionKey,
    badgeOf: (action) => badges.value[badgeKey(action.pluginId, action.id)] ?? 0,
  };
}

export const __test = { badgeKey, closeOverlay };
