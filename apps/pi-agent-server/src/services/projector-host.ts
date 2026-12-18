/**
 * 会话级投影器宿主（入口层）。
 *
 * 投影包本身不依赖内核，内核也不知道 UI 长什么样 —— 所以"哪个会话用哪个投影器"
 * 这件记账放在入口层。
 *
 * 生命周期（spec `event-projection-package`）：
 * - 该会话出现**第一个**订阅者时惰性创建
 * - 最后一个订阅者退出后不立即丢弃，保留一段 idle TTL：移动端切后台 / 网络抖动
 *   / 页面刷新会造成 SSE 断开后马上重连，立即丢弃会让投影器重建——`messageCounter`
 *   归零、正在进行中的 `currentMessageId` 丢失，重连后的 delta 与旧实时消息对不上
 *   （同一条消息重复或错位）。TTL 内重连直接复用同一实例，id 连续。
 * - 同一会话的多个订阅者共享同一实例 —— 各建一份会让累积状态各自漂移
 *
 * 注：不同入口进程（未来的桌面端）各有自己的实例，这是可接受的：投影器不持有
 * "对话内容"的权威状态（它从每一条原生事件的完整快照里取值）。消息 id 带
 * per-instance nonce，即使实例因 TTL 过期 / 进程重启而重建，也不会与旧 id 撞车。
 */

import { createSessionProjector, type SessionProjector } from '@pi-agent-platform/event-projection';

/** SSE 断开后投影器保留时长，覆盖移动端切后台 / 短时断网后的重连。 */
const IDLE_TTL_MS = 5 * 60_000;

interface Entry {
  projector: SessionProjector;
  refs: number;
  /** refs 归零后延迟销毁的定时器；重新 acquire 时取消。 */
  disposeTimer: ReturnType<typeof setTimeout> | null;
}

const store = new Map<string, Entry>();

/**
 * 取用某会话的投影器并 +1 引用。调用方必须在不再需要时 `releaseProjector`。
 */
export function acquireProjector(sessionId: string): SessionProjector {
  let entry = store.get(sessionId);
  if (!entry) {
    entry = { projector: createSessionProjector(), refs: 0, disposeTimer: null };
    store.set(sessionId, entry);
  }
  if (entry.disposeTimer) {
    clearTimeout(entry.disposeTimer);
    entry.disposeTimer = null;
  }
  entry.refs += 1;
  return entry.projector;
}

/** -1 引用；归零后延迟 IDLE_TTL_MS 销毁（期间重连复用同一个投影器）。 */
export function releaseProjector(sessionId: string): void {
  const entry = store.get(sessionId);
  if (!entry) return;
  entry.refs = Math.max(0, entry.refs - 1);
  if (entry.refs > 0) return;
  if (entry.disposeTimer) clearTimeout(entry.disposeTimer);
  entry.disposeTimer = setTimeout(() => {
    const current = store.get(sessionId);
    // 期间又被重新 acquire 过：什么都不做。
    if (!current || current !== entry || current.refs > 0) return;
    current.projector.dispose();
    store.delete(sessionId);
  }, IDLE_TTL_MS);
  entry.disposeTimer.unref?.();
}

/** 诊断用：当前存活的投影器数量（不应随订阅者数量无限增长）。 */
export function projectorCount(): number {
  return store.size;
}
