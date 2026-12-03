import { Hono } from 'hono';
import fs from 'node:fs/promises';
import type { AgentRepo } from '@pi-agent-platform/core';
import type { SessionRepo } from '@pi-agent-platform/core';
import type { WorkerPool } from '@pi-agent-platform/core';
import type { AttachmentStore } from '@pi-agent-platform/core';
import type { CreateAgentRequest, UpdateAgentRequest } from '@pi-agent-platform/api-types';
import { normalizeAgentConfig } from '@pi-agent-platform/shared-types';
import { collectConfigIssues } from '../services/config-issues.js';
import { normalizePath } from '@pi-agent-platform/core';

/**
 * Sessions are children of their agent — when an agent is removed, every
 * session row + pi session file belonging to it must go too (cascade delete).
 *
 * The `deleteAgentCascade` helper centralizes this so the route handler stays
 * short. Caller responsibilities:
 *   1. Kills any live worker for each session (otherwise the worker keeps
 *      appending to the file we're about to unlink).
 *   2. Unlinks the pi session file (ENOENT is silently OK).
 *   3. Deletes the DB row.
 *
 * Returns `{ deleted: number, errors: string[] }` so the route can surface
 * partial failures (e.g. file already gone but row existed).
 */
async function deleteAgentCascade(
  agentId: string,
  sessionRepo: SessionRepo,
  workerPool: WorkerPool,
  attachmentStore: AttachmentStore,
): Promise<{ deleted: number; errors: string[]; attachmentsDeleted: number }> {
  const sessions = sessionRepo.list(agentId);
  let deleted = 0;
  let attachmentsDeleted = 0;
  const errors: string[] = [];
  for (const session of sessions) {
    if (workerPool.has(session.id)) {
      try {
        await workerPool.kill(session.id, 'agent-deleted');
      } catch (e) {
        errors.push(`kill worker ${session.id}: ${(e as Error).message}`);
        // continue — file + row cleanup may still succeed
      }
    }
    // Cascade attachments BEFORE the pi session file. attachmentStore owns
    // its per-session subdirectory; the session file unlink below is for the
    // session file itself (with read-tool images embedded as base64).
    try {
      const { rowsDeleted } = await attachmentStore.deleteBySession(session.id);
      attachmentsDeleted += rowsDeleted;
    } catch (e) {
      errors.push(`attachments cascade ${session.id}: ${(e as Error).message}`);
    }
    try {
      await fs.unlink(session.piSessionPath);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT') {
        errors.push(`unlink ${session.piSessionPath}: ${(err as Error).message}`);
      }
    }
    const removed = sessionRepo.delete(session.id);
    if (removed) deleted++;
  }
  return { deleted, errors, attachmentsDeleted }
}

export function createAgentsRouter(
  agentRepo: AgentRepo,
  sessionRepo: SessionRepo,
  workerPool: WorkerPool,
  attachmentStore: AttachmentStore,
) {
  const router = new Hono();

  // GET /api/agents?workspacePath=...
  // When workspacePath is provided, return only agents whose stored workspacePath
  // matches (exact, after normalize). Server normalizes the query so callers
  // (IDE plugin, webui) don't need to. Without workspacePath, returns all.
  router.get('/', (c) => {
    const workspacePath = c.req.query('workspacePath');
    if (workspacePath) {
      return c.json(agentRepo.list({ workspacePath: normalizePath(workspacePath) }));
    }
    return c.json(agentRepo.list());
  });

  // GET /api/agents/:id
  router.get('/:id', (c) => {
    const id = c.req.param('id');
    const agent = agentRepo.get(id);
    if (!agent) return c.json({ error: 'Agent not found' }, 404);
    return c.json(agent);
  });

  // POST /api/agents
  router.post('/', async (c) => {
    const body = (await c.req.json()) as CreateAgentRequest;
    // Only name / workspacePath / model are strictly required. systemPrompt and
    // tools are optional — absent means "use pi defaults" (handled in worker +
    // repo by storing NULL / omitting from createAgentSession options).
    if (!body.name || !body.workspacePath || !body.model) {
      return c.json({ error: 'Missing required fields: name, workspacePath, model' }, 400);
    }
    // 前端会拼 `workspaceRoot/<agent名>` 作为默认值 —— 目录多半还不存在。
    // 不建的话 agent 建得出来、每个会话都 400（sessions 路由 existsSync 校验）。
    try {
      await fs.mkdir(body.workspacePath, { recursive: true });
    } catch (err) {
      return c.json({ error: `Cannot create workspace directory: ${(err as Error).message}` }, 400);
    }
    const created = agentRepo.create({
      ...body,
      config: body.config ? normalizeAgentConfig(body.config) : body.config,
    });
    return c.json({ ...created, issues: collectConfigIssues(created.config) }, 201);
  });

  // POST /api/agents/:id
  router.post('/:id', async (c) => {
    const id = c.req.param('id');
    const body = (await c.req.json()) as UpdateAgentRequest;
    // 改了 workspacePath 同样要目录存在（否则下次开会话 400）。
    if (body.workspacePath) {
      try {
        await fs.mkdir(body.workspacePath, { recursive: true });
      } catch (err) {
        return c.json({ error: `Cannot create workspace directory: ${(err as Error).message}` }, 400);
      }
    }
    // Normalize on write too: missing resource fields become empty lists, so the row
    // itself carries the explicit contract (no inheritance layer anywhere).
    const updated = agentRepo.update(id, {
      ...body,
      ...(body.config !== undefined
        ? { config: body.config ? normalizeAgentConfig(body.config) : body.config }
        : {}),
    });
    if (!updated) return c.json({ error: 'Agent not found' }, 404);
    return c.json({ ...updated, issues: collectConfigIssues(updated.config) });
  });

  // POST /api/agents/:id/delete — cascade: kills every session worker,
  // unlinks every pi session file, removes every session row, then deletes
  // the agent row itself. Also cascades user-attachment storage.
  //
  // ORDER MATTERS: `sessions.agent_id` has a FK to `agents.id`, so the agent row must be
  // deleted LAST — deleting it first throws `FOREIGN KEY constraint failed` for any agent
  // that still owns sessions. Pre-check existence instead of relying on the delete's changes.
  router.post('/:id/delete', async (c) => {
    const id = c.req.param('id');
    if (!agentRepo.get(id)) return c.json({ error: 'Agent not found' }, 404);
    const cascade = await deleteAgentCascade(id, sessionRepo, workerPool, attachmentStore);
    const ok = agentRepo.delete(id);
    if (!ok) return c.json({ error: 'Agent not found' }, 404);
    return c.json({ ok: true, cascade });
  });

  return router;
}