import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import WebSocket from 'ws';
import { afterEach, expect, test, vi } from 'vitest';
import { stringify } from 'yaml';
import { createFileLogger, gatewayLogPath } from '../../apps/gateway/logger.js';
import { minute, Scheduler } from '../../apps/gateway/scheduler/scheduler.js';
import { listenGateway } from '../../apps/gateway/server.js';
import { Store } from '../../packages/memory/store.js';
import { configSchema } from '../../packages/shared/config.js';

const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const dispose of cleanup.splice(0).reverse()) await dispose();
  vi.restoreAllMocks();
});

function home() {
  const path = mkdtempSync(join(tmpdir(), 'pepsidot-r2-'));
  cleanup.push(() => rmSync(path, { recursive: true, force: true }));
  return path;
}

function writeConfig(dir: string, config: object) {
  writeFileSync(join(dir, 'config.yaml'), stringify({ local_embedding: { provider: 'none' }, ...config }));
}

async function start(options: Parameters<typeof listenGateway>[0] = {}, config = {}) {
  const dir = options.home ?? home();
  writeConfig(dir, config);
  const gateway = await listenGateway({ extraction: false, port: 0, adapters: [], assetRoot: resolve('apps/web/dist'), ...options, home: dir });
  cleanup.push(gateway.close);
  const url = 'http://127.0.0.1:' + gateway.port;
  const request = (path: string, method = 'GET', body?: object) => fetch(url + '/api' + path, {
    method, body: body && JSON.stringify(body), headers: { 'x-pepsidot': '1', 'content-type': 'application/json' },
  });
  return { gateway, dir, url, request };
}

async function subscribe(url: string, session: string) {
  const socket = new WebSocket(url.replace('http:', 'ws:') + '/ws?session=' + encodeURIComponent(session));
  cleanup.push(() => socket.terminate());
  const events: unknown[] = [];
  socket.on('message', raw => events.push(JSON.parse(raw.toString())));
  await once(socket, 'open');
  return events;
}

test('rotates JSONL files and redacts PII, credentials, nested secrets and Error details', () => {
  const dir = home();
  const path = gatewayLogPath(dir);
  const logger = createFileLogger(dir, 512);
  for (let index = 0; index < 7; index++) logger.write('info', `event ${index} ` + 'x'.repeat(350));
  expect(readFileSync(`${path}.3`, 'utf8')).toContain('event 3');
  expect(existsSync(`${path}.4`)).toBe(false);
  const phone = '13800138000';
  const id = '11010519491231002X';
  const card = '4111 1111 1111 1111';
  const key = 'sk-fakeExampleSecretValue';
  const error = new Error(`Failure ${phone}`);
  error.stack = `${error.message} ${'x'.repeat(5000)} ${key}`;
  logger.write('error', `${id} ${card} ${key}`, { phone, password: 'private-value' }, error);
  const raw = readFileSync(path, 'utf8');
  for (const value of [phone, id, card, key, 'private-value']) expect(raw).not.toContain(value);
  const entry = JSON.parse(raw);
  expect(entry).toMatchObject({ level: 'error', at: expect.any(String), message: '<ID_2> <CARD_3> <KEY_1>', details: [
    { phone: '<PHONE_4>', password: '[REDACTED]' }, { name: 'Error', message: 'Failure <PHONE_4>', stack: expect.any(String) },
  ] });
  expect(entry.details[1].stack.length).toBe(4096);
  if (process.platform !== 'win32') expect(statSync(join(dir, 'logs')).mode & 0o777).toBe(0o700);
});

test.each(['uncaughtException', 'unhandledRejection'] as const)('logs %s without changing the worker exit', async origin => {
  const dir = home();
  const moduleUrl = pathToFileURL(resolve('dist/apps/gateway/logger.js')).href;
  const fail = origin === 'uncaughtException' ? 'setImmediate(() => { throw failure; });' : 'void Promise.reject(failure);';
  await expect(promisify(execFile)(process.execPath, ['--unhandled-rejections=strict', '--input-type=module', '-e', `
    import { installFileLogger } from ${JSON.stringify(moduleUrl)};
    installFileLogger(${JSON.stringify(dir)});
    console.log('stdout fixture');
    console.warn('warning fixture');
    console.error('error fixture');
    const failure = Error('fixture 13800138000');
    ${fail}
  `], { windowsHide: true, encoding: 'utf8' })).rejects.toMatchObject({ code: 1,
    stdout: expect.stringContaining('stdout fixture'), stderr: expect.stringContaining('warning fixture'),
  });
  const entries = readFileSync(gatewayLogPath(dir), 'utf8').trim().split('\n').map(line => JSON.parse(line));
  expect(entries).toMatchObject([
    { level: 'warn', message: 'warning fixture' },
    { level: 'error', message: 'error fixture' },
    { level: 'error', message: origin, details: [{ name: 'Error', message: 'fixture <PHONE_1>' }] },
  ]);
});

test('runs user and built-in jobs immediately, rejects missing, busy and offline jobs, and preserves next run times', async () => {
  const now = Date.UTC(2026, 0, 1);
  let unblock!: () => void;
  const wait = new Promise<void>(done => { unblock = done; });
  const { gateway, request, dir, url } = await start({ now: () => now, online: async () => false, router: {
    async generate(scope, req) {
      const tool = req.messages.at(-1)?.role === 'tool';
      if (!tool && scope.slot !== 'heartbeat') {
        req.onText('Pre-tool narration');
        return { text: 'Pre-tool narration', calls: [{ id: randomUUID(), name: 'list_directory', input: { path: '.' } }] };
      }
      const text = scope.slot === 'heartbeat' ? '{"notify":false,"urgency":"normal","summary":""}' : 'Final report';
      if (scope.slot !== 'heartbeat') await wait;
      req.onText(text);
      return { text, calls: [] };
    },
  } }, { heartbeat: { interval_minutes: 5, target_channel: 'web' } });
  cleanup.push(unblock);
  writeFileSync(join(dir, 'HEARTBEAT.md'), 'Heartbeat check');
  const web = await subscribe(url, 'main');
  const job = gateway.scheduler.upsert({ kind: 'once', name: 'User', prompt: 'Run', requires_network: false,
    target_channel: 'web', next_run_at: now + minute });
  const network = gateway.scheduler.upsert({ kind: 'once', name: 'Network', prompt: 'Run', next_run_at: now + minute });
  const run = (id: string) => request(`/schedule/${id}/run`, 'POST');
  const initial = gateway.scheduler.list().map(row => [row.id, row.next_run_at]);
  expect((await run('missing')).status).toBe(404);
  expect((await run(network.id)).status).toBe(503);
  expect(gateway.scheduler.runs(network.id)).toEqual([]);
  const started = await run(job.id);
  expect(started.status).toBe(202);
  const accepted = await started.json() as { accepted: boolean; runId: string };
  expect(accepted).toMatchObject({ accepted: true, runId: expect.any(String) });
  expect((await run(job.id)).status).toBe(409);
  expect((await run('heartbeat')).status).toBe(202);
  expect((await run('consolidation')).status).toBe(202);
  unblock();
  await gateway.scheduler.drain();
  expect(gateway.scheduler.runs(job.id)).toMatchObject([{ id: accepted.runId, is_catchup: 0, outcome: 'succeeded' }]);
  expect(gateway.scheduler.runs('heartbeat')).toMatchObject([{ is_catchup: 0, outcome: 'silent_ok' }]);
  expect(gateway.scheduler.runs('consolidation')).toMatchObject([{ is_catchup: 0, outcome: 'succeeded' }]);
  expect(gateway.scheduler.list().map(row => [row.id, row.next_run_at])).toEqual(initial);
  await vi.waitFor(() => expect(web).toContainEqual(expect.objectContaining({ type: 'notification', source: 'system',
    text: 'Final report', urgency: 'normal', turn: expect.any(String), at: expect.any(String) })));
  const mail = { type: 'notification', source: 'mail', digestId: 'mail-fixture', urgency: 'normal', title: 'Fixture', summary: ['Mail'] } as const;
  await gateway.scheduler.notify('web', { privacy: 'PUBLIC', text: 'Fixture', urgency: 'normal', mail: { ...mail, summary: [...mail.summary] } });
  await vi.waitFor(() => expect(web).toContainEqual(mail));
  for (let index = 2; index < 50; index++) gateway.scheduler.upsert({ kind: 'once', name: 'Quota', prompt: 'Job', next_run_at: now + minute });
  expect(() => gateway.scheduler.upsert({ kind: 'once', name: 'Over quota', prompt: 'Job', next_run_at: now + minute }))
    .toThrow('任务上限为 50');
});

test.each(['expired', 'claimed'] as const)('delivers a morning report when its DND extra is %s', async stale => {
  let now = Date.UTC(2026, 0, 1, 7, 59);
  const store = new Store(':memory:');
  let unblock!: () => void;
  const sending = new Promise<void>(resolve => { unblock = resolve; });
  const send = vi.fn(async (_target, notice) => { if (notice.text.includes('overnight')) await sending; });
  const scheduler = new Scheduler(store, configSchema.parse({ dnd: { start: '23:00', end: '08:00', timezone: 'UTC' } }), {
    now: () => now, online: async () => { if (stale === 'expired') now += 1000; return true; },
    targets: () => ['telegram'], send, run: async () => ({ status: 'finished', privacy: 'PUBLIC', text: '' }),
    heartbeatText: () => '',
  });
  cleanup.push(async () => { unblock(); await scheduler.close(); store.db.close(); });
  const notice = { privacy: 'PUBLIC', urgency: 'normal' } as const;
  await scheduler.notify('telegram', { ...notice, text: 'overnight' });
  now += minute;
  let flushed: Promise<void> | undefined;
  if (stale === 'expired') store.db.prepare("UPDATE outbound_outbox SET expires_at=? WHERE defer_reason='dnd'").run(now + 500);
  else {
    flushed = scheduler.tick();
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
  }
  const report = scheduler.notify('telegram', { ...notice, text: 'morning report' }, true);
  await vi.waitFor(() => expect(send).toHaveBeenCalledWith('telegram', { ...notice, text: 'morning report' }));
  unblock();
  await Promise.all([report, flushed]);
  expect(store.db.prepare("SELECT status FROM outbound_outbox WHERE json_extract(payload_json,'$.text')='morning report'").get())
    .toEqual({ status: 'delivered' });
});

test('updates heartbeat and vaults independently of profiles, and summarizes live approvals across sessions', async () => {
  const dir = home();
  const vault = join(dir, 'vault');
  mkdirSync(vault);
  const { gateway, request } = await start({ home: dir, router: {
    async generate(_scope, req) {
      const text = req.messages.some(message => message.role === 'system' && message.text.includes('heartbeat fixture')) ? 'leaked' : 'isolated';
      req.onText(text);
      return { text, calls: [] };
    },
  } }, { vaults: [{ id: 'notes', path: vault }] });
  expect(await (await request('/heartbeat')).json()).toEqual({ name: 'HEARTBEAT.md', text: '' });
  expect((await request('/heartbeat', 'PUT', { text: 'heartbeat fixture' })).status).toBe(200);
  expect(await (await request('/heartbeat')).json()).toEqual({ name: 'HEARTBEAT.md', text: 'heartbeat fixture' });
  expect(readFileSync(join(dir, 'HEARTBEAT.md'), 'utf8')).toBe('heartbeat fixture');
  expect(Object.keys(await (await request('/profiles')).json() as object)).toEqual(['SOUL.md', 'USER.md']);
  expect((await request('/profiles/HEARTBEAT.md', 'PUT', { text: 'unwanted' })).status).toBe(400);
  expect((await request('/sessions/main/chat', 'POST', { text: 'normal chat' })).status).toBe(202);
  await vi.waitFor(() => expect(gateway.state('main').events.at(-1)).toMatchObject({ type: 'done', status: 'finished' }));
  expect(gateway.state('main').events).toContainEqual(expect.objectContaining({ type: 'delta', text: 'isolated' }));
  await gateway.vaults.refresh();
  writeFileSync(join(vault, 'project.md'), '# Project\nResearch notes');
  expect(await (await request('/apps/vaults/sync', 'POST')).json()).toMatchObject({
    vaults: [{ id: 'notes', files: 1, chunks: 1, status: 'connected' }],
  });
  const { store, approval } = gateway;
  const call = { id: randomUUID(), name: 'fixture', input: {} };
  const mainTurn = store.begin('main', 'PUBLIC');
  const otherTurn = store.begin('second', 'PUBLIC');
  const main = approval.create(mainTurn, [call, { ...call, id: randomUUID() }]);
  const second = approval.create(otherTurn, [call]);
  const expired = approval.create(otherTurn, [call]);
  store.db.prepare('UPDATE approval_tickets SET expires_at=0 WHERE id=?').run(expired.id);
  expect(await (await request('/approvals/pending')).json()).toEqual({ count: 2, tickets: expect.arrayContaining([
    { id: main.id, turn: mainTurn, session: 'main', pendingCount: 2, expiresAt: main.expiresAt },
    { id: second.id, turn: otherTurn, session: 'second', pendingCount: 1, expiresAt: second.expiresAt },
  ]) });
});

test('exports a Markdown transcript and broadcasts real undos only to the subscribed session', async () => {
  const { gateway, request, url, dir } = await start({ router: {
    async generate(_scope, req) {
      const done = req.messages.at(-1)?.role === 'tool';
      if (done) req.onText('File updated.');
      return done ? { text: 'File updated.', calls: [] } : { text: '',
        calls: [{ id: randomUUID(), name: 'write_file', input: { path: 'ops.txt', content: 'Operations' } }] };
    },
  } });
  const chat = await subscribe(url, 'ops');
  const main = await subscribe(url, 'main');
  await request('/sessions', 'POST', { id: 'ops', title: 'Gateway Ops' });
  expect((await request('/sessions/ops/chat', 'POST', { text: 'Update the file.' })).status).toBe(202);
  await vi.waitFor(() => expect(chat).toContainEqual(expect.objectContaining({ type: 'done', at: expect.any(String) })));
  const markdown = await request('/sessions/ops/transcript?format=md');
  expect(markdown.headers.get('content-type')).toBe('text/markdown; charset=utf-8');
  expect(markdown.headers.get('content-disposition')).toBe('attachment; filename="ops.md"');
  const doc = await markdown.text();
  for (const text of ['# Gateway Ops', '## Turn 1', 'Update the file.', 'File updated.', 'Tool · write_file', '```diff', '+Operations']) {
    expect(doc).toContain(text);
  }
  const jsonl = await request('/sessions/ops/transcript');
  expect(jsonl.headers.get('content-type')).toBe('application/x-ndjson; charset=utf-8');
  const event = gateway.state('ops').events.find(event => event.type === 'mutation')!;
  const undo = '/mutations/' + event.mutation.id + '/undo';
  writeFileSync(join(dir, 'workspace', 'ops.txt'), 'Conflict');
  expect((await request(undo, 'POST')).status).toBe(409);
  writeFileSync(join(dir, 'workspace', 'ops.txt'), 'Operations');
  const response = await request(undo, 'POST');
  expect(response.status).toBe(200);
  const { mutation } = await response.json() as { mutation: object };
  const live = expect.objectContaining({ type: 'mutation', turn: event.turn, mutation: { ...mutation, status: 'undone' }, at: expect.any(String) });
  await vi.waitFor(() => expect(chat).toContainEqual(live));
  expect(main).not.toContainEqual(live);
  expect(chat.filter(value => (value as { type: string }).type === 'mutation')).toHaveLength(2);
  expect((await request('/sessions/main', 'DELETE')).status).toBe(409);
  expect((await request('/sessions/missing', 'DELETE')).status).toBe(404);
  expect((await request('/sessions/main?purge=1', 'DELETE')).status).toBe(200);
  expect((await request('/sessions/main/metadata')).status).toBe(200);
});

test('CLI reports gateway operations online and offline, reads logs and handles session chat', async () => {
  const { gateway, dir } = await start({ router: { async generate(_scope, req) {
    req.onText('CLI reply');
    return { text: 'CLI reply', calls: [] };
  } } });
  writeConfig(dir, { port: gateway.port });
  const cli = (...args: string[]) => promisify(execFile)(process.execPath, [resolve('dist/apps/cli/index.js'), ...args], {
    env: { ...process.env, PEPSIDOT_HOME: dir, APPDATA: dir }, windowsHide: true, encoding: 'utf8', timeout: 15_000,
  });
  createFileLogger(dir).write('warn', 'fixture warning');
  createFileLogger(dir).write('info', 'fixture info');
  const [online, logs, humanLogs, version, help] = await Promise.all([
    cli('status', '--json'), cli('logs', '-n', '1', '--level', 'warn', '--json'), cli('logs', '-n', '1'), cli('--version'), cli('-h'),
  ]);
  expect(JSON.parse(online.stdout)).toMatchObject({ gateway: { online: true, pid: process.pid, port: gateway.port, version: '1.1.0',
    workspace: join(dir, 'workspace') }, daemon: { registered: expect.any(Boolean) }, budget: { day: { spent: 0 }, monthly: { spent: 0 } },
    schedule: { activeCount: 1 }, approvals: { count: 0, tickets: [] }, apps: { channels: expect.any(Array) } });
  expect(JSON.parse(logs.stdout)).toMatchObject([{ level: 'warn', message: 'fixture warning' }]);
  expect(humanLogs.stdout).toContain('INFO fixture info');
  expect(version.stdout.trim()).toBe('1.1.0');
  expect(help.stdout).toContain('chat [--session <id>]');
  expect((await cli('chat', '--session', 'cli:ops', 'hello')).stdout).toContain('CLI reply');
  expect(gateway.state('cli:ops').events).toContainEqual(expect.objectContaining({ type: 'start', text: 'hello' }));
  await expect(cli('chat', 'x'.repeat(24_001))).rejects.toMatchObject({ stderr: expect.stringContaining('请求参数不符合约定') });
  await gateway.close();
  const offline = JSON.parse((await cli('status', '--json')).stdout);
  expect(offline).toMatchObject({ gateway: { online: false, pid: null, port: gateway.port }, budget: null, approvals: null, apps: null });
  await expect(cli('chat', 'hello')).rejects.toMatchObject({ stderr: expect.stringContaining('请先运行 pepsidot start') });
});
