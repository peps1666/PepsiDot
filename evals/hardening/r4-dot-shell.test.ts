import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { chromium, expect as browserExpect, type Browser, type Page } from '@playwright/test';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { listenGateway } from '../../apps/gateway/server.js';

let home: string;
let gateway: Awaited<ReturnType<typeof listenGateway>>;
let browser: Browser;
const sourceSession = 'r4-shell-source';
const sessionTitle = '周末读书计划';
const sourceTurns = ['周六先读第一章', '周日写一页读书笔记'];
const todo = '周五寄出项目草稿';
const memory = '我偏爱纸质书';

beforeAll(async () => {
  home = await mkdtemp(join(tmpdir(), 'pepsidot-r4-shell-'));
  await writeFile(join(home, 'config.yaml'), 'local_embedding:\n  provider: none\nbudget:\n  timezone: Asia/Shanghai\n');
  await writeFile(join(home, 'USER.md'), '# 主人画像\n\n- **称呼：** 小林\n');
  gateway = await listenGateway({
    home, port: 0, assetRoot: resolve('apps/web/dist'), extraction: false, adapters: [], online: async () => false,
  });
  gateway.memories.save({ kind: 'todo_context', content: todo, importance: 0.8, privacy_level: 'STANDARD' });
  gateway.memories.save({ kind: 'preference', content: memory, importance: 0.5, privacy_level: 'STANDARD' });
  gateway.store.sessions.create('today-draft', '待办草稿');
  gateway.store.sessions.create('chronicle-draft', '阅读草稿');
  gateway.store.sessions.create(sourceSession, sessionTitle);
  for (const text of sourceTurns) {
    const turn = gateway.store.begin(sourceSession, 'PUBLIC');
    const reply = `已记下：${text}`;
    gateway.store.append(turn, 'event', { type: 'start', turn, text });
    gateway.store.append(turn, 'message', { role: 'user', text });
    gateway.store.append(turn, 'event', { type: 'delta', turn, text: reply });
    gateway.store.append(turn, 'message', { role: 'assistant', text: reply });
    gateway.store.finish(turn, 'finished');
  }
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

async function checkPage(
  check: (page: Page) => Promise<void>,
  { session = 'main', width = 1440, height = 900 } = {},
) {
  const page = await browser.newPage({ viewport: { width, height } });
  const errors: string[] = [];
  page.on('console', message => { if (message.type() === 'error') errors.push(message.text()); });
  page.on('pageerror', error => errors.push(error.message));
  try {
    await page.goto(`http://127.0.0.1:${gateway.port}/?session=${session}`);
    await browserExpect(page.getByText('网关已连接')).toBeVisible();
    await check(page);
    expect(errors).toEqual([]);
  } finally {
    await page.close();
  }
}

async function openPalette(page: Page) {
  await page.keyboard.press('Control+k');
  const query = page.getByRole('combobox', { name: '搜索命令' });
  await browserExpect(query).toBeFocused();
  return query;
}

const sidebar = (page: Page) => page.locator('#workbench-sidebar');
const composer = (page: Page) => page.getByRole('textbox', { name: '消息', exact: true });

test('Today Pulse shows the real profile and todo, and hands a starter to chat', async () => {
  await checkPage(async page => {
    await browserExpect(sidebar(page).locator('.dot-orb')).toHaveAttribute('data-state', 'idle');
    await sidebar(page).getByRole('button', { name: '今日脉搏', exact: true }).click();
    const pulse = page.getByRole('region', { name: '今日一览' });
    await browserExpect(pulse.getByRole('heading', { name: /(?:好|夜深了)，小林/ })).toBeVisible();
    await browserExpect(pulse.getByRole('button', { name: todo })).toBeVisible();
    await pulse.getByRole('button', { name: '梳理今日待办' }).click();
    await browserExpect(pulse).toHaveCount(0);
    await browserExpect(composer(page)).toHaveValue('帮我梳理今天的待办，按优先级给出可执行的下一步。');
  }, { session: 'today-draft' });
});

test('Chronicle loads gateway sessions and memories, filters them, and prepares a discussion', async () => {
  await checkPage(async page => {
    const query = await openPalette(page);
    await query.fill('时间轴');
    await browserExpect(page.getByRole('option', { name: '时间轴 工作台', exact: true }))
      .toHaveAttribute('aria-selected', 'true');
    await query.press('Enter');
    const chronicle = page.getByRole('region', { name: '时间轴' });
    await browserExpect(chronicle.getByRole('heading', { name: sessionTitle })).toBeVisible();
    await browserExpect(chronicle.getByText(memory, { exact: true })).toBeVisible();
    await chronicle.getByRole('button', { name: '记忆', exact: true }).click();
    await browserExpect(chronicle.getByRole('heading', { name: sessionTitle })).toHaveCount(0);
    await browserExpect(chronicle.getByText(todo, { exact: true })).toBeVisible();
    await chronicle.getByRole('searchbox', { name: '搜索时间轴' }).fill('纸质书');
    await browserExpect(chronicle.getByText(todo, { exact: true })).toHaveCount(0);
    await browserExpect(chronicle.getByText(memory, { exact: true })).toBeVisible();
    await chronicle.getByRole('button', { name: '围绕此项聊聊', exact: true }).click();
    await browserExpect(composer(page)).toHaveValue(new RegExp(memory));
  }, { session: 'chronicle-draft' });
});

test('Memory discussion preserves the current unsent draft', async () => {
  await checkPage(async page => {
    const existingDraft = '先保留这一段草稿';
    await composer(page).fill(existingDraft);
    await sidebar(page).getByRole('button', { name: '记忆宫殿', exact: true }).click();
    const entry = page.locator('.memory-list li').filter({ hasText: memory });
    await entry.getByRole('button', { name: '围绕此记忆聊聊' }).click();
    await browserExpect(composer(page)).toHaveValue(`${existingDraft}\n\n围绕这条记忆聊一聊：${memory}`);
    await composer(page).fill('');
  });
});

test('focus mode hides desktop navigation and history, persists, and exits from the palette', async () => {
  await checkPage(async page => {
    const shell = page.locator('.shell');
    const rail = page.locator('.history-rail-wrap');
    const toggle = page.getByRole('button', { name: '切换专注模式' });
    await browserExpect(shell).toHaveAttribute('data-focus-mode', 'false');
    await browserExpect(rail).toBeVisible();
    await page.keyboard.press('Alt+f');
    await browserExpect(shell).toHaveAttribute('data-focus-mode', 'true');
    await browserExpect(sidebar(page)).toBeHidden();
    await browserExpect(rail).toBeHidden();
    await browserExpect(toggle).toHaveText('退出专注');
    await page.reload();
    await browserExpect(toggle).toHaveAttribute('aria-pressed', 'true');
    const query = await openPalette(page);
    await page.keyboard.press('Alt+f');
    await query.fill('退出专注伴侣模式');
    await query.press('Enter');
    await browserExpect(shell).toHaveAttribute('data-focus-mode', 'false');
    await browserExpect(sidebar(page)).toBeVisible();
    await browserExpect(rail).toBeVisible();
  });
});

test('focus mode keeps its exit and command buttons usable on mobile', async () => {
  await checkPage(async page => {
    const toggle = page.getByRole('button', { name: '切换专注模式' });
    const navigation = page.getByRole('button', { name: '打开导航栏' });
    await toggle.click();
    await browserExpect(toggle).toHaveAttribute('aria-pressed', 'true');
    await browserExpect(navigation).toBeHidden();
    await browserExpect(page.locator('.history-rail-wrap')).toBeHidden();
    await browserExpect(page.getByRole('button', { name: '打开命令面板' })).toBeVisible();
    await toggle.click();
    await browserExpect(toggle).toHaveAttribute('aria-pressed', 'false');
    await navigation.click();
    await browserExpect(sidebar(page)).toBeVisible();
  }, { width: 390, height: 844 });
});

test('the palette forks the active session in the gateway and shows the copied turns', async () => {
  await checkPage(async page => {
    const query = await openPalette(page);
    await query.fill('从当前会话创建分支');
    await query.press('Enter');
    await browserExpect(page.getByRole('heading', { name: `${sessionTitle} · 分支`, exact: true })).toBeVisible();
    await browserExpect(page.getByText('已创建分支会话', { exact: true })).toBeAttached();
    const fork = new URL(page.url()).searchParams.get('session')!;
    expect(fork).not.toBe(sourceSession);
    expect(gateway.store.sessions.get(fork)).toMatchObject({ title: `${sessionTitle} · 分支`, turn_count: 2 });
    const stream = page.getByRole('region', { name: '对话记录' });
    for (const text of sourceTurns) {
      await browserExpect(stream.getByText(text, { exact: true })).toBeVisible();
      await browserExpect(stream.getByText(`已记下：${text}`, { exact: true })).toBeVisible();
    }
  }, { session: sourceSession });
});

test('per-turn fork copies only up to the chosen turn and slash commands navigate shell views', async () => {
  await checkPage(async page => {
    const firstTurn = page.locator('article.turn').first();
    await firstTurn.getByRole('button', { name: '分支对话', exact: true }).click();
    await browserExpect(page.getByText('已创建分支会话', { exact: true })).toBeAttached();
    const fork = new URL(page.url()).searchParams.get('session')!;
    expect(fork).not.toBe(sourceSession);
    expect(gateway.store.sessions.get(fork)).toMatchObject({ title: `${sessionTitle} · 分支`, turn_count: 1 });
    const stream = page.getByRole('region', { name: '对话记录' });
    await browserExpect(stream.getByText(sourceTurns[0], { exact: true })).toBeVisible();
    await browserExpect(stream.getByText(sourceTurns[1], { exact: true })).toHaveCount(0);

    const input = composer(page);
    await input.fill('/today');
    await input.press('Enter');
    await browserExpect(page.getByRole('region', { name: '今日一览' })).toBeVisible();
    await page.getByRole('button', { name: '返回对话', exact: true }).click();
    await browserExpect(input).toHaveValue('');
  }, { session: sourceSession });
});
