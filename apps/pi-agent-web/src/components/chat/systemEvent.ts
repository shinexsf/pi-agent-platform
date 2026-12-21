/**
 * `<system-event>` 信封解析（客户端渲染用）。
 *
 * 唯一构造点是内核 `buildSystemEnvelope()`（core/services/system-envelope.ts）；
 * 这里只做只读解析并容忍部分字段缺失，解析失败返回 null（保持普通用户消息渲染）。
 */
export interface ParsedSystemEvent {
  raw: string;
  attrs: Record<string, string>;
  kind?: string;
  source?: string;
  name?: string;
  fired?: string;
  run?: string;
  instruction?: string;
  data?: unknown;
}

function decodeAttr(value: string): string {
  return value
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

export function parseSystemEvent(content: string): ParsedSystemEvent | null {
  const raw = (content ?? '').trim();
  if (!raw.startsWith('<system-event')) return null;
  const open = /^<system-event\b([^>]*)>/.exec(raw);
  if (!open) return null;
  const attrs: Record<string, string> = {};
  const attrRe = /([a-zA-Z0-9_-]+)="([^"]*)"/g;
  let m: RegExpExecArray | null;
  while ((m = attrRe.exec(open[1] ?? '')) !== null) {
    if (m[1]) attrs[m[1]] = decodeAttr(m[2] ?? '');
  }
  const instruction = /<instruction>([\s\S]*?)<\/instruction>/.exec(raw)?.[1];
  const dataRaw = /<data\b[^>]*>([\s\S]*?)<\/data>/.exec(raw)?.[1];
  let data: unknown;
  if (dataRaw !== undefined) {
    try {
      data = JSON.parse(dataRaw.replace(/<\\\/data/gi, '</data'));
    } catch {
      data = dataRaw;
    }
  }
  return {
    raw,
    attrs,
    ...(attrs.kind ? { kind: attrs.kind } : {}),
    ...(attrs.source ? { source: attrs.source } : {}),
    ...(attrs.name ? { name: attrs.name } : {}),
    ...(attrs.fired ? { fired: attrs.fired } : {}),
    ...(attrs.run ? { run: attrs.run } : {}),
    ...(instruction !== undefined ? { instruction: instruction.trim() } : {}),
    ...(data !== undefined ? { data } : {}),
  };
}
