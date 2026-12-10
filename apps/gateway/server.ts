import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { serve } from '@hono/node-server';
import type { WebSocket } from 'ws';
import { z } from 'zod';
import { ConnectorRegistry, digestContent } from '../../packages/connectors/registry.js';
import { mailPrivacy } from '../../packages/connectors/mail-digest.js';
import type { DigestRow, MailClientFactory } from '../../packages/connectors/mail-watcher.js';
import { AgentLoop } from '../../packages/core/agent.js';
import { ChannelEgressGate } from '../../packages/channels/egress.js';
import { ChannelHub, privateSession } from '../../packages/channels/hub.js';
import { feishuAdapter } from '../../packages/channels/feishu.js';
import { telegramAdapter } from '../../packages/channels/telegram.js';
import type { ChannelAdapter } from '../../packages/channels/types.js';
import { FactExtractor } from '../../packages/memory/extractor.js';
import { Memories, type Embed } from '../../packages/memory/memories.js';
import { Vaults } from '../../packages/memory/vaults.js';
import { Consolidator } from '../../packages/memory/consolidation.js';
import { BrowserSandbox, type BrowserFixture } from '../../packages/tools/browser.js';
import { Store } from '../../packages/memory/store.js';
import { pruneTraces } from '../../packages/memory/trace.js';
import { BudgetLedger } from '../../packages/router/budget.js';
import { higherPrivacy, PiiVault } from '../../packages/router/pii.js';
import { embeddingIdentity, localEmbeddings } from '../../packages/router/embeddings.js';
import { SdkModelRouter, type ModelRouter } from '../../packages/router/models.js';
import { OutboundNetworkAuditor, type Fetch } from '../../packages/router/network.js';
import { loadConfig, profileNames } from '../../packages/shared/config.js';
import type { BackgroundTurn, Event, Privacy, Ticket } from '../../packages/shared/protocol.js';
import { ApprovalHub } from '../../packages/tools/approval.js';
import { MCPHostManager } from '../../packages/tools/mcp.js';
import { builtins, define } from '../../packages/tools/tools.js';
import { Skills } from '../../packages/tools/skills.js';
import type { readWebPage } from '../../packages/tools/web.js';
import { Workspace, WorkspaceMutationJournal } from '../../packages/tools/workspace.js';
import { createApp, type Broadcast } from './app.js';
import { attachWebSockets, liveData, sendSocket } from './ws.js';
import { SessionLane } from './lane.js';
import { Scheduler, jobInput } from './scheduler/scheduler.js';

type GatewayOptions = { home?: string; router?: ModelRouter; fetch?: Fetch; assetRoot?: string;
  adapters?: ChannelAdapter[]; mailClient?: MailClientFactory; embed?: Embed; extraction?: boolean; approvalWindowMs?: number;
  now?: () => number; online?: () => Promise<boolean>; webReader?: typeof readWebPage; browserFixture?: BrowserFixture };
type BackgroundResult = { turn?: string; text: string; privacy: Privacy; status: string; budgetSkipped?: boolean };

export function createGateway(options: GatewayOptions = {}) {
  const { home, workspace: workspacePath, config } = loadConfig(options.home);
  const lock = new Database(join(home, 'data', 'gateway.lock'), { timeout: 100 });
  let store: Store | undefined;
  try {
    lock.exec('BEGIN EXCLUSIVE');
    store = new Store(join(home, 'data', 'pepsidot.db'));
    const gateway = assemble(home, workspacePath, config, store, options);
    return { ...gateway, config, release: () => {
      try { if (store!.db.open) store!.db.close(); }
      finally { if (lock.open) lock.close(); }
    } };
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
  let sendBudgetWarning: ((period: string) => void) | undefined;
  const ledger = new BudgetLedger(store, config.budget, period => sendBudgetWarning?.(period), options.now);
  const router = options.router ?? new SdkModelRouter(config, network, ledger);
  const embed = options.embed ?? localEmbeddings(config, network);
  const memories = new Memories(store, embeddingIdentity(config), embed);
  const vaults = new Vaults(store,config,home,embed);
  const browser = new BrowserSandbox(join(home,'data','browser-profile'),store,options.browserFixture);
  const consolidate = new Consolidator(store,memories,router,options.now);
  const offline = new AbortController();
  const extractor = options.extraction !== false ? new FactExtractor(store, memories, router) : undefined;
  const profile = (name: typeof profileNames[number]) => readFileSync(join(home, name), 'utf8');
  const skills = new Skills(join(home, 'skills'));
  const tools = builtins(workspace, journal, store, config, memories, join(home, 'data', 'trash'), options.webReader);
  Object.assign(tools,browser.tools(),config.vaults.length ? vaults.tools() : {});
  const mcp = new MCPHostManager(config.mcp, network, workspace.root, { idleTtlMs: 5 * 60_000 });
  const agent = new AgentLoop(store, config, workspace, router, tools,
    approval, mcp, () => profileNames.map(profile), memories, skills);
  const lane = new SessionLane();
  const clients = new Map<WebSocket, string>();
  const broadcast: Broadcast = ({ topic, session, action }) => {
    const data = JSON.stringify({ type: 'sync', topic, session, action });
    for (const socket of clients.keys()) sendSocket(socket, data);
  };
  const saveMemory = tools.memory_store.run;
  tools.memory_store.run = async (input, meta) => {
    const result = await saveMemory(input, meta);
    broadcast({ topic: 'memories', action: 'save' });
    return result;
  };
  let publishApproval: ((ticket: Ticket) => void) | undefined;
  const publish = (session: string, event: Event) => {
    if (event.type === 'approval') publishApproval?.(event.ticket);
    if (event.type === 'done') extractor?.wake();
    const data = liveData(event);
    for (const [socket, key] of clients) if (key === session) sendSocket(socket, data);
    if (event.type === 'approval') broadcast({ topic: 'approvals', session, action: 'approval' });
    if (event.type === 'done') broadcast({ topic: 'sessions', session, action: 'done' });
  };
  const publishTicket = (ticket: Ticket) => {
    const turn = store.db.prepare<[string], { session: string }>('SELECT session FROM turns WHERE id = ?').get(ticket.turn);
    if (turn) publish(turn.session, { type: 'approval', ticket, turn: ticket.turn });
  };
  const enqueue = (session: string, text: string, strict: boolean, origin?: (event: Event) => void, requestId?: string,
    background?: BackgroundTurn, dropped?: () => void, retry = false) =>
    lane.enqueue(session, (signal, steering) => agent.run(session, text, strict || privateSession(session), signal,
      event => { try { publish(session, event); } finally { origin?.(event); } }, steering, requestId, background, retry), dropped);
  const adapters = options.adapters ?? [];
  if (!options.adapters) {
    const { telegram, feishu } = config.channels;
    if (telegram) {
      const secret = process.env[telegram.token_env];
      if (secret) adapters.push(telegramAdapter(telegram.owner_id, secret));
    }
    if (feishu) {
      const secret = process.env[feishu.app_secret_env];
      if (secret) adapters.push(feishuAdapter(feishu.owner_id, feishu.app_id, secret));
    }
  }
  const channels = new ChannelHub(adapters, store, workspace, new ChannelEgressGate(store, router, config), approval, {
    enqueue, busy: session => lane.busy(session), steer: (session, text) => lane.steer(session, text),
    cancel: session => lane.cancel(session), approval: publishTicket,
  });
  publishApproval = ticket => channels.approval(ticket);
  const scheduler = new Scheduler(store, config, {
    now: options.now,
    consolidate: async () => {
      await consolidate.run(AbortSignal.any([offline.signal, AbortSignal.timeout(5 * 60_000)]));
      broadcast({ topic: 'memories', action: 'run' });
    },
    changed: action => broadcast({ topic: 'schedule', action }),
    online: options.online ?? (async () => {
      const host = config.channels.telegram ? 'https://api.telegram.org' :
        config.channels.feishu ? 'https://open.feishu.cn' : 'https://www.cloudflare.com/cdn-cgi/trace';
      try {
        const response = await fetch(host, { method: 'HEAD', redirect: 'manual', signal: AbortSignal.timeout(3500) });
        await response.body?.cancel();
        return true;
      }
      catch { return false; }
    }),
    targets: target => [...channels.targets(target)],
    send: async (target, notice) => {
      if (target === 'web') {
        // Mail clients already consume this envelope as-is.
        const data = notice.mail ? JSON.stringify(notice.mail) : liveData({
          type: 'notification', source: 'system', urgency: notice.urgency, text: notice.text, turn: notice.turn ?? null,
        });
        for (const socket of clients.keys()) sendSocket(socket, data);
      }
      await channels.notify(target, notice, notice.text);
    },
    heartbeatText: () => readFileSync(join(home, 'HEARTBEAT.md'), 'utf8'),
    run: (session, input, background) => {
      let resolve!: (result: BackgroundResult) => void;
      const promise = new Promise<BackgroundResult>(done => { resolve = done; });
      const vault = new PiiVault();
      let text = '';
      let stepText = '';
      let privacy: Privacy = 'PUBLIC';
      let budgetSkipped = false;
      enqueue(session, input, false, event => {
        if (event.type === 'delta') {
          text += event.text;
          stepText += event.text;
        }
        if (event.type === 'tool') stepText = '';
        if (event.type === 'privacy') privacy = event.privacy;
        if (event.type === 'error' && /预算|付费请求|单价/.test(event.text)) budgetSkipped = true;
        if (event.type === 'done') {
          const turn = store.db.prepare('SELECT 1 FROM turns WHERE id=?').get(event.turn) ? event.turn : undefined;
          resolve({ turn, text: vault.mask(stepText || text), privacy, status: event.status, budgetSkipped });
        }
      }, undefined, background, () => resolve({ text: '', privacy: 'PUBLIC', status: 'cancelled' }));
      return promise;
    },
  });
  sendBudgetWarning = period => {
    void scheduler.notify('all_im', { privacy: 'PUBLIC', urgency: 'normal', text: `${period} 已达到预算预警线，后台付费请求暂停。` })
      .catch(error => console.error('PepsiDot 预算告警发送失败', error));
  };
  const registry = new ConnectorRegistry(config,store,adapters,mcp,network,router,async (account,rows,commit) => {
    const entries = rows.map(digestContent);
    const latest = entries.at(-1)!;
    const urgent = entries.some(entry => entry.urgency === 'urgent');
    const privacy = entries.reduce((level,entry) => higherPrivacy(level,mailPrivacy(entry.privacy_level)),mailPrivacy(account.privacy));
    const title = entries.length === 1 ? latest.title || latest.subject || '有效邮件' : entries.length + ' 封有效新邮件';
    const summary = entries.length === 1 ? [...latest.summary, ...latest.action_items.map(item => '待办 · ' + item)] :
      entries.slice(-8).map(entry => [entry.from_addr,entry.title || entry.subject,entry.summary[0],
        entry.action_items[0] && '待办 · ' + entry.action_items[0]].filter(Boolean).join(' · '));
    const text = [account.label + (urgent ? ' · 紧急' : '') + ' · ' + title,
      ...(entries.length === 1 && latest.from_addr ? ['发件人 ' + latest.from_addr] : []), ...summary].join('\n');
    await scheduler.notify(account.target_channel, {
      text, privacy, urgency:urgent ? 'urgent' : 'normal',
      mail:{ type:'notification',source:'mail',digestId:latest.id,urgency:urgent ? 'urgent' : 'normal',title,summary },
    },false,commit);
  },options.mailClient);
  const taskId = z.object({ id: z.string().min(1) });
  Object.assign(tools, {
    schedule_list: define('查看定时任务及下一次运行时间', z.object({}), 'L0', true,
      () => JSON.stringify(scheduler.list())),
    schedule_upsert: define('添加 Cron 或一次性任务。允许 L2 审批的设置需在工作台由本人确认',
      z.object({ job: jobInput }), 'L1', true, ({ job }) => JSON.stringify(scheduler.upsert(job))),
    schedule_pause: define('暂停定时任务', taskId, 'L1', true,
      ({ id }) => scheduler.pause(id) ? '已暂停' : '找不到可暂停的任务'),
    schedule_resume: define('恢复已暂停的定时任务', taskId, 'L1', true,
      ({ id }) => scheduler.resume(id) ? '已恢复' : '找不到可恢复的任务'),
    schedule_delete: define('删除定时任务', taskId, 'L1', true,
      ({ id }) => scheduler.delete(id) ? '已删除' : '找不到可删除的任务'),
  });
  const state = (session: string, query = '', limit?: number, before = Number.MAX_SAFE_INTEGER) => {
    const page = limit ? store.sessions.page(session, before, limit) : undefined;
    const mail = store.db.prepare<[string],DigestRow>('SELECT * FROM mail_events WHERE linked_session=?').get(session);
    return {
      events: store.events(session, query, page?.turns), mutations: store.mutations(session, page?.turns),
      tickets: store.tickets(session, page?.turns), nextBeforeSeq: page?.nextBeforeSeq ?? null,
      workspace: workspace.root, privacy: store.privacy(session), session: store.sessions.get(session), mail: mail && digestContent(mail),
    };
  };
  const app = createApp({
    approval, publishTicket, publish, broadcast, registry, vaults, scheduler, ledger, store, state, lane, clients, enqueue,
    consolidate, offlineSignal: offline.signal, extractor, memories, skills, journal, home, workspace, config, options,
  });
  return { app, state, lane, clients, store, home, memories, approval, scheduler, ledger, vaults, consolidate, registry,
    startServices: () => { channels.start(); extractor?.start(); vaults.start(); scheduler.start(); registry.start(); },
    closeServices: async () => {
      offline.abort();
      try { await registry.close(); }
      finally {
        const results = await Promise.allSettled([channels.close(), extractor?.close(), scheduler.close(), vaults.close(), browser.close(), mcp.close()]);
        for (const result of results) if (result.status === 'rejected') throw result.reason;
      }
    } };
}

export async function listenGateway(options: Parameters<typeof createGateway>[0] & { port?: number } = {}) {
  const gateway = createGateway(options);
  const server = serve({
    createServer, fetch: gateway.app.fetch, hostname: '127.0.0.1', port: options.port ?? gateway.config.port,
  }) as ReturnType<typeof createServer>;
  const closeSockets = attachWebSockets(server, gateway.clients, session => gateway.state(session, '', 40));
  try {
    if (!server.listening) await once(server, 'listening');
  } catch (error) {
    closeSockets();
    gateway.release();
    throw error;
  }
  const port = (server.address() as AddressInfo).port;
  let closing: Promise<void> | undefined;
  const shutdown = async () => {
    closeSockets();
    gateway.scheduler.stop();
    const stopped = new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    server.closeIdleConnections();
    const timer = setTimeout(() => server.closeAllConnections(), 1000);
    try {
      const services = gateway.lane.close().finally(() => gateway.closeServices());
      const results = await Promise.allSettled([stopped, services]);
      for (const result of results) if (result.status === 'rejected') throw result.reason;
    } finally {
      clearTimeout(timer);
      gateway.release();
    }
  };
  try { gateway.startServices(); }
  catch (error) { await shutdown(); throw error; }
  return { ...gateway, port, close: () => closing ??= shutdown() };
}
