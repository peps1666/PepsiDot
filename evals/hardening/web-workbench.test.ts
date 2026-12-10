import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { chromium, expect as browserExpect } from '@playwright/test';
import { afterEach, expect, test, vi } from 'vitest';
import { listenGateway } from '../../apps/gateway/server.js';
import { mergeSnapshot } from '../../apps/web/hooks/use-gateway-ws.js';
import { api } from '../../apps/web/lib/api.js';
import { highlight } from '../../apps/web/lib/highlight.js';
import { storage } from '../../apps/web/lib/storage.js';
import type { Event } from '../../packages/shared/protocol.js';

afterEach(() => vi.unstubAllGlobals());

test('storage remains optional when access, write or removal throws', () => {
  const unavailable = () => { throw new DOMException('Unavailable', 'QuotaExceededError'); };
  vi.stubGlobal('localStorage', { getItem: unavailable, setItem: unavailable, removeItem: unavailable });
  expect(storage.get('draft')).toBeNull();
  expect(() => storage.set('draft', 'text')).not.toThrow();
  expect(() => storage.remove('draft')).not.toThrow();
});

test('API preserves abort signals and reports non-JSON failures without parsing noise', async () => {
  const fetcher = vi.fn(async () => new Response('<html>Unavailable</html>', { status: 503 }));
  vi.stubGlobal('fetch', fetcher);
  const { signal } = new AbortController();
  await expect(api('/api/health', 'GET', undefined, signal)).rejects.toMatchObject({
    status: 503, message: '请求失败（HTTP 503）',
  });
  expect(fetcher).toHaveBeenCalledWith('/api/health', expect.objectContaining({ signal }));

  fetcher.mockImplementationOnce(async () => Response.json({ conflict: { current: 'changed' } }, { status: 409 }));
  await expect(api('/api/mutations/id/undo', 'POST')).resolves.toEqual({ conflict: { current: 'changed' } });
});

test('syntax highlighting preserves source text for supported languages and handles unknown languages', () => {
  const samples = {
    typescript: 'const note: string = "<tag>"; // comment',
    javascript: 'let n = 42;',
    python: 'def hello(): # comment',
    json: '{"enabled":true}',
    bash: 'if echo "$hello"; then',
    sql: 'SELECT 1 FROM notes',
    css: '/* comment */ .box { display: grid }',
    html: '<img src="test">',
  };
  for (const [language, source] of Object.entries(samples)) {
    const tokens = highlight(source, language);
    expect(tokens.map(token => token.text).join('')).toBe(source);
    expect(tokens.some(token => token.kind)).toBe(true);
  }
  expect(highlight('<unsafe>', 'unknown')).toEqual([{ text: '<unsafe>' }]);
});

test('reconnect snapshots preserve older pages and update overlapping turns without duplicating them', () => {
  const old: Event = { type: 'start', turn: 'older', text: 'Earlier message' };
  const start: Event = { type: 'start', turn: 'live', text: 'Live message', requestId: 'active' };
  const delta: Event = { type: 'delta', turn: 'live', text: 'Partial reply' };
  const done: Event = { type: 'done', turn: 'live', status: 'finished' };
  const next: Event = { type: 'start', turn: 'next', text: 'Next message' };
  expect(mergeSnapshot([old, start, delta], [start, delta, done, next])).toEqual([old, start, delta, done, next]);
  expect(mergeSnapshot([old, start, delta], [])).toEqual([old, start, delta]);
});

test('workbench streams safe Markdown, preserves paginated history across reconnects, and pauses and resumes jobs', async () => {
  const home = await mkdtemp(join(tmpdir(), 'pepsidot-web-'));
  try {
    await writeFile(join(home, 'config.yaml'), 'local_embedding:\n  provider: none\n');
    const reply = '[技术文档](https://example.test/docs)\n\n```ts\nconst value = 42;\n```';
    const gateway = await listenGateway({
      home, port: 0, extraction: false, assetRoot: resolve('apps/web/dist'), online: async () => true,
      router: { async generate(_scope, request) {
        request.onText(reply.slice(0, 32));
        request.onText(reply.slice(32));
        return { text: reply, calls: [] };
      } },
    });
    try {
      gateway.store.sessions.create('long-history', '分页会话');
      for (let index = 0; index < 95; index++) {
        const turn = gateway.store.begin('long-history', 'PUBLIC');
        gateway.store.append(turn, 'event', { type: 'start', turn, text: '分页消息 ' + index });
        gateway.store.append(turn, 'event', { type: 'delta', turn, text: '用于核对历史位置的回复' });
        gateway.store.finish(turn, 'finished', false);
      }
      const browser = await chromium.launch({
        channel: process.env.PEPSIDOT_BROWSER_CHANNEL ?? (process.platform === 'win32' ? 'msedge' : undefined),
        headless: true,
      });
      try {
        const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, reducedMotion: 'reduce' });
        page.setDefaultTimeout(5_000);
        const errors: string[] = [];
        page.on('pageerror', error => errors.push(error.message));
        page.on('console', message => { if (message.type() === 'error') {
            const expectedLegacy404 = message.location().url.endsWith('/resume') && message.text().includes('404');
            if (!expectedLegacy404) errors.push(message.text());
          } });
        await page.goto('http://127.0.0.1:' + gateway.port + '/?session=main');
        await browserExpect(page.getByText('网关已连接')).toBeVisible();
        await browserExpect(page.getByRole('heading', { name: '主会话', exact: true })).toHaveCount(1);
        await browserExpect(page.getByRole('complementary', { name: '对话记录栏' })).toBeVisible();
        await page.getByRole('textbox', { name: '消息', exact: true }).fill('演示工作台');
        await page.getByRole('button', { name: '发送' }).click();
        const link = page.getByRole('link', { name: '技术文档' });
        await browserExpect(link).toHaveAttribute('target', '_blank');
        await browserExpect(link).toHaveAttribute('rel', 'noopener noreferrer');
        await browserExpect(page.locator('.syntax-keyword')).toHaveText('const');
        await browserExpect(page.getByRole('button', { name: '复制回复' })).toBeVisible();
        await page.getByRole('button', { name: '定时任务', exact: true }).click();
        await browserExpect(page.getByRole('heading', { name: '演示工作台' })).toHaveCount(0);
        await page.getByRole('button', { name: '新建定时任务' }).click();
        await page.getByRole('textbox', { name: '任务名', exact: true }).fill('巡检测试');
        await page.getByRole('textbox', { name: '任务指令' }).fill('检查测试工作区');
        await page.getByRole('button', { name: '创建任务' }).click();
        const row = page.getByRole('listitem').filter({ hasText: '巡检测试' });
        await row.getByRole('button', { name: '暂停' }).click();
        await browserExpect(row.getByText('已暂停')).toBeVisible();
        await row.getByRole('button', { name: '启用/恢复' }).click();
        await browserExpect(row.getByText('已启用')).toBeVisible();
        await row.getByRole('button', { name: '删除', exact: true }).click();
        await page.getByRole('dialog', { name: '确认操作' }).getByRole('button', { name: '取消' }).click();
        await browserExpect(row).toBeVisible();
        await page.getByRole('button', { name: '返回对话', exact: true }).click();
        await browserExpect(page.getByRole('heading', { name: '演示工作台', exact: true })).toHaveCount(1);
        await browserExpect(link).toBeVisible();

        await page.getByRole('button', { name: '分页会话', exact: true }).click();
        await browserExpect(page.locator('article.turn')).toHaveCount(40);
        const stream = page.getByRole('region', { name: '对话记录' });
        await stream.evaluate(node => { node.scrollTop = 0; });
        const anchor = page.locator('article.turn').filter({ has: page.getByText('分页消息 55', { exact: true }) });
        const anchorOffset = () => anchor.evaluate(node => node.getBoundingClientRect().top - node.closest('.stream')!.getBoundingClientRect().top);
        const before = await anchorOffset();
        await page.getByRole('button', { name: '加载更早消息' }).click();
        await browserExpect(page.locator('article.turn')).toHaveCount(90);
        await browserExpect.poll(async () => Math.abs(await anchorOffset() - before)).toBeLessThanOrEqual(1);
        const scrollTop = await stream.evaluate(node => node.scrollTop);
        await page.getByRole('button', { name: 'Trace 与费用', exact: true }).click();
        await page.getByRole('button', { name: '返回对话', exact: true }).click();
        expect(await stream.evaluate(node => node.scrollTop)).toBe(scrollTop);
        await page.getByRole('button', { name: '回到底部' }).click();
        await browserExpect(page.locator('article.turn').last()).toBeInViewport();

        const liveSocket = [...gateway.clients].find(([, session]) => session === 'long-history')?.[0];
        expect(liveSocket).toBeDefined();
        liveSocket!.close(1012);
        const offlineTurn = gateway.store.begin('long-history', 'PUBLIC');
        gateway.store.append(offlineTurn, 'event', { type: 'start', turn: offlineTurn, text: '断线期间的消息' });
        gateway.store.finish(offlineTurn, 'finished', false);
        await browserExpect(page.getByText('网关已连接')).toBeVisible();
        await browserExpect(page.locator('article.turn').last()).toContainText('断线期间的消息');
        await browserExpect(page.locator('article.turn')).toHaveCount(91);
        await stream.evaluate(node => { node.scrollTop = 0; });
        await page.getByRole('button', { name: '加载更早消息' }).click();
        await browserExpect(page.locator('article.turn')).toHaveCount(96);
        expect(errors).toEqual([]);
      } finally {
        await browser.close();
      }
    } finally {
      await gateway.close();
    }
  } finally {
    await rm(home, { recursive: true, force: true, maxRetries: 5 });
  }
});
