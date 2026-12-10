import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { chromium, expect as browserExpect, type Browser, type Page } from '@playwright/test';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { listenGateway } from '../../apps/gateway/server.js';
import type { Event, Mutation } from '../../packages/shared/protocol.js';

let home: string;
let gateway: Awaited<ReturnType<typeof listenGateway>>;
let browser: Browser;
let jobId: string;
const lastRun = Date.parse('2026-01-15T09:10:11Z');

beforeAll(async () => {
  home = await mkdtemp(join(tmpdir(), 'pepsidot-r2-web-'));
  await writeFile(join(home, 'config.yaml'), 'local_embedding:\n  provider: none\n');
  gateway = await listenGateway({
    home, port: 0, assetRoot: resolve('apps/web/dist'), extraction: false, online: async () => true,
    router: { async generate(_scope, request) {
      const text = '重试后的回复';
      request.onText(text);
      return { text, calls: [] };
    } },
  });
  gateway.store.sessions.create('round-two', '晨间记录');
  const traceTurn = gateway.store.begin('round-two', 'PUBLIC');
  gateway.store.finish(traceTurn, 'finished', false);
  gateway.store.db.prepare(`INSERT INTO turn_traces
    (turn_id,session,privacy,slot,recalled_memory_ids_json,prompt_snapshot_json,tool_steps_json,total_usd,duration_ms,created_at)
    VALUES (?,'round-two','PUBLIC','main','["巡检记录回放"]','[]','[]',0,2000,?)`).run(traceTurn, lastRun);
  for (const [status, text] of [['finished', '已完成的提问'], ['failed', '请重新提交这条消息']] as const) {
    const turn = gateway.store.begin('round-two', 'PUBLIC');
    const start: Event & { at: string } = { type: 'start', turn, text, at: '2026-01-15T04:35:00Z' };
    const delta: Event & { at: string } = { type: 'delta', turn, text: '已有回复', at: '2026-01-15T04:36:00Z' };
    gateway.store.append(turn, 'event', start);
    gateway.store.append(turn, 'event', delta);
    gateway.store.finish(turn, status, false);
  }
  const job = gateway.scheduler.upsert({ name: '二轮测试巡检', kind: 'cron', cron_expr: '30 8 * * *', prompt: '巡检测试' });
  jobId = job.id;
  gateway.store.db.prepare('UPDATE scheduled_jobs SET last_run_at=? WHERE id=?').run(lastRun, job.id);
  gateway.store.db.prepare(`INSERT INTO job_runs
    (id,job_id,turn_id,scheduled_at,started_at,finished_at,is_catchup,missed_runs,notified,outcome)
    VALUES ('fixture',?,?,?,?,?,1,2,1,'succeeded')`).run(job.id, traceTurn, lastRun - 60_000, lastRun, lastRun + 2000);
  gateway.memories.save({ kind: 'fact', content: '当前记忆样例', importance: 0.6, privacy_level: 'STANDARD' });
  const old = gateway.memories.save({ kind: 'fact', content: '已经过时的样例', importance: 0.5, privacy_level: 'STANDARD' });
  gateway.store.db.prepare("UPDATE memories SET status='superseded' WHERE id=?").run(old.id);
  browser = await chromium.launch({
    channel: process.env.PEPSIDOT_BROWSER_CHANNEL ?? (process.platform === 'win32' ? 'msedge' : undefined), headless: true,
  });
});

afterAll(async () => {
  await browser?.close();
  await gateway?.close();
  if (home) await rm(home, { recursive: true, force: true });
});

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
    await page.close();
  }
}

const workbench = () => 'http://127.0.0.1:' + gateway.port;

test('the command palette supports fuzzy search, keyboard selection, Escape and recent sessions', async () => {
  await checkPage(async page => {
    await page.goto(workbench());
    await browserExpect(page.getByText('网关已连接')).toBeVisible();
    await page.keyboard.press('Control+k');
    const palette = page.getByRole('dialog', { name: '命令面板' });
    const query = palette.getByRole('combobox', { name: '搜索命令' });
    await browserExpect(query).toBeFocused();
    await query.fill('时任');
    await browserExpect(palette.getByRole('option')).toHaveText('定时任务工作台');
    await query.press('Enter');
    await browserExpect(page.getByRole('heading', { name: '定时任务', exact: true })).toBeVisible();

    await page.getByRole('button', { name: '打开命令面板' }).click();
    await query.press('ArrowDown');
    await browserExpect(palette.getByRole('option', { name: '晨间记录 最近会话' })).toHaveAttribute('aria-selected', 'true');
    await query.press('Enter');
    await browserExpect(page.getByRole('heading', { name: '晨间记录', exact: true })).toBeVisible();
    await page.keyboard.press('Control+k');
    await query.fill('无匹配命令');
    await browserExpect(palette.getByText('没有匹配的命令')).toBeVisible();
    await query.press('Escape');
    await browserExpect(palette).toHaveCount(0);
  });
});

test('schedule run history shows last execution and keeps job list items independent', async () => {
  await checkPage(async page => {
    await page.goto(workbench());
    await page.getByRole('button', { name: '定时任务', exact: true }).click();
    const row = page.getByRole('listitem').filter({ hasText: '二轮测试巡检' });
    await browserExpect(row.getByText(/上次执行/)).toBeVisible();
    await browserExpect(row.locator(`time[datetime="${new Date(lastRun).toISOString()}"]`)).toBeVisible();
    const request = page.waitForRequest(req => req.url().endsWith(`/api/schedule/${jobId}/runs?limit=30`));
    await row.getByRole('button', { name: '执行记录', exact: true }).click();
    expect((await request).method()).toBe('GET');
    const modal = page.getByRole('dialog', { name: '执行记录 · 二轮测试巡检' });
    await browserExpect(modal.getByRole('cell', { name: '补跑 · 错过 2 次' })).toBeVisible();
    await browserExpect(modal.getByRole('cell', { name: '2.0 秒' })).toBeVisible();
    await browserExpect(modal.getByRole('cell', { name: '已通知' })).toBeVisible();
    await browserExpect(modal.getByRole('listitem')).toHaveCount(0);
    await modal.getByRole('button', { name: '关闭' }).click();
    await browserExpect(row).toHaveCount(1);
    await browserExpect(row.getByRole('listitem')).toHaveCount(0);
    await browserExpect(row.getByRole('button', { name: '立即运行' })).toBeEnabled();
    await row.getByRole('button', { name: '执行记录', exact: true }).click();
    await modal.getByRole('button', { name: '查看 Trace', exact: true }).click();
    await browserExpect(page.getByRole('heading', { name: 'Trace 与费用', exact: true })).toBeVisible();
    await browserExpect(page.getByText('巡检记录回放', { exact: true })).toBeVisible();
  });
});

test('timestamps render in local time and failed turns can be submitted again', async () => {
  await checkPage(async page => {
    await page.goto(workbench() + '/?session=round-two');
    await browserExpect(page.getByText('网关已连接')).toBeVisible();
    const stream = page.getByRole('region', { name: '对话记录' });
    const failed = stream.locator('article.turn').filter({ hasText: '请重新提交这条消息' });
    await browserExpect(failed.locator('.bubble time')).toHaveText('12:35');
    await browserExpect(failed.locator('.assistant-header time')).toHaveText('12:36');
    await browserExpect(failed.getByText('回复失败', { exact: true })).toBeVisible();
    await browserExpect(stream.getByRole('button', { name: '继续对话', exact: true })).toHaveCount(0);
    const finished = stream.locator('article.turn').filter({ hasText: '已完成的提问' });
    await browserExpect(finished.getByRole('button', { name: '重新生成' })).toBeEnabled();
    await browserExpect(finished.getByRole('button', { name: '复制回复' })).toBeVisible();
    const composer = page.getByRole('textbox', { name: '消息', exact: true });
    await composer.fill('保留这段草稿');
    const request = page.waitForRequest(req => req.url().endsWith('/api/sessions/round-two/chat'));
    await failed.getByRole('button', { name: '重试', exact: true }).click();
    expect((await request).postDataJSON()).toMatchObject({ text: '请重新提交这条消息' });
    await browserExpect(stream.getByText('重试后的回复')).toBeVisible();
    await browserExpect(composer).toHaveValue('保留这段草稿');
  });
});

test('superseded memories can be inspected without increasing the active count', async () => {
  await checkPage(async page => {
    await page.goto(workbench());
    await page.getByRole('button', { name: '记忆宫殿', exact: true }).click();
    const active = page.getByText('共 1 条活跃记忆', { exact: true });
    await browserExpect(active).toBeVisible();
    const old = page.locator('.memory-list li').filter({ hasText: '已经过时的样例' });
    await browserExpect(old).toHaveCount(0);
    const toggle = page.getByRole('button', { name: '显示已替代', exact: true });
    await toggle.click();
    await browserExpect(toggle).toHaveAttribute('aria-pressed', 'true');
    await browserExpect(old.getByText('事实 · 标准 · 已被替代')).toBeVisible();
    await browserExpect(active).toBeVisible();
    await toggle.click();
    await browserExpect(old).toHaveCount(0);
  });
});

test('live mutation updates reuse the existing diff card and system notifications stay out of mail', async () => {
  const session = 'live-mutation';
  gateway.store.sessions.create(session, '文件记录');
  const turn = gateway.store.begin(session, 'PUBLIC');
  const mutation: Mutation = {
    id: 'live-mutation', path: 'round-two.md', beforeHash: null, afterHash: 'test',
    diff: '@@ -0,0 +1 @@\n+round two', status: 'applied',
  };
  gateway.store.append(turn, 'event', { type: 'start', turn, text: '更新文件' });
  gateway.store.append(turn, 'event', { type: 'mutation', turn, mutation });
  gateway.store.finish(turn, 'finished', false);
  await checkPage(async page => {
    await page.goto(workbench() + '/?session=' + session);
    await browserExpect(page.getByText('网关已连接')).toBeVisible();
    await page.locator('.tool-card summary').filter({ hasText: mutation.path }).click();
    await browserExpect(page.getByRole('button', { name: '撤销改动', exact: true })).toHaveCount(1);
    const socket = [...gateway.clients].find(([, key]) => key === session)?.[0];
    expect(socket).toBeDefined();
    socket!.send(JSON.stringify({ type: 'mutation', turn, mutation: { ...mutation, status: 'undone' } }));
    socket!.send(JSON.stringify({ type: 'notification', source: 'system', urgency: 'normal', text: '巡检已完成', turn }));
    await browserExpect(page.getByText('已撤销', { exact: true })).toHaveCount(1);
    await browserExpect(page.getByRole('button', { name: '撤销改动', exact: true })).toHaveCount(0);
    await browserExpect(page.getByText('巡检已完成', { exact: true })).toBeAttached();
    await browserExpect(page.locator('.mail-toast')).toHaveCount(0);
  });
});

test('optional gateway actions handle unavailable routes and integrate with supported responses', async () => {
  await checkPage(async page => {
    const context = page.context();
    let runAvailable = false;
    await context.route(`**/api/schedule/${jobId}/run`, route => runAvailable
      ? route.fulfill({ status: 202, json: { accepted: true, runId: 'manual' } })
      : route.fulfill({ status: 404, json: { error: '未找到资源' } }));
    let heartbeatText = '原有巡检事项';
    await context.route('**/api/heartbeat', route => {
      if (route.request().method() === 'PUT') heartbeatText = route.request().postDataJSON().text;
      return route.fulfill({ json: { name: 'HEARTBEAT.md', text: heartbeatText } });
    });
    await context.route('**/api/approvals/pending', route => route.fulfill({ json: {
      count: 1, tickets: [{ id: 'pending', session: 'round-two', pendingCount: 2, expiresAt: Date.now() + 60_000 }],
    } }));
    await context.route('**/api/apps', route => route.fulfill({ json: {
      vaults: [{ id: 'vault', label: '测试知识库', status: 'configured', permission: 'L0' }],
    } }));
    await context.route('**/api/apps/vaults/sync', route => route.fulfill({ json: { vaults: [] } }));
    await context.route('**/api/mail/digests?*', route => route.fulfill({ json: [{
      id: 'valuable', received_at: Date.now(), title: '新邮件摘要', summary: [], action_items: [],
    }] }));
    await page.goto(workbench());
    const apps = page.getByRole('button', { name: '已连接应用', exact: true });
    await browserExpect(apps.locator('[aria-hidden=true]').filter({ hasText: '1' })).toBeVisible();
    await apps.click();
    await browserExpect(apps.locator('[aria-hidden=true]').filter({ hasText: '1' })).toHaveCount(0);
    expect(await page.evaluate(() => Number(localStorage.getItem('pepsidot-mail-seen-at')))).toBeGreaterThan(0);
    const vault = page.locator('.app-card').filter({ hasText: '测试知识库' });
    await vault.getByRole('button', { name: '立即同步', exact: true }).click();
    await browserExpect(vault.getByRole('status')).toHaveText('本地知识库已同步');

    await page.getByRole('button', { name: '晨间记录 · 2 项待审批', exact: true }).click();
    await browserExpect(page.getByRole('heading', { name: '晨间记录', exact: true })).toBeVisible();
    await page.getByRole('button', { name: '定时任务', exact: true }).click();
    const job = page.getByRole('listitem').filter({ hasText: '二轮测试巡检' });
    await job.getByRole('button', { name: '立即运行' }).click();
    await browserExpect(page.getByRole('alert').filter({ hasText: '当前网关尚不支持立即运行' })).toBeVisible();
    runAvailable = true;
    await job.getByRole('button', { name: '立即运行' }).click();
    await browserExpect(page.getByRole('status').filter({ hasText: '已提交运行 · 二轮测试巡检' })).toBeVisible();

    await page.getByRole('button', { name: '编辑 HEARTBEAT.md' }).click();
    const editor = page.getByRole('textbox', { name: 'HEARTBEAT.md 内容' });
    await browserExpect(editor).toHaveValue(heartbeatText);
    await editor.fill('检查未处理的本地通知');
    await page.getByRole('button', { name: '保存', exact: true }).click();
    await browserExpect(page.getByText('已保存，下次心跳巡检生效')).toBeVisible();
    expect(heartbeatText).toBe('检查未处理的本地通知');

    await context.route('**/api/sessions/round-two/transcript?format=md', route => route.fulfill({
      contentType: 'text/markdown; charset=utf-8', body: '# 晨间记录',
    }));
    const download = page.waitForEvent('download');
    await page.getByRole('link', { name: '导出 Markdown' }).click();
    expect((await download).suggestedFilename()).toBe('round-two.md');
  });
});
