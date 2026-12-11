import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Hono } from 'hono';
import { serveStatic } from '@hono/node-server/serve-static';
import { bodyLimit } from 'hono/body-limit';
import type { WebSocket } from 'ws';
import { z } from 'zod';
import type { ConnectorRegistry } from '../../packages/connectors/registry.js';
import type { Consolidator } from '../../packages/memory/consolidation.js';
import type { FactExtractor } from '../../packages/memory/extractor.js';
import { memoryDraft, type Memories } from '../../packages/memory/memories.js';
import type { Store } from '../../packages/memory/store.js';
import type { Vaults } from '../../packages/memory/vaults.js';
import type { BudgetLedger } from '../../packages/router/budget.js';
import { profileNames, type Config } from '../../packages/shared/config.js';
import type { BackgroundTurn, Event, Ticket } from '../../packages/shared/protocol.js';
import type { ApprovalHub } from '../../packages/tools/approval.js';
import type { Skills } from '../../packages/tools/skills.js';
import { atomicWrite, type Workspace, type WorkspaceMutationJournal } from '../../packages/tools/workspace.js';
import type { SessionLane } from './lane.js';
import { HttpError, readJson } from './http-error.js';
import { registerCompanion } from './companion-routes.js';
import { registerApps } from './connected-apps.js';
import { registerDiagnostics } from './diagnostics-routes.js';
import { registerSessions } from './sessions.js';
import { registerSchedule } from './schedule-routes.js';
import { registerSkills } from './skills-routes.js';
import type { Scheduler } from './scheduler/scheduler.js';
import { receiveWebhook } from './scheduler/webhook.js';
import { profileText, queryText, uuid } from './validation.js';
import { inboxPath, registerWorkspace } from './workspace-routes.js';

const assetRoot = fileURLToPath(new URL('../../../apps/web/dist', import.meta.url));

export type Broadcast = (frame: {
  topic: 'sessions' | 'approvals' | 'schedule' | 'memories' | 'skills' | 'profiles' | 'workspace';
  session?: string;
  action?: 'create' | 'update' | 'delete' | 'purged' | 'done' | 'approval' | 'upsert' | 'pause' | 'resume' | 'run' | 'save' | 'restore' | 'upload' | 'undo';
}) => void;

function readProfile(path: string) {
  try { return readFileSync(path, 'utf8'); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return '';
    throw error;
  }
}

export type AppDependencies<State extends object> = {
  broadcast: Broadcast;
  approval: ApprovalHub;
  publishTicket: (ticket: Ticket) => void;
  publish: (session: string, event: Event) => void;
  registry: ConnectorRegistry;
  vaults: Vaults;
  scheduler: Scheduler;
  ledger: BudgetLedger;
  store: Store;
  state: (session: string, query?: string, limit?: number, before?: number) => State;
  lane: SessionLane;
  clients: Map<WebSocket, string>;
  enqueue: (session: string, text: string, strict: boolean, origin?: (event: Event) => void, requestId?: string,
    background?: BackgroundTurn, dropped?: () => void, retry?: boolean) => void;
  consolidate: Consolidator;
  offlineSignal: AbortSignal;
  extractor?: FactExtractor;
  memories: Memories;
  skills: Skills;
  journal: WorkspaceMutationJournal;
  home: string;
  workspace: Workspace;
  config: Config;
  options: { now?: () => number; assetRoot?: string };
};

export function createApp<State extends object>({
  approval, publishTicket, publish, broadcast, registry, vaults, scheduler, ledger, store, state, lane, clients, enqueue,
  consolidate, offlineSignal, extractor, memories, skills, journal, home, workspace, config, options,
}: AppDependencies<State>) {
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.header('Cache-Control', 'no-store');
    c.header('X-Content-Type-Options', 'nosniff');
    c.header('Content-Security-Policy', "default-src 'self'; frame-ancestors 'none'; base-uri 'none'; object-src 'none'");
    await next();
  });
  app.post('/webhooks/:hookId', bodyLimit({ maxSize: 128_000 }), async c => {
    const result = receiveWebhook(store, scheduler, config, c.req.param('hookId'), c.req.header('x-pepsidot-timestamp') ?? '',
      c.req.header('x-pepsidot-signature') ?? '', Buffer.from(await c.req.arrayBuffer()), options.now?.());
    return c.json({ accepted: result.accepted, duplicate: 'duplicate' in result && result.duplicate }, result.status);
  });
  app.use('*', async (c, next) => {
    const host = c.req.header('host') ?? '';
    const origin = c.req.header('origin');
    if (!/^127\.0\.0\.1(?::\d+)?$/.test(host) || (origin && origin !== `http://${host}`)) {
      return c.json({ error: '仅允许同源的本地连接' }, 403);
    }
    if (c.req.path.startsWith('/api/') && c.req.method !== 'GET' && c.req.header('x-pepsidot') !== '1') {
      return c.json({ error: '缺少本地请求凭据' }, 403);
    }
    await next();
  });
  const apiBodyLimit = bodyLimit({ maxSize: 128_000, onError: c => c.json({ error: '请求正文过大' }, 413) });
  app.use('/api/*', (c, next) => {
    if (c.req.method === 'POST' && c.req.path === inboxPath) return next();
    return apiBodyLimit(c, next);
  });
  app.onError((error, c) => {
    if (error instanceof HttpError) return c.json({ error: error.message }, error.status);
    if (error instanceof z.ZodError) return c.json({ error: '请求参数不符合约定' }, 400);
    console.error('PepsiDot 请求处理失败', error);
    return c.json({ error: '服务器内部错误' }, 500);
  });

  registerDiagnostics(app, config, home, workspace.root);
  registerApps(app, registry, vaults, broadcast);
  registerSchedule(app, scheduler);
  registerSkills(app, skills, broadcast);
  registerWorkspace(app, workspace, home, store, broadcast);
  app.get('/api/budget', c => c.json(ledger.report()));
  app.get('/api/traces', c => c.json(store.db.prepare(`SELECT turn_id,session,privacy,slot,total_usd,duration_ms,created_at
    FROM turn_traces ORDER BY created_at DESC LIMIT 500`).all()));
  app.get('/api/traces/:turn', c => {
    const row = store.db.prepare<[string], { prompt_snapshot_json: string; tool_steps_json: string; recalled_memory_ids_json: string }>(
      'SELECT * FROM turn_traces WHERE turn_id=?',
    ).get(uuid.parse(c.req.param('turn')));
    if (!row) return c.json({ error: '找不到 Trace' }, 404);
    const { prompt_snapshot_json, tool_steps_json,recalled_memory_ids_json, ...summary } = row;
    return c.json({ ...summary, prompts: JSON.parse(prompt_snapshot_json), steps: JSON.parse(tool_steps_json),
      memories: JSON.parse(recalled_memory_ids_json) });
  });
  registerSessions(app, { store, state, lane, clients, enqueue, broadcast });
  registerCompanion(app, { store, config, home, options });
  app.get('/api/approvals/pending', c => {
    const tickets = store.db.prepare<[number], {
      id: string; turn: string; session: string; pendingCount: number; expiresAt: number;
    }>(`SELECT a.id, a.turn, t.session, count(*) AS pendingCount, a.expires_at AS expiresAt
      FROM approval_tickets a JOIN turns t ON t.id=a.turn JOIN approval_items i ON i.ticket=a.id
      WHERE i.status='PENDING' AND a.expires_at>? GROUP BY a.id ORDER BY a.expires_at, a.id`).all(Date.now());
    return c.json({ count: tickets.length, tickets });
  });
  app.post('/api/approvals/:id', async c => {
    const id = uuid.parse(c.req.param('id'));
    const selected = z.strictObject({ selected: z.record(uuid, z.string().regex(/^[a-f0-9]{64}$/)) }).parse(await readJson(c.req));
    if (!store.ticket(id)) throw new HttpError(404, '审批单不存在');
    let ticket;
    try { ticket = approval.decide(id, selected.selected); }
    catch (error) {
      if (error instanceof Error && error.message === '审批参数已变化，请重新发起审批') throw new HttpError(400, error.message);
      throw error;
    }
    publishTicket(ticket);
    return c.json(ticket);
  });
  app.post('/api/approvals/items/:itemId/resolve', async c => {
    const { status } = z.object({ status: z.enum(['DONE', 'FAILED']) }).parse(await readJson(c.req));
    const itemId = uuid.parse(c.req.param('itemId'));
    if (!store.db.prepare('SELECT 1 FROM approval_items WHERE id=?').get(itemId)) throw new HttpError(404, '审批项不存在');
    const ticket = approval.resolve(itemId, status);
    publishTicket(ticket);
    return c.json(ticket);
  });
  app.get('/api/consolidation', c => c.json(consolidate.list()));
  app.post('/api/consolidation/run', async c => {
    if (consolidate.running) throw new HttpError(409, '记忆整理正在进行中');
    await consolidate.run(AbortSignal.any([offlineSignal, AbortSignal.timeout(5 * 60_000)]));
    broadcast({ topic: 'memories', action: 'run' });
    return c.json({ runs: consolidate.list() });
  });
  app.post('/api/consolidation/:id/restore', c => {
    const restored = consolidate.restore(uuid.parse(c.req.param('id')));
    if (restored) {
      extractor?.wake();
      broadcast({ topic: 'memories', action: 'restore' });
    }
    return c.json({ restored },restored ? 200 : 409);
  });
  app.get('/api/memories', c => c.json(memories.list(queryText.parse(c.req.query('q')))));
  app.get('/api/memories/stats', c => c.json(memories.stats()));
  app.post('/api/memories', async c => {
    const memory = memories.save(memoryDraft.parse(await readJson(c.req)));
    extractor?.wake();
    broadcast({ topic: 'memories', action: 'save' });
    return c.json(memory, 201);
  });
  app.put('/api/memories/:id', async c => {
    const id = uuid.parse(c.req.param('id'));
    const draft = memoryDraft.parse(await readJson(c.req));
    if (!memories.get(id)) throw new HttpError(404, '记忆不存在');
    const memory = memories.save(draft, { id });
    extractor?.wake();
    broadcast({ topic: 'memories', action: 'update' });
    return c.json(memory);
  });
  app.delete('/api/memories/:id', c => {
    const id = uuid.parse(c.req.param('id'));
    if (!memories.get(id)) throw new HttpError(404, '记忆不存在');
    memories.archive(id);
    broadcast({ topic: 'memories', action: 'delete' });
    return c.json({ archived: true });
  });
  app.post('/api/mutations/:id/undo', c => {
    const id = uuid.parse(c.req.param('id'));
    const mutation = store.mutation(id);
    if (!mutation) throw new HttpError(404, '改动不存在');
    if (mutation.status !== 'applied') throw new HttpError(409, '该改动无法撤销');
    let result;
    try { result = journal.undo(id); }
    catch (error) {
      if (error instanceof Error && error.message === '该改动无法撤销') throw new HttpError(409, error.message);
      throw error;
    }
    if ('conflict' in result) return c.json(result, 409);
    const owner = store.db.prepare<[string], { turn: string; session: string }>(`SELECT m.turn, t.session
      FROM workspace_mutations m JOIN turns t ON t.id=m.turn WHERE m.id=?`).get(id);
    if (owner) publish(owner.session, { type: 'mutation', turn: owner.turn, mutation: result.mutation });
    broadcast({ topic: 'workspace', action: 'undo' });
    return c.json(result);
  });
  const heartbeatFile = join(home, 'HEARTBEAT.md');
  app.get('/api/heartbeat', c => c.json({ name: 'HEARTBEAT.md', text: readProfile(heartbeatFile) }));
  app.put('/api/heartbeat', async c => {
    const { text } = profileText.parse(await readJson(c.req));
    atomicWrite(heartbeatFile, text);
    broadcast({ topic: 'profiles', action: 'update' });
    return c.json({ saved: true });
  });
  app.get('/api/profiles', c => c.json(Object.fromEntries(profileNames.map(name => [name, readProfile(join(home, name))]))));
  app.put('/api/profiles/:name', async c => {
    const name = z.enum(profileNames).parse(c.req.param('name'));
    const { text } = profileText.parse(await readJson(c.req));
    atomicWrite(join(home, name), text);
    broadcast({ topic: 'profiles', action: 'update' });
    return c.json({ saved: true });
  });
  const webRoot = resolve(options.assetRoot ?? assetRoot);
  app.use('*', serveStatic({ root: webRoot }));
  app.notFound(c => c.json({ error: '未找到资源。请先执行 pnpm build。' }, 404));
  return app;
}
