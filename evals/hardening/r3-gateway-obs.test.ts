import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, expect, test, vi } from 'vitest';
import WebSocket from 'ws';
import { stringify } from 'yaml';
import { createFileLogger, gatewayLogPath } from '../../apps/gateway/logger.js';
import { createGateway, listenGateway } from '../../apps/gateway/server.js';
import { FILE_LIMIT } from '../../packages/tools/workspace.js';

const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  for (const dispose of cleanup.splice(0).reverse()) await dispose();
});

function fixture(config = {}) {
  const home = mkdtempSync(join(tmpdir(), 'pepsidot-r3-'));
  cleanup.push(() => rmSync(home, { recursive: true, force: true }));
  writeConfig(home, config);
  return home;
}

function writeConfig(home: string, config: object) {
  writeFileSync(join(home, 'config.yaml'), stringify({ local_embedding: { provider: 'none' }, ...config }));
}

async function start(config = {}, options: Parameters<typeof listenGateway>[0] = {}) {
  const home = fixture(config);
  const gateway = await listenGateway({ home, port: 0, extraction: false, adapters: [],
    assetRoot: resolve('apps/web/dist'), online: async () => true, ...options });
  cleanup.push(gateway.close);
  const url = `http://127.0.0.1:${gateway.port}`;
  const request = (path: string, method = 'GET', body?: object, headers?: Record<string, string>) =>
    fetch(url + '/api' + path, { method, body: body && JSON.stringify(body),
      headers: { 'x-pepsidot': '1', 'content-type': 'application/json', ...headers } });
  return { home, gateway, url, request, workspace: join(home, 'workspace') };
}

test('extends health and sends only safe configuration metadata', async () => {
  const envNames = ['R3_CHAT_KEY', 'R3_EMBED_KEY', 'R3_CLOUD_KEY', 'R3_TELEGRAM_TOKEN', 'R3_FEISHU_SECRET',
    'R3_WEBHOOK_SECRET', 'R3_MAIL_PASSWORD'];
  const envValues = envNames.map(name => `fixture-private-${name.toLowerCase()}`);
  envNames.forEach((name, index) => vi.stubEnv(name, envValues[index]));
  vi.stubEnv('R3_UNUSED_MAIL_PASSWORD', undefined);
  const home = fixture({
    local_llm: { provider: 'openai_compatible', model: 'chat', base_url: 'http://127.0.0.1:8080/v1', api_key_env: envNames[0] },
    local_embedding: { provider: 'openai_compatible', model: 'embed', base_url: 'http://127.0.0.1:8081/v1', api_key_env: envNames[1] },
    cloud: { provider: 'openai', model: 'cloud', key_env: envNames[2] },
    slots: { main: { primary: { provider: 'openai', model: 'cloud', key_env: envNames[2] },
      fallback: [{ provider: 'local_openai', model: 'chat' }] } },
    channels: { telegram: { owner_id: '12345678', token_env: envNames[3] },
      feishu: { app_id: 'fixture-app-id', owner_id: 'fixture-owner-id', app_secret_env: envNames[4] } },
    webhooks: { hook: { secret_env: envNames[5], prompt: 'private hook prompt' } },
    mcp: [{ name: 'demo', description: 'Local connector password="fixture description credential"', transport: 'stdio',
      command: process.execPath, args: ['--token', 'private mcp argument'], permissions: { test: 'L0' } }],
    commands: { demo: { executable: process.execPath, args: ['--password', 'private command argument'] } },
    mail: { accounts: [{ id: 'account', label: 'Inbox', host: 'imap.example.test', username: 'private account login', password_env: envNames[6] },
      { id: 'missing', label: 'Other', host: 'imap.example.test', username: 'private account login', password_env: 'R3_UNUSED_MAIL_PASSWORD' }] },
  });
  const gateway = createGateway({ home, adapters: [], extraction: false, assetRoot: resolve('apps/web/dist') });
  cleanup.push(gateway.release);
  cleanup.push(gateway.closeServices);
  const get = (path: string) => gateway.app.request(path, { headers: { host: '127.0.0.1' } });
  const health = await (await get('/api/health')).json();
  expect(health).toMatchObject({ service: 'PepsiDot', pid: process.pid, version: expect.any(String),
    workspace: join(home, 'workspace'), startedAt: expect.any(String), nodeVersion: process.version });
  expect(new Date(health.startedAt).toISOString()).toBe(health.startedAt);
  expect(Number.isInteger(health.uptimeSec)).toBe(true);
  expect(health.uptimeSec).toBeGreaterThanOrEqual(0);
  expect((await (await get('/api/health')).json()).startedAt).toBe(health.startedAt);
  const response = await get('/api/config/summary');
  expect(response.status).toBe(200);
  const raw = await response.text();
  for (const forbidden of [...envValues, '--token', '--password', 'private mcp argument', 'private command argument',
    'private account login', 'private hook prompt', 'fixture-app-id', 'fixture-owner-id', '12345678', '"args"',
    'fixture description credential']) {
    expect(raw).not.toContain(forbidden);
  }
  expect(JSON.parse(raw)).toMatchObject({
    port: 19280, workspace: health.workspace, maxSteps: 25, contextTokens: 8192,
    localLlm: { apiKeyEnv: envNames[0], apiKeyConfigured: true }, localEmbedding: { apiKeyEnv: envNames[1], apiKeyConfigured: true },
    cloud: { keyEnv: envNames[2], envConfigured: true },
    slots: { main: { primary: { provider: 'openai', model: 'cloud', keyEnv: envNames[2], envConfigured: true },
      fallback: [{ provider: 'local_openai', model: 'chat' }] } },
    channels: { telegram: { envVar: envNames[3], configured: true, envConfigured: true, ownerConfigured: true },
      feishu: { envVar: envNames[4], configured: true, envConfigured: true, ownerConfigured: true } },
    webhooks: [{ id: 'hook', envVar: envNames[5], envConfigured: true }],
    mcp: [{ name: 'demo', description: 'Local connector password=[REDACTED]', transport: 'stdio', timeoutMs: 10000, permissionCount: 1 }],
    commands: ['demo'], mailAccounts: [{ id: 'account', authConfigured: true }, { id: 'missing', authConfigured: false }],
  });
});

test('filters redacted logs across rotation and serializes nested Error causes', async () => {
  const { home, request } = await start();
  const logger = createFileLogger(home, 1);
  logger.write('error', 'older Failure');
  logger.write('info', 'failure from info');
  const nested = new Error('underlying failure password="several private words"', { cause: { token: 'hidden-object-token' } });
  logger.write('error', 'new failure', new Error('outer detail', { cause: nested }));
  const path = gatewayLogPath(home);
  expect(readFileSync(path, 'utf8')).not.toContain('several private words');
  appendFileSync(path, '{partial line\n' + JSON.stringify({ at: new Date().toISOString(), level: 'warn',
    message: 'legacy phone 13800138000 and --token old-cli-secret', details: [{ password: 'old-object-secret' }] }) + '\n');
  const response = await request('/logs?level=error&q=FAILURE&limit=2');
  expect(response.status).toBe(200);
  const entries = await response.json();
  expect(entries.map((entry: { message: string }) => entry.message)).toEqual(['older Failure', 'new failure']);
  expect(entries[1].details[0]).toMatchObject({ message: 'outer detail', cause: {
    name: 'Error', message: 'underlying failure password=[REDACTED]', cause: { token: '[REDACTED]' },
  } });
  const raw = await (await request('/logs?level=warn&limit=1')).text();
  expect(raw).toContain('[REDACTED]');
  for (const secret of ['13800138000', 'old-cli-secret', 'old-object-secret']) expect(raw).not.toContain(secret);
  expect(await (await request('/logs?q=old-cli-secret')).json()).toEqual([]);
  for (const query of ['?limit=501', '?limit=0', '?level=debug', '?q=' + 'x'.repeat(201)]) {
    expect((await request('/logs' + query)).status).toBe(400);
  }
});

test('lists and previews workspace entries with privacy and path-jail enforcement', async () => {
  const { request, workspace } = await start({ privacy_rules_sensitive: ['*.sensitive.txt'] });
  mkdirSync(join(workspace, 'z-folder'));
  mkdirSync(join(workspace, '.git'));
  writeFileSync(join(workspace, 'a.secret.md'), 'strict fixture');
  writeFileSync(join(workspace, 'b.sensitive.txt'), 'sensitive fixture');
  writeFileSync(join(workspace, 'frontmatter.md'), '---\nprivacy: strict_local\n---\nprivate');
  writeFileSync(join(workspace, 'nul-bytes.bin'), Buffer.from([65, 0, 66]));
  writeFileSync(join(workspace, 'utf8.bin'), Buffer.from([195, 40]));
  writeFileSync(join(workspace, '.env'), 'fixture-value');
  writeFileSync(join(workspace, 'large.txt'), Buffer.alloc(FILE_LIMIT + 1));
  const tree = await (await request('/workspace/tree')).json();
  expect(tree.path).toBe('.');
  expect(tree.entries.map((entry: { name: string }) => entry.name)).toEqual(
    ['z-folder', 'a.secret.md', 'b.sensitive.txt', 'frontmatter.md', 'large.txt', 'nul-bytes.bin', 'utf8.bin']);
  expect(tree.entries[0]).toMatchObject({ name: 'z-folder', directory: true, size: expect.any(Number), mtimeMs: expect.any(Number) });
  expect(tree.entries[3].privacy).toBe('STRICT_LOCAL');
  expect(await (await request('/workspace/tree?path=z-folder')).json()).toEqual({ path: 'z-folder', entries: [] });
  for (const [path, level, content] of [['a.secret.md', 'STRICT_LOCAL', 'strict fixture'],
    ['b.sensitive.txt', 'SENSITIVE', 'sensitive fixture']]) {
    const response = await request('/workspace/file?path=' + path);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ path, privacy: level, binary: false, content, size: Buffer.byteLength(content) });
  }
  for (const path of ['nul-bytes.bin', 'utf8.bin']) {
    expect(await (await request('/workspace/file?path=' + path)).json()).toMatchObject({ path, privacy: 'PUBLIC', binary: true, content: null });
  }
  for (const [path, code] of [['.', 400], ['z-folder', 400], ['..', 403], ['.env', 403], ['.git/config', 403],
    ['missing.txt', 404], ['large.txt', 413]] as const) {
    expect((await request('/workspace/file?path=' + encodeURIComponent(path))).status).toBe(code);
  }
  expect((await request('/workspace/tree?path=..')).status).toBe(403);
  expect((await request('/workspace/tree?path=missing')).status).toBe(404);
  expect((await request('/workspace/file?path=a.secret.md', 'GET', undefined, { 'sec-fetch-site': 'cross-site' })).status).toBe(403);
  const empty = await request('/workspace/inbox', 'POST', { filename: 'empty.txt', contentBase64: '' });
  expect(empty.status).toBe(400);
  expect(await empty.json()).toEqual({ error: '文件内容不能为空' });
});

test('restores journal and orphan trash entries and guards existing files', async () => {
  const { home, workspace, gateway, request } = await start();
  const trash = join(home, 'data', 'trash');
  const id = randomUUID();
  const turn = gateway.store.begin('main', 'PUBLIC');
  gateway.store.saveMutation(turn, { id, path: 'nested/report.md', beforeHash: null, afterHash: 'fixture', diff: '', status: 'undone' });
  const name = id + '-report.md';
  writeFileSync(join(trash, name), 'report');
  writeFileSync(join(trash, 'orphan.txt'), 'orphan');
  const listing = await (await request('/workspace/trash')).json();
  expect(listing.items).toEqual(expect.arrayContaining([
    { name, originalPath: 'nested/report.md', size: 6, deletedAt: expect.any(String) },
    { name: 'orphan.txt', originalPath: 'orphan.txt', size: 6, deletedAt: expect.any(String) },
  ]));
  const restore = (file: string) => request('/workspace/trash/' + encodeURIComponent(file) + '/restore', 'POST');
  const restored = await restore(name);
  expect(restored.status).toBe(200);
  expect(await restored.json()).toEqual({ path: 'nested/report.md' });
  expect(readFileSync(join(workspace, 'nested', 'report.md'), 'utf8')).toBe('report');
  expect(existsSync(join(trash, name))).toBe(false);
  writeFileSync(join(trash, name), 'overwrite');
  expect((await restore(name)).status).toBe(409);
  expect(readFileSync(join(trash, name), 'utf8')).toBe('overwrite');
  expect(readFileSync(join(workspace, 'nested', 'report.md'), 'utf8')).toBe('report');
  expect(await (await restore('orphan.txt')).json()).toEqual({ path: 'restored/orphan.txt' });
  expect((await restore('orphan.txt')).status).toBe(404);
  expect((await restore('../config.yaml')).status).toBe(400);
});

test('delivers metadata sync across sessions while keeping private content session-scoped', async () => {
  const { url, request } = await start({}, { router: {
    async generate(_scope, req) { req.onText('private fixture assistant text'); return { text: 'private fixture assistant text', calls: [] }; },
  } });
  const subscribe = async (session: string) => {
    const socket = new WebSocket(url.replace('http:', 'ws:') + '/ws?session=' + session);
    cleanup.push(() => socket.terminate());
    const frames: Record<string, unknown>[] = [];
    socket.on('message', raw => frames.push(JSON.parse(raw.toString())));
    await once(socket, 'open');
    return frames;
  };
  const [first, second] = await Promise.all([subscribe('private-tab'), subscribe('other-tab')]);
  expect((await request('/sessions', 'POST', { id: 'private-tab', title: 'private title', privacy_mode: 'STRICT_LOCAL' })).status).toBe(201);
  expect((await request('/sessions/private-tab', 'PATCH', { draft_text: 'private draft text' })).status).toBe(200);
  expect((await request('/sessions/private-tab/chat', 'POST', { strict: true, text: 'private fixture prompt' })).status).toBe(202);
  expect((await request('/workspace/inbox', 'POST', { filename: 'private-file.txt', contentBase64: 'YQ==' })).status).toBe(201);
  expect((await request('/profiles/SOUL.md', 'PUT', { text: 'private profile text' })).status).toBe(200);
  const scheduled = await request('/schedule', 'POST', { job: { id: 'fixture-job', name: 'private job name',
    prompt: 'private job prompt', kind: 'once', next_run_at: Date.now() + 60_000 } });
  expect(scheduled.status).toBe(201);
  expect((await request('/schedule/fixture-job/pause', 'POST')).status).toBe(200);
  expect((await request('/schedule/fixture-job/resume', 'POST')).status).toBe(200);
  expect((await request('/schedule/fixture-job', 'DELETE')).status).toBe(200);
  const expected = [
    { type: 'sync', topic: 'sessions', session: 'private-tab', action: 'create' },
    { type: 'sync', topic: 'sessions', session: 'private-tab', action: 'update' },
    { type: 'sync', topic: 'sessions', session: 'private-tab', action: 'done' },
    { type: 'sync', topic: 'workspace', action: 'upload' },
    { type: 'sync', topic: 'profiles', action: 'update' },
    ...['upsert', 'pause', 'resume', 'delete'].map(action => ({ type: 'sync', topic: 'schedule', action })),
  ];
  await vi.waitFor(() => {
    for (const frame of expected) {
      expect(first).toContainEqual(frame);
      expect(second).toContainEqual(frame);
    }
  });
  expect((await request('/sessions/private-tab?purge=1', 'DELETE')).status).toBe(200);
  const purged = { type: 'sync', topic: 'sessions', session: 'private-tab', action: 'purged' };
  await vi.waitFor(() => {
    expect(first).toContainEqual(purged);
    expect(second).toContainEqual(purged);
  });
  expect(first.filter(frame => frame.type === 'delta').map(frame => frame.text).join('')).toBe('private fixture assistant text');
  for (const secret of ['private fixture', 'private title', 'private draft text', 'private-file.txt', 'private profile text',
    'private job name', 'private job prompt']) {
    expect(JSON.stringify(second)).not.toContain(secret);
  }
});

test('returns empty profile text for deleted files and displays unlimited CLI budgets', async () => {
  const { home, gateway, request } = await start();
  unlinkSync(join(home, 'SOUL.md'));
  unlinkSync(join(home, 'HEARTBEAT.md'));
  expect(await (await request('/profiles')).json()).toMatchObject({ 'SOUL.md': '' });
  expect(await (await request('/heartbeat')).json()).toEqual({ name: 'HEARTBEAT.md', text: '' });
  const cliHome = fixture({ port: gateway.port });
  const { stdout } = await promisify(execFile)(process.execPath, [resolve('dist/apps/cli/index.js'), 'status'], {
    encoding: 'utf8', windowsHide: true, env: { ...process.env, PEPSIDOT_HOME: cliHome },
  });
  expect(stdout).toMatch(/预算（美元） 今日 0 \/ 不限 · 本月 0 \/ 不限/);
  expect(stdout).not.toContain('undefined');
});
