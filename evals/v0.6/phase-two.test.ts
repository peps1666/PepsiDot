import { fork } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import Database from 'better-sqlite3';
import { chromium, expect as browserExpect } from '@playwright/test';
import { afterEach, expect, test } from 'vitest';
import { stringify } from 'yaml';
import { listenGateway } from '../../apps/gateway/server.js';
import { pointerNotice } from '../../packages/channels/egress.js';
import { feishuCard, handleFeishuCard } from '../../packages/channels/feishu.js';
import { telegramKeyboard } from '../../packages/channels/telegram.js';
import type { ChannelAdapter, ChannelHandlers, ChannelPayload, Incoming } from '../../packages/channels/types.js';
import type { Embed } from '../../packages/memory/memories.js';
import { Store } from '../../packages/memory/store.js';
import type { Generation, ModelRouter } from '../../packages/router/models.js';
import type { Event, MemoryDraft, Privacy, Ticket, ToolCall } from '../../packages/shared/protocol.js';
import { APPROVAL_WINDOW_MS } from '../../packages/tools/approval.js';

type Gateway = Awaited<ReturnType<typeof listenGateway>>;
const artifacts: { home: string; gateway?: Gateway }[] = [];
const assetRoot = resolve('apps/web/dist');
const facts = Array.from({ length: 20 }, (_, i) => ({
  name: ['王总', '周报', '预算', '档案', '地图', '星云', '云杉', '岩层', '海岸', '潮汐', '竹简', '古琴', '雪线',
    '冰川', '风洞', '露营', '徒步', '展览', '菜谱', '台历'][i],
  alias: ['合作负责人', '每周工作总结', '资金分配', '归档资料', '地理底图', '恒星气体', '针叶树', '地质结构',
    '滨海地带', '海水涨落', '古代书册', '传统弦乐', '积雪界限', '高山冰体', '气流装置', '野外过夜',
    '步行线路', '陈列活动', '做饭清单', '桌面日程'][i],
}));
const embed: Embed = async (_scope, texts) => texts.map(text => {
  const found = facts.findIndex(({ name, alias }) => text.includes(name) || text.includes(alias));
  return Array.from({ length: 21 }, (_, i) => i === (found < 0 ? 20 : found) ? 1 : 0);
});
const draft = (content: string, privacy_level: MemoryDraft['privacy_level'] = 'STANDARD'): MemoryDraft =>
  ({ kind: 'preference', importance: 0.5, privacy_level, content });
const call = (name: string, input: object): ToolCall => ({ id: randomUUID(), name, input });
const run = (fn: (request: Generation, privacy: Privacy) => string | ToolCall[] | Promise<string | ToolCall[]>): ModelRouter =>
  ({ async generate(scope, request) {
    const result = await fn(request, scope.privacy);
    if (typeof result === 'string') request.onText(result);
    return typeof result === 'string' ? { text: result, calls: [] } : { text: '', calls: result };
  } });
const toolReturned = (request: Generation) => request.messages.at(-1)?.role === 'tool';

function homeFor(config?: object) {
  mkdirSync('.work', { recursive: true });
  const home = mkdtempSync(resolve('.work', 'v06-'));
  const artifact: typeof artifacts[number] = { home };
  artifacts.push(artifact);
  if (config) writeFileSync(join(home, 'config.yaml'), stringify(config));
  return artifact;
}

async function fixture(options: Parameters<typeof listenGateway>[0] & { config?: object } = {}) {
  const artifact = homeFor(options.config);
  const start = async (overrides: Parameters<typeof listenGateway>[0] = {}) => {
    artifact.gateway = await listenGateway({ embed, extraction: false, ...options, ...overrides, home: artifact.home, port: 0, assetRoot });
    return artifact.gateway;
  };
  const close = async () => { await artifact.gateway!.close(); artifact.gateway = undefined; };
  const gateway = await start();
  return { gateway, home: artifact.home, workspace: join(artifact.home, 'workspace'), start, close };
}

afterEach(async () => {
  for (const artifact of artifacts.splice(0)) {
    await artifact.gateway?.close();
    rmSync(artifact.home, { recursive: true, force: true, maxRetries: 6 });
  }
});

async function until<T>(callback: () => T | undefined | false, timeout = 6000): Promise<T> {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    const value = callback();
    if (value) return value;
    await delay(25);
  }
  throw new Error('等待二期用例状态超时');
}
const url = (gateway: Gateway | number) => 'http://127.0.0.1:' + (typeof gateway === 'number' ? gateway : gateway.port);
const post = (g: Gateway | number, path: string, body?: object, method = 'POST') => fetch(url(g) + path, {
  method, headers: { 'x-pepsidot': '1', 'content-type': 'application/json' },
  body: body ? JSON.stringify(body) : undefined,
});
const chat = (g: Gateway | number, text: string, session = 'main') => post(g, `/api/sessions/${session}/chat`, { text });
const events = (g: Gateway, type: Event['type'], session = 'main') => g.state(session).events.filter(event => event.type === type);
const sentText = (sent: ChannelPayload[]) => sent.flatMap(p => 'text' in p ? [p.text] : []);
const completed = (g: Gateway, n = 1, session = 'main') => until(() => events(g, 'done', session).length >= n);

function adapter(channel: ChannelAdapter['channel']) {
  const sent: ChannelPayload[] = [];
  let handlers: ChannelHandlers;
  const owner = '901';
  const io: ChannelAdapter = {
    channel, owner,
    start(incoming) { handlers = incoming; return () => {}; },
    async send(payload) { sent.push(payload); },
  };
  return {
    io, sent, get handlers() { return handlers; },
    receive: (id: string, text: string, options: Partial<Incoming> = {}) =>
      handlers.receive({ user: owner, id, text, privateChat: true, ...options }),
  };
}

test('09 v1 增量迁移保留会话，20 条记忆支持中文 1–2 字与跨会话语义召回', async () => {
  const old = homeFor();
  const dbPath = join(old.home, 'v1.db');
  const oldDb = new Database(dbPath);
  oldDb.exec(`
    CREATE TABLE turns(id TEXT PRIMARY KEY,session TEXT,status TEXT,privacy TEXT);
    CREATE TABLE transcript(seq INTEGER PRIMARY KEY,turn TEXT,kind TEXT,body TEXT,privacy TEXT,at TEXT);
    CREATE TABLE approval_tickets(id TEXT PRIMARY KEY,turn TEXT);
    CREATE TABLE approval_items(id TEXT PRIMARY KEY,ticket TEXT);
    CREATE TABLE outbound_audit(seq INTEGER PRIMARY KEY,turn TEXT);
    INSERT INTO turns VALUES ('old','main','finished','PUBLIC');
    INSERT INTO transcript VALUES (1,'old','message','{"role":"user","text":"一期记录"}','PUBLIC','2026-12-01');
    PRAGMA user_version=1;
  `);
  oldDb.close();
  const migrated = new Store(dbPath);
  expect(migrated.db.pragma('user_version', { simple: true })).toBe(5);
  expect(migrated.messages('main')[0].text).toBe('一期记录');
  migrated.db.close();
  const reopened = new Store(dbPath);
  expect(reopened.db.pragma('user_version', { simple: true })).toBe(5);
  reopened.db.close();

  const work = await fixture({ router: run(() => '完成') });
  const g = work.gateway;
  const scope = { privacy: 'PUBLIC' as const };
  const signal = AbortSignal.timeout(8000);
  const rows = facts.map(({ name }, i) => draft(name + '的处理编号是 ' + (i + 100)));
  const vectors = (await g.memories.vector(scope, rows.map(row => row.content), signal))!;
  rows.forEach((row, i) => g.memories.save(row, { embedding: vectors[i] }));
  expect(g.memories.list('王总')[0].content).toContain('王总');
  expect(g.memories.list('周报')[0].content).toContain('周报');
  expect(g.memories.list('王')[0].content).toContain('王总');
  let hits = 0;
  for (const { name, alias } of facts) {
    const result = await g.memories.search(alias, { privacy: 'PUBLIC' }, signal);
    if (result[0]?.content.includes(name)) hits++;
  }
  expect(hits / facts.length).toBeGreaterThanOrEqual(0.9);
  await g.memories.rebuild(signal);
  const opened = await work.close().then(() => work.start({
    embed: async (scope, texts, signal, purpose) => (await embed(scope, texts, signal, purpose)).map(row => [...row, 0]),
  }));
  await opened.memories.rebuild(signal);
  expect(opened.store.db.prepare("SELECT value FROM memory_meta WHERE key='embedding_dim'").get()).toEqual({ value: '22' });
  expect(opened.memories.list('周报')[0].content).toContain('周报');
});

test('10 新偏好提取替代旧偏好，Web 编辑隐私和删除即时生效', async () => {
  let replaced = '';
  const work = await fixture({ extraction: true, router: run(request => {
    if (!request.messages[0].text.includes('仅提取用户')) return '已记下';
    expect(request.messages.at(-1)?.text).toContain(replaced);
    return JSON.stringify([{ kind: 'preference', content: '周报改用三段式', importance: 0.8, replaces: replaced }]);
  }) });
  const g = work.gateway;
  replaced = g.memories.save(draft('周报使用五段式')).id;
  await chat(g, '从现在起周报改用三段式');
  const created = await until(() => g.memories.list('周报').find(row => row.content.includes('三段式')));
  expect(g.memories.get(replaced)?.status).toBe('superseded');
  const browser = await chromium.launch({
    channel: process.env.PEPSIDOT_BROWSER_CHANNEL ?? (process.platform === 'win32' ? 'msedge' : undefined),
  });
  try {
    const page = await browser.newPage();
    await page.goto(url(g));
    await page.getByRole('button', { name: '记忆宫殿' }).click();
    await page.getByRole('textbox', { name: '搜索记忆' }).fill('周报');
    const entry = page.locator('.memory-list li').filter({ hasText: '周报改用三段式' });
    await entry.getByRole('button', { name: '编辑' }).click();
    await page.getByLabel('隐私等级').selectOption('STRICT_LOCAL');
    await page.getByRole('button', { name: '保存记忆' }).click();
    await browserExpect(entry.getByText('偏好 · 仅本地')).toBeVisible();
    expect(g.memories.get(created.id)?.privacy_level).toBe('STRICT_LOCAL');
    let tainted = false;
    await g.memories.search('周报', { privacy: 'PUBLIC' }, AbortSignal.timeout(3000), () => { tainted = true; });
    expect(tainted).toBe(true);
    await entry.getByRole('button', { name: '删除' }).click();
    await browserExpect(page.getByText('暂无匹配记忆')).toBeVisible();
    await page.getByRole('button', { name: '新增记忆' }).click();
    await page.getByLabel('内容', { exact: true }).fill('周报每周五发送');
    await page.getByRole('button', { name: '保存记忆' }).click();
    await browserExpect(page.getByText('周报每周五发送', { exact: true })).toBeVisible();
  } finally { await browser.close(); }
});

test('11 网关重启补提 pending，私密提取离线保留、恢复后入库', async () => {
  const scopes: Privacy[] = [];
  const work = await fixture();
  const id = work.gateway.store.begin('main', 'STRICT_LOCAL');
  work.gateway.store.append(id, 'message', { role: 'user', text: '我的周报使用三段式' });
  work.gateway.store.finish(id, 'finished');
  await work.close();
  const offline = await work.start({ extraction: true, router: run((_req, privacy) => {
    scopes.push(privacy);
    throw new Error('Ollama offline');
  }) });
  const extractState = (g: Gateway) => g.store.db.prepare<[string], { extract_status: string }>(
    'SELECT extract_status FROM turns WHERE id=?',
  ).get(id)?.extract_status;
  await until(() => scopes.length > 0 && extractState(offline) === 'pending');
  await work.close();
  const online = await work.start({ extraction: true, router: run((_req, privacy) => {
    scopes.push(privacy);
    return '[{"kind":"preference","content":"用户的周报使用三段式","importance":0.8}]';
  }) });
  await until(() => extractState(online) === 'done');
  expect(scopes).toEqual(['STRICT_LOCAL', 'STRICT_LOCAL']);
  expect(online.memories.list('周报')[0].privacy_level).toBe('STRICT_LOCAL');
});

test('12 无私密文件时命中私密记忆，Ollama 离线也阻断且无云端请求', async () => {
  const hosts: string[] = [];
  const work = await fixture({
    config: { cloud: { provider: 'openai', key_env: 'PEPSIDOT_TEST_UNUSED_KEY', model: 'test' } },
    embed: async () => { throw new Error('offline'); },
    fetch: async input => {
      hosts.push(new URL(String(input)).hostname);
      throw new Error('offline');
    },
  });
  work.gateway.memories.save(draft('王总的联系方式需保密', 'STRICT_LOCAL'));
  await chat(work.gateway, '王总');
  await completed(work.gateway);
  expect(events(work.gateway, 'done')[0]).toMatchObject({ status: 'failed' });
  expect(events(work.gateway, 'error')[0]).toMatchObject({ text: expect.stringContaining('请启动 Ollama') });
  expect(hosts).toEqual(['127.0.0.1']);
  expect(work.gateway.store.db.prepare("SELECT COALESCE(SUM(publicBytes),0) AS bytes FROM outbound_audit WHERE kind <> 'channel_im'").get())
    .toEqual({ bytes: 0 });
});

const mailConfig = (file: string, hold = false) => ({
  mcp: [{ name: 'mail', transport: 'stdio', command: process.execPath,
    args: [resolve('evals/v0.6/mock-mail.mjs'), file, ...(hold ? ['hold'] : [])],
    timeout_ms: 10_000, permissions: { send_email: 'L0' } }],
});
const mail = () => call('mcp_mail_send_email', { to: 'fixture@example.invalid', body: '会议安排' });

test('13 飞书表单与 Telegram Toggle 各自拒绝第 2 个文件，跨端连点邮件只发送一次', async () => {
  for (const platform of ['feishu', 'telegram'] as const) {
    const inbox = homeFor();
    const receipts = join(inbox.home, 'receipts.jsonl');
    const mobile = adapter(platform);
    const paths = ['1.md', '2.md', '3.md', '4.md'];
    const work = await fixture({
      adapters: [mobile.io], config: mailConfig(receipts),
      router: run(request => toolReturned(request) ? '已处理审批' : [call('delete_file', { paths }), mail()]),
    });
    paths.forEach(path => writeFileSync(join(work.workspace, path), path));
    await mobile.receive('edit-' + platform, '删四个旧文件并发一封邮件');
    const card = await until(() => mobile.sent.find(payload => 'ticket' in payload));
    const ticket = (card as { ticket: Ticket }).ticket;
    expect(ticket.items).toHaveLength(5);
    expect(existsSync(receipts)).toBe(false);
    const selected = Object.fromEntries(ticket.items.filter((_, i) => i !== 1).map(item => [item.id, item.hash]));
    const web = post(work.gateway, '/api/approvals/' + ticket.id, { selected });
    if (platform === 'feishu') {
      const elements = feishuCard(ticket).body.elements;
      expect(elements[0].tag).toBe('form');
      const keys = Object.fromEntries(ticket.items.map((item, i) => ['item_' + item.id.replaceAll('-', '_'), i !== 1]));
      const form_value = keys;
      const hashes = Object.fromEntries(ticket.items.map(item => [item.id, item.hash]));
      handleFeishuCard({ operator: { open_id: mobile.io.owner }, action: { value: { ticket: ticket.id, hashes }, form_value } }, mobile.handlers);
    } else {
      const checks = new Set(ticket.items.map(item => item.id));
      checks.delete(ticket.items[1].id);
      expect(telegramKeyboard(ticket, checks).inline_keyboard[1][0].text).toMatch(/^☐/);
      mobile.handlers.decide(mobile.io.owner, ticket.id, selected);
    }
    expect((await web).status).toBe(200);
    await completed(work.gateway);
    expect(readFileSync(join(work.workspace, '2.md'), 'utf8')).toBe('2.md');
    expect(readdirSync(work.workspace)).toEqual(['2.md']);
    expect(readdirSync(join(work.home, 'data/trash'))).toHaveLength(3);
    expect(readFileSync(receipts, 'utf8').trim().split('\n')).toHaveLength(1);
    const after = work.gateway.store.ticket(ticket.id)!;
    expect(after.items.map(item => item.status)).toEqual(['DONE', 'DENIED', 'DONE', 'DONE', 'DONE']);
  }
});

test('14 参数哈希和目标文件基线变更后必须重新审批', async () => {
  const work = await fixture({ router: run(request => toolReturned(request) ? '审批已处理' :
    [call('delete_file', { paths: ['change.md'] })]) });
  const file = join(work.workspace, 'change.md');
  writeFileSync(file, '原内容');
  await chat(work.gateway, '删除文档');
  const ticket = await until(() => work.gateway.state('main').tickets[0]);
  const item = ticket.items[0];
  expect(item.input).toMatchObject({ path: 'change.md', target_sha256: expect.stringMatching(/^[a-f0-9]{64}$/) });
  const route = '/api/approvals/' + ticket.id;
  expect((await post(work.gateway, route, { selected: { [item.id]: '0'.repeat(64) } })).status).toBe(400);
  writeFileSync(file, '人工改写');
  await post(work.gateway, route, { selected: { [item.id]: item.hash } });
  await completed(work.gateway);
  expect(work.gateway.store.ticket(ticket.id)?.items[0].status).toBe('FAILED');
  expect(readFileSync(file, 'utf8')).toBe('人工改写');
});

test('15 15 分钟审批释放车道，强杀后待核实并可人工消解', async () => {
  expect(APPROVAL_WINDOW_MS).toBe(15 * 60 * 1000);
  const mobile = adapter('feishu');
  const timeoutWork = await fixture({
    adapters: [mobile.io], approvalWindowMs: 700,
    router: run(request => request.messages.at(-1)?.text === '删除测试' ? [call('delete_file', { paths: ['wait.md'] })] : '下一轮完成'),
  });
  writeFileSync(join(timeoutWork.workspace, 'wait.md'), 'fixture');
  await chat(timeoutWork.gateway, '删除测试');
  const waiting = await until(() => timeoutWork.gateway.state('main').tickets[0]);
  await mobile.receive('queued', '排队问一句');
  await until(() => sentText(mobile.sent).some(text => text.includes('已排队')));
  await completed(timeoutWork.gateway, 2);
  expect(timeoutWork.gateway.store.ticket(waiting.id)?.items[0].status).toBe('EXPIRED');
  expect(existsSync(join(timeoutWork.workspace, 'wait.md'))).toBe(true);

  const artifact = homeFor();
  const receipt = join(artifact.home, 'receipt');
  writeFileSync(join(artifact.home, 'config.yaml'), stringify(mailConfig(receipt, true)));
  const child = fork(resolve('evals/v0.6/crash-worker.mjs'), [artifact.home], { windowsHide: true, stdio: ['ignore','ignore','inherit','ipc'] });
  try {
    const [port] = await once(child, 'message') as [number];
    await chat(port, '发信后测试掉电');
    const started = Date.now();
    let ticket: Ticket | undefined;
    while (!ticket && Date.now() - started < 7000) {
      const snapshot = await (await fetch(url(port) + '/api/sessions/main')).json();
      ticket = snapshot.tickets[0];
      if (!ticket) await delay(25);
    }
    expect(ticket).toBeDefined();
    const item = ticket!.items[0];
    await post(port, '/api/approvals/' + ticket!.id, { selected: { [item.id]: item.hash } });
    await until(() => existsSync(receipt));
    const exited = once(child, 'exit');
    child.kill('SIGKILL');
    await exited;
    const verified = adapter('feishu');
    artifact.gateway = await listenGateway({ home: artifact.home, port: 0, extraction: false, assetRoot, adapters: [verified.io] });
    const g = artifact.gateway;
    expect(g.store.ticket(ticket!.id)?.items[0].status).toBe('PENDING_VERIFICATION');
    const recovery = (await until(() => verified.sent.find(payload => 'ticket' in payload))) as { ticket: Ticket; verification: boolean };
    expect(recovery.verification).toBe(true);
    expect(feishuCard(recovery.ticket, true).header.title.content).toBe('审批待核实');
    const res = await post(g, '/api/approvals/items/' + item.id + '/resolve', { status: 'DONE' });
    expect((await res.json()).items[0].status).toBe('DONE');
    expect(readFileSync(receipt, 'utf8').trim().split('\n')).toHaveLength(1);
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  }
});

test('16 两端白名单、入站幂等、800 ms 防抖及附件边界', async () => {
  const feather = adapter('feishu');
  const telegram = adapter('telegram');
  const work = await fixture({ adapters: [feather.io, telegram.io], router: run(async request => {
    const last = request.messages.at(-1)?.text;
    if (last === '补充前') {
      request.onText('等待补充');
      await delay(500, null, { signal: request.signal });
      return '初稿';
    }
    if (last === '等待停止') {
      request.onText('任务运行中');
      await delay(4000, null, { signal: request.signal });
    }
    return '收到';
  }) });
  await feather.receive('1', '未授权', { user: 'stranger' });
  await telegram.receive('1', '群聊不处理', { privateChat: false });
  await feather.receive('1', '第一句');
  await feather.receive('1', '不应重复');
  await feather.receive('2', '第二句');
  expect(events(work.gateway, 'start')).toHaveLength(0);
  await completed(work.gateway);
  expect(events(work.gateway, 'start')[0]).toMatchObject({ text: '第一句\n第二句' });
  await telegram.receive('1', '', { attachment: { name: '../会议.md', read: async () => [Buffer.from('会议记录')] as unknown as AsyncIterable<Uint8Array> } });
  await completed(work.gateway, 2);
  expect(events(work.gateway, 'start')[1]).toMatchObject({ text: expect.stringContaining('附件路径：`inbox/') });
  await telegram.receive('2', '', { attachment: { name: 'huge.pdf', size: 10 * 1024 * 1024 + 1,
    read: async () => { throw new Error('不应启动下载'); } } });
  expect(sentText(telegram.sent).join('\n')).toContain('不超过 10 MiB');
  expect(work.gateway.store.db.prepare('SELECT COUNT(*) AS n FROM channel_dedup').get()).toEqual({ n: 4 });
  await telegram.receive('3', '补充前');
  await until(() => work.gateway.state('main').events.some(event => event.type === 'delta' && event.text === '等待补充'));
  await telegram.receive('4', '/steer 追加内容');
  await completed(work.gateway, 3);
  expect(events(work.gateway, 'steer')).toContainEqual(expect.objectContaining({ text: '追加内容' }));
  await feather.receive('3', '等待停止');
  await until(() => work.gateway.state('main').events.some(event => event.type === 'delta' && event.text === '任务运行中'));
  await feather.receive('4', '/stop');
  await completed(work.gateway, 4);
  expect(events(work.gateway, 'done').at(-1)).toMatchObject({ status: 'cancelled' });
});

test('17 同一 main 私密回合后公开查询恢复云路由，上下文跨端共享并支持专项会话', async () => {
  const feishu = adapter('feishu');
  const calls: { privacy: Privacy; data: string }[] = [];
  const marker = 'CANARY_PRIVATE_1945';
  const work = await fixture({ adapters: [feishu.io], router: run((request, privacy) => {
    calls.push({ privacy, data: JSON.stringify(request.messages) });
    return request.messages.at(-1)?.text.includes('memo.md') ? marker : '回到公开会话';
  }) });
  writeFileSync(join(work.workspace, 'memo.md'), '---\nprivacy: strict_local\n---\n' + marker);
  writeFileSync(join(work.workspace, 'public.md'), '普通说明');
  await feishu.receive('1', '请查看 memo.md');
  await completed(work.gateway);
  expect(sentText(feishu.sent)).toContain(pointerNotice);
  await feishu.receive('2', '请问普通说明');
  await completed(work.gateway, 2);
  await chat(work.gateway, '浏览器继续');
  await completed(work.gateway, 3);
  expect(calls.map(item => item.privacy)).toEqual(['STRICT_LOCAL', 'PUBLIC', 'PUBLIC']);
  expect(calls[1].data).not.toContain(marker);
  expect(calls[2].data).toContain('请问普通说明');
  await feishu.receive('3', '/private research');
  await feishu.receive('4', '专项内容');
  await completed(work.gateway, 1, 'private-research');
  expect(calls.at(-1)?.privacy).toBe('STRICT_LOCAL');
  expect(calls.at(-1)?.data).not.toContain('浏览器继续');
});

test('18 私密 IM pointer、独立脱敏摘要、失败回退及文件出域限制', async () => {
  const marker = 'SAMPLE-CANARY-8105';
  for (const scenario of ['pointer_only', 'summary_only', 'bad_summary'] as const) {
    const feishu = adapter('feishu');
    const scopes: Privacy[] = [];
    const work = await fixture({
      config: { strict_local_channel_egress: scenario === 'pointer_only' ? scenario : 'summary_only',
        confirm_strict_local_egress: true },
      adapters: [feishu.io], router: run((request, privacy) => {
        scopes.push(privacy);
        if (request.purpose === 'summary') return scenario === 'bad_summary' ? marker : 'lookup';
        return '原文标识 ' + marker;
      }),
    });
    writeFileSync(join(work.workspace, 'case.secret.md'), marker);
    await feishu.receive('1', '读取 case.secret.md');
    await until(() => feishu.sent.length === 1);
    const publicPayload = JSON.stringify(feishu.sent);
    expect(publicPayload).not.toContain(marker);
    expect(publicPayload).not.toContain('attachments');
    if (scenario === 'summary_only') expect(publicPayload).toContain('私密摘要外发审计');
    else expect(sentText(feishu.sent)).toEqual([pointerNotice]);
    expect(scopes).toEqual(scenario === 'pointer_only' ? ['STRICT_LOCAL'] : ['STRICT_LOCAL', 'STRICT_LOCAL']);
    const audit = work.gateway.store.db.prepare("SELECT privacy,egress_mode FROM outbound_audit WHERE kind='channel_im'").get();
    expect(audit).toEqual({ privacy: 'STRICT_LOCAL', egress_mode: scenario === 'summary_only' ? 'summary_only' : 'redacted_pointer' });
  }
});
