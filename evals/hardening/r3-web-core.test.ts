import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { chromium, expect as browserExpect, type Browser, type Page } from '@playwright/test';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { listenGateway } from '../../apps/gateway/server.js';

let home: string;
let gateway: Awaited<ReturnType<typeof listenGateway>>;
let browser: Browser;

beforeAll(async () => {
  home = await mkdtemp(join(tmpdir(), 'pepsidot-r3-web-'));
  await writeFile(join(home, 'config.yaml'), 'local_embedding:\n  provider: none\n');
  gateway = await listenGateway({
    home, port: 0, assetRoot: resolve('apps/web/dist'), extraction: false,
    router: { async generate(_scope, request) {
      const text = '新回合回复';
      request.onText(text);
      return { text, calls: [] };
    } },
  });
  browser = await chromium.launch({
    channel: process.env.PEPSIDOT_BROWSER_CHANNEL ?? (process.platform === 'win32' ? 'msedge' : undefined),
    headless: true,
  });
});

afterAll(async () => {
  await browser?.close();
  await gateway?.close();
  if (home) await rm(home, { recursive: true, force: true });
});

const workbench = (session = 'main') => 'http://127.0.0.1:' + gateway.port + '/?session=' + session;
const composer = (page: Page) => page.getByRole('textbox', { name: '消息', exact: true });
const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true });
const connected = (page: Page) => browserExpect(page.getByText('网关已连接', { exact: true })).toBeVisible();

async function checkPage(check: (page: Page) => Promise<void>) {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, timezoneId: 'Asia/Shanghai' });
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('console', message => { if (message.type() === 'error') errors.push(message.text()); });
  page.setDefaultTimeout(5000);
  try {
    await check(page);
    expect(errors).toEqual([]);
  } finally {
    await page.context().close();
  }
}

test('optional API requests share a worker across an in-flight upload, cancelled search and legacy 404', async () => {
  await checkPage(async page => {
    const workers: string[] = [];
    page.on('worker', worker => workers.push(worker.url()));
    await page.addInitScript(() => {
      const messages: { id: number; path?: string; abort?: boolean }[] = [];
      Object.assign(window, { optionalWorkerMessages: messages });
      const post = Worker.prototype.postMessage;
      Worker.prototype.postMessage = function (message, options) {
        messages.push(message);
        Reflect.apply(post, this, [message, options]);
      };
    });
    let slowStarted!: () => void;
    let releaseSlow!: () => void;
    const started = new Promise<void>(resolve => { slowStarted = resolve; });
    const released = new Promise<void>(resolve => { releaseSlow = resolve; });
    await page.context().route('**/api/workspace/files?*', async route => {
      if (new URL(route.request().url()).searchParams.get('q') !== 'slow') {
        return route.fulfill({ status: 404, body: 'Not Found' });
      }
      slowStarted();
      await released;
      await route.fulfill({ json: { files: ['stale.txt'] } });
    });
    await page.context().route('**/api/workspace/inbox', route => route.fulfill({ json: { path: 'inbox/fixture.txt' } }));
    const sessionsLoaded = page.waitForResponse(res => res.url().includes('/api/sessions?kind=user') && res.ok());
    await page.goto(workbench());
    await Promise.all([connected(page), sessionsLoaded]);
    const messages = composer(page);
    try {
      await messages.fill('@slow');
      await started;
      await page.locator('.composer input[type=file]').setInputFiles({
        name: 'fixture.txt', mimeType: 'text/plain', buffer: Buffer.from('fixture'),
      });
      await browserExpect(page.getByText('已上传 inbox/fixture.txt')).toBeVisible();
      await messages.fill('@legacy');
      await browserExpect(page.getByText('当前网关尚未提供工作区文件搜索。')).toBeVisible();
      const frames = await page.evaluate(() => (window as unknown as {
        optionalWorkerMessages: { id: number; path?: string; abort?: boolean }[];
      }).optionalWorkerMessages);
      const slow = frames.find(frame => frame.path?.includes('q=slow'))!;
      const upload = frames.find(frame => frame.path === '/api/workspace/inbox')!;
      expect(upload.id).toBeGreaterThan(slow.id);
      expect(frames.indexOf(upload)).toBeLessThan(frames.findIndex(frame => frame.id === slow.id && frame.abort));
      expect(workers).toHaveLength(1);
    } finally {
      releaseSlow();
    }
  });
});

test('the workspace picker keeps focus and lets unmatched mentions send while rejecting empty files', async () => {
  const session = 'r3-unmatched-mention';
  gateway.store.sessions.create(session, '工作区输入测试');
  await checkPage(async page => {
    let uploads = 0;
    await page.context().route('**/api/workspace/inbox', route => {
      uploads++;
      return route.fulfill({ json: { path: 'inbox/unexpected.txt' } });
    });
    await page.context().route('**/api/workspace/files?*', route =>
      route.fulfill({ json: { files: new URL(route.request().url()).searchParams.get('q') === 'notes'
        ? Array.from({ length: 12 }, (_, i) => 'notes/' + i + '.txt') : [] } }));
    await page.goto(workbench(session));
    await connected(page);
    const messages = composer(page);
    await page.locator('.composer input[type=file]').setInputFiles({
      name: 'empty.txt', mimeType: 'text/plain', buffer: Buffer.alloc(0),
    });
    await browserExpect(page.getByRole('alert')).toHaveText('文件内容不能为空');
    expect(uploads).toBe(0);
    await messages.fill('@notes');
    const picker = page.getByRole('listbox', { name: '工作区文件' });
    await browserExpect(picker.getByRole('option')).toHaveCount(12);
    expect(await picker.evaluate(node => node.dispatchEvent(new MouseEvent('mousedown', {
      bubbles: true, cancelable: true, clientX: node.getBoundingClientRect().right - 1,
    })))).toBe(false);
    await browserExpect(messages).toBeFocused();
    await browserExpect(picker).toBeVisible();
    await messages.fill('请问 @nonexistent');
    await browserExpect(page.getByText('未找到匹配的文件。')).toBeVisible();
    const sent = page.waitForRequest(req => req.url().endsWith('/api/sessions/' + session + '/chat'));
    await messages.press('Enter');
    expect((await sent).postDataJSON()).toMatchObject({ text: '请问 @nonexistent' });
    await browserExpect(page.locator('.user-row')).toContainText('请问 @nonexistent');
  });
});

test('dirty skills keep their edits on switch, validate fields and save by shortcut', async () => {
  await checkPage(async page => {
    const skills = ['alpha', 'beta'].map(name => ({
      name, description: name + ' description', body: name + ' body', privacy_floor: 'PUBLIC',
      requires_network: false, builtin: false, updatedAt: 1,
    }));
    const saves: object[] = [];
    await page.context().route(/\/api\/skills(?:\/[^/]+)?$/, route => {
      const name = new URL(route.request().url()).pathname.split('/')[3];
      if (!name) return route.fulfill({ json: skills });
      const skill = skills.find(row => row.name === name);
      if (route.request().method() === 'GET') return route.fulfill({ json: skill });
      const fields = route.request().postDataJSON();
      saves.push(fields);
      return route.fulfill({ json: { ...skill, ...fields } });
    });
    await page.goto(workbench());
    await button(page, '技能库').click();
    const list = page.getByRole('list', { name: '技能列表' });
    await list.getByRole('button', { name: /alpha/ }).click();
    const body = page.getByLabel('Markdown 内容');
    await browserExpect(body).toHaveValue('alpha body');
    await body.fill('unsaved body');
    await list.getByRole('button', { name: /beta/ }).click();
    const guard = page.getByRole('dialog', { name: '有未保存修改' });
    await guard.getByRole('button', { name: '继续编辑' }).click();
    await browserExpect(body).toHaveValue('unsaved body');
    await page.getByLabel('最低隐私等级').selectOption('STRICT_LOCAL');
    await page.getByLabel('需要联网').check();
    await browserExpect(page.getByText('仅本地回合无法启用需要联网的技能。')).toBeVisible();
    const description = page.getByLabel('描述', { exact: true });
    await description.fill('');
    await description.press('Control+s');
    await browserExpect(page.getByRole('alert')).toContainText('描述需为');
    expect(saves).toHaveLength(0);
    await description.fill('updated description');
    await browserExpect(page.getByRole('alert')).toHaveCount(0);
    await body.press('Control+s');
    await browserExpect(page.getByText('技能已保存。')).toBeVisible();
    expect(saves).toEqual([{
      body: 'unsaved body', description: 'updated description', privacy_floor: 'STRICT_LOCAL', requires_network: true,
    }]);
    await body.fill('discard this');
    await button(page, '还原更改').click();
    await browserExpect(body).toHaveValue('unsaved body');
    await list.getByRole('button', { name: /beta/ }).click();
    await browserExpect(body).toHaveValue('beta body');
  });
});

test('the loopback socket reconnects offline and streamed metadata preserves the timestamp and edit-and-resend history', async () => {
  const session = 'r3-offline-stream';
  gateway.store.sessions.create(session, '离线对话测试');
  await checkPage(async page => {
    await page.addInitScript(() => Object.defineProperty(navigator, 'onLine', { get: () => false }));
    await page.goto(workbench(session));
    await connected(page);
    expect(await page.evaluate(() => navigator.onLine)).toBe(false);
    const currentSocket = () => [...gateway.clients].find(([, key]) => key === session)?.[0];
    const first = currentSocket()!;
    first.close();
    await expect.poll(() => currentSocket() && currentSocket() !== first, { timeout: 5000 }).toBe(true);
    await connected(page);

    const turn = 'r3-streamed-turn';
    const socket = currentSocket()!;
    for (const frame of [
      { type: 'start', turn, text: '原问题', at: '2026-01-15T04:35:00Z' },
      { type: 'privacy', turn, privacy: 'STRICT_LOCAL' },
      { type: 'delta', turn, text: '**部分', at: '2026-01-15T04:36:00Z' },
      { type: 'delta', turn, text: '答案**' },
      { type: 'done', turn, status: 'finished', meta: {
        slot: 'main', provider: 'local', model: 'local-model', totalUsd: 0, durationMs: 1200,
        contextTokens: 1024, maxContextTokens: 4096,
      } },
    ]) socket.send(JSON.stringify(frame));
    const original = page.locator('#turn-' + turn);
    await browserExpect(original.locator('.reply strong')).toHaveText('部分答案');
    await browserExpect(original.locator('.assistant-header time')).toHaveText('12:36');
    await browserExpect(original.locator('.turn-meta')).toHaveText('local-model · 1.2 s · $0.0000');
    await browserExpect(page.locator('.context-usage')).toHaveText('上下文 1024 / 4096');
    await composer(page).fill('保留草稿');
    await original.getByRole('button', { name: '编辑重发' }).click();
    await original.getByRole('textbox', { name: '编辑消息' }).fill('修改后的问题');
    const sent = page.waitForRequest(req => req.url().endsWith('/api/sessions/' + session + '/chat'));
    await original.getByRole('button', { name: '重发消息' }).click();
    expect((await sent).postDataJSON()).toMatchObject({ text: '修改后的问题', strict: true });
    await browserExpect(original.locator('.bubble')).toContainText('原问题');
    await browserExpect(page.locator('.user-row').getByText('修改后的问题', { exact: true })).toBeVisible();
    await browserExpect(composer(page)).toHaveValue('保留草稿');
  });
});

test('the command palette tracks the active option and opens a budget with token usage', async () => {
  await checkPage(async page => {
    await page.context().route('**/api/budget', route => route.fulfill({ json: {
      timezone: 'Asia/Shanghai', date: '2026-01-15', month: '2026-01',
      day: { spent: 0.05, frozen: 0 }, monthly: { spent: 0.05, frozen: 0 },
      models: [{ provider: 'local', model: 'test-model', requests: 1, usd: 0.05,
        inputTokens: 200, outputTokens: 0, cachedTokens: 50 }],
    } }));
    const sessionsLoaded = page.waitForResponse(res => res.url().endsWith('/api/sessions?kind=user') && res.ok());
    await page.goto(workbench());
    await Promise.all([connected(page), sessionsLoaded]);
    await page.keyboard.press('Control+k');
    const palette = page.getByRole('dialog', { name: '命令面板' });
    const query = palette.getByRole('combobox');
    const options = palette.getByRole('option');
    await browserExpect(palette.getByRole('option', { name: /离线对话测试/ })).toBeVisible();
    await query.press('End');
    await browserExpect(options.last()).toHaveAttribute('aria-selected', 'true');
    await query.press('Home');
    await browserExpect(options.first()).toHaveAttribute('aria-selected', 'true');
    await options.nth(1).hover();
    await browserExpect(options.nth(1)).toHaveAttribute('aria-selected', 'true');
    await query.fill('no-such-command');
    await browserExpect(query).toHaveAttribute('aria-expanded', 'false');
    await query.fill('Trace');
    await browserExpect(query).toHaveAttribute('aria-expanded', 'true');
    await query.press('Enter');
    const model = page.getByRole('row').filter({ hasText: 'test-model' });
    await browserExpect(model).toContainText('输入 200');
    await browserExpect(model).toContainText('输出 0');
    await browserExpect(model).toContainText('缓存命中 50 (25.0%)');
  });
});
