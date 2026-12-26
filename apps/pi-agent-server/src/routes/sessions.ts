/**
 * Sessions REST routes (CRUD + prompt + archive + history + placeholder).
 *
 * Two-phase session creation (per architecture):
 * 1. POST /api/sessions/agents/:agentId — placeholder, returns sessionId only (no DB write)
 * 2. POST /api/sessions/:id/prompt — actual INSERT + worker createSession + prompt
 *
 * History (GET /api/sessions/:id/messages) reads pi_session_path file directly — master does NOT
 * need worker alive for history queries.
 */

import { Hono } from 'hono';
import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import type { AgentRepo } from '@pi-agent-platform/core';
import type { SessionRepo } from '@pi-agent-platform/core';
import type { WorkerPool } from '@pi-agent-platform/core';
import type { AttachmentStore } from '@pi-agent-platform/core';
import type { PromptRequest, PlaceholderSessionResponse, SlashCommandDTO, ModelInfo, SessionInfoDTO } from '@pi-agent-platform/api-types';
import { listAvailableModels } from '../model-registry.js';
import { sessionRegistry, runStateOf } from '@pi-agent-platform/core';
import { renameSession as renameSessionOp } from '@pi-agent-platform/core';
import { resolvePrompt } from '@pi-agent-platform/core';
import { normalizePath } from '@pi-agent-platform/core';
import { normalizeAgentConfig } from '@pi-agent-platform/shared-types';
import { collectConfigIssues } from '../services/config-issues.js';
import {
  branchEntryIds,
  childLogger,
  indexSessionFile,
  navigateSessionTree,
} from '@pi-agent-platform/core';
import { ForkError, forkSession } from '../services/session-fork.js';

const logger = childLogger('session-info');

export function createSessionsRouter(
  agentRepo: AgentRepo,
  sessionRepo: SessionRepo,
  workerPool: WorkerPool,
  attachmentStore: AttachmentStore,
) {
  const router = new Hono();

  /**
   * Rename a session with pi-native sync — shared semantics now live in
   * `services/session-ops.ts` (used by HTTP routes AND the callServer control
   * plane; see session-title-sync). Thin wrapper binding this router's deps.
   */
  async function renameSession(id: string, title: string | undefined): Promise<void> {
    await renameSessionOp({ sessionRepo, workerPool }, id, title);
  }

  // GET /api/sessions?agent_id=&workspacePath=&search=&page=&pageSize=
  // workspacePath filter joins agents table; see session.repo for rationale.
  router.get('/', (c) => {
    const agentId = c.req.query('agent_id');
    const workspacePathRaw = c.req.query('workspacePath');
    const workspacePath = workspacePathRaw ? normalizePath(workspacePathRaw) : undefined;
    const search = c.req.query('search') ?? undefined;
    const page = Math.max(1, Number.parseInt(c.req.query('page') ?? '1', 10) || 1);
    const pageSizeRaw = Number.parseInt(c.req.query('pageSize') ?? '20', 10);
    const pageSize = Math.min(100, Math.max(1, pageSizeRaw || 20));
    const offset = (page - 1) * pageSize;
    const { sessions: rows, total } = sessionRepo.listPaged({
      agentId,
      workspacePath,
      search,
      offset,
      limit: pageSize,
    });
    const list = rows.map((s) => {
        // Attach live thinkingLevel (DB doesn't persist it — OQ-D2).
        // The Session object is the authority for the runtime value (worker
        // alive ⇒ tracked; dead ⇒ disposed ⇒ row value below, same as before).
        const thinkingLevel = sessionRegistry().get(s.id)?.thinkingLevel ?? s.thinkingLevel ?? null;
        return { ...s, worker: workerPool.toSummary(s.id), thinkingLevel, run: runStateOf(s.id) };
      });
      return c.json({ sessions: list, total, page, pageSize });
  });

  // GET /api/sessions/:id
  router.get('/:id', (c) => {
    const id = c.req.param('id');
    const session = sessionRepo.get(id);
    if (!session) return c.json({ error: 'Session not found' }, 404);
    const agent = agentRepo.get(session.agentId);
    return c.json({ ...session, agentName: agent?.name ?? null, worker: workerPool.toSummary(id), run: runStateOf(id) });
  });

  // GET /api/sessions/:id/context — unified context endpoint.
  // Returns commands + models + session row in one fetch. Replaces the old
  // GET /:id/commands, GET /api/models, GET /:id (for IDE context).
  //
  // Cases:
  //   1. Worker alive: serve commands + models from worker, attach session row (or null).
  //   2a. Worker dead + session row exists: respawn worker synchronously, then case 1.
  //   2b. Worker dead + placeholder (no row): skip rebuild, return empty commands.
  router.get('/:id/context', async (c) => {
    const id = c.req.param('id');
    const session = sessionRepo.get(id) ?? null;
    // Lightweight refresh used by throttled usage updates: skips commands/models/
    // systemPrompt IPC + payload; never respawns a dead worker just to read usage.
    const usageOnly = c.req.query('usageOnly') === '1' || c.req.query('usageOnly') === 'true';

    if (usageOnly) {
      if (workerPool.has(id)) {
        const contextUsage = await workerPool.call<{ tokens: number | null; contextWindow: number; percent: number | null } | null>(id, 'getContextUsage', []);
        const live = sessionRegistry().get(id);
        return c.json({
          sessionId: id,
          hasRow: !!session,
          session,
          currentModel: computeCurrentModel(session, live?.model),
          currentThinkingLevel: computeCurrentThinkingLevel(session, live?.thinkingLevel),
          contextUsage: contextUsage ?? null,
          run: runStateOf(id),
        });
      }
      return c.json({
        sessionId: id,
        hasRow: !!session,
        session,
        currentModel: computeCurrentModel(session, null),
        currentThinkingLevel: computeCurrentThinkingLevel(session, null),
        contextUsage: null,
        run: runStateOf(id),
      });
    }

    // Case 2a: existing session row but worker dead — rebuild synchronously
    if (session && !workerPool.has(id)) {
      const agent = agentRepo.get(session.agentId);
      if (!agent) return c.json({ error: 'Agent not found' }, 404);
      await sessionRegistry().getOrCreate(id, agent);
    }

    if (workerPool.has(id)) {
      const [commands, models, contextUsage] = await Promise.all([
        workerPool.call<SlashCommandDTO[]>(id, 'listCommands', []),
        workerPool.call<ModelInfo[]>(id, 'listAvailableModels', []),
        workerPool.call<{ tokens: number | null; contextWindow: number; percent: number | null } | null>(id, 'getContextUsage', []),
      ]);
      const live = sessionRegistry().get(id);
      return c.json({
        sessionId: id,
        hasRow: !!session,
        session,
        commands,
        models,
        currentModel: computeCurrentModel(session, live?.model),
        currentThinkingLevel: computeCurrentThinkingLevel(session, live?.thinkingLevel),
        contextUsage: contextUsage ?? null,
        // Run state for the context endpoint (see SessionRunState).
        run: runStateOf(id),
        // Cached at createSession time (see cacheSystemPrompt in services/session)
        // on the Session object. Avoids re-fetching the full system prompt string
        // over IPC on every context call.
        systemPrompt: live?.systemPrompt ?? null,
      });
    }

    // Case 2b: placeholder with no worker (placeholder worker was timed out or LRU-evicted)
    return c.json({
      sessionId: id,
      hasRow: !!session,
      session,
      commands: PLACEHOLDER_BUILTIN_COMMANDS,
      models: await listAvailableModels(),
      currentModel: computeCurrentModel(session, null),
      currentThinkingLevel: computeCurrentThinkingLevel(session, null),
      contextUsage: null,
      run: runStateOf(id),
    });
  });

  // GET /api/sessions/:id/session-info — full session info including system prompt + resources.
  // Unlike /:id/context (lightweight, used frequently), this returns the complete system prompt
  // text and categorized resource lists (prompts / skills / extensions). Intended for the
  // session info panel in the IDE and web UI.
  router.get('/:id/session-info', async (c) => {
    const id = c.req.param('id');
    const session = sessionRepo.get(id) ?? null;

    logger.debug({ sessionId: id, hasSession: !!session, workerRunning: workerPool.has(id) }, 'session lookup');

    // Case: existing session row but worker dead — rebuild synchronously
    if (session && !workerPool.has(id)) {
      const agent = agentRepo.get(session.agentId);
      if (!agent) {
        logger.error({ sessionId: id, agentId: session.agentId }, 'agent not found for session');
        return c.json({ error: 'Agent not found' }, 404);
      }
      try {
        logger.info({ sessionId: id }, 'respawning worker');
        await sessionRegistry().getOrCreate(id, agent);
        logger.info({ sessionId: id, workerPid: workerPool.get(id)?.workerPid }, 'worker respawned');
      } catch (err) {
        logger.error({ err, sessionId: id }, 'failed to respawn worker');
      }
    }

    if (workerPool.has(id)) {
      const [contextUsage, resources] = await Promise.all([
        workerPool.call<{ tokens: number | null; contextWindow: number; percent: number | null } | null>(id, 'getContextUsage', []),
        workerPool.call<SessionInfoDTO['resources']>(id, 'getSessionResources', []),
      ]);
      const entry = workerPool.get(id); // process facts (pid/spawnTime) only
      const live = sessionRegistry().get(id); // domain state
      const agent = session ? agentRepo.get(session.agentId) : null;

      const info: SessionInfoDTO = {
        sessionId: id,
        hasRow: !!session,
        session,
        systemPrompt: live?.systemPrompt ?? null,
        resources: resources ?? { prompts: [], skills: [], extensions: [], tools: [], mcpServers: [] },
        workerPid: entry?.workerPid ?? -1,
        cwd: agent?.workspacePath ?? '',
        uptimeMs: entry ? Date.now() - entry.spawnTime : 0,
        currentModel: computeCurrentModel(session, live?.model),
        currentThinkingLevel: computeCurrentThinkingLevel(session, live?.thinkingLevel),
        contextUsage: contextUsage ?? null,
      };
      return c.json(info);
    }

    // Worker not running, no row — return partial info
    logger.warn({ sessionId: id }, 'no worker and no session row, returning fallback');
    const info: SessionInfoDTO = {
      sessionId: id,
      hasRow: !!session,
      session,
      systemPrompt: null,
      resources: { prompts: [], skills: [], extensions: [], tools: [], mcpServers: [] },
      workerPid: -1,
      cwd: '',
      uptimeMs: 0,
      currentModel: null,
      currentThinkingLevel: null,
      contextUsage: null,
    };
    return c.json(info);
  });

  // GET /api/sessions/:id/messages (history — master reads file directly)
  router.get('/:id/messages', async (c) => {
    const id = c.req.param('id');
    const session = sessionRepo.get(id);
    if (!session) return c.json({ error: 'Session not found' }, 404);

    try {
      const content = await fs.readFile(session.piSessionPath, 'utf8');
      const lines = content.split('\n').filter((l) => l.trim());

      // ---------- branch filter (change: session-tree-and-fork, design D5) ----------
      // 会话文件是树：一个文件里可能躺着多条（被放弃的）分支。历史 MUST 只返回
      // 当前分支（root → leaf）上的消息，否则 /tree 一用，废弃分支就混进线性列表。
      //
      // leaf 只有一个来源：worker 存活问 pi（`__core__.getLeafId`），否则取文件最后
      // 一条 entry（= pi `SessionManager.open()` 的规则）。平台不缓存、不落库。
      const leafSession = sessionRegistry().track(id, { piSessionPath: session.piSessionPath });
      const leafId = await leafSession.leafId();
      const fileIndex = indexSessionFile(content);
      // leafId 缺失（空会话 / 读不到）时不过滤，保持改造前的行为。
      const branchIds = leafId ? branchEntryIds(fileIndex, leafId) : null;
      const onBranch = (lineIdx: number): boolean => {
        if (!branchIds) return true;
        const entryId = fileIndex.idByLine.get(lineIdx);
        return entryId !== undefined && branchIds.has(entryId);
      };

      // ---------- paging (change: session-streaming-runtime, group 10) ----------
      // `limit` alone  → tail window (the LAST `limit` entries + page-start alignment)
      // `before=<idx>` → the window ending at that cursor (scroll-up paging)
      // neither        → full response (back-compat for IDE / IM consumers)
      const rawLimit = c.req.query('limit');
      const rawBefore = c.req.query('before');
      const paging = rawLimit !== undefined || rawBefore !== undefined;
      const parsedLimit = rawLimit ? Number.parseInt(rawLimit, 10) : NaN;
      const limit = Number.isFinite(parsedLimit) ? Math.min(Math.max(parsedLimit, 1), 200) : 50;
      const beforeIdx = rawBefore ? Number.parseInt(rawBefore, 10) : NaN;
      const endExclusive = Number.isFinite(beforeIdx)
        ? Math.min(Math.max(beforeIdx, 0), lines.length)
        : lines.length;

      // A line is a message entry when pi wrote a `message` record on it. The
      // substring test is far cheaper than JSON.parse and is only used to pick the
      // window; window lines are still parsed properly below.
      const isMessageLine = (line: string): boolean => line.includes('"type":"message"');

      let startIdx = 0;
      let hasMore = false;
      if (paging) {
        let collected = 0;
        let i = endExclusive - 1;
        for (; i >= 0; i -= 1) {
          const line = lines[i];
          if (line === undefined || !isMessageLine(line) || !onBranch(i)) continue;
          collected += 1;
          if (collected >= limit) break;
        }
        startIdx = Math.max(i, 0);
        // 10.3: a page must not start inside a call/result pair, so back up to the
        // nearest user message. If the window holds no user message the window start
        // stays as-is (a long tool chain is one unbreakable page).
        let aligned = -1;
        for (let j = startIdx - 1; j >= 0; j -= 1) {
          const line = lines[j];
          if (line !== undefined && isMessageLine(line) && onBranch(j) && line.includes('"role":"user"')) {
            aligned = j;
            break;
          }
        }
        if (aligned >= 0) startIdx = aligned;
        // hasMore 必须按**当前分支**判断：startIdx > 0 会被"窗口前面全是别的分支"
        // 或"header / 非消息 entry"骗到，让客户端以为还有更多。
        hasMore = false;
        for (let j = startIdx - 1; j >= 0; j -= 1) {
          const line = lines[j];
          if (line !== undefined && isMessageLine(line) && onBranch(j)) {
            hasMore = true;
            break;
          }
        }
      }

      // 窗口内容必须按分支过滤 —— **分页和非分页都过滤**。
      // 只过滤"起点扫描"是不够的：startIdx 是按分支消息算出来的，但从 startIdx 到窗口末尾
      // 之间仍可能夹着别的分支的行（文件是 append 顺序，不是分支顺序）。
      // 漏了这一条的症状：web 永远带 `?limit=50`（分页路径）→ 切分支后聊天区看起来没变。
      const windowEntries: Array<{ line: string; idx: number }> = [];
      for (let i = startIdx; i < (paging ? endExclusive : lines.length); i += 1) {
        const line = lines[i];
        if (line === undefined) continue;
        if (!onBranch(i)) continue;
        windowEntries.push({ line, idx: i });
      }
      const windowLines = windowEntries.map((e) => e.line);

      const messages: Array<{
        id: string;
        parentId?: string;
        role: 'user' | 'assistant' | 'toolResult';
        content: string;
        thinking?: string;
        toolCalls?: Array<{ id: string; name: string; args: Record<string, unknown>; result?: string; isError?: boolean; images?: Array<{ mimeType: string; data: string }> }>;
        toolCallId?: string;
        toolName?: string;
        model?: string;
        provider?: string;
        stopReason?: string;
        durationMs?: number;
        startedAt?: number;
        /** Assistant-only provider failure text (pi `AssistantMessage.errorMessage`). */
        errorMessage?: string;
        isError?: boolean;
        images?: Array<{ mimeType: string; data: string }>;
        timestamp: number;
      }> = [];

      for (const line of windowLines) {
        try {
          const entry = JSON.parse(line) as {
            type?: string;
            id?: string;
            parentId?: string;
            timestamp?: string | number;
            message?: {
              role?: string;
              content?: Array<{
                type?: string;
                text?: string;
                thinking?: string;
                id?: string;
                name?: string;
                arguments?: unknown;
                toolCallId?: string;
                content?: Array<{ type?: string; text?: string }> | string;
                isError?: boolean;
                /** Image block: base64 data + mimeType (user-pasted OR read-tool). */
                data?: string;
                mimeType?: string;
              }> | string;
              timestamp?: number;
              model?: string;
              provider?: string;
              stopReason?: string;
              /** Assistant-only: reason text pi stores next to `stopReason: 'error'`. */
              errorMessage?: string;
              /** pi JSONL persists the wall-clock duration for assistant / toolResult messages. */
              durationMs?: number;
              toolCallId?: string;
              toolName?: string;
              isError?: boolean;
            };
          };
          if (entry.type === 'custom_message') {
            const customEntry = entry as typeof entry & {
              customType?: string;
              content?: Array<{ type?: string; text?: string; data?: string; mimeType?: string }> | string;
              display?: boolean;
              details?: unknown;
            };
            if (customEntry.display === false) continue;
            let content = '';
            let images: Array<{ mimeType: string; data: string }> | undefined;
            if (Array.isArray(customEntry.content)) {
              for (const block of customEntry.content) {
                if (block.type === 'text' && typeof block.text === 'string') content += block.text;
                else if (block.type === 'image' && typeof block.data === 'string' && typeof block.mimeType === 'string') {
                  images = images ?? [];
                  images.push({ mimeType: block.mimeType, data: block.data });
                }
              }
            } else if (typeof customEntry.content === 'string') {
              content = customEntry.content;
            }
            let ts = 0;
            if (typeof entry.timestamp === 'number') ts = entry.timestamp;
            else if (typeof entry.timestamp === 'string') {
              const parsed = Date.parse(entry.timestamp);
              if (!Number.isNaN(parsed)) ts = parsed;
            }
            messages.push({
              id: entry.id ?? `msg-${messages.length}`,
              parentId: entry.parentId ?? undefined,
              role: 'custom' as never,
              content,
              customType: customEntry.customType ?? 'custom',
              display: true,
              details: customEntry.details,
              ...(images ? { images } : {}),
              timestamp: ts,
            } as never);
            continue;
          }
          // Context compaction boundary (pi JSONL `type: "compaction"`): keep it as
          // a real record card so reopening history shows the same compaction event.
          if (entry.type === 'compaction') {
            const comp = entry as typeof entry & {
              summary?: string;
              firstKeptEntryId?: string;
              tokensBefore?: number;
              usage?: unknown;
              details?: unknown;
              fromHook?: boolean;
            };
            let ts = 0;
            if (typeof entry.timestamp === 'number') ts = entry.timestamp;
            else if (typeof entry.timestamp === 'string') {
              const parsed = Date.parse(entry.timestamp);
              if (!Number.isNaN(parsed)) ts = parsed;
            }
            messages.push({
              id: entry.id ?? `compaction-${messages.length}`,
              parentId: entry.parentId ?? undefined,
              role: 'custom' as never,
              content: typeof comp.summary === 'string' ? comp.summary : '',
              customType: 'compaction',
              display: true,
              details: {
                source: 'history',
                ...(typeof comp.tokensBefore === 'number' ? { tokensBefore: comp.tokensBefore } : {}),
                ...(comp.usage !== undefined ? { usage: comp.usage } : {}),
                ...(comp.details !== undefined ? { details: comp.details } : {}),
              },
              timestamp: ts,
            } as never);
            continue;
          }
          if (entry.type !== 'message' || !entry.message) continue;

          const msg = entry.message;
          // pi 内部消息（工具集补丁 system 等）不进历史：它们没有可渲染内容，
          // 当成 assistant 会变成空气泡。
          if (msg.role !== 'user' && msg.role !== 'assistant' && msg.role !== 'toolResult') continue;
          const role: 'user' | 'assistant' | 'toolResult' = msg.role;

          let content = '';
          let thinking: string | undefined;
          let toolCalls: Array<{ id: string; name: string; args: Record<string, unknown>; result?: string; isError?: boolean }> | undefined;
          let images: Array<{ mimeType: string; data: string }> | undefined;

          if (Array.isArray(msg.content)) {
            for (const block of msg.content) {
              if (block.type === 'text' && typeof block.text === 'string') {
                content += block.text;
              } else if (block.type === 'thinking' && typeof block.thinking === 'string') {
                thinking = (thinking ?? '') + block.thinking;
              } else if (block.type === 'toolCall' && block.id && block.name) {
                toolCalls = toolCalls ?? [];
                toolCalls.push({
                  id: block.id,
                  name: block.name,
                  args: (block.arguments as Record<string, unknown> | undefined) ?? {},
                });
              } else if (
                block.type === 'image'
                && typeof block.data === 'string'
                && typeof block.mimeType === 'string'
              ) {
                // Image block: includes user-pasted images (post-PI-PR) AND read-tool
                // images. Both ride into MessageDTO.images so IDE renders them in
                // history view via <ImageGrid>. We do NOT distinguish origin here.
                images = images ?? [];
                images.push({ mimeType: block.mimeType, data: block.data });
              }
            }
          } else if (typeof msg.content === 'string') {
            content = msg.content;
          }

          // Tool result: pi SDK encodes as role:'toolResult' with the result
          // text directly inside `content` as text blocks (e.g.
          // `[{ type: "text", text: "..." }]`). Previously this branch looked
          // for `block.type === 'toolResult'` and a nested `block.content`
          // array — but pi SDK toolResult messages don't wrap content that
          // way (the conformance test in
          // `@earendil-works/pi-agent-core/dist/.../conformance.d.ts` shows
          // the actual shape). The outer check never matched, leaving
          // toolResult content empty in the IDE history view.
          // Fix: just walk the text blocks in `msg.content` (same loop as the
          // assistant/user branches above). We also pick up `isError` here
          // (top-level field on the toolResult message) so the IDE can
          // distinguish completed from failed on history replay.
          let toolCallId: string | undefined;
          let toolName: string | undefined;
          let isError: boolean | undefined;
          if (role === 'toolResult') {
            toolCallId = msg.toolCallId;
            toolName = msg.toolName;
            isError = typeof msg.isError === 'boolean' ? msg.isError : undefined;
            // msg.content was already walked above (text blocks → `content`),
            // so no second pass needed. The previous nested `block.type ===
            // 'toolResult'` check is dead code; the unconditional text-block
            // loop above already populated `content` for toolResult.
          }

          let ts = 0;
          if (typeof entry.timestamp === 'number') ts = entry.timestamp;
          else if (typeof entry.timestamp === 'string') {
            const parsed = Date.parse(entry.timestamp);
            if (!Number.isNaN(parsed)) ts = parsed;
          }
          if (ts === 0 && typeof msg.timestamp === 'number') ts = msg.timestamp;
          const durationMs = typeof msg.durationMs === 'number' ? msg.durationMs : undefined;
          const startedAt = durationMs !== undefined && ts > 0 ? Math.max(0, ts - durationMs) : undefined;

          messages.push({
            id: entry.id ?? `msg-${messages.length}`,
            parentId: entry.parentId ?? undefined,
            role,
            content,
            thinking,
            toolCalls,
            toolCallId,
            toolName,
            model: msg.model ?? undefined,
            provider: msg.provider ?? undefined,
            stopReason: msg.stopReason ?? undefined,
            // Provider failures carry no content blocks — without this the history
            // replay of a failed turn renders as an empty assistant bubble.
            errorMessage: typeof msg.errorMessage === 'string' ? msg.errorMessage : undefined,
            ...(durationMs !== undefined ? { durationMs } : {}),
            ...(startedAt !== undefined ? { startedAt } : {}),
            isError,
            // Image blocks (user-pasted or read-tool) ride along as base64.
            // Only emit the field when present (avoid pollution for messages
            // without images). Shared-types MessageDTO.images? is optional.
            ...(images && { images }),
            timestamp: ts,
          });
        } catch {
          // skip malformed line
        }
      }

      return c.json({
        sessionId: id,
        messageCount: paging
          ? windowEntries.filter((e) => isMessageLine(e.line)).length
          : messages.length,
        messages,
        // Paging metadata: `hasMore` + the cursor to pass as `before` for the
        // next (older) page. Absent on full responses so old clients are unaffected.
        ...(paging && { hasMore, nextBefore: startIdx }),
      });
    } catch (err) {
      const e = err as NodeJS.ErrnoException;
      if (e.code === 'ENOENT') {
        return c.json({
          sessionId: id,
          messageCount: 0,
          messages: [],
        });
      }
      return c.json({ error: `Failed to read messages: ${e.message}` }, 500);
    }
  });

  // POST /api/sessions/agents/:agentId — PLACEHOLDER + spawn worker.
  // Returns full context (4-class commands + globally available models) so the IDE
  // shows prompts/skills/extensions immediately, without waiting for the first prompt.
  // DB row is NOT written — that happens on first POST /:id/prompt (handled by spawnAndCreate).
  router.post('/agents/:agentId', async (c) => {
    const agentId = c.req.param('agentId');
    const agent = agentRepo.get(agentId);
    if (!agent) return c.json({ error: 'Agent not found' }, 404);
    if (!existsSync(agent.workspacePath)) {
      return c.json({ error: `Agent workspacePath does not exist: ${agent.workspacePath}. Edit the agent to set a valid directory.` }, 400);
    }

    let sessionId: string | undefined;
    try {
      // createFromAgent: generates the id + spawns the placeholder worker.
      // It kills a partial worker itself if the SPAWN fails; the outer catch
      // below only needs to clean up when a post-spawn IPC call fails.
      const session = await sessionRegistry().createFromAgent(agentId);
      sessionId = session.id;
      const [commands, models] = await Promise.all([
        workerPool.call<SlashCommandDTO[]>(sessionId, 'listCommands', []),
        workerPool.call<ModelInfo[]>(sessionId, 'listAvailableModels', []),
      ]);
      const response: PlaceholderSessionResponse = { sessionId, agentId, commands, models };
      return c.json(response, 200);
    } catch (err) {
      // Cleanup partial worker on post-spawn IPC failure (capacity eviction etc).
      if (sessionId && workerPool.has(sessionId)) await workerPool.kill(sessionId, 'spawn-failed');
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes('No placeholder worker available to evict')) {
        return c.json({ error: 'Server at worker capacity. Please close some tabs.', code: 'capacity_exceeded' }, 503);
      }
      throw err;
    }
  });

  // ── 会话树（change: session-tree-and-fork）────────────────────────────────
  //
  // 两个端点都要求 worker 存活：pi 的 leaf 只在进程内存里。冷会话先懒恢复
  // （与 `/prompt` 同一条路径），失败才报错。

  /** 懒恢复：冷会话起 worker（复用行快照），已经活着就直接返回。 */
  /**
   * 保证会话可用（worker 存在**且** pi session 已建好）。
   *
   * 不能只看 `workerPool.has()`：worker 进程起来到 `createSession` 跑完之间有一个窗口，
   * 这期间调用内核方法会报 `no active session`（冷会话首次打开分支面板就会踩到）。
   * 走 `getOrCreate` 可以蹭到同一 id 的 inflight promise（D4：并发首发共享一次 spawn），
   * 已经在跑就直接等它跑完；会话本来就热时它的快速路径是同步返回，成本可忽略。
   */
  async function ensureWorker(id: string): Promise<boolean> {
    const row = sessionRepo.get(id);
    const agent = row ? agentRepo.get(row.agentId) : undefined;
    if (!row || !agent) return false;
    try {
      const session = await sessionRegistry().getOrCreate(id, agent);
      return !!session && workerPool.has(id);
    } catch (err) {
      logger.warn({ err, sessionId: id }, 'lazy revive failed');
      return false;
    }
  }

  // 会话树**不再有 HTTP 读端点**（2026-11-27）：树的可视化搬进本机插件
  // `session-tree`（待转正），平台侧只保留「回退到某条用户消息」这一个动作
  // （`POST /:id/tree/navigate`）与 `POST /:id/fork`。
  // 读树的内部面全部保留：`host.sessions.tree()`（插件用）+ worker `getSessionTree`。

  // POST /api/sessions/:id/tree/navigate — 移动 leaf（pi 的 /tree）
  router.post('/:id/tree/navigate', async (c) => {
    const id = c.req.param('id');
    if (!sessionRepo.get(id)) return c.json({ error: 'Session not found' }, 404);
    const body = (await c.req.json().catch(() => ({}))) as { entryId?: string; expectedLeafId?: string };
    if (!body.entryId) return c.json({ error: 'Missing entryId' }, 400);
    if (!(await ensureWorker(id))) {
      return c.json({ error: 'Session worker is not running', code: 'worker_not_running' }, 409);
    }
    try {
      const result = await navigateSessionTree(
        { workerPool, sessionRepo, sessionRegistry: sessionRegistry() },
        id,
        body.entryId,
        body.expectedLeafId !== undefined ? { expectedLeafId: body.expectedLeafId } : undefined,
      );
      return c.json({ ok: true, ...result });
    } catch (err) {
      const e = err as { code?: string; message?: string; currentLeafId?: string | null };
      if (e.code === 'leaf_mismatch') {
        return c.json({ error: e.message, code: 'leaf_mismatch', leafId: e.currentLeafId ?? null }, 409);
      }
      if (e.code === 'entry_not_found') return c.json({ error: e.message, code: 'entry_not_found' }, 404);
      // 流式中 / 压缩中：pi 抛的是普通 Error（文案固定），映射成 409 让客户端能重试。
      const msg = e.message ?? 'navigate failed';
      if (/wait for the current/i.test(msg)) {
        return c.json({ error: msg, code: 'session_busy' }, 409);
      }
      logger.warn({ err, sessionId: id, entryId: body.entryId }, 'navigate session tree failed');
      return c.json({ error: msg }, 500);
    }
  });

  // POST /api/sessions/:id/fork — 抽出一条路径成新会话（fail-closed，不启 worker）
  router.post('/:id/fork', async (c) => {
    const id = c.req.param('id');
    if (!sessionRepo.get(id)) return c.json({ error: 'Session not found' }, 404);
    const body = (await c.req.json().catch(() => ({}))) as {
      entryId?: string;
      position?: 'before' | 'at';
      model?: string;
      thinkingLevel?: 'off' | 'low' | 'medium' | 'high';
      title?: string;
    };
    // 省略 entryId（clone）需要当前 leaf —— worker 活着问 pi，否则文件末尾。
    const leafSession = sessionRegistry().track(id, { piSessionPath: sessionRepo.get(id)!.piSessionPath });
    try {
      const result = await forkSession(
        {
          sessionRepo,
          agentRepo,
          attachmentStore,
          resolveLeafId: () => leafSession.leafId(),
        },
        id,
        body,
      );
      return c.json({
        sessionId: result.session.id,
        session: result.session,
        piSessionPath: result.session.piSessionPath,
        parentSessionId: id,
        forkedFromEntryId: result.forkedFromEntryId,
        ...(result.selectedText !== undefined ? { selectedText: result.selectedText } : {}),
      });
    } catch (err) {
      if (err instanceof ForkError) {
        return c.json({ error: err.message, code: err.code, ...(err.extra ?? {}) }, err.status);
      }
      logger.warn({ err, sessionId: id }, 'fork failed');
      return c.json({ error: `Fork failed: ${(err as Error).message}` }, 500);
    }
  });

  // POST /api/sessions/:id/prompt — ACTUAL creation + prompt (requires agentId)
  router.post('/:id/prompt', async (c) => {
    const id = c.req.param('id');
    const body = (await c.req.json()) as PromptRequest & { agentId: string; streamingBehavior?: 'steer' | 'followUp' };

    if (!body.agentId) return c.json({ error: 'Missing agentId in body (placeholder sessions require it)' }, 400);
    if (!body.message) return c.json({ error: 'Missing message in body' }, 400);
    if (body.streamingBehavior !== undefined && body.streamingBehavior !== 'steer' && body.streamingBehavior !== 'followUp') {
      return c.json({ error: 'Invalid streamingBehavior (must be steer or followUp)', code: 'invalid_streaming_behavior' }, 400);
    }

    const agent = agentRepo.get(body.agentId);
    if (!agent) return c.json({ error: 'Agent not found' }, 404);

    // Validate workspacePath exists before spawning worker.
    // On Windows, CreateProcessW fails with ENOENT if the cwd doesn't exist.
    if (!existsSync(agent.workspacePath)) {
      return c.json(
        {
          error: `Agent workspacePath does not exist: ${agent.workspacePath}. Edit the agent to set a valid directory.`,
        },
        400,
      );
    }

    const existing = sessionRepo.get(id);

    // Case 1: Existing session row — respawn worker if missing (e.g. after restart).
    // Note: `status` is deprecated and ignored. Archived sessions are respawned on demand.
    if (existing) {
      if (existing.agentId !== body.agentId) {
        return c.json({ error: 'agentId mismatch with existing session' }, 400);
      }
      if (!workerPool.has(id)) {
        await sessionRegistry().getOrCreate(id, agent);
      }
      sessionRepo.update(id, {});
    } else {
      // Case 2: No session row — this is the placeholder sessionId being activated
      await sessionRegistry().getOrCreate(id, agent);
    }

    // Use prompt-resolver to handle slash commands, attachment placeholders,
    // agent config loading, and streamingBehavior — shared with IM path.
    const resolved = await resolvePrompt(id, body.message, {
      streamingBehavior: body.streamingBehavior,
      agentId: body.agentId,
    }, { sessionRepo, agentRepo, attachmentStore });

    if (resolved.intercepted) {
      return c.json({ ok: true, result: resolved.intercepted });
    }

    await workerPool.call(id, 'prompt', [
      resolved.message,
      resolved.promptOptions,
    ]);
    sessionRepo.update(id, {});

    const entry = workerPool.get(id);
    return c.json({ sessionId: id, workerPid: entry?.workerPid ?? -1 });
  });

  // POST /api/sessions/:id/abort
  router.post('/:id/abort', async (c) => {
    const id = c.req.param('id');
    if (!workerPool.has(id)) return c.json({ error: 'Session not active (worker not running)' }, 400);
    await workerPool.call(id, 'abort', []);
    return c.json({ ok: true });
  });

  // POST /api/sessions/:id/steer/cancel — cancel queued (not yet delivered) steer.
  // Body: `{ index?, text? }` for one item, or `{ all: true }` / empty body for all.
  // Never aborts the current turn; pi's queue is authoritative and the final
  // queue_update is broadcast so clients + pendingSteer converge.
  router.post('/:id/steer/cancel', async (c) => {
    const id = c.req.param('id');
    if (!workerPool.has(id)) {
      return c.json({ error: 'Session not active (worker not running)', code: 'session_not_active' }, 400);
    }
    const body = (await c.req.json().catch(() => ({}))) as { index?: unknown; text?: unknown; all?: unknown };
    const hasTarget = typeof body.index === 'number' || typeof body.text === 'string';
    const options = {
      ...(body.all === true || !hasTarget ? { all: true } : {}),
      ...(typeof body.index === 'number' ? { index: body.index } : {}),
      ...(typeof body.text === 'string' ? { text: body.text } : {}),
    };
    try {
      const result = await workerPool.call<{
        removed: number;
        removedText?: string;
        queue: { steering: string[]; followUp: string[] };
      }>(id, 'cancelSteering', [options]);
      const queue = result?.queue ?? { steering: [], followUp: [] };
      // Authoritative final sync (also updates Session.run.pendingSteer and any
      // SSE subscribers) even when pi emitted transient re-queue frames.
      sessionRegistry().track(id).deliver({
        kind: 'event',
        event: 'queue_update',
        data: { steering: queue.steering, followUp: queue.followUp },
      });
      return c.json({
        ok: true,
        removed: result?.removed ?? 0,
        ...(result?.removedText !== undefined ? { removedText: result.removedText } : {}),
        queue,
        run: runStateOf(id),
      });
    } catch (err) {
      logger.warn({ err, sessionId: id }, 'cancel steering failed');
      return c.json({ error: `Cancel steering failed: ${(err as Error).message}` }, 500);
    }
  });

  // POST /api/sessions/:id/archive
  router.post('/:id/archive', async (c) => {
    const id = c.req.param('id');
    const session = sessionRepo.get(id);
    if (!session) return c.json({ error: 'Session not found' }, 404);
    if (workerPool.has(id)) {
      await workerPool.kill(id, 'archive');
    }
    const archived = sessionRepo.archive(id);
    return c.json(archived);
  });

  // POST /api/sessions/:id/delete — HARD delete (DB row + pi session file on disk).
  // Use this for "user removed the session" — archive is the soft-delete path
  // (keeps row around, can be restored / reopened from history). Remove is for
  // cases where the user wants the session completely gone (e.g. cleanup).
  router.post('/:id/delete', async (c) => {
    const id = c.req.param('id');
    const session = sessionRepo.get(id);
    if (!session) return c.json({ error: 'Session not found' }, 404);
    // Kill worker first so it doesn't keep writing to the file mid-unlink.
    if (workerPool.has(id)) {
      await workerPool.kill(id, 'deleted');
    }
    // Cascade attachments: DB-first order. Rows are facts; file rm is best-effort.
    // See `specs/session-deletion-cascade-attachments/spec.md` for the boundary rules.
    // Read-tool images do NOT enter this branch — they live in pi session file,
    // which is unlinked below in the same handler.
    const { rowsDeleted: attachmentsDeleted } = await attachmentStore.deleteBySession(id);
    // Remove pi session file. ENOENT is fine (already gone); other errors log + continue.
    try {
      await fs.unlink(session.piSessionPath);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT') {
        logger.warn(
          { err, path: session.piSessionPath },
          'session delete: failed to unlink piSessionPath',
        );
      }
    }
    const removed = sessionRepo.delete(id);
    if (!removed) {
      // Row was already gone (race). Still report success — file + worker are cleaned.
      return c.json({ ok: true, id, alreadyGone: true, attachmentsDeleted });
    }
    return c.json({ ok: true, id, attachmentsDeleted });
  });

  // POST /api/sessions/:id/close — kill worker without archiving (chat tab closed in IDE)
  router.post('/:id/close', async (c) => {
    const id = c.req.param('id');
    if (!workerPool.has(id)) return c.json({ error: 'Session not active (worker not running)' }, 400);
    await workerPool.kill(id, 'tab-closed');
    // NOTE: session row stays in DB (not archived). User can reopen from history.
    return c.json({ ok: true });
  });

  // POST /api/sessions/:id/rename — update session title (D-A2)
  router.post('/:id/rename', async (c) => {
    const id = c.req.param('id');
    const body = (await c.req.json()) as { title?: string };
    const raw = body.title;
    // Title: 1-200 chars, null/empty → clear title (undefined to unset)
    let title: string | undefined;
    if (raw === undefined || raw === null || raw.trim() === '') {
      title = undefined;
    } else {
      const trimmed = raw.trim();
      if (trimmed.length > 200) {
        return c.json({ error: 'Title too long (max 200 chars)', code: 'title_too_long' }, 400);
      }
      title = trimmed;
    }
    const session = sessionRepo.get(id);
    if (!session) return c.json({ error: 'Session not found' }, 404);
    await renameSession(id, title);
    return c.json({ ok: true, title });
  });

  // PATCH /api/sessions/:id — update session fields (title, model, thinkingLevel, config)
  router.patch('/:id', async (c) => {
    const id = c.req.param('id');
    const body = (await c.req.json()) as { title?: string; model?: string; thinkingLevel?: string; config?: Record<string, unknown> };
    const session = sessionRepo.get(id);
    if (!session) return c.json({ error: 'Session not found' }, 404);
    const patch: Record<string, unknown> = {};
    let newTitle: string | undefined;
    let titleTouched = false;
    if (body.title !== undefined) {
      const raw = body.title;
      titleTouched = true;
      newTitle = (raw === null || raw.trim() === '') ? undefined : raw.trim().slice(0, 200);
    }
    if (body.model !== undefined) patch.model = body.model;
    if (body.thinkingLevel !== undefined) patch.thinkingLevel = body.thinkingLevel || undefined;
    if (body.config !== undefined) {
      // Normalize session-level overrides too (same explicit-clist contract as agents).
      patch.config = body.config ? normalizeAgentConfig(body.config) : body.config;
    }
    sessionRepo.update(id, patch as any);
    // Title goes through the pi-sync path (worker alive → setSessionName + event回流;
    // dead → direct DB write) instead of landing in `patch` above.
    if (titleTouched) await renameSession(id, newTitle);
    const saved = sessionRepo.get(id);
    return c.json({
      ok: true,
      session: saved,
      issues: collectConfigIssues(saved?.config),
    });
  });

  // POST /api/sessions/:id/model — set current session's model (C4, D11)
  router.post('/:id/model', async (c) => {
    const id = c.req.param('id');
    const body = (await c.req.json()) as { provider?: string; modelId?: string };
    if (!body.provider || !body.modelId) {
      return c.json({ error: 'Missing provider or modelId', code: 'invalid_params' }, 400);
    }
    if (!workerPool.has(id)) return c.json({ error: 'Session not active (worker not running)' }, 400);
    await workerPool.call(id, 'setModel', [body.provider, body.modelId]);
    // Sync the Session object so /:id/context can report the new currentModel without an extra IPC round-trip.
    const live = sessionRegistry().get(id);
    if (live) live.model = { provider: body.provider, modelId: body.modelId };
    // Persist as `provider/modelId` so `GET /:id` returns a parseable runtime model identifier.
    sessionRepo.update(id, { model: `${body.provider}/${body.modelId}` });
    return c.json({ ok: true, provider: body.provider, modelId: body.modelId });
  });

  // POST /api/sessions/:id/think — set current session's thinking level (C5, D13)
  // Session-only; NOT persisted to agents table.
  router.post('/:id/think', async (c) => {
    const id = c.req.param('id');
    const body = (await c.req.json()) as { level?: string };
    const VALID = ['off', 'low', 'medium', 'high'];
    if (!body.level || !VALID.includes(body.level)) {
      return c.json({ error: `Invalid level (must be one of ${VALID.join(', ')})`, code: 'invalid_level' }, 400);
    }
    if (!workerPool.has(id)) return c.json({ error: 'Session not active (worker not running)' }, 400);
    const level = body.level as 'off' | 'low' | 'medium' | 'high';
    await workerPool.call(id, 'setThinkingLevel', [level]);
    // Sync the Session object so /:id/context can report the new currentThinkingLevel without an extra IPC round-trip.
    const live = sessionRegistry().get(id);
    if (live) live.thinkingLevel = level;
    // NOTE: per OQ-D2 decision, do NOT persist to agents table or sessions.thinkingLevel.
    return c.json({ ok: true, level: body.level });
  });

  // POST /api/sessions/import-from-file — register an EXISTING pi session file
  // (e.g. produced by `pi` TUI) into the sessions table without spawning a worker.
  //
  // Flow:
  //   1. Caller (IDE "关联 pi 会话" button) selects an agent and a session file
  //      on disk. The session file was never tracked by this server.
  //   2. We read the first JSONL line — pi session files always start with a
  //      SessionHeader { type: "session", id, version, cwd, timestamp }.
  //   3. The header's `id` becomes the sessions.id PK. Other config fields
  //      (model, systemPrompt, appendSystemPrompt, tools, config) snapshot
  //      from the chosen agent — same code path as a normal session creation.
  //
  // Returns 201 with the created session DTO on success. 4xx for missing args /
  // agent / file / header.
  router.post('/import-from-file', async (c) => {
    const body = (await c.req.json()) as { agentId?: string; piSessionPath?: string; title?: string };
    if (!body.agentId || !body.piSessionPath) {
      return c.json({ error: 'Missing agentId or piSessionPath' }, 400);
    }
    const agent = agentRepo.get(body.agentId);
    if (!agent) return c.json({ error: 'Agent not found' }, 404);
    if (!existsSync(body.piSessionPath)) {
      return c.json({ error: `piSessionPath does not exist: ${body.piSessionPath}` }, 400);
    }

    let sessionId: string;
    try {
      const content = await fs.readFile(body.piSessionPath, 'utf8');
      const firstLine = content.split('\n').find((l) => l.trim());
      if (!firstLine) {
        return c.json({ error: 'Empty session file' }, 400);
      }
      const header = JSON.parse(firstLine) as { type?: string; id?: unknown };
      if (header.type !== 'session' || typeof header.id !== 'string' || header.id.length === 0) {
        return c.json(
          { error: 'File is not a valid pi session file (header.type !== "session" or id missing)' },
          400,
        );
      }
      sessionId = header.id;
    } catch (err) {
      return c.json({ error: `Failed to parse session file: ${(err as Error).message}` }, 400);
    }

    // If the row already exists (id collision), return the existing one instead of
    // 500'ing — re-linking the same file should be idempotent for the user.
    const existing = sessionRepo.get(sessionId);
    if (existing) {
      return c.json(existing, 200);
    }

    const created = sessionRepo.createFromAgent({
      sessionId,
      agentId: body.agentId,
      piSessionPath: body.piSessionPath,
      title: body.title,
    });
    if (!created) {
      return c.json({ error: 'Failed to create session row' }, 500);
    }
    return c.json(created, 201);
  });

  // GET /api/sessions/:id/commands — REMOVED in session-lifecycle-v2.
// Use GET /api/sessions/:id/context instead (commands are part of context).

  // POST /api/sessions/:id/command — dispatch slash command (C3, D4)
  //
  // Builtin commands (session / name / hotkeys / model / thinking / compact) are
  // handled SERVER-side: `session` / `hotkeys` / `name` don't need a worker, so
  // they work on placeholder sessions too (chat tab just opened, no message sent
  // yet). `model` / `thinking` / `compact` need a live worker (they call into it).
  // Non-builtin commands (extensions / prompt templates / skills) are forwarded
  // to the worker's dispatchCommand.
  router.post('/:id/command', async (c) => {
    const id = c.req.param('id');
    const body = (await c.req.json()) as { name?: string; args?: string };
    if (!body.name) {
      return c.json({ error: 'Missing name', code: 'invalid_params' }, 400);
    }
    const name = body.name;
    const args = (body.args ?? '').trim();

    if (BUILTIN_SERVER_COMMANDS.includes(name)) {
      // Session-level builtins moved into Session.executeCommand (task 2.7).
      // track() anchors a workerless object — session/name/hotkeys work on dead
      // sessions exactly as before; worker-needed ops return session_not_active.
      const anchored = sessionRegistry().track(id);
      const outcome = await anchored.executeCommand(name, args);
      // Dead session + no subscribers → nothing anchors this object; drop it so
      // repo-only /command queries don't accumulate workerless shells.
      if (!anchored.alive && anchored.listenerCount === 0) {
        sessionRegistry().dispose(id, 'command-on-dead-session');
      }
      if (outcome.handled) {
        if (outcome.ok) {
          return c.json({
            ok: true,
            result: {
              kind: 'text',
              content: outcome.text,
              ...(outcome.data !== undefined ? { data: outcome.data } : {}),
            },
          });
        }
        const status = outcome.code === 'session_not_found' ? 404 : 400;
        return c.json({ error: outcome.error, code: outcome.code }, status);
      }
      // handled:false (defensive — all listed builtins are implemented):
      // fall through to worker dispatch below.
    }

    // Non-builtin (extension / prompt / skill): needs a live worker
    if (!workerPool.has(id)) {
      return c.json({ error: 'Session not active (send a message first)', code: 'session_not_active' }, 400);
    }
    try {
      await workerPool.call(id, 'dispatchCommand', [body.name, body.args ?? '']);
      return c.json({ ok: true, result: null });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.startsWith('Unknown command:')) {
        return c.json({ error: msg, code: 'unknown_command' }, 400);
      }
      throw err;
    }
  });

  return router;
}

/**
 * Slash commands exposed to the IDE before a session is promoted to a real row.
 * Mirrors `IDE_EXPOSED_BUILTINS` in the worker (see platform/workers/session-worker/src/session.ts).
 */
const PLACEHOLDER_BUILTIN_COMMANDS = [
  { name: 'model', description: 'Select model', argumentHint: '<provider/model>', source: 'builtin' },
  { name: 'think', description: 'Set thinking level', argumentHint: '<level>', source: 'builtin' },
  { name: 'name', description: 'Set session display name', argumentHint: '<name>', source: 'builtin' },
  { name: 'session', description: 'Show session info and stats', source: 'builtin' },
  { name: 'compact', description: 'Manually compact the session context', source: 'builtin' },
  { name: 'hotkeys', description: 'Show all keyboard shortcuts', source: 'builtin' },
]

/** Compute the current model for /:id/context.
 *  Priority:
 *    1. Session object's cached model (works for placeholder AND active —
 *       session.model is set by spawnPlaceholder / spawnAndCreate / POST /:id/model)
 *    2. parse session.model (`provider/modelId` format) when there's a DB row
 *    3. null when neither is available */
function computeCurrentModel(
  session: { model: string } | null,
  entryModel: { provider: string; modelId: string } | null | undefined,
): { provider: string; modelId: string } | null {
  if (entryModel) return entryModel;
  if (session?.model) {
    const slashIdx = session.model.indexOf('/');
    if (slashIdx > 0) {
      return { provider: session.model.slice(0, slashIdx), modelId: session.model.slice(slashIdx + 1) };
    }
    return { provider: '', modelId: session.model };
  }
  return null;
}

/** Compute the active thinking level for /:id/context.
 *  Priority: worker entry cache → session.thinkingLevel → null. */
function computeCurrentThinkingLevel(
  session: { thinkingLevel?: string | null } | null,
  entryLevel: 'off' | 'low' | 'medium' | 'high' | null | undefined,
): 'off' | 'low' | 'medium' | 'high' | null {
  if (entryLevel) return entryLevel;
  if (session?.thinkingLevel) return session.thinkingLevel as 'off' | 'low' | 'medium' | 'high';
  return null;
}

/**
 * Builtin slash commands handled server-side by POST /:id/command.
 * Keep in sync with PLACEHOLDER_BUILTIN_COMMANDS above.
 */
const BUILTIN_SERVER_COMMANDS = ['model', 'think', 'name', 'session', 'compact', 'hotkeys']