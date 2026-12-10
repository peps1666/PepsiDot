import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { chromium, expect as browserExpect, type Browser, type Page, type BrowserContext, type WebSocketRoute } from '@playwright/test';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { listenGateway } from '../../apps/gateway/server.js';

let home: string;
let gateway: Awaited<ReturnType<typeof listenGateway>>;
let browser: Browser;
const timestamp = '2026-01-15T09:10:11Z';
const workbench = () => 'http://127.0.0.1:' + gateway.port;

beforeAll(async () => {
  home = await mkdtemp(join(tmpdir(), 'pepsidot-r3-web-panels-'));
  await writeFile(join(home, 'config.yaml'), 'local_embedding:\n  provider: none\n');
  gateway = await listenGateway({ home, port: 0, assetRoot: resolve('apps/web/dist'), extraction: false });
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

async function checkPage(check: (page: Page, context: BrowserContext) => Promise<void>) {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('console', message => { if (message.type() === 'error') errors.push(message.text()); });
  page.setDefaultTimeout(5000);
  try {
    await check(page, context);
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}

const config = {
  port: 19280, workspace: 'test-workspace', maxSteps: 25, contextTokens: 8192,
  localLlm: { provider: 'ollama', model: 'qwen3:4b', apiKeyConfigured: false },
  localEmbedding: { provider: 'none' },
  cloud: { provider: 'openai', model: 'model-test', keyEnv: 'TEST_KEY_NAME', envConfigured: false },
  slots: { main: { primary: { provider: 'ollama', model: 'qwen3:4b' }, fallback: [] } },
  budget: { dailyHardCapUsd: 3, monthlyHardCapUsd: 15, timezone: 'Asia/Shanghai' },
  privacy: { strictRules: ['**/private/**'], sensitiveRules: ['**/restricted/**'], strictLocalChannelEgress: 'pointer_only' },
  vaults: [{ id: 'test-vault', path: 'vault-test', privacy: 'STRICT_LOCAL' }],
  channels: { telegram: { configured: true } }, webhooks: [{ id: 'daily' }], mcp: [{ name: 'local-tools' }],
  commands: [], mailAccounts: [],
};

test('system diagnostics shows redacted status, filters logs and supports details and refresh', async () => {
  await checkPage(async (page, context) => {
    await context.route('**/api/health', route => route.fulfill({ json: {
      service: 'PepsiDot', pid: 4321, version: 'r3-test', workspace: 'test-workspace',
      uptimeSec: 3665, nodeVersion: 'v22.16.0',
    } }));
    await context.route('**/api/config/summary', route => route.fulfill({ json: config }));
    const events = [
      { at: timestamp, level: 'info', message: 'listener ready' },
      { at: timestamp, level: 'error', message: 'cache failed', details: { operation: 'read-cache' } },
      { at: timestamp, level: 'error', message: 'network failed' },
    ];
    const requests: URLSearchParams[] = [];
    await context.route('**/api/logs?*', route => {
      const search = new URL(route.request().url()).searchParams;
      requests.push(search);
      const rows = events.filter(log => (!search.get('level') || log.level === search.get('level')) &&
        log.message.includes(search.get('q') ?? ''));
      return route.fulfill({ json: rows });
    });
    await page.goto(workbench());
    await page.getByRole('button', { name: '系统诊断', exact: true }).click();
    for (const value of ['r3-test', '4321', '1 小时 1 分 5 秒', 'v22.16.0', 'test-workspace', '已配置',
      '缺少环境变量', 'USD 3', 'Asia/Shanghai', '**/restricted/**', 'pointer_only', 'test-vault', 'local-tools']) {
      await browserExpect(page.getByText(value, { exact: true })).toBeVisible();
    }
    await browserExpect(page.getByText('TEST_KEY_NAME')).toHaveCount(0);
    await page.getByRole('button', { name: '运行日志' }).click();
    await browserExpect(page.getByText('listener ready')).toBeVisible();
    await page.getByRole('button', { name: '错误', exact: true }).click();
    await browserExpect(page.getByText('listener ready')).toHaveCount(0);
    await browserExpect(page.getByText('network failed')).toBeVisible();
    await page.getByRole('textbox', { name: '搜索日志' }).fill('cache');
    await browserExpect(page.getByText('network failed')).toHaveCount(0);
    await browserExpect(page.getByText('cache failed')).toBeVisible();
    expect(Object.fromEntries(requests.at(-1)!)).toEqual({ limit: '200', level: 'error', q: 'cache' });
    await page.getByText('详情', { exact: true }).click();
    await browserExpect(page.getByText(/read-cache/)).toBeVisible();
    const refresh = page.getByRole('button', { name: '刷新日志' });
    const count = requests.length;
    await refresh.click();
    await browserExpect.poll(() => requests.length).toBe(count + 1);
  });
});

test('legacy diagnostics and workspace routes return 404 without browser console errors', async () => {
  await checkPage(async (page, context) => {
    await context.route(/\/api\/(config\/summary|logs|workspace\/(tree|trash))(\?|$)/,
      route => route.fulfill({ status: 404, json: { error: '未找到' } }));
    await page.goto(workbench());
    await page.getByRole('button', { name: '系统诊断', exact: true }).click();
    await browserExpect(page.getByText('当前网关尚未提供配置摘要。')).toBeVisible();
    await browserExpect(page.getByRole('heading', { name: '网关状态' })).toBeVisible();
    await page.getByRole('button', { name: '运行日志' }).click();
    await browserExpect(page.getByText('当前网关尚未提供运行日志。')).toBeVisible();
    await page.getByRole('button', { name: '工作区文件', exact: true }).click();
    await browserExpect(page.getByText('工作区目录当前不可用。')).toBeVisible();
    await page.getByRole('button', { name: '回收站', exact: true }).click();
    await browserExpect(page.getByText('工作区回收站当前不可用。')).toBeVisible();
  });
});

test('workspace browser previews a file, references its path, and restores trash with conflict feedback', async () => {
  const session = 'r3-workspace';
  gateway.store.sessions.create(session, '工作区文件测试');
  await checkPage(async (page, context) => {
    const mtimeMs = Date.parse(timestamp);
    const preview = { path: 'notes/readme.md', size: 94, mtimeMs, privacy: 'SENSITIVE' };
    await context.route('**/api/workspace/tree?*', route => {
      const path = new URL(route.request().url()).searchParams.get('path');
      return route.fulfill({ json: { path, entries: path === '.' ? [
        { name: 'alpha.md', path: 'alpha.md', directory: false, size: 3, mtimeMs, privacy: 'PUBLIC' },
        { name: 'notes', path: 'notes', directory: true, size: 0, mtimeMs, privacy: 'STRICT_LOCAL' },
      ] : [{ name: 'readme.md', directory: false, ...preview }] } });
    });
    await context.route('**/api/workspace/file?*', route => route.fulfill({ json: {
      ...preview, binary: false, content: '# 文件预览样例\n\n~~已删除~~\n\n![不可加载](https://example.invalid/sample.png)',
    } }));
    let items = [
      { name: 'taken.md', originalPath: 'notes/taken.md', size: 12, deletedAt: timestamp },
      { name: '可恢复.md', originalPath: 'notes/deleted.md', size: 32, deletedAt: timestamp },
    ];
    await context.route('**/api/workspace/trash', route => route.fulfill({ json: { items } }));
    await context.route('**/api/workspace/trash/*/restore', route => {
      expect(route.request().method()).toBe('POST');
      const name = decodeURIComponent(new URL(route.request().url()).pathname.split('/').at(-2)!);
      if (name === 'taken.md') return route.fulfill({ status: 409, json: { error: '目标存在' } });
      expect(name).toBe('可恢复.md');
      items = items.filter(item => item.name !== name);
      return route.fulfill({ json: { path: 'notes/deleted.md' } });
    });

    await page.goto(workbench() + '?session=' + session);
    await browserExpect(page.getByText('网关已连接')).toBeVisible();
    const composer = page.getByRole('textbox', { name: '消息', exact: true });
    await composer.fill('请阅读');
    const trigger = page.getByRole('button', { name: '工作区文件', exact: true });
    await trigger.click();
    const drawer = page.getByRole('dialog', { name: '工作区文件' });
    const list = drawer.getByRole('list', { name: '目录内容' });
    await browserExpect(list.getByRole('button').first()).toContainText('notes');
    await list.getByRole('button', { name: /notes.*STRICT_LOCAL/ }).click();
    await browserExpect(drawer.getByRole('navigation', { name: '工作区路径' })).toContainText('notes');
    await list.getByRole('button', { name: /readme.md.*SENSITIVE/ }).click();
    await browserExpect(drawer.getByRole('heading', { name: '文件预览样例' })).toBeVisible();
    await browserExpect(drawer.locator('del')).toHaveText('已删除');
    await browserExpect(drawer.locator('img')).toHaveCount(0);
    await drawer.getByRole('button', { name: '引用到对话' }).click();
    await browserExpect(drawer).toHaveCount(0);
    await browserExpect(composer).toHaveValue('请阅读 `notes/readme.md`  ');

    await trigger.click();
    await drawer.getByRole('button', { name: '回收站' }).click();
    const taken = drawer.getByRole('listitem').filter({ hasText: 'notes/taken.md' });
    await taken.getByRole('button', { name: '恢复', exact: true }).click();
    await browserExpect(taken.getByRole('alert')).toContainText('目标已存在');
    const deleted = drawer.getByRole('listitem').filter({ hasText: 'notes/deleted.md' });
    await deleted.getByRole('button', { name: '恢复', exact: true }).click();
    await browserExpect(drawer.getByText('已恢复 notes/deleted.md')).toBeVisible();
    await browserExpect(deleted).toHaveCount(0);
  });
});

test('shortcuts respect editing focus, Escape closes help and Ctrl+K toggles the palette', async () => {
  const session = 'r3-shortcuts';
  gateway.store.sessions.create(session, '键盘快捷键测试');
  await checkPage(async page => {
    await page.goto(workbench() + '?session=' + session);
    await browserExpect(page.getByText('网关已连接')).toBeVisible();
    const composer = page.getByRole('textbox', { name: '消息', exact: true });
    await composer.press('?');
    await browserExpect(composer).toHaveValue('?');
    const help = page.getByRole('dialog', { name: '键盘快捷键' });
    await browserExpect(help).toHaveCount(0);
    await page.getByRole('heading', { level: 1 }).click();
    await page.keyboard.press('?');
    await browserExpect(help.getByText('在消息中换行')).toBeVisible();
    await page.keyboard.press('Escape');
    await browserExpect(help).toHaveCount(0);
    const palette = page.getByRole('dialog', { name: '命令面板' });
    await page.keyboard.press('Control+k');
    await browserExpect(palette).toBeVisible();
    await page.keyboard.press('Control+k');
    await browserExpect(palette).toHaveCount(0);
    await page.keyboard.press('Control+k');
    await palette.getByRole('combobox').fill('键盘快捷键');
    await palette.getByRole('option', { name: '键盘快捷键', exact: true }).click();
    await browserExpect(help).toBeVisible();
  });
});

test('a live session purge from another tab returns the viewing tab to main', async () => {
  const session = 'r3-purged-session';
  gateway.store.sessions.create(session, '跨标签会话');
  await checkPage(async (page, context) => {
    let client: WebSocketRoute | undefined;
    await page.routeWebSocket(/\/ws\?session=r3-purged-session$/, socket => {
      client = socket;
      // Keep the routed client open to inject the Round 3 frame after the base gateway closes its connection.
      socket.connectToServer().onClose(() => {});
    });
    await page.goto(workbench() + '?session=' + session);
    await browserExpect(page.getByRole('heading', { name: '跨标签会话', exact: true })).toBeVisible();
    await browserExpect(page.getByText('网关已连接')).toBeVisible();
    await page.getByRole('textbox', { name: '消息', exact: true }).fill('此草稿应被清理');

    const otherTab = await context.newPage();
    await otherTab.goto(workbench() + '?session=main');
    const removed = await otherTab.evaluate(async key => {
      const response = await fetch('/api/sessions/' + key + '?purge=1', { method: 'DELETE', headers: { 'x-pepsidot': '1' } });
      return response.ok;
    }, session);
    expect(removed).toBe(true);
    expect(client).toBeDefined();
    client!.send(JSON.stringify({ type: 'sync', topic: 'sessions', action: 'purged', session }));
    await browserExpect(page).toHaveURL(/[?&]session=main$/);
    await browserExpect(page.getByRole('heading', { name: '主会话', exact: true })).toBeVisible();
    await browserExpect(page.getByText('网关已连接')).toBeVisible();
    await browserExpect(page.getByRole('button', { name: '跨标签会话', exact: true })).toHaveCount(0);
    expect(await page.evaluate(key => localStorage.getItem('pepsidot-draft:' + key), session)).toBeNull();
  });
});
