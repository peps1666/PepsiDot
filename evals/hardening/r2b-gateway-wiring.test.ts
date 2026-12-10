import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import { listenGateway } from '../../apps/gateway/server.js';

const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const dispose of cleanup.splice(0).reverse()) await dispose();
});

async function start(options: Parameters<typeof listenGateway>[0] = {}) {
  const home = mkdtempSync(join(tmpdir(), 'pepsidot-r2b-gateway-'));
  cleanup.push(() => rmSync(home, { recursive: true, force: true }));
  writeFileSync(join(home, 'config.yaml'), 'local_embedding:\n  provider: none\n');
  const gateway = await listenGateway({ home, port: 0, extraction: false, adapters: [], assetRoot: resolve('apps/web/dist'), ...options });
  cleanup.push(gateway.close);
  const request = (path: string, method = 'GET', body?: unknown, headers: Record<string, string> = { 'x-pepsidot': '1' }) =>
    fetch(`http://127.0.0.1:${gateway.port}/api${path}`, {
      method,
      headers: { 'content-type': 'application/json', ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  return { gateway, request, workspace: join(home, 'workspace') };
}

test('lists and reads seeded skills and creates, updates and deletes custom skills', async () => {
  const { request } = await start();
  const list = await request('/skills');
  expect(list.status).toBe(200);
  expect(await list.json()).toEqual(expect.arrayContaining([
    expect.objectContaining({ name: 'morning-briefing', builtin: true }),
  ]));
  const seed = await request('/skills/morning-briefing');
  expect(seed.status).toBe(200);
  expect(await seed.json()).toMatchObject({ name: 'morning-briefing', builtin: true, body: expect.any(String) });

  const path = '/skills/review-notes';
  const input = { description: 'Review notes', privacy_floor: 'STRICT_LOCAL', requires_network: false, body: 'Read the notes.' };
  const created = await request(path, 'PUT', input);
  expect(created.status).toBe(200);
  expect(await created.json()).toMatchObject({ name: 'review-notes', builtin: false, ...input });
  const updated = await request(path, 'PUT', { ...input, body: 'Summarize the notes.' });
  expect(updated.status).toBe(200);
  expect(await (await request(path)).json()).toMatchObject({ body: 'Summarize the notes.' });
  expect((await request(path, 'PUT', { ...input, body: '' })).status).toBe(400);
  const removed = await request(path, 'DELETE');
  expect(removed.status).toBe(200);
  expect(await removed.json()).toEqual({ deleted: true });
  for (const method of ['GET', 'DELETE']) {
    const missing = await request(path, method);
    expect(missing.status).toBe(404);
    expect(await missing.json()).toEqual({ error: '技能不存在' });
  }
  const builtin = await request('/skills/morning-briefing', 'DELETE');
  expect(builtin.status).toBe(409);
  expect(await builtin.json()).toEqual({ error: '不能删除内置技能' });
  for (const method of ['GET', 'PUT', 'DELETE']) {
    expect((await request('/skills/Invalid_Name', method, method === 'PUT' ? input : undefined)).status).toBe(400);
  }
});

test('reports memory stats and rejects a second consolidation while the first is active', async () => {
  const modelStarted = Promise.withResolvers<void>();
  const finishModel = Promise.withResolvers<void>();
  const { gateway, request } = await start({ router: {
    async generate() {
      modelStarted.resolve();
      await finishModel.promise;
      return { text: '{"groups":[]}', calls: [] };
    },
  } });
  cleanup.push(() => finishModel.resolve());
  for (const content of ['First episode', 'Second episode']) {
    gateway.memories.save({ kind: 'episode', content, importance: 0.5, privacy_level: 'STANDARD' });
  }
  const stats = await request('/memories/stats');
  expect(stats.status).toBe(200);
  expect(await stats.json()).toEqual({ total: 2, active: 2, superseded: 0, archived: 0, byKind: { episode: 2 },
    byPrivacy: { STANDARD: 2 }, embeddingModel: null, embeddingDim: null, vectorized: 0, pendingVector: 2 });
  const missing = await request(`/memories/${randomUUID()}`, 'DELETE');
  expect(missing.status).toBe(404);
  expect(await missing.json()).toEqual({ error: '记忆不存在' });

  const running = request('/consolidation/run', 'POST');
  const first = await Promise.race([running, modelStarted.promise]);
  expect(first).toBeUndefined();
  const busy = await request('/consolidation/run', 'POST');
  expect(busy.status).toBe(409);
  expect(await busy.json()).toEqual({ error: '记忆整理正在进行中' });
  finishModel.resolve();
  const result = await running;
  expect(result.status).toBe(200);
  expect(await result.json()).toEqual({ runs: [expect.objectContaining({ status: 'succeeded' })] });
});

test('filters workspace paths and accepts a 512 KiB upload through the local gateway', async () => {
  const { request, workspace } = await start();
  writeFileSync(join(workspace, 'notes-alpha.txt'), 'alpha');
  writeFileSync(join(workspace, 'notes-beta.txt'), 'beta');
  writeFileSync(join(workspace, 'unrelated.txt'), 'other');
  const files = await request('/workspace/files?q=NOTES&limit=1');
  expect(files.status).toBe(200);
  expect((await files.json()).files).toEqual([expect.stringMatching(/^notes-(alpha|beta)\.txt$/)]);
  expect((await request('/workspace/files?limit=501')).status).toBe(400);
  expect((await request('/workspace/files?q=' + 'x'.repeat(201))).status).toBe(400);

  const bytes = Buffer.alloc(512 * 1024, 0xa5);
  const input = { filename: 'attachment.bin', contentBase64: bytes.toString('base64') };
  const uploaded = await request('/workspace/inbox', 'POST', input);
  expect(uploaded.status).toBe(201);
  const { path } = await uploaded.json();
  expect(path).toMatch(/^inbox\/\d{8}\/attachment\.bin$/);
  expect(readFileSync(join(workspace, path))).toEqual(bytes);
  expect(await (await request('/workspace/files?q=attachment.bin')).json()).toEqual({ files: [path] });
  expect((await request('/workspace/inbox', 'POST', input, {})).status).toBe(403);
  expect((await request('/workspace/inbox', 'POST', input, { 'x-pepsidot': '1', origin: 'https://example.com' })).status).toBe(403);
  expect((await request('/skills/too-large', 'PUT', input)).status).toBe(413);
});

test('rejects oversized files, invalid Base64, key files and unknown upload fields', async () => {
  const { request } = await start();
  const input = { filename: 'document.txt', contentBase64: 'dGVzdA==' };
  const invalid = [
    { ...input, contentBase64: Buffer.alloc(512 * 1024 + 1).toString('base64') },
    { ...input, contentBase64: 'dGVz!A==' },
    { ...input, filename: 'example.pem' },
    { ...input, extra: true },
  ];
  for (const body of invalid) expect((await request('/workspace/inbox', 'POST', body)).status).toBe(400);
  expect((await request('/workspace/inbox', 'POST', { ...input, contentBase64: 'A'.repeat(800_000) })).status).toBe(413);
  expect(await (await request('/workspace/files?q=inbox/')).json()).toEqual({ files: [] });
});
