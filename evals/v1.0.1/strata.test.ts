import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, expect, test, vi } from 'vitest';
import { stringify } from 'yaml';
import { createGateway } from '../../apps/gateway/server.js';
import { Store } from '../../packages/memory/store.js';
import { localEmbeddings } from '../../packages/router/embeddings.js';
import { SdkModelRouter } from '../../packages/router/models.js';
import { OutboundNetworkAuditor, type Fetch } from '../../packages/router/network.js';
import { configSchema } from '../../packages/shared/config.js';

const model = 'Qwen/Qwen3-test';
const local_llm = { provider: 'openai_compatible', base_url: 'http://127.0.0.1:8080/v1/', model };
const local_embedding = { provider: 'none' };
const strict = { privacy: 'STRICT_LOCAL' } as const;
const cleanups: (() => void | Promise<void>)[] = [];

afterEach(async () => {
  vi.unstubAllEnvs();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function home(config: object) {
  mkdirSync(resolve('.work'), { recursive: true });
  const path = mkdtempSync(resolve('.work', 'strata-'));
  cleanups.push(() => rmSync(path, { recursive: true, force: true, maxRetries: 5 }));
  writeFileSync(join(path, 'config.yaml'), stringify(config));
  return path;
}

function store() {
  const db = new Store(':memory:');
  cleanups.push(() => { db.db.close(); });
  return db;
}

function stream(content: string, call?: { name: string; args: object }) {
  const delta = call ? { role: 'assistant', tool_calls: [{ index: 0, id: `call_${call.name}`, type: 'function',
    function: { name: call.name, arguments: JSON.stringify(call.args) } }] } : { role: 'assistant', content };
  const chunk = (delta: object, finish_reason: string | null) => 'data: ' + JSON.stringify({
    id: 'strata-fixture', model, created: 1, choices: [{ index: 0, delta, finish_reason }],
  }) + '\n\n';
  return new Response(chunk(delta, null) + chunk({}, call ? 'tool_calls' : 'stop') + 'data: [DONE]\n\n',
    { headers: { 'content-type': 'text/event-stream' } });
}

test('旧 Ollama 按字段映射，OpenAI 模型 ID 支持命名空间，私网必须显式授权', () => {
  const legacy = configSchema.parse({ ollama: { url: 'http://localhost:11435', model: 'qwen:4b', embedding_model: 'bge-m3' } });
  expect(legacy.local_llm).toMatchObject({ provider: 'ollama', base_url: 'http://localhost:11435', model: 'qwen:4b' });
  expect(legacy.local_embedding).toMatchObject({ provider: 'ollama', url: 'http://localhost:11435', model: 'bge-m3' });
  expect(configSchema.parse({ local_llm, local_embedding, slots: { private: { primary: { provider: 'local_openai', model } } } })
    .slots.private?.primary.model).toBe(model);
  for (const hostname of ['10.0.0.2', '172.16.0.2', '192.168.0.2']) {
    const backend = { ...local_llm, base_url: `http://${hostname}:8080/v1` };
    expect(configSchema.safeParse({ local_llm: backend }).success).toBe(false);
    expect(configSchema.safeParse({ local_llm: { ...backend, allow_private_lan: true } }).success).toBe(true);
  }
  for (const hostname of ['172.32.0.2', 'example.com', '169.254.1.2']) {
    expect(configSchema.safeParse({ local_llm: {
      ...local_llm, base_url: `http://${hostname}:8080/v1`, allow_private_lan: true,
    } }).success).toBe(false);
  }
  expect(configSchema.safeParse({ local_llm: { ...local_llm, base_url: 'invalid-url' } }).success).toBe(false);
});

test('网关使用 Strata SSE 工具调用读取私密笔记、修改文件、生成差异并撤销', async () => {
  vi.stubEnv('PEPSIDOT_EVAL_STRATA_CLOUD_KEY', 'fixture-key');
  const cloud = { provider: 'openai', key_env: 'PEPSIDOT_EVAL_STRATA_CLOUD_KEY', model: 'fixture' };
  const base = home({ local_llm, local_embedding, cloud, budget: { daily_hard_cap_usd: 0 },
    pricing: { 'openai:fixture': { input_per_1m: 1, output_per_1m: 1 } } });
  const requests: { path: string; authorization: string | null; body?: string }[] = [];
  const secret = 'STRICT_LOCAL-保密观测';
  const gateway = createGateway({ home: base, assetRoot: resolve('apps/web/dist'), extraction: false, fetch: async (input, init) => {
    const path = new URL(String(input)).pathname;
    const body = init?.body ? await new Response(init.body).text() : undefined;
    requests.push({ path, body, authorization: new Headers(init?.headers).get('authorization') });
    if (path === '/v1/models') return Response.json({ data: [{ id: model }] });
    if (path !== '/v1/chat/completions') return new Response(null, { status: 404 });
    const messages = JSON.parse(body!).messages as { role: string; content: string }[];
    if (messages.some(message => message.role === 'tool')) return stream('处理完成');
    if (body?.includes('读取内部笔记')) return stream('', { name: 'read_file', args: { path: 'private/note.md' } });
    return stream('', { name: 'edit_file', args: { path: 'draft.md', before: '待校对', after: '已校对' } });
  } });
  cleanups.push(async () => { await gateway.lane.close(); await gateway.closeServices(); gateway.release(); });
  const workspace = join(base, 'workspace');
  mkdirSync(join(workspace, 'private'));
  writeFileSync(join(workspace, 'private', 'note.md'), secret);
  const draft = join(workspace, 'draft.md');
  const original = Buffer.from('\uFEFF# 草稿\r\n待校对\r\n');
  writeFileSync(draft, original);
  const post = (path: string, body?: object) => gateway.app.request(path, { method: 'POST',
    headers: { host: '127.0.0.1', 'x-pepsidot': '1', 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  for (const [session, text] of [['main', '校对草稿'], ['private-test', '读取内部笔记']]) {
    expect((await post(`/api/sessions/${session}/chat`, { text, strict: session === 'private-test' })).status).toBe(202);
    await vi.waitFor(() => expect(gateway.state(session).events).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: 'delta', text: '处理完成' }), expect.objectContaining({ type: 'done', status: 'finished' }),
    ])), { timeout: 8000 });
  }
  const [mutation] = gateway.state('main').mutations;
  expect(mutation.diff).toContain('+已校对');
  expect(readFileSync(draft, 'utf8')).toContain('已校对');
  expect((await post(`/api/mutations/${mutation.id}/undo`)).status).toBe(200);
  expect(readFileSync(draft)).toEqual(original);
  expect(requests.some(request => request.body?.includes(secret))).toBe(true);
  expect(requests.every(request => ['/v1/models', '/v1/chat/completions'].includes(request.path) &&
    request.authorization === 'Bearer not-needed')).toBe(true);
  expect(gateway.store.db.prepare('SELECT DISTINCT kind,publicBytes,blocked FROM outbound_audit').all())
    .toEqual([{ kind: 'local_llm', publicBytes: 0, blocked: 0 }]);
  expect(gateway.ledger.report().models).toMatchObject([{ provider: 'local_openai', usd: 0 }]);
});

test('摘要探活可降级到 /health，服务不可用时私密请求不会转发云端', async () => {
  const config = configSchema.parse({ local_llm, local_embedding });
  const db = store();
  let online = true;
  const fetcher = vi.fn<Fetch>(async (input) => {
    const path = new URL(String(input)).pathname;
    if (online && path === '/health') return Response.json({ status: 'ok' });
    if (online && path === '/v1/chat/completions') return stream('摘要');
    return new Response(null, { status: 503 });
  });
  const router = new SdkModelRouter(config, new OutboundNetworkAuditor(db, fetcher));
  const request = { messages: [{ role: 'user', text: '私密笔记' }] as const, tools: {}, onText: () => {},
    signal: AbortSignal.timeout(3000), purpose: 'summary' as const };
  await expect(router.generate({ ...strict }, { ...request, messages: [...request.messages] })).resolves.toMatchObject({ text: '摘要' });
  online = false;
  await expect(router.generate({ ...strict }, { ...request, messages: [...request.messages] })).rejects.toThrow('本地模型请求失败');
  expect(fetcher.mock.calls.map(([url]) => new URL(String(url)).pathname))
    .toEqual(['/v1/models', '/health', '/v1/chat/completions', '/v1/models', '/health']);
  expect(db.db.prepare('SELECT DISTINCT kind,publicBytes FROM outbound_audit').all()).toEqual([{ kind: 'local_summary', publicBytes: 0 }]);
});

test('向量侧车按序号还原批次，私网请求严格限制协议、主机和端口', async () => {
  vi.stubEnv('PEPSIDOT_EVAL_EMBED_KEY', 'sidecar-key');
  const config = configSchema.parse({ local_llm, local_embedding: {
    provider: 'openai_compatible', base_url: 'http://10.0.0.2:8081/v1', allow_private_lan: true,
    model: 'bge-m3', api_key_env: 'PEPSIDOT_EVAL_EMBED_KEY',
  } });
  const db = store();
  const transport = vi.fn<Fetch>(async (input, init) => {
    expect(String(input)).toBe('http://10.0.0.2:8081/v1/embeddings');
    expect(init?.redirect).toBe('error');
    expect(new Headers(init?.headers).get('authorization')).toBe('Bearer sidecar-key');
    expect(await new Response(init?.body).json()).toEqual({ model: 'bge-m3', input: ['甲', '乙'] });
    return Response.json({ data: [{ index: 1, embedding: [0, 1] }, { index: 0, embedding: [1, 0] }] });
  });
  const auditor = new OutboundNetworkAuditor(db, transport);
  const embed = localEmbeddings(config, auditor)!;
  await expect(embed(strict, ['甲', '乙'], AbortSignal.timeout(1000), 'document')).resolves.toEqual([[1, 0], [0, 1]]);
  const send = auditor.for(strict, 'local_embed', 'http://10.0.0.2:8081', true);
  for (const target of ['http://10.0.0.2:8080/v1/embeddings', 'https://10.0.0.2:8081/v1/embeddings', 'http://example.com/']) {
    await expect(send(target)).rejects.toThrow('STRICT_LOCAL');
  }
  await expect(auditor.for(strict, 'local_embed', 'http://10.0.0.2:8081')('http://10.0.0.2:8081')).rejects.toThrow('STRICT_LOCAL');
  expect(transport).toHaveBeenCalledTimes(1);
  expect(db.db.prepare('SELECT DISTINCT kind, publicBytes, blocked FROM outbound_audit ORDER BY blocked').all())
    .toEqual([{ kind: 'local_embed', publicBytes: 0, blocked: 0 }, { kind: 'local_embed', publicBytes: 0, blocked: 1 }]);
});

test('关闭向量后网关新增与检索二字中文记忆及私密 Vault，重建不触发网络', async () => {
  const base = home({ local_llm, local_embedding });
  const path = join(base, 'vault');
  mkdirSync(path);
  writeFileSync(join(path, 'notes.md'), '# 观测\n近岸发生风暴。');
  writeFileSync(join(base, 'config.yaml'), stringify({ local_llm, local_embedding, vaults: [{ id: 'lab', path, privacy: 'STRICT_LOCAL' }] }));
  const fetch = vi.fn<Fetch>();
  const gateway = createGateway({ home: base, assetRoot: resolve('apps/web/dist'), extraction: false, fetch });
  cleanups.push(async () => { await gateway.closeServices(); gateway.release(); });
  const put = await gateway.app.request('/api/memories', { method: 'POST',
    headers: { host: '127.0.0.1', 'x-pepsidot': '1', 'content-type': 'application/json' },
    body: JSON.stringify({ content: '关注近海风暴预警', kind: 'fact', privacy_level: 'STRICT_LOCAL' }),
  });
  expect(put.status).toBe(201);
  const signal = AbortSignal.timeout(3000);
  await gateway.memories.rebuild(signal);
  await gateway.vaults.refresh();
  const upgrade = vi.fn();
  expect(await gateway.memories.search('风暴', strict, signal, upgrade)).toMatchObject([{ content: '关注近海风暴预警' }]);
  expect(await gateway.vaults.search('风暴', strict, signal, upgrade)).toMatchObject([{ reference: 'lab:notes.md#观测' }]);
  expect(upgrade).toHaveBeenCalledWith('STRICT_LOCAL');
  expect(fetch).not.toHaveBeenCalled();
  expect(gateway.store.db.prepare("SELECT name FROM sqlite_master WHERE name IN ('memories_vec','vault_chunks_vec')").all()).toEqual([]);
});

test('网关使用独立侧车索引记忆与 Vault，切到 none 后现存向量库不触发查询', async () => {
  const base = home({});
  const path = join(base, 'vault');
  mkdirSync(path);
  writeFileSync(join(path, 'notes.md'), '# 项目\n近岸风暴观测');
  const configPath = join(base, 'config.yaml');
  const config = { local_llm, vaults: [{ id: 'lab', path }] };
  writeFileSync(configPath, stringify({ ...config, local_embedding: {
    provider: 'openai_compatible', base_url: 'http://127.0.0.1:8081/v1', model: 'bge-m3',
  } }));
  const fetch = vi.fn<Fetch>(async (input, init) => {
    expect(String(input)).toBe('http://127.0.0.1:8081/v1/embeddings');
    const { input: texts } = await new Response(init?.body).json() as { input: string[] };
    return Response.json({ data: texts.map((_, index) => ({ index, embedding: [1, 0] })) });
  });
  const open = () => createGateway({ home: base, assetRoot: resolve('apps/web/dist'), extraction: false, fetch });
  const signal = AbortSignal.timeout(8000);
  const indexed = open();
  try {
    indexed.memories.save({ content: '留意近岸风暴', kind: 'fact', importance: 0.5, privacy_level: 'STANDARD' });
    await indexed.memories.rebuild(signal);
    await indexed.vaults.refresh();
    const scope = { privacy: 'PUBLIC' } as const;
    expect(await indexed.memories.search('天气', scope, signal)).toHaveLength(1);
    expect(await indexed.vaults.search('天气', scope, signal, () => {})).toHaveLength(1);
    expect(fetch).toHaveBeenCalled();
  } finally { await indexed.closeServices(); indexed.release(); }

  writeFileSync(configPath, stringify({ ...config, local_embedding }));
  fetch.mockClear();
  const lexical = open();
  cleanups.push(async () => { await lexical.closeServices(); lexical.release(); });
  await lexical.memories.rebuild(signal);
  await lexical.vaults.refresh();
  expect(await lexical.memories.search('风暴', strict, signal)).toHaveLength(1);
  expect(await lexical.vaults.search('风暴', strict, signal, () => {})).toHaveLength(1);
  expect(await lexical.memories.search('天气', strict, signal)).toEqual([]);
  expect(await lexical.vaults.search('天气', strict, signal, () => {})).toEqual([]);
  expect(fetch).not.toHaveBeenCalled();
});

test('真实回环 HTTP 夹具验证 CLI doctor 和本地传输禁止跟随重定向', async () => {
  const paths: string[] = [];
  const server = createServer((req, res) => {
    paths.push(req.url!);
    if (req.url === '/redirect') { res.writeHead(307, { location: '/unexpected' }).end(); return; }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(req.url === '/v1/models' ? { data: [{ id: model }] } : { status: 'ok' }));
  });
  await new Promise<void>((done, fail) => server.once('error', fail).listen(0, '127.0.0.1', done));
  cleanups.push(() => new Promise<void>((done, fail) => server.close(error => error ? fail(error) : done())));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('本地夹具地址不可用');
  const origin = `http://127.0.0.1:${address.port}`;
  const base = home({ local_llm: { ...local_llm, base_url: origin + '/v1' }, local_embedding });
  const { stdout } = await promisify(execFile)(process.execPath, ['dist/apps/cli/index.js', 'doctor'], {
    env: { ...process.env, PEPSIDOT_HOME: base }, timeout: 10_000,
  });
  expect(stdout).toContain(`${origin}/health 正常`);
  expect(stdout).toContain(`${origin}/v1/models 已加载 ${model}`);
  expect(stdout).toContain('向量已关闭，当前使用本地词法检索');
  const send = new OutboundNetworkAuditor(store()).for(strict, 'local_llm', origin);
  await expect(send(origin + '/redirect')).rejects.toThrow('重定向');
  expect(paths.sort()).toEqual(['/health', '/redirect', '/v1/models']);
});
