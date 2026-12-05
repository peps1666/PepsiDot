import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { Hono } from 'hono';
import { serve } from '@hono/node-server';
import { serveStatic } from '@hono/node-server/serve-static';
import { bodyLimit } from 'hono/body-limit';
import { WebSocket, WebSocketServer } from 'ws';
import { z } from 'zod';
import { AgentLoop } from '../../packages/core/agent.js';
import { ChannelEgressGate } from '../../packages/channels/egress.js';
import { ChannelHub, privateSession } from '../../packages/channels/hub.js';
import { feishuAdapter } from '../../packages/channels/feishu.js';
import { telegramAdapter } from '../../packages/channels/telegram.js';
import type { ChannelAdapter } from '../../packages/channels/types.js';
import { FactExtractor } from '../../packages/memory/extractor.js';
import { Memories, memoryDraft, type Embed } from '../../packages/memory/memories.js';
import { Vaults } from '../../packages/memory/vaults.js';
import { Consolidator } from '../../packages/memory/consolidation.js';
import { BrowserSandbox, type BrowserFixture } from '../../packages/tools/browser.js';
import { Store } from '../../packages/memory/store.js';
import { pruneTraces } from '../../packages/memory/trace.js';
import { BudgetLedger } from '../../packages/router/budget.js';
import { PiiVault } from '../../packages/router/pii.js';
import { ollamaEmbeddings } from '../../packages/router/embeddings.js';
import { SdkModelRouter, type ModelRouter } from '../../packages/router/models.js';
import { OutboundNetworkAuditor, type Fetch } from '../../packages/router/network.js';
import { loadConfig, profileNames } from '../../packages/shared/config.js';
import type { BackgroundTurn, Event, Privacy, Ticket } from '../../packages/shared/protocol.js';
import { ApprovalHub } from '../../packages/tools/approval.js';
import { MCPHostManager } from '../../packages/tools/mcp.js';
import { builtins, define } from '../../packages/tools/tools.js';
import { Skills } from '../../packages/tools/skills.js';
import type { readWebPage } from '../../packages/tools/web.js';
import { atomicWrite, Workspace, WorkspaceMutationJournal } from '../../packages/tools/workspace.js';
import { SessionLane } from './lane.js';
import { Scheduler, jobInput } from './scheduler/scheduler.js';
import { receiveWebhook } from './scheduler/webhook.js';

const message = z.strictObject({
  text: z.string().trim().min(1).max(24_000), strict: z.boolean().default(false), requestId: z.uuid().optional(),
});
const profileText = z.strictObject({ text: z.string().max(24_000) });
const sessionName = z.string().regex(/^[a-z0-9][a-z0-9_:-]{0,82}$/i);
const uuid = z.uuid();
const assetRoot = fileURLToPath(new URL('../../../apps/web/dist', import.meta.url));

type GatewayOptions = { home?: string; router?: ModelRouter; fetch?: Fetch; assetRoot?: string;
  adapters?: ChannelAdapter[]; embed?: Embed; extraction?: boolean; approvalWindowMs?: number;
  now?: () => number; online?: () => Promise<boolean>; webReader?: typeof readWebPage; browserFixture?: BrowserFixture };

export function createGateway(options: GatewayOptions = {}) {
  const { home, workspace: workspacePath, config } = loadConfig(options.home);
  const lock = new Database(join(home, 'data', 'gateway.lock'), { timeout: 100 });
  let store: Store | undefined;
  try {
    lock.exec('BEGIN EXCLUSIVE');
    store = new Store(join(home, 'data', 'pepsidot.db'));
    const gateway = assemble(home, workspacePath, config, store, options);
    return { ...gateway, config, release: () => { store!.db.close(); lock.close(); } };
  } catch (error) {
    store?.db.close();
    lock.close();
    throw error;
  }
}

function assemble(
  home: string, workspacePath: string, config: ReturnType<typeof loadConfig>['config'], store: Store,
  options: GatewayOptions,
) {
  const workspace = new Workspace(workspacePath, config.privacy_rules, home, config.privacy_rules_sensitive, config.vaults.map(mount => mount.path));
  const journal = new WorkspaceMutationJournal(store, workspace, join(home, 'data', 'snapshots'), join(home, 'data', 'trash'));
  store.recover();
  pruneTraces(store);
  journal.recover();
  const network = new OutboundNetworkAuditor(store, options.fetch);
  const approval = new ApprovalHub(store, options.approvalWindowMs);
  const ledger = new BudgetLedger(store, config.budget, period => {
    void scheduler.notify('all_im', { privacy: 'PUBLIC', urgency: 'normal', text: `${period} 已达到预算预警线，后台付费请求暂停。` })
      .catch(() => console.error('PepsiDot 预算告警发送失败'));
  }, options.now);
  const router = options.router ?? new SdkModelRouter(config, network, ledger);
  const embed = options.embed ?? ollamaEmbeddings(config, network);
  const memories = new Memories(store, config.ollama.embedding_model, embed);
  const vaults = new Vaults(store,config,home,embed);
  const browser = new BrowserSandbox(join(home,'data','browser-profile'),store,options.browserFixture);
  const consolidate = new Consolidator(store,memories,router,options.now);
  const offline = new AbortController();
  const extractor = options.extraction !== false ? new FactExtractor(store, memories, router) : undefined;
  const profile = (name: typeof profileNames[number]) => readFileSync(join(home, name), 'utf8');
  const skills = new Skills(join(home, 'skills'));
  const tools = builtins(workspace, journal, store, config, memories, join(home, 'data', 'trash'), options.webReader);
  Object.assign(tools,browser.tools(),config.vaults.length ? vaults.tools() : {});
  const agent = new AgentLoop(store, config, workspace, router, tools,
    approval, new MCPHostManager(config.mcp, network, workspace.root), () => profileNames.map(profile), memories, skills);
  const lane = new SessionLane();
  const clients = new Map<WebSocket, string>();
  const publish = (session: string, event: Event) => {
    if (event.type === 'approval') channels.approval(event.ticket);
    if (event.type === 'done') extractor?.wake();
    const data = JSON.stringify(event);
    for (const [socket, key] of clients) {
      if (key !== session || socket.readyState !== WebSocket.OPEN) continue;
      if (socket.bufferedAmount > 4 * 1024 * 1024) socket.close(1013);
      else socket.send(data);
    }
  };
  const publishTicket = (ticket: Ticket) => {
    const turn = store.db.prepare<[string], { session: string }>('SELECT session FROM turns WHERE id = ?').get(ticket.turn);
    if (turn) publish(turn.session, { type: 'approval', ticket, turn: ticket.turn });
  };
  const enqueue = (session: string, text: string, strict: boolean, origin?: (event: Event) => void, requestId?: string,
    background?: BackgroundTurn, dropped?: () => void) =>
    lane.enqueue(session, (signal, steering) => agent.run(session, text, strict || privateSession(session), signal,
      event => { publish(session, event); origin?.(event); }, steering, requestId, background), dropped);
  const adapters = options.adapters ?? [];
  if (!options.adapters) {
    const { telegram, feishu } = config.channels;
    if (telegram) {
      const secret = process.env[telegram.token_env];
      if (!secret) throw new Error(`缺少 Telegram 配置环境变量 ${telegram.token_env}`);
      adapters.push(telegramAdapter(telegram.owner_id, secret));
    }
    if (feishu) {
      const secret = process.env[feishu.app_secret_env];
      if (!secret) throw new Error(`缺少飞书配置环境变量 ${feishu.app_secret_env}`);
      adapters.push(feishuAdapter(feishu.owner_id, feishu.app_id, secret));
    }
  }
  const channels = new ChannelHub(adapters, store, workspace, new ChannelEgressGate(store, router, config), approval, {
    enqueue, busy: session => lane.busy(session), steer: (session, text) => lane.steer(session, text),
    cancel: session => lane.cancel(session), approval: publishTicket,
  });
  const scheduler = new Scheduler(store, config, {
    now: options.now,
    consolidate: () => consolidate.run(AbortSignal.any([offline.signal,AbortSignal.timeout(5*60_000)])),
    online: options.online ?? (async () => {
      const host = config.channels.telegram ? 'https://api.telegram.org' :
        config.channels.feishu ? 'https://open.feishu.cn' : 'https://www.cloudflare.com/cdn-cgi/trace';
      try { await fetch(host, { method: 'HEAD', redirect: 'manual', signal: AbortSignal.timeout(3500) }); return true; }
      catch { return false; }
    }),
    targets: target => [...channels.targets(target)],
    send: (target, notice) => channels.notify(target, notice, notice.text),
    heartbeatText: () => readFileSync(join(home, 'HEARTBEAT.md'), 'utf8'),
    run: (session, input, background) => new Promise(resolve => {
      const vault = new PiiVault();
      let text = '';
      let privacy: Privacy = 'PUBLIC';
      let budgetSkipped = false;
      enqueue(session, input, false, event => {
        if (event.type === 'delta') text += event.text;
        if (event.type === 'privacy') privacy = event.privacy;
        if (event.type === 'error' && /预算|付费请求|单价/.test(event.text)) budgetSkipped = true;
        if (event.type === 'done') resolve({ turn: event.turn, text: vault.mask(text), privacy, status: event.status, budgetSkipped });
      }, undefined, background, () => resolve({ text: '', privacy: 'PUBLIC', status: 'cancelled' }));
    }),
  });
  const taskId = z.object({ id: z.string().min(1) });
  Object.assign(tools, {
    schedule_list: define('查看定时任务及下一次运行时间', z.object({}), 'L0', true,
      () => JSON.stringify(scheduler.list())),
    schedule_upsert: define('添加 Cron 或一次性任务。允许 L2 审批的设置需在工作台由本人确认',
      z.object({ job: jobInput }), 'L1', true, ({ job }) => JSON.stringify(scheduler.upsert(job))),
    schedule_pause: define('暂停定时任务', taskId, 'L1', true,
      ({ id }) => scheduler.pause(id) ? '已暂停' : '找不到可暂停的任务'),
    schedule_delete: define('删除定时任务', taskId, 'L1', true,
      ({ id }) => scheduler.delete(id) ? '已删除' : '找不到可删除的任务'),
  });
  const state = (session: string, query = '') => ({
    events: store.events(session, query), mutations: store.mutations(session), tickets: store.tickets(session),
    workspace: workspace.root, privacy: store.privacy(session),
  });
  const app = new Hono();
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
    c.header('Cache-Control', 'no-store');
    c.header('X-Content-Type-Options', 'nosniff');
    c.header('Content-Security-Policy', "default-src 'self'; frame-ancestors 'none'; base-uri 'none'; object-src 'none'");
    await next();
  });
  app.use('/api/*', bodyLimit({ maxSize: 128_000 }));
  app.onError((error, c) => {
    const message = error instanceof z.ZodError ? '请求参数不符合约定' : error.message;
    return c.json({ error: message }, 400);
  });

  app.get('/api/health', c => c.json({ service: 'PepsiDot', pid:process.pid, version: '1.0.0', workspace: workspace.root }));
  app.get('/api/schedule', c => c.json(scheduler.list()));
  app.post('/api/schedule', async c => {
    const body = z.object({ job: jobInput, confirmL2: z.boolean().default(false) }).parse(await c.req.json());
    return c.json(scheduler.upsert(body.job, body.confirmL2), 201);
  });
  app.post('/api/schedule/:id/pause', c => c.json({ paused: scheduler.pause(c.req.param('id')) }));
  app.delete('/api/schedule/:id', c => c.json({ removed: scheduler.delete(c.req.param('id')) }));
  app.get('/api/notifications', c => c.json(scheduler.notices()));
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
  app.get('/api/sessions', c => c.json(store.db.prepare<[], { session: string }>(
    'SELECT DISTINCT session FROM turns ORDER BY session',
  ).all().map(row => row.session)));
  app.get('/api/sessions/:session', c => c.json(state(sessionName.parse(c.req.param('session')), c.req.query('q'))));
  app.get('/api/sessions/:session/transcript', c => {
    const session = sessionName.parse(c.req.param('session'));
    const transcript = store.transcript(session, c.req.query('q'));
    c.header('Content-Type', 'application/x-ndjson; charset=utf-8');
    c.header('Content-Disposition', `attachment; filename="${session.replaceAll(':','-')}.jsonl"`);
    return c.body(transcript.map(row => JSON.stringify(row) + '\n').join(''));
  });
  app.post('/api/sessions/:session/chat', async c => {
    const session = sessionName.parse(c.req.param('session'));
    const { text, strict, requestId } = message.parse(await c.req.json());
    if (/^(?:停|停止|取消|\/stop)$/i.test(text)) lane.cancel(session);
    else enqueue(session, text, strict, undefined, requestId);
    return c.json({ accepted: true }, 202);
  });
  app.post('/api/sessions/:session/cancel', c => {
    lane.cancel(sessionName.parse(c.req.param('session')));
    return c.json({ accepted: true });
  });
  app.post('/api/sessions/:session/steer', async c => {
    const { text, strict } = message.parse(await c.req.json());
    lane.steer(sessionName.parse(c.req.param('session')), strict ? `---\nprivacy: strict_local\n---\n${text}` : text);
    return c.json({ accepted: true });
  });
  app.post('/api/approvals/:id', async c => {
    const id = uuid.parse(c.req.param('id'));
    const selected = z.strictObject({ selected: z.record(uuid, z.string().regex(/^[a-f0-9]{64}$/)) }).parse(await c.req.json());
    const ticket = approval.decide(id, selected.selected);
    publishTicket(ticket);
    return c.json(ticket);
  });
  app.post('/api/approvals/items/:itemId/resolve', async c => {
    const { status } = z.object({ status: z.enum(['DONE', 'FAILED']) }).parse(await c.req.json());
    const ticket = approval.resolve(uuid.parse(c.req.param('itemId')), status);
    publishTicket(ticket);
    return c.json(ticket);
  });
  app.get('/api/consolidation', c => c.json(consolidate.list()));
  app.post('/api/consolidation/:id/restore', c => {
    const restored = consolidate.restore(uuid.parse(c.req.param('id')));
    if (restored) extractor?.wake();
    return c.json({ restored },restored ? 200 : 409);
  });
  app.get('/api/memories', c => c.json(memories.list(c.req.query('q'))));
  app.post('/api/memories', async c => {
    const memory = memories.save(memoryDraft.parse(await c.req.json()));
    extractor?.wake();
    return c.json(memory, 201);
  });
  app.put('/api/memories/:id', async c => {
    const memory = memories.save(memoryDraft.parse(await c.req.json()), { id: uuid.parse(c.req.param('id')) });
    extractor?.wake();
    return c.json(memory);
  });
  app.delete('/api/memories/:id', c => {
    memories.archive(uuid.parse(c.req.param('id')));
    return c.json({ archived: true });
  });
  app.post('/api/mutations/:id/undo', c => {
    const result = journal.undo(uuid.parse(c.req.param('id')));
    return c.json(result, 'conflict' in result ? 409 : 200);
  });
  app.get('/api/profiles', c => c.json(Object.fromEntries(profileNames.map(name => [name, profile(name)]))));
  app.put('/api/profiles/:name', async c => {
    const name = z.enum(profileNames).parse(c.req.param('name'));
    const { text } = profileText.parse(await c.req.json());
    atomicWrite(join(home, name), text);
    return c.json({ saved: true });
  });
  const webRoot = resolve(options.assetRoot ?? assetRoot);
  app.use('*', serveStatic({ root: webRoot }));
  app.notFound(c => c.json({ error: '未找到资源。请先执行 pnpm build。' }, 404));
  return { app, state, lane, clients, store, home, memories, approval, scheduler, ledger, vaults, consolidate,
    startServices: () => { channels.start(); extractor?.start(); vaults.start(); scheduler.start(); },
    closeServices: async () => { offline.abort(); await Promise.all([channels.close(), extractor?.close(), scheduler.close(),vaults.close(),browser.close()]); } };
}

export async function listenGateway(options: Parameters<typeof createGateway>[0] & { port?: number } = {}) {
  const gateway = createGateway(options);
  const websocket = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });
  const server = serve({ fetch: gateway.app.fetch, hostname: '127.0.0.1', port: options.port ?? gateway.config.port });
  server.on('upgrade', (req, socket, head) => {
    const host = `127.0.0.1:${(server.address() as AddressInfo).port}`;
    const origin = req.headers.origin;
    if (req.headers.host !== host || (origin && origin !== `http://${host}`)) {
      socket.destroy();
      return;
    }
    const url = new URL(req.url ?? '/', `http://${host}`);
    const session = sessionName.safeParse(url.searchParams.get('session') ?? 'main');
    if (url.pathname !== '/ws' || !session.success) {
      socket.destroy();
      return;
    }
    websocket.handleUpgrade(req, socket, head, client => {
      gateway.clients.set(client, session.data);
      client.on('close', () => gateway.clients.delete(client));
      client.on('error', () => client.terminate());
      client.send(JSON.stringify({ type: 'snapshot', ...gateway.state(session.data) }));
    });
  });
  try {
    if (!server.listening) await once(server, 'listening');
  } catch (error) {
    websocket.close();
    gateway.release();
    throw error;
  }
  const port = (server.address() as AddressInfo).port;
  gateway.startServices();
  return {
    ...gateway, port,
    async close() {
      const stopped = new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
      for (const socket of gateway.clients.keys()) socket.terminate();
      websocket.close();
      gateway.scheduler.stop();
      await gateway.lane.close();
      await gateway.closeServices();
      await stopped;
      gateway.release();
    },
  };
}
