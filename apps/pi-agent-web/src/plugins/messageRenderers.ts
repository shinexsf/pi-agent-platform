/**
 * R12 消息渲染器规则（会话级）。
 *
 * 规则来自 `GET /api/sessions/:id/extensions` 的 `messageRenderers`；
 * 会话切换时刷新；没有规则时平台沿用默认消息渲染（默认用户气泡样式不变）。
 * 同一 target 只激活一个渲染器：order 小者优先，其次 pluginId / id 稳定排序。
 */

import { shallowRef, type ShallowRef } from 'vue';
import type { WithPlugin } from '@pi-agent-platform/api-types';
import type { MessageRendererRegistration, MessageRendererTarget } from '@shinexsf/pi-plugin-types';
import { loadSessionExtensions } from './host';

const rules: ShallowRef<Array<WithPlugin<MessageRendererRegistration>>> = shallowRef([]);

export const pluginMessageRendererRules = rules;

export async function refreshMessageRendererRules(sessionId?: string): Promise<void> {
  try {
    const body = await loadSessionExtensions(sessionId);
    rules.value = body.messageRenderers ?? [];
  } catch (err) {
    console.warn('[plugin] message renderer rules failed', err);
    rules.value = [];
  }
}

export function rendererFor(
  target: MessageRendererTarget,
  options: { customType?: string } = {},
  list: Array<WithPlugin<MessageRendererRegistration>> = rules.value,
): WithPlugin<MessageRendererRegistration> | undefined {
  let candidates = list.filter((rule) => rule.target === target);
  if (target === 'custom-message') {
    candidates = candidates.filter(
      (rule) => !rule.match || rule.match === '*' || rule.match === options.customType,
    );
  }
  candidates.sort(
    (a, b) =>
      (a.order ?? 100) - (b.order ?? 100) ||
      a.pluginId.localeCompare(b.pluginId) ||
      a.id.localeCompare(b.id),
  );
  return candidates[0];
}

/** 向后兼容旧调用：取 user-bubble 渲染器。 */
export function userBubbleRendererFor(
  list: Array<WithPlugin<MessageRendererRegistration>> = rules.value,
): WithPlugin<MessageRendererRegistration> | undefined {
  return rendererFor('user-bubble', {}, list);
}
