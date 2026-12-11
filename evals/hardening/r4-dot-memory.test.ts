import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { chromium, expect as browserExpect, type Browser } from '@playwright/test';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { listenGateway } from '../../apps/gateway/server.js';
import type { MemoryDraft } from '../../packages/shared/protocol.js';

let home: string;
let gateway: Awaited<ReturnType<typeof listenGateway>>;
let browser: Browser;

beforeAll(async () => {
  home = await mkdtemp(join(tmpdir(), 'pepsidot-r4-memory-'));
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

test('memory lenses combine with privacy and replacement filters without extra reads', async () => {
  const save = (kind: MemoryDraft['kind'], content: string, privacy_level: MemoryDraft['privacy_level'] = 'STANDARD', replaces?: string) =>
    gateway.memories.save({ kind, content, privacy_level, importance: 0.7 }, { replaces });
  save('fact', '会议在东楼');
  const replaced = save('person', '小陈曾负责项目排期');
  save('person', '小林负责项目排期', 'STANDARD', replaced.id);
  save('person', '小周是紧急联系人', 'STRICT_LOCAL');
  save('todo_context', '发布前确认无障碍测试');
  save('preference', '周报用三段式');
  save('episode', '周五完成演练');
  const archived = save('person', '已归档的人脉');
  gateway.memories.archive(archived.id);

  const page = await browser.newPage();
  try {
    const reads: string[] = [];
    page.on('request', request => {
      const { pathname, search } = new URL(request.url());
      if (request.method() === 'GET' && /^\/api\/(?:memories|consolidation)(?:\/|$)/.test(pathname)) {
        reads.push(pathname + search);
      }
    });
    const button = (name: string) => page.getByRole('button', { name, exact: true });
    const cards = page.locator('.memory-list li');
    const activeTotal = page.getByText('共 6 条活跃记忆', { exact: true });
    const peopleCount = button('人脉').locator('[aria-hidden="true"]');
    const initialReads = ['/api/consolidation', '/api/memories', '/api/memories/stats'];

    await page.goto('http://127.0.0.1:' + gateway.port);
    await button('记忆宫殿').click();
    await browserExpect(cards).toHaveCount(6);
    await browserExpect(activeTotal).toBeVisible();
    await browserExpect(button('全部')).toHaveAttribute('aria-pressed', 'true');
    await browserExpect(button('全部').locator('[aria-hidden="true"]')).toHaveText('6');
    await browserExpect(peopleCount).toHaveText('2');
    await expect.poll(() => [...reads].sort()).toEqual(initialReads);

    await button('人脉').click();
    await browserExpect(button('人脉')).toHaveAttribute('aria-pressed', 'true');
    await browserExpect(cards).toHaveCount(2);
    await browserExpect(cards.filter({ hasText: '小林负责项目排期' })).toBeVisible();
    await browserExpect(cards.filter({ hasText: '小周是紧急联系人' })).toBeVisible();
    await browserExpect(activeTotal).toBeVisible();

    await button('仅本地').click();
    await browserExpect(button('仅本地')).toHaveAttribute('aria-pressed', 'true');
    await browserExpect(cards).toHaveCount(1);
    await browserExpect(cards.first()).toContainText('人脉 · 仅本地');
    await browserExpect(peopleCount).toHaveText('2');
    await button('显示已替代').click();
    await browserExpect(button('显示已替代')).toHaveAttribute('aria-pressed', 'true');
    await browserExpect(cards).toHaveCount(1);
    await browserExpect(activeTotal).toBeVisible();

    await button('全部隐私').click();
    await browserExpect(cards).toHaveCount(3);
    await browserExpect(cards.filter({ hasText: '小陈曾负责项目排期' })).toContainText('人脉 · 标准 · 已被替代');
    await browserExpect(activeTotal).toBeVisible();
    await browserExpect(peopleCount).toHaveText('2');

    await button('待办背景').click();
    await browserExpect(cards).toHaveCount(1);
    await browserExpect(cards.first()).toContainText('发布前确认无障碍测试');
    await browserExpect(activeTotal).toBeVisible();
    await button('偏好').click();
    await browserExpect(cards).toHaveCount(1);
    await browserExpect(cards.first()).toContainText('周报用三段式');
    await browserExpect(activeTotal).toBeVisible();
    await button('全部').click();
    await browserExpect(cards).toHaveCount(7);
    await button('显示已替代').click();
    await browserExpect(button('显示已替代')).toHaveAttribute('aria-pressed', 'false');
    await browserExpect(cards).toHaveCount(6);
    await browserExpect(activeTotal).toBeVisible();
    expect([...reads].sort()).toEqual(initialReads);
  } finally {
    await page.close();
  }
});
