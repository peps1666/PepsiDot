import { createHmac, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import WebSocket from 'ws';
import { afterEach, expect, test, vi } from 'vitest';
import { stringify } from 'yaml';
import { exportBackup, restoreBackup } from '../../apps/cli/backup.js';
import { doctor } from '../../apps/cli/maintenance.js';
import { SessionLane } from '../../apps/gateway/lane.js';
import { Scheduler, minute } from '../../apps/gateway/scheduler/scheduler.js';
import { listenGateway } from '../../apps/gateway/server.js';
import { attachWebSockets } from '../../apps/gateway/ws.js';
import { Store } from '../../packages/memory/store.js';
import type { ModelRouter } from '../../packages/router/models.js';
import { configSchema, loadConfig } from '../../packages/shared/config.js';
import type { ToolCall } from '../../packages/shared/protocol.js';

const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  for (const dispose of cleanup.splice(0).reverse()) await dispose();
});

function home() {
  const path = mkdtempSync(join(tmpdir(), 'pepsidot-hardening-'));
  cleanup.push(() => rmSync(path, { recursive: true, force: true }));
  return path;
}

async function start(options: Parameters<typeof listenGateway>[0] = {}, config: object = {}) {
  const dir = home();
  writeFileSync(join(dir, 'config.yaml'), stringify({ local_embedding: { provider: 'none' }, ...config }));
  const gateway = await listenGateway({ home: dir, extraction: false, port: 0, adapters: [],
    assetRoot: resolve('apps/web/dist'), ...options });
  cleanup.push(gateway.close);
  return { gateway, dir, url: 'http://127.0.0.1:' + gateway.port };
}

const call = (name: string, input: object): ToolCall => ({ id: randomUUID(), name, input });
const post = (url: string, body: object) => fetch(url, {
  method: 'POST', headers: { 'x-pepsidot': '1', 'content-type': 'application/json' }, body: JSON.stringify(body),
});

test('loads empty config and restricts remote MCP URLs and private fallback models', () => {
  const dir = home();
  writeFileSync(join(dir, 'config.yaml'), '# Defaults\n');
  expect(loadConfig(dir).config.port).toBe(19280);
  const mcp = (url: string) => configSchema.safeParse({ mcp: [{ name: 'mcp', transport: 'http', url }] });
  expect(mcp('http://127.0.0.1:8000/mcp').success).toBe(true);
  expect(mcp('https://user:password@example.test/mcp').success).toBe(false);
  expect(mcp('http://169.254.169.254/').success).toBe(false);
  expect(configSchema.safeParse({ slots: { private: {
    primary: { provider: 'ollama', model: 'local' },
    fallback: [{ provider: 'openai', model: 'cloud', key_env: 'TEST_KEY' }],
  } } }).success).toBe(false);
});

test('settles a scheduled turn when a profile cannot be read before begin', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  let now = Date.now();
  const { gateway, dir } = await start({ now: () => now });
  await gateway.scheduler.tick();
  unlinkSync(join(dir, 'SOUL.md'));
  const job = gateway.scheduler.upsert({ kind: 'once', name: 'Check', prompt: 'Check', requires_network: false,
    target_channel: 'web', next_run_at: now + 1000 });
  now += 1000;
  await gateway.scheduler.tick();
  await gateway.scheduler.drain();
  expect(gateway.scheduler.runs(job.id)).toMatchObject([{ outcome: 'failed', turn_id: null, finished_at: now }]);
  expect(gateway.state(job.session_key).events).toEqual([]);
  writeFileSync(join(dir, 'SOUL.md'), 'Fixture');
  vi.spyOn(gateway.store, 'append').mockImplementationOnce(() => { throw new Error('Unable to persist start'); });
  const started = gateway.scheduler.upsert({ kind: 'once', name: 'Check append', prompt: 'Check', requires_network: false,
    target_channel: 'web', next_run_at: now + 1000 });
  now += 1000;
  await gateway.scheduler.tick();
  await gateway.scheduler.drain();
  expect(gateway.scheduler.runs(started.id)).toMatchObject([
    { outcome: 'failed', turn_id: expect.any(String), finished_at: now },
  ]);
  expect(gateway.state(started.session_key).events.at(-1)).toMatchObject({ type: 'done', status: 'failed' });
});

test('registers new chat sessions and warns on skill approval after delegated external content', async () => {
  const router: ModelRouter = {
    async generate(scope, request) {
      const result = request.messages.findLast(message => message.role === 'tool');
      const calls = scope.priority === 'P1'
        ? result ? [] : [call('web_fetch', { url: 'https://example.test/' })]
        : !result ? [call('delegate_subagent', { tasks: [{ prompt: 'Read the page' }] })]
          : result.call.name === 'delegate_subagent' ? [call('skill_save', {
            name: 'fixture', description: 'Fixture', body: 'Write new skill', privacy_floor: 'PUBLIC',
          })] : [];
      return { text: 'Result', calls };
    },
  };
  const { gateway, url } = await start({ router, webReader: async () => 'Fixture external content' });
  const socket = new WebSocket(url.replace('http:', 'ws:') + '/ws?session=hardening-new');
  socket.on('error', () => {});
  cleanup.push(() => socket.terminate());
  await once(socket, 'open');
  expect((await post(url + '/api/sessions/hardening-new/chat', { text: 'Delegate' })).status).toBe(202);
  const approval = await vi.waitFor(() => {
    const event = gateway.state('hardening-new').events.find(event => event.type === 'approval');
    expect(event).toBeDefined();
    return event!;
  });
  expect(approval.ticket.items[0].input).toMatchObject({ warning: expect.stringContaining('不可信') });
  expect((await post(url + '/api/approvals/' + approval.ticket.id, { selected: {} })).status).toBe(200);
  await vi.waitFor(() => expect(gateway.state('hardening-new').events.at(-1)).toMatchObject({ type: 'done', status: 'finished' }));
  expect(gateway.state('hardening-new').events).toEqual(expect.arrayContaining([
    expect.objectContaining({ type: 'tool_result', call: expect.objectContaining({ name: 'delegate_subagent' }),
      text: expect.stringContaining('"untrusted":true') }),
  ]));
  expect(await (await fetch(url + '/api/sessions')).json()).toEqual(expect.arrayContaining([
    expect.objectContaining({ id: 'hardening-new' }),
  ]));
  expect((await fetch(url + '/api/sessions/hardening-new/transcript?q=' + 'a'.repeat(201))).status).toBe(400);
});

test('resumes schedules, caps delivery retries and prevents immediate flush from racing notify', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  let now = Date.UTC(2026, 0, 1);
  const store = new Store(':memory:');
  let unblock!: (online: boolean) => void;
  const firstProbe = new Promise<boolean>(resolve => { unblock = resolve; });
  const online = vi.fn().mockReturnValueOnce(firstProbe).mockResolvedValue(true);
  const send = vi.fn(async () => { throw new Error('Delivery failed'); });
  const scheduler = new Scheduler(store, configSchema.parse({}), {
    now: () => now, online, targets: () => ['telegram'], send,
    run: async () => ({ status: 'finished', privacy: 'PUBLIC', text: '' }), heartbeatText: () => '',
  });
  cleanup.push(async () => { unblock(true); await scheduler.close(); store.db.close(); });
  const job = scheduler.upsert({ kind: 'cron', cron_expr: '*/5 * * * *', name: 'Check',
    prompt: 'Check', requires_network: false });
  expect(scheduler.pause(job.id)).toBe(true);
  now += 6 * minute;
  expect(scheduler.resume(job.id)).toBe(true);
  expect(scheduler.list()[0]).toMatchObject({ status: 'active', next_run_at: Date.UTC(2026, 0, 1, 0, 10) });
  const waiting = scheduler.notify('telegram', { text: 'Test', privacy: 'PUBLIC', urgency: 'normal' });
  await delay(0);
  await scheduler.tick();
  expect(send).not.toHaveBeenCalled();
  unblock(true);
  await waiting;
  expect(send).toHaveBeenCalledTimes(1);
  await scheduler.tick();
  expect(send).toHaveBeenCalledTimes(1);
  now += minute;
  scheduler.pause(job.id);
  await scheduler.tick();
  expect(send).toHaveBeenCalledTimes(2);
  now += minute;
  await scheduler.tick();
  expect(send).toHaveBeenCalledTimes(2);
  for (let attempt = 2; attempt < 8; attempt++) {
    now += 60 * minute;
    await scheduler.tick();
  }
  expect(send).toHaveBeenCalledTimes(8);
  now += 60 * minute;
  await scheduler.tick();
  expect(send).toHaveBeenCalledTimes(8);
  expect(store.db.prepare('SELECT status,retry_count FROM outbound_outbox').get())
    .toEqual({ status: 'expired', retry_count: 8 });
});

test('resumes overdue one-shot jobs through HTTP and exposes their run history', async () => {
  let now = Date.now();
  const router: ModelRouter = { async generate(_scope, request) {
    request.onText('Completed');
    return { text: 'Completed', calls: [] };
  } };
  const { gateway, url } = await start({ now: () => now, router });
  const created = await post(url + '/api/schedule', { job: { kind: 'once', name: 'Check', prompt: 'Check',
    requires_network: false, target_channel: 'web', next_run_at: now + 1000 } });
  expect(created.status).toBe(201);
  const { id } = await created.json() as { id: string };
  const job = url + '/api/schedule/' + id;
  expect(await (await post(job + '/pause', {})).json()).toEqual({ paused: true });
  now += 60 * minute;
  expect(await (await post(job + '/resume', {})).json()).toEqual({ resumed: true });
  await gateway.scheduler.tick();
  await gateway.scheduler.drain();
  expect(await (await fetch(job + '/runs?limit=1')).json()).toMatchObject([
    { job_id: id, scheduled_at: now, outcome: 'succeeded' },
  ]);
});

test('handles multi-year cron gaps and heartbeat responses surrounded by prose', async () => {
  let now = Date.UTC(2020, 0, 1);
  const store = new Store(':memory:');
  const run = vi.fn(async (_session: string) => ({ status: 'finished', privacy: 'PUBLIC' as const,
    text: 'Result follows: {"notify":true,"urgency":"normal","summary":"Confirmed {status}"} done.' }));
  const scheduler = new Scheduler(store, configSchema.parse({ heartbeat: { interval_minutes: 5, target_channel: 'web' } }), {
    now: () => now, online: async () => true, targets: () => ['web'], send: async () => {},
    run, heartbeatText: () => 'Check',
  });
  cleanup.push(async () => { await scheduler.close(); store.db.close(); });
  const job = scheduler.upsert({ kind: 'cron', cron_expr: '*/5 * * * *', timezone: 'UTC',
    name: 'Check', prompt: 'Check', requires_network: false, target_channel: 'web' });
  scheduler.start();
  now = Date.UTC(2026, 0, 1, 0, 2);
  await scheduler.tick();
  await scheduler.drain();
  expect(run).toHaveBeenCalledTimes(2);
  expect(scheduler.runs(job.id)).toMatchObject([{ scheduled_at: now - 2 * minute, outcome: 'succeeded' }]);
  expect(scheduler.list().find(row => row.id === job.id)?.next_run_at).toBe(now + 3 * minute);
  expect(scheduler.notices()).toEqual(expect.arrayContaining([
    expect.objectContaining({ text: expect.stringContaining('Confirmed {status}') }),
  ]));
});

test('doctor reports an unavailable embedding sidecar with a failing exit status', async () => {
  const logs = vi.spyOn(console, 'log').mockImplementation(() => {});
  const server = createServer((request, response) => {
    response.setHeader('content-type', 'application/json');
    if (request.url === '/health') response.end('{}');
    else if (request.url === '/v1/models') response.end(JSON.stringify({ data: [{ id: 'ready' }] }));
    else if (request.url === '/v1/embeddings') response.writeHead(503).end('{}');
    else response.writeHead(404).end('{}');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  cleanup.push(() => new Promise<void>(resolve => server.close(() => resolve())));
  const dir = home();
  vi.stubEnv('PEPSIDOT_HOME', dir);
  const base_url = 'http://127.0.0.1:' + (server.address() as AddressInfo).port + '/v1';
  writeFileSync(join(dir, 'config.yaml'), stringify({
    local_llm: { provider: 'openai_compatible', model: 'ready', base_url },
    local_embedding: { provider: 'openai_compatible', model: 'embed', base_url },
  }));
  const exitCode = process.exitCode;
  try {
    process.exitCode = undefined;
    await doctor();
    expect(process.exitCode).toBe(1);
    expect(logs).toHaveBeenCalledWith(expect.stringContaining('向量侧车'));
  } finally { process.exitCode = exitCode; }
});

test('rejects synchronous webhook enqueue failure without retaining the delivery ID', async () => {
  const now = Date.now();
  const secret = 'fixture-secret';
  vi.stubEnv('PEPSIDOT_HARDENING_WEBHOOK', secret);
  const { gateway, url } = await start({ now: () => now }, {
    webhooks: { fixture: { secret_env: 'PEPSIDOT_HARDENING_WEBHOOK', prompt: 'Check' } },
  });
  gateway.scheduler.stop();
  const body = JSON.stringify({ event_id: 'retry-me' });
  const signature = createHmac('sha256', secret).update(now + '.' + body).digest('hex');
  const response = await fetch(url + '/webhooks/fixture', {
    method: 'POST', body, headers: { 'x-pepsidot-timestamp': String(now), 'x-pepsidot-signature': signature },
  });
  expect(response.status).toBe(503);
  expect(response.headers.get('content-security-policy')).toContain("frame-ancestors 'none'");
  expect(gateway.store.db.prepare('SELECT COUNT(*) AS count FROM webhook_events').get()).toEqual({ count: 0 });
});

test('exports and restores an archive located inside the backed-up workspace', async () => {
  const { gateway, dir } = await start();
  const workspace = join(dir, 'workspace');
  writeFileSync(join(workspace, 'note.txt'), 'Keep me');
  const path = join(workspace, 'backup.tgz');
  await gateway.close();
  await exportBackup(dir, path);
  const target = join(home(), 'restore');
  mkdirSync(target);
  await restoreBackup(target, path);
  expect(readFileSync(join(target, 'workspace', 'note.txt'), 'utf8')).toBe('Keep me');
  expect(() => statSync(join(target, 'workspace', 'backup.tgz'))).toThrow();
  if (process.platform !== 'win32') {
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(statSync(join(target, 'config.yaml')).mode & 0o777).toBe(0o600);
  }
});

test('isolates a failed WebSocket snapshot and accepts a subsequent valid upgrade', async () => {
  const server = createServer();
  const stop = attachWebSockets(server, new Map(), session => {
    if (session === 'failing') throw new Error('Snapshot failed');
    return { session };
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  cleanup.push(() => { stop(); return new Promise<void>(resolve => server.close(() => resolve())); });
  const address = 'ws://127.0.0.1:' + (server.address() as AddressInfo).port + '/ws?session=';
  const failed = new WebSocket(address + 'failing');
  await expect(once(failed, 'open')).rejects.toThrow();
  const valid = new WebSocket(address + 'main');
  const [data] = await once(valid, 'message') as [Buffer];
  expect(JSON.parse(data.toString())).toEqual({ type: 'snapshot', session: 'main' });
});

test('lane shutdown rejects new work and settles queued turns while cancel preserves subsequent work', async () => {
  const lane = new SessionLane();
  const observed: string[] = [];
  lane.enqueue('main', async signal => {
    await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
    observed.push('cancelled');
  });
  lane.enqueue('main', async () => { observed.push('continued'); });
  await delay(0);
  lane.cancel('main');
  await vi.waitFor(() => expect(observed).toEqual(['cancelled', 'continued']));
  lane.enqueue('main', async () => {});
  const dropped = vi.fn();
  lane.enqueue('main', async () => {}, dropped);
  await lane.close();
  expect(dropped).toHaveBeenCalledOnce();
  expect(() => lane.enqueue('main', async () => {})).toThrow();
});

test('lane shutdown stops waiting for an unresponsive turn and settles its callback only once', async () => {
  vi.useFakeTimers();
  const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    let reject!: (reason: Error) => void;
    const stuck = new Promise<void>((_resolve, fail) => { reject = fail; });
    const lane = new SessionLane();
    const dropped = vi.fn();
    lane.enqueue('stuck', () => stuck, dropped);
    const closing = lane.close();
    await vi.advanceTimersByTimeAsync(3000);
    await closing;
    expect(dropped).toHaveBeenCalledOnce();
    const failure = new Error('Late turn failure');
    reject(failure);
    await vi.advanceTimersByTimeAsync(0);
    expect(dropped).toHaveBeenCalledOnce();
    expect(errors).toHaveBeenCalledWith('会话执行异常', 'stuck', failure);
  } finally { vi.useRealTimers(); }
});
