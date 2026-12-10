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
  home = await mkdtemp(join(tmpdir(), 'pepsidot-r2b-web-'));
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

const workbench = () => 'http://127.0.0.1:' + gateway.port;
const composer = (page: Page) => page.getByRole('textbox', { name: '消息', exact: true });
const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true });

async function checkPage(check: (page: Page) => Promise<void>) {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('console', message => { if (message.type() === 'error') errors.push(message.text()); });
  page.setDefaultTimeout(5000);
  try {
    await check(page);
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}

test('skills are searchable, editable, reusable in the active session and only custom skills can be deleted', async () => {
  await checkPage(async page => {
    const builtin = { name: 'builtin-report', description: '报告模板', privacy_floor: 'STRICT_LOCAL',
      requires_network: false, builtin: true, updatedAt: 1, body: '## 内置报告' };
    const registry = new Map([[builtin.name, builtin]]);
    const mutations: string[] = [];
    await page.context().route(/\/api\/skills(?:\/[^/]+)?$/, async route => {
      const name = new URL(route.request().url()).pathname.split('/')[3];
      if (!name) {
        return route.fulfill({ json: [...registry.values()].map(({ body: _body, ...info }) => info) });
      }
      switch (route.request().method()) {
        case 'GET': return route.fulfill({ json: registry.get(name) });
        case 'PUT': {
          mutations.push('PUT ' + name);
          const skill = { ...route.request().postDataJSON(), name, builtin: false, updatedAt: 2 };
          registry.set(name, skill);
          return route.fulfill({ json: skill });
        }
        case 'DELETE':
          mutations.push('DELETE ' + name);
          registry.delete(name);
          return route.fulfill({ json: { deleted: true } });
      }
      await route.continue();
    });
    gateway.store.sessions.create('r2b-skill-chat', '技能对话测试');
    await page.goto(workbench() + '/?session=r2b-skill-chat');
    await browserExpect(page.getByText('网关已连接')).toBeVisible();
    await composer(page).fill('保留原有草稿');
    await page.keyboard.press('Control+k');
    const palette = page.getByRole('dialog', { name: '命令面板' });
    const query = palette.getByRole('combobox', { name: '搜索命令' });
    await query.fill('技能库');
    await query.press('Enter');
    await browserExpect(page.getByRole('heading', { name: '技能库', exact: true })).toBeVisible();
    const list = page.getByRole('list', { name: '技能列表' });
    const builtinRow = list.getByRole('button', { name: /builtin-report/ });
    await browserExpect(builtinRow).toContainText('内置');
    await browserExpect(builtinRow).toContainText('STRICT_LOCAL');
    const search = page.getByRole('textbox', { name: '搜索技能' });
    await search.fill('不存在');
    await browserExpect(builtinRow).toHaveCount(0);
    await search.fill('报告');
    await builtinRow.click();
    await browserExpect(page.getByLabel('Markdown 内容')).toHaveValue('## 内置报告');
    await browserExpect(button(page, '删除')).toHaveCount(0);

    await search.clear();
    await button(page, '新建技能').click();
    await page.getByLabel('技能名称').fill('Invalid');
    await button(page, '保存技能').click();
    await browserExpect(page.getByRole('alert')).toContainText('技能名称需为');
    expect(mutations).toEqual([]);
    await page.getByLabel('技能名称').fill('file-review');
    await page.getByLabel('描述', { exact: true }).fill('审阅工作区文件');
    await page.getByLabel('最低隐私等级').selectOption('SENSITIVE');
    await page.getByLabel('需要联网').check();
    await page.getByLabel('Markdown 内容').fill('## 审阅说明');
    await browserExpect(page.getByText('有未保存修改')).toBeVisible();
    await button(page, '保存技能').click();
    await browserExpect(page.getByText('技能已保存。')).toBeVisible();
    expect(registry.get('file-review')).toMatchObject({ description: '审阅工作区文件', privacy_floor: 'SENSITIVE',
      requires_network: true, body: '## 审阅说明' });
    const custom = list.getByRole('button', { name: /file-review/ });
    await browserExpect(custom).toContainText('自定义');
    await browserExpect(custom).toContainText('联网');
    await button(page, '在对话中使用').click();
    await browserExpect(page.getByRole('heading', { name: '技能对话测试' })).toBeVisible();
    await browserExpect(composer(page)).toHaveValue('请启用技能 file-review 并协助处理：\n保留原有草稿');

    await button(page, '技能库').click();
    await custom.click();
    await page.getByLabel('Markdown 内容').fill('## 已更新');
    await button(page, '保存技能').click();
    await browserExpect(page.getByText('技能已保存。')).toBeVisible();
    expect(registry.get('file-review')?.body).toBe('## 已更新');
    await button(page, '删除').click();
    await browserExpect(custom).toBeVisible();
    await button(page, '确认删除').click();
    await browserExpect(custom).toHaveCount(0);
    await browserExpect(builtinRow).toBeVisible();
    expect(mutations).toEqual(['PUT file-review', 'PUT file-review', 'DELETE file-review']);
  });
});

test('manual consolidation refreshes the memory list, statistics and run history, and handles a busy gateway', async () => {
  await checkPage(async page => {
    const run = { id: 'r2b-run', started_at: 1_777_000_000_000, privacy_bucket: 'STANDARD',
      status: 'succeeded', archived: 2, created: 1 };
    let completed = false;
    let attempts = 0;
    let statsReads = 0;
    let runReads = 0;
    let listReads = 0;
    let releaseRun!: () => void;
    const pendingRun = new Promise<void>(resolve => { releaseRun = resolve; });
    await page.context().route('**/api/memories', route => {
      listReads++;
      return route.continue();
    });
    await page.context().route('**/api/memories/stats', route => {
      statsReads++;
      return route.fulfill({ json: { total: completed ? 3 : 0, active: completed ? 1 : 0,
        superseded: 0, archived: completed ? 2 : 0, byKind: {}, byPrivacy: {},
        embeddingModel: completed ? 'fixture-embed' : null, embeddingDim: completed ? 3 : null,
        vectorized: completed ? 1 : 0, pendingVector: 0 } });
    });
    await page.context().route('**/api/consolidation', route => {
      runReads++;
      return route.fulfill({ json: completed ? [run] : [] });
    });
    await page.context().route('**/api/consolidation/run', async route => {
      expect(route.request().method()).toBe('POST');
      if (++attempts > 1) return route.fulfill({ status: 409, json: { error: 'busy' } });
      await pendingRun;
      gateway.memories.save({ content: '整理后的记忆', kind: 'fact', importance: 0.5, privacy_level: 'STANDARD' });
      completed = true;
      return route.fulfill({ json: { runs: [run] } });
    });
    await page.goto(workbench());
    await button(page, '记忆宫殿').click();
    await browserExpect(page.getByText('仅词法检索')).toBeVisible();
    await page.getByText('夜间整理记录', { exact: true }).click();
    await browserExpect(page.getByText('暂无整理记录')).toBeVisible();
    await button(page, '立即整理记忆').click();
    try {
      await browserExpect(button(page, '整理中…')).toBeDisabled();
    } finally {
      releaseRun();
    }
    await browserExpect(page.getByText('整理后的记忆')).toBeVisible();
    await browserExpect(page.getByText('共 1 条活跃记忆', { exact: true })).toBeVisible();
    await browserExpect(page.getByText('已向量化 1 / 1', { exact: true })).toBeVisible();
    await browserExpect(page.getByText('fixture-embed')).toBeVisible();
    await browserExpect(page.getByText(/STANDARD · 成功/)).toBeVisible();
    expect([listReads, statsReads, runReads]).toEqual([2, 2, 2]);
    await button(page, '立即整理记忆').click();
    await browserExpect(page.getByText('记忆正在整理，请稍后再试。')).toBeVisible();
    await browserExpect(button(page, '立即整理记忆')).toBeEnabled();
  });
});

test('workspace mentions insert at the caret and inbox uploads preserve the current draft', async () => {
  await checkPage(async page => {
    const searches: string[] = [];
    const uploads: { filename: string; contentBase64: string }[] = [];
    await page.context().route('**/api/workspace/files?*', route => {
      const params = new URL(route.request().url()).searchParams;
      expect(params.get('limit')).toBe('12');
      searches.push(params.get('q') ?? '');
      return route.fulfill({ json: { files: ['notes/readme.md', 'notes/plan with spaces.md'] } });
    });
    await page.context().route('**/api/workspace/inbox', route => {
      expect(route.request().method()).toBe('POST');
      const payload = route.request().postDataJSON();
      uploads.push(payload);
      return route.fulfill({ status: 201, json: { path: 'inbox/' + payload.filename } });
    });

    await page.goto(workbench());
    await browserExpect(page.getByText('网关已连接')).toBeVisible();
    const messages = composer(page);
    const picker = page.getByRole('listbox', { name: '工作区文件' });
    await messages.press('@');
    await browserExpect(picker.getByRole('option')).toHaveCount(2);
    await messages.press('ArrowDown');
    await browserExpect(picker.getByRole('option', { name: 'notes/plan with spaces.md' })).toHaveAttribute('aria-selected', 'true');
    await messages.press('Enter');
    await browserExpect(messages).toHaveValue('`notes/plan with spaces.md` ');
    await browserExpect(picker).toHaveCount(0);
    await browserExpect(page.locator('article.turn')).toHaveCount(0);

    await messages.fill('检查 @notes 后续');
    await messages.press('Home');
    for (let step = 0; step < '检查 @notes'.length; step++) await messages.press('ArrowRight');
    await browserExpect(picker).toBeVisible();
    expect(searches.at(-1)).toBe('notes');
    await messages.press('ArrowUp');
    await messages.press('ArrowDown');
    await messages.press('Tab');
    await browserExpect(messages).toHaveValue('检查 `notes/readme.md` 后续');
    await messages.press('End');
    await messages.press('Space');
    await messages.press('@');
    await browserExpect(picker).toBeVisible();
    await messages.press('Escape');
    await browserExpect(picker).toHaveCount(0);
    await browserExpect(messages).toBeFocused();

    const chooseFile = page.waitForEvent('filechooser');
    await button(page, '上传文件到工作区').click();
    await (await chooseFile).setFiles({ name: 'sample.txt', mimeType: 'text/plain', buffer: Buffer.from('样例') });
    await browserExpect(messages).toHaveValue('检查 `notes/readme.md` 后续 @\n请查看文件 `inbox/sample.txt` ');
    await browserExpect(page.getByText('已上传 inbox/sample.txt')).toBeVisible();
    const input = page.locator('.composer input[type=file]');
    await input.setInputFiles({ name: 'test.PEM', mimeType: 'application/octet-stream', buffer: Buffer.from('fixture') });
    await browserExpect(page.getByRole('alert')).toContainText('无法上传密钥或证书文件');
    await input.setInputFiles({ name: 'large.txt', mimeType: 'text/plain', buffer: Buffer.alloc(512 * 1024 + 1) });
    await browserExpect(page.getByRole('alert')).toContainText('文件大小不能超过');
    const transfer = await page.evaluateHandle(() => {
      const data = new DataTransfer();
      data.items.add(new File(['dropped'], 'dropped.txt', { type: 'text/plain' }));
      return data;
    });
    await page.locator('.composer').dispatchEvent('drop', { dataTransfer: transfer });
    await browserExpect(messages).toHaveValue(/请查看文件 `inbox\/dropped.txt` $/);
    expect(uploads).toEqual([
      { filename: 'sample.txt', contentBase64: Buffer.from('样例').toString('base64') },
      { filename: 'dropped.txt', contentBase64: Buffer.from('dropped').toString('base64') },
    ]);
    expect(searches[0]).toBe('');
    await browserExpect(page.locator('article.turn')).toHaveCount(0);
  });
});

test('missing Round 2B routes report feature availability without browser errors', async () => {
  await checkPage(async page => {
    await page.context().route(/\/api\/(?:skills|workspace\/(?:files|inbox)|memories\/stats|consolidation\/run)(?:\?.*)?$/,
      route => route.fulfill({ status: 404, body: 'Not Found' }));
    await page.goto(workbench());
    await button(page, '技能库').click();
    await browserExpect(page.getByText('当前网关尚未提供技能管理。')).toBeVisible();
    await button(page, '记忆宫殿').click();
    await button(page, '立即整理记忆').click();
    await browserExpect(page.getByText('当前网关尚未提供手动整理功能。')).toBeVisible();
    await button(page, '主会话').click();
    await composer(page).press('@');
    await browserExpect(page.getByText('当前网关尚未提供工作区文件搜索。')).toBeVisible();
    await composer(page).press('Escape');
    await page.locator('.composer input[type=file]').setInputFiles({
      name: 'sample.txt', mimeType: 'text/plain', buffer: Buffer.from('sample'),
    });
    await browserExpect(page.getByText('当前网关尚未提供工作区文件上传。')).toBeVisible();
    await browserExpect(composer(page)).toHaveValue('@');
  });
});
