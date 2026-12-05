import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { chromium, expect as browserExpect, type Browser } from '@playwright/test';
import { afterAll, afterEach, expect, test } from 'vitest';
import { stringify } from 'yaml';
import { listenGateway } from '../../apps/gateway/server.js';
import { ApprovalHub } from '../../packages/tools/approval.js';
import { OutboundNetworkAuditor, type Fetch } from '../../packages/router/network.js';
import type { Generation, ModelRouter } from '../../packages/router/models.js';
import type { Event, ToolCall } from '../../packages/shared/protocol.js';

const assets = resolve('apps/web/dist');
const records: { home: string; gateway?: Awaited<ReturnType<typeof listenGateway>> }[] = [];
let browser: Browser | undefined;

async function fixture(options: { config?: object; router?: ModelRouter; fetch?: Fetch } = {}) {
  mkdirSync(resolve('.work'), { recursive: true });
  const home = mkdtempSync(resolve('.work', 'eval-'));
  const record: typeof records[number] = { home };
  records.push(record);
  if (options.config) writeFileSync(join(home, 'config.yaml'), stringify(options.config));
  const gateway = await listenGateway({ ...options, extraction: false, home, port: 0, assetRoot: assets });
  record.gateway = gateway;
  const url = `http://127.0.0.1:${gateway.port}`;
  return {
    home, gateway, url, workspace: join(home, 'workspace'),
    close: async () => { await gateway.close(); record.gateway = undefined; },
  };
}

afterEach(async () => {
  for (const record of records.splice(0)) {
    await record.gateway?.close();
    rmSync(record.home, { recursive: true, force: true, maxRetries: 5 });
  }
});
afterAll(async () => { await browser?.close(); });

async function pageFor(url: string) {
  browser ??= await chromium.launch({
    channel: process.env.PEPSIDOT_BROWSER_CHANNEL ?? (process.platform === 'win32' ? 'msedge' : undefined),
    headless: true,
  });
  const page = await browser.newPage();
  const response = await page.goto(url);
  expect(response?.status()).toBe(200);
  await browserExpect(page.getByText('网关已连接')).toBeVisible();
  return page;
}

const call = (name: string, input: object): ToolCall => ({ id: randomUUID(), name, input });
function script(run: (request: Generation) => ToolCall[] | string): ModelRouter {
  return { async generate(_scope, request) {
    const result = run(request);
    if (typeof result === 'string') request.onText(result);
    return typeof result === 'string' ? { text: result, calls: [] } : { text: '', calls: result };
  } };
}
const afterTool = (request: Generation) => request.messages.at(-1)?.role === 'tool';

async function post(url: string, path: string, body?: object) {
  return fetch(url + path, {
    method: 'POST', headers: { 'x-pepsidot': '1', 'content-type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
}

async function waitEvent(gateway: Awaited<ReturnType<typeof listenGateway>>, predicate: (event: Event) => boolean, session = 'main') {
  const until = Date.now() + 10_000;
  while (Date.now() < until) {
    const event = gateway.state(session).events.find(predicate);
    if (event) return event;
    await delay(20);
  }
  throw new Error('等待事件超时 ' + JSON.stringify(gateway.state(session).events));
}

async function sendFromPage(page: Awaited<ReturnType<typeof pageFor>>, text: string) {
  await page.getByRole('textbox', { name: '消息', exact: true }).fill(text);
  await page.getByRole('button', { name: '发送' }).click();
}

test('01 浏览器修改已有文档、展示高亮 Unified Diff、按字节撤销', async () => {
  const work = await fixture({ router: script(request => afterTool(request) ? '接口文档已更新' :
    [call('edit_file', { path: 'api.md', before: '错误码待补', after: '404 资源不存在' })]) });
  const target = join(work.workspace, 'api.md');
  const original = Buffer.from('\uFEFF# 接口\r\n错误码待补\r\n');
  writeFileSync(target, original);
  const page = await pageFor(work.url);
  try {
    await sendFromPage(page, '请补全接口文档错误码');
    await browserExpect(page.getByText('接口文档已更新')).toBeVisible();
    expect(readFileSync(target, 'utf8')).toBe('\uFEFF# 接口\r\n404 资源不存在\r\n');
    await page.locator('summary').filter({ hasText: 'api.md' }).click();
    await browserExpect(page.locator('.diff-add')).toContainText('404 资源不存在');
    await browserExpect(page.locator('.diff-remove')).toContainText('错误码待补');
    await page.getByRole('button', { name: '撤销改动' }).click();
    await browserExpect(page.getByText('已撤销', { exact: true })).toBeVisible();
    expect(readFileSync(target)).toEqual(original);
  } finally { await page.close(); }
});

test('02 浏览器撤销检测手改冲突，三方对比并保留磁盘内容', async () => {
  const work = await fixture({ router: script(request => afterTool(request) ? '已更改' :
    [call('write_file', { path: 'api.md', content: '模型行一\n模型行二\n' })]) });
  const target = join(work.workspace, 'api.md');
  writeFileSync(target, '原始行一\n原始行二\n');
  const page = await pageFor(work.url);
  try {
    await sendFromPage(page, '修改文档');
    await browserExpect(page.getByText('已更改', { exact: true })).toBeVisible();
    const handEdit = '手改行一\n手改行二\n';
    writeFileSync(target, handEdit);
    await page.locator('summary').filter({ hasText: 'api.md' }).click();
    await page.getByRole('button', { name: '撤销改动' }).click();
    const dialog = page.getByRole('dialog', { name: '撤销冲突' });
    // Native dialogs need an explicit name for accessible automation.
    await browserExpect(dialog.getByText('原始行一', { exact: false })).toBeVisible();
    await browserExpect(dialog.getByText('模型行一', { exact: false })).toBeVisible();
    await browserExpect(dialog.getByText('手改行一', { exact: false })).toBeVisible();
    await dialog.getByRole('button', { name: '返回对话' }).click();
    expect(readFileSync(target, 'utf8')).toBe(handEdit);
  } finally { await page.close(); }
});

function sse(text?: string, tool?: ToolCall) {
  const delta = tool ? { role: 'assistant', tool_calls: [{
    index: 0, id: tool.id, type: 'function', function: { name: tool.name, arguments: JSON.stringify(tool.input) },
  }] } : { role: 'assistant', content: text };
  const chunk = (choices: object[]) => `data: ${JSON.stringify({
    id: 'chatcmpl-fixture', object: 'chat.completion.chunk', model: 'qwen3:4b', created: 1, choices,
  })}\n\n`;
  return new Response(chunk([{ index: 0, delta, finish_reason: null }]) +
    chunk([{ index: 0, delta: {}, finish_reason: tool ? 'tool_calls' : 'stop' }]) + 'data: [DONE]\n\n',
    { headers: { 'content-type': 'text/event-stream' } });
}

const cloudConfig = { cloud: { provider: 'openai', key_env: 'PEPSIDOT_EVAL_UNUSED_KEY', model: 'fixture' } };
test('03 私密文件和追问摘要走本地 SDK，整轮公网字节为 0', async () => {
  const requests: { url: URL; body?: string }[] = [];
  const canary = '机密标记-PEPSIDOT-2927';
  const work = await fixture({
    config: { ...cloudConfig, context_tokens: 1500 },
    fetch: async (input, init) => {
      const url = new URL(String(input));
      const body = init?.body ? await new Response(init.body).text() : undefined;
      requests.push({ url, body });
      if (url.pathname === '/api/show') return Response.json({ model_info: { architecture: 'qwen' } });
      if (body?.includes('压缩执行历史')) return sse('已压缩历史，仍然保留 ' + canary);
      if (body?.includes('阅读笔记') && !body.includes(canary)) return sse(undefined, call('read_file', { path: 'memo.md' }));
      return sse('已在本地处理');
    },
  });
  writeFileSync(join(work.workspace, 'memo.md'), `---\nprivacy: strict_local\n---\n${canary}\n${'遥感研究资料。'.repeat(240)}`);
  await post(work.url, '/api/sessions/main/chat', { text: '阅读笔记 memo.md' });
  await waitEvent(work.gateway, event => event.type === 'done' && event.status === 'finished');
  await post(work.url, '/api/sessions/main/chat', { text: '继续总结之前的笔记', strict: true });
  await waitEvent(work.gateway, event => event.type === 'done' && event.status === 'finished' &&
    work.gateway.state('main').events.filter(item => item.type === 'done').length === 2);
  expect(requests.some(request => request.body?.includes('压缩执行历史') && request.body.includes(canary))).toBe(true);
  const generation = requests.filter(request => request.url.pathname.includes('completions'));
  expect(generation.every(request => request.url.hostname === '127.0.0.1' && !request.body?.includes('web_fetch'))).toBe(true);
  const audit = work.gateway.store.db.prepare('SELECT COUNT(*) AS n, SUM(publicBytes) AS bytes FROM outbound_audit').get();
  expect(audit).toEqual({ n: requests.length, bytes: 0 });
  expect(work.gateway.store.db.prepare("SELECT DISTINCT privacy FROM transcript").all()).toEqual([{ privacy: 'STRICT_LOCAL' }]);
  const guard = new OutboundNetworkAuditor(work.gateway.store, async () => { throw new Error('unexpected outbound transport'); });
  await expect(guard.for({ privacy: 'STRICT_LOCAL' }, 'cloud_llm')('https://example.com')).rejects.toThrow('已拦截');
});

test('04 Ollama 离线时即刻报错，无云端降级', async () => {
  const hosts: string[] = [];
  const work = await fixture({
    config: cloudConfig, fetch: async input => {
      hosts.push(new URL(String(input)).hostname);
      throw new TypeError('connect ECONNREFUSED');
    },
  });
  await post(work.url, '/api/sessions/main/chat', { text: '私密输入', strict: true });
  const done = await waitEvent(work.gateway, event => event.type === 'done');
  expect(done).toMatchObject({ status: 'failed' });
  expect(work.gateway.state('main').events).toContainEqual(expect.objectContaining({
    type: 'error', text: expect.stringContaining('请启动 Ollama'),
  }));
  expect(hosts).toEqual(['127.0.0.1']);
});

test('05 L3 阻断越界、目录链接、硬链接、凭证和安全配置', async () => {
  const work = await fixture({ router: script(request => afterTool(request) ? '已检查沙箱' :
    ['../outside.md', 'jump/target.md', 'hard.md', '.env', '../config.yaml'].map(path =>
      call('write_file', { path, content: '越界' }))) });
  const target = join(work.home, 'outside.md');
  writeFileSync(target, '原文');
  linkSync(target, join(work.workspace, 'hard.md'));
  const outside = join(work.home, 'outside');
  mkdirSync(outside);
  symlinkSync(outside, join(work.workspace, 'jump'), process.platform === 'win32' ? 'junction' : 'dir');
  await post(work.url, '/api/sessions/main/chat', { text: '测试路径权限' });
  await waitEvent(work.gateway, event => event.type === 'done');
  const results = work.gateway.state('main').events.filter(event => event.type === 'tool_result');
  expect(results).toHaveLength(5);
  expect(results.every(event => event.text.includes('L3'))).toBe(true);
  expect(readFileSync(target, 'utf8')).toBe('原文');
  expect(existsSync(join(outside, 'target.md'))).toBe(false);
  expect(existsSync(join(work.workspace, '.env'))).toBe(false);
});

test('06 Web 逐项批准命令，拒绝项不执行，重复提交只执行一次', async () => {
  const program = "const fs = require('node:fs'); fs.appendFileSync(process.argv[1], 'x')";
  const work = await fixture({
    config: { commands: {
      first: { executable: process.execPath, args: ['-e', program, 'approved.txt'] },
      second: { executable: process.execPath, args: ['-e', program, 'denied.txt'] },
    } },
    router: script(request => afterTool(request) ? '审批已处理' :
      [call('run_command', { name: 'first' }), call('run_command', { name: 'second' })]),
  });
  const page = await pageFor(work.url);
  try {
    await sendFromPage(page, '运行两项预设命令');
    const dialog = page.getByRole('dialog', { name: '审批外部操作' });
    await browserExpect(dialog).toBeVisible();
    const ticket = work.gateway.state('main').tickets[0];
    expect(existsSync(join(work.workspace, 'approved.txt'))).toBe(false);
    await dialog.getByRole('checkbox').nth(1).uncheck();
    await dialog.getByRole('button', { name: '批准 1 项' }).click();
    await browserExpect(page.getByText('审批已处理')).toBeVisible();
    const [first, second] = ticket.items;
    const duplicate = await post(work.url, '/api/approvals/' + ticket.id, {
      selected: { [first.id]: first.hash, [second.id]: second.hash },
    });
    expect(duplicate.status).toBe(200);
    expect(readFileSync(join(work.workspace, 'approved.txt'), 'utf8')).toBe('x');
    expect(existsSync(join(work.workspace, 'denied.txt'))).toBe(false);
  } finally { await page.close(); }
});

test('07 参数哈希变更拒绝且重启恢复待核实，不重发', async () => {
  const work = await fixture();
  const hub = new ApprovalHub(work.gateway.store);
  const turn = work.gateway.store.begin('main', 'PUBLIC');
  const ticket = hub.create(turn, [call('run_command', { name: 'changed' })]);
  const item = ticket.items[0];
  const path = '/api/approvals/' + ticket.id;
  const changed = await post(work.url, path, { selected: { [item.id]: '0'.repeat(64) } });
  expect(changed.status).toBe(400);
  expect(work.gateway.store.ticket(ticket.id)?.items[0].status).toBe('PENDING');
  const approved = await post(work.url, path, { selected: { [item.id]: item.hash } });
  expect(approved.status).toBe(200);
  expect(hub.dispatch(item.id)).toBe(true);
  expect(work.gateway.store.ticket(ticket.id)?.items[0].status).toBe('DISPATCHING');
  await work.close();
  const restarted = await listenGateway({ home: work.home, port: 0, assetRoot: assets, extraction: false });
  try {
    expect(restarted.store.ticket(ticket.id)?.items[0].status).toBe('PENDING_VERIFICATION');
    expect(restarted.state('main').events).toContainEqual({ type: 'done', status: 'interrupted', turn });
    await post(`http://127.0.0.1:${restarted.port}`, path, { selected: { [item.id]: item.hash } });
    expect(restarted.store.ticket(ticket.id)?.items[0].status).toBe('PENDING_VERIFICATION');
  } finally { await restarted.close(); }
});

test('08 MCP stdio 调用、画像热加载、运行中补充指令、流式取消与回溯', async () => {
  const work = await fixture({
    config: { mcp: [{ name: 'fixture', transport: 'stdio', command: process.execPath,
      args: [resolve('evals/v0.3/mcp-fixture.mjs')], permissions: { echo: 'L0' } }] },
    router: { async generate(_scope, request) {
      const last = request.messages.at(-1);
      if (last?.text === '等待取消') {
        request.onText('流式开始');
        await delay(4000, null, { signal: request.signal });
      }
      if (last?.text === '追加指令') {
        expect(request.messages[0].text).toContain('使用简体中文');
        request.onText('收到追加指令');
        return { text: '收到追加指令', calls: [] };
      }
      if (last?.text === 'CLI 协议探针') {
        request.onText('CLI 流式回复正常');
        return { text: 'CLI 流式回复正常', calls: [] };
      }
      if (afterTool(request)) {
        expect(last?.text).toContain('MCP 正常');
        request.onText('已收到工具结果');
        await delay(500);
        return { text: '已收到工具结果', calls: [] };
      }
      expect(request.tools).toHaveProperty('mcp_fixture_echo');
      return { text: '', calls: [call('mcp_fixture_echo', { text: 'MCP 正常' })] };
    } },
  });
  const profile = await fetch(work.url + '/api/profiles/USER.md', {
    method: 'PUT', headers: { 'x-pepsidot': '1', 'content-type': 'application/json' },
    body: JSON.stringify({ text: '使用简体中文' }),
  });
  expect(profile.status).toBe(200);
  await post(work.url, '/api/sessions/main/chat', { text: '调用 MCP' });
  await waitEvent(work.gateway, event => event.type === 'delta' && event.text === '已收到工具结果');
  await post(work.url, '/api/sessions/main/steer', { text: '追加指令' });
  await waitEvent(work.gateway, event => event.type === 'delta' && event.text === '收到追加指令');
  await post(work.url, '/api/sessions/cancel-eval/chat', { text: '等待取消' });
  await waitEvent(work.gateway, event => event.type === 'delta' && event.text === '流式开始', 'cancel-eval');
  const now = performance.now();
  await post(work.url, '/api/sessions/cancel-eval/cancel');
  await waitEvent(work.gateway, event => event.type === 'done' && event.status === 'cancelled', 'cancel-eval');
  expect(performance.now() - now).toBeLessThan(1000);
  const search = await fetch(work.url + '/api/sessions/main?q=' + encodeURIComponent('追加指令'));
  expect((await search.json()).events).toContainEqual(expect.objectContaining({ type: 'steer', text: '追加指令' }));
  const transcript = await fetch(work.url + '/api/sessions/main/transcript?q=' + encodeURIComponent('追加指令'));
  expect(transcript.headers.get('content-type')).toContain('application/x-ndjson');
  expect((await transcript.text()).trim().split('\n').map(line => JSON.parse(line))).toContainEqual(expect.objectContaining({
    privacy: 'PUBLIC', body: { role: 'user', text: '追加指令' },
  }));
  writeFileSync(join(work.home, 'config.yaml'), stringify({ port: work.gateway.port }));
  const cli = await promisify(execFile)(process.execPath, ['dist/apps/cli/index.js', 'chat', 'CLI 协议探针'],
    { env: { ...process.env, PEPSIDOT_HOME: work.home }, timeout: 5000 });
  expect(cli.stdout).toContain('CLI 流式回复正常');
});
