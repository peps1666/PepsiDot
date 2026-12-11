import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { chromium, expect as browserExpect, type Browser, type Page } from '@playwright/test';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { listenGateway } from '../../apps/gateway/server.js';

const reply = [
  '这是画布示例。',
  '',
  '```js',
  'function sum(values) {',
  '  let total = 0;',
  '  for (const value of values) {',
  '    total += value;',
  '  }',
  '  return total;',
  '}',
  '```',
  '',
  '```svg',
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 20"><circle cx="10" cy="10" r="7" fill="blue"/></svg>',
  '```',
].join('\n');
const memoryReply = '团队每周三开例会。';
let home: string;
let gateway: Awaited<ReturnType<typeof listenGateway>>;
let browser: Browser;
let releaseStream: (() => void) | undefined;

beforeAll(async () => {
  home = await mkdtemp(join(tmpdir(), 'pepsidot-r4-chat-'));
  await writeFile(join(home, 'config.yaml'), 'local_embedding:\n  provider: none\n');
  gateway = await listenGateway({
    home, port: 0, assetRoot: resolve('apps/web/dist'), extraction: false,
    router: { async generate(_scope, request) {
      const user = request.messages.findLast(message => message.role === 'user')?.text;
      if (user === '观察流式状态') {
        const partial = '正在输出';
        await new Promise<void>(resolveStream => {
          releaseStream = resolveStream;
          request.onText(partial);
        });
        return { text: partial, calls: [] };
      }
      const text = user === '生成画布示例' ? reply : memoryReply;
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
  releaseStream?.();
  await browser?.close();
  await gateway?.close();
  if (home) await rm(home, { recursive: true, force: true });
});

const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true });
const composer = (page: Page) => page.getByRole('textbox', { name: '消息', exact: true });

async function checkChat(session: string, check: (page: Page) => Promise<void>) {
  const base = 'http://127.0.0.1:' + gateway.port;
  const created = await fetch(base + '/api/sessions', {
    method: 'POST', headers: { 'x-pepsidot': '1', 'content-type': 'application/json' },
    body: JSON.stringify({ id: session }),
  });
  expect(created.status).toBe(201);
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, timezoneId: 'Asia/Shanghai' });
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('console', message => { if (message.type() === 'error') errors.push(`${message.location().url}: ${message.text()}`); });
  page.setDefaultTimeout(5000);
  try {
    await page.goto(base + '/?session=' + session);
    await browserExpect(page.getByText('网关已连接', { exact: true })).toBeVisible();
    await check(page);
    expect(errors).toEqual([]);
  } finally {
    await page.context().close();
  }
}

async function send(page: Page, message: string) {
  await composer(page).fill(message);
  await button(page, '发送').click();
}

test('the chat orb follows idle, streaming and vault states', async () => {
  await checkChat('r4-orb', async page => {
    const hero = page.locator('.empty-hero');
    await browserExpect(hero.getByRole('heading', { name: '今天想推进什么任务？' })).toBeVisible();
    await browserExpect(hero.getByRole('button', { name: /浏览工作区/ })).toBeVisible();
    await browserExpect(hero.locator('.dot-orb--lg')).toHaveAttribute('data-state', 'idle');
    await send(page, '观察流式状态');
    try {
      await browserExpect(page.locator('.turn-status .dot-orb--sm')).toHaveAttribute('data-state', 'streaming');
      await page.locator('.privacy-toggle input').check();
      await browserExpect(page.locator('.turn-status .dot-orb--sm')).toHaveAttribute('data-state', 'vault');
    } finally {
      releaseStream?.();
    }
    await browserExpect(button(page, '复制回复')).toBeVisible();
    await browserExpect(button(page, '重新生成')).toBeEnabled();
    await browserExpect(page.locator('.assistant-header time')).toHaveCount(1);
    await browserExpect(button(page, '继续对话')).toHaveCount(0);
  });
});

test('finished replies open a canvas and switch artifacts and SVG modes', async () => {
  await checkChat('r4-canvas', async page => {
    await send(page, '生成画布示例');
    const trigger = button(page, '画布预览');
    await trigger.click();
    const canvas = page.getByRole('region', { name: '画布预览', exact: true });
    await browserExpect(canvas.locator('pre')).toContainText('function sum');
    await page.getByRole('combobox', { name: '选择作品', exact: true }).selectOption('1');
    await browserExpect(canvas.getByRole('img', { name: 'SVG 图像' })).toBeVisible();
    await canvas.getByRole('button', { name: '源码', exact: true }).click();
    await browserExpect(canvas.locator('pre')).toContainText('<svg');
    await canvas.getByRole('button', { name: '预览', exact: true }).click();
    await browserExpect(canvas.getByRole('img', { name: 'SVG 图像' })).toBeVisible();
    await canvas.getByRole('button', { name: '关闭', exact: true }).click();
    await browserExpect(canvas).toHaveCount(0);
    await browserExpect(trigger).toBeFocused();
  });
});

test('remember saves the assistant reply once and confirms the save', async () => {
  await checkChat('r4-remember', async page => {
    await send(page, '复述例会安排');
    const requests: unknown[] = [];
    page.on('request', request => {
      if (request.url().endsWith('/api/memories') && request.method() === 'POST') requests.push(request.postDataJSON());
    });
    const remember = button(page, '记住这条');
    const saved = page.waitForResponse(response => response.url().endsWith('/api/memories') && response.request().method() === 'POST');
    await remember.evaluate(element => {
      (element as HTMLButtonElement).click();
      (element as HTMLButtonElement).click();
    });
    expect((await saved).ok()).toBe(true);
    await browserExpect(button(page, '已记住')).toBeDisabled();
    expect(requests).toEqual([expect.objectContaining({ kind: 'fact', content: memoryReply, importance: 0.6 })]);
  });
});

test('slash suggestions support keyboard selection and unmatched commands send normally', async () => {
  await checkChat('r4-slash', async page => {
    const input = composer(page);
    await input.fill('/');
    const menu = page.getByRole('listbox', { name: '快捷指令', exact: true });
    await browserExpect(menu.getByRole('option')).toHaveCount(6);
    await input.press('ArrowDown');
    await browserExpect(menu.getByRole('option', { name: /\/today/ })).toHaveAttribute('aria-selected', 'true');
    await input.press('ArrowUp');
    await input.press('Tab');
    await browserExpect(input).toHaveValue('/remember ');
    await input.fill('/remember 明天开会');
    await browserExpect(menu).toHaveCount(0);

    await input.fill('/pr');
    await input.press('Escape');
    await browserExpect(menu).toHaveCount(0);
    await input.fill('/');
    await menu.getByRole('option', { name: /\/private/ }).click();
    await browserExpect(input).toHaveValue('');
    await browserExpect(page.locator('.privacy-toggle input')).toBeChecked();
    await browserExpect(page.locator('.empty-hero .dot-orb--lg')).toHaveAttribute('data-state', 'vault');
    await browserExpect(button(page, '上传文件到工作区')).toBeVisible();

    await input.fill('/unknown');
    await browserExpect(menu).toHaveCount(0);
    const sent = page.waitForRequest(request => request.url().endsWith('/chat') && request.method() === 'POST');
    await input.press('Enter');
    expect((await sent).postDataJSON()).toMatchObject({ text: '/unknown', strict: true });
    await browserExpect(page.locator('.bubble')).toContainText('/unknown');
    await browserExpect(button(page, '复制回复')).toBeVisible();

    await input.fill('/remember 明天开会');
    const rememberedOrSent = page.waitForRequest(request => {
      if (request.method() !== 'POST') return false;
      if (request.url().endsWith('/api/memories')) return request.postDataJSON().content === '明天开会';
      return request.url().endsWith('/chat') && request.postDataJSON().text === '/remember 明天开会';
    });
    await input.press('Enter');
    await rememberedOrSent;
    await browserExpect(input).toHaveValue('');
  });
});
