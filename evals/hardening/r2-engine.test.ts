import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import { Consolidator } from '../../packages/memory/consolidation.js';
import { FactExtractor } from '../../packages/memory/extractor.js';
import { Memories, type Embed } from '../../packages/memory/memories.js';
import { Store } from '../../packages/memory/store.js';
import { Vaults } from '../../packages/memory/vaults.js';
import { BudgetError, BudgetLedger } from '../../packages/router/budget.js';
import { localEmbeddings } from '../../packages/router/embeddings.js';
import { SdkModelRouter, type Generation, type ModelRouter } from '../../packages/router/models.js';
import { OutboundNetworkAuditor, type Fetch, type Scope } from '../../packages/router/network.js';
import { PiiVault, higherPrivacy } from '../../packages/router/pii.js';
import { configSchema } from '../../packages/shared/config.js';
import type { MemoryDraft } from '../../packages/shared/protocol.js';
import { childEnvironment, MCPHostManager } from '../../packages/tools/mcp.js';
import { Skills } from '../../packages/tools/skills.js';
import { builtins, type Meta } from '../../packages/tools/tools.js';
import { FILE_LIMIT, Workspace, WorkspaceMutationJournal } from '../../packages/tools/workspace.js';

const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});
const signal = () => new AbortController().signal;
const request = (): Generation => ({
  messages: [{ role: 'user', text: 'Hello' }], tools: {}, signal: signal(), onText() {},
});
const result = (text: string) => ({ text, calls: [] });
const fact = (content: string, privacy_level: MemoryDraft['privacy_level'] = 'STANDARD'): MemoryDraft =>
  ({ kind: 'fact', content, privacy_level, importance: 0.5 });

function store(path = ':memory:') {
  const instance = new Store(path);
  cleanup.push(() => { if (instance.db.open) instance.db.close(); });
  return instance;
}

function workspaceFixture() {
  const home = mkdtempSync(join(tmpdir(), 'pepsidot-r2-'));
  cleanup.push(() => rmSync(home, { recursive: true, force: true }));
  const root = join(home, 'workspace');
  const mount = join(root, 'mounted');
  for (const path of [mount, join(root, 'notes'), join(home, 'logs')]) mkdirSync(path, { recursive: true });
  const workspace = new Workspace(root, ['notes/private.txt'], home, ['path-sensitive.txt'], [mount]);
  const db = store();
  const tools = builtins(workspace, new WorkspaceMutationJournal(db, workspace, home, home),
    db, configSchema.parse({}), new Memories(db, undefined), home);
  const meta = { scope: { turn: db.begin('main', 'PUBLIC'), privacy: 'PUBLIC' }, signal: signal(),
    taint: vi.fn(), sensitive: vi.fn(), mutation: vi.fn() } satisfies Meta;
  return { home, root, mount, workspace, tools, meta };
}

test('search_files filters paths and non-text, supports regex and taints matching content', async () => {
  const { root, mount, tools, meta } = workspaceFixture();
  writeFileSync(join(root, 'notes', 'private.txt'), 'intro\r\nneedle 22\r\n');
  writeFileSync(join(root, 'marked.md'), '---\nprivacy: strict_local\n---\nsecret stitch');
  writeFileSync(join(root, 'path-sensitive.txt'), 'path thread');
  writeFileSync(join(root, 'marked-sensitive.md'), '---\nprivacy: sensitive\n---\nmarked thread');
  for (const name of ['.git', 'node_modules', 'dist']) {
    mkdirSync(join(root, name));
    writeFileSync(join(root, name, 'skip.md'), 'needle 33');
  }
  writeFileSync(join(root, '.env'), 'needle 44');
  writeFileSync(join(mount, 'skip.md'), 'needle 55');
  writeFileSync(join(root, 'binary.txt'), Buffer.from('needle 66\0'));
  writeFileSync(join(root, 'too-large.txt'), 'needle 77'.repeat(FILE_LIMIT));
  symlinkSync(join(root, 'notes'), join(root, 'alias'), 'junction');
  const search = tools.search_files;
  expect(search).toMatchObject({ level: 'L0', local: true });
  expect(search.schema.required).toEqual(['query']);
  expect(search.parse({ query: 'needle' })).toEqual({ query: 'needle', path: '.', regex: false, max_results: 30 });
  expect(search.run({ query: String.raw`needle \d+`, regex: true, glob: '*.txt' }, meta))
    .toBe('notes/private.txt:2: needle 22');
  expect(meta.taint).toHaveBeenCalledTimes(1);
  expect(search.run({ query: 'needle' }, meta)).toBe('notes/private.txt:2: needle 22');
  expect(search.run({ query: 'stitch', path: 'marked.md' }, meta)).toBe('marked.md:4: secret stitch');
  expect(meta.taint).toHaveBeenCalledTimes(3);
  expect(String(search.run({ query: 'thread' }, meta)).split('\n')).toEqual(expect.arrayContaining([
    'path-sensitive.txt:1: path thread', 'marked-sensitive.md:4: marked thread',
  ]));
  expect(meta.sensitive).toHaveBeenCalledTimes(2);
  expect(search.run({ query: 'thread', max_results: 1 }, meta)).not.toContain('\n');
  writeFileSync(join(root, 'long.md'), 'long ' + 'x'.repeat(20_000));
  expect(String(search.run({ query: 'long' }, meta))).toHaveLength(16_000);
  expect(() => search.run({ query: 'x', path: '..' }, meta)).toThrow();
  expect(() => search.run({ query: '[', regex: true }, meta)).toThrow();
  expect(() => search.run({ query: '(x+)+y', path: 'long.md', regex: true }, meta)).toThrow(/timed out/);
  expect(() => search.run({ query: 'x', unexpected: true }, meta)).toThrow();
});

test('read_file returns the original UTF-8 text without range arguments and preserves whole-file privacy for slices', () => {
  const { root, tools, meta } = workspaceFixture();
  const original = '\uFEFF---\r\nprivacy: strict_local\r\n---\r\n' + 'filler content\r\n'.repeat(2_000) + 'wanted\r\nlast';
  writeFileSync(join(root, 'ranged.md'), original);
  expect(tools.read_file.run({ path: 'ranged.md' }, meta)).toBe(original);
  meta.taint.mockClear();
  expect(tools.read_file.run({ path: 'ranged.md', offset: 2_004, limit: 1 }, meta)).toBe('wanted');
  expect(meta.taint).toHaveBeenCalledOnce();
  expect(tools.read_file.run({ path: 'ranged.md', offset: 2_005 }, meta)).toBe('last');
  expect(tools.read_file.run({ path: 'ranged.md', offset: 2_006 }, meta)).toBe('');
  expect(() => tools.read_file.run({ path: 'ranged.md', limit: 501 }, meta)).toThrow();
});

test('workspace autocomplete and inbox preserve sandbox, safe names, limits and duplicate uploads', () => {
  const { home, root, mount, workspace } = workspaceFixture();
  writeFileSync(join(root, 'notes', 'README.md'), 'hello');
  writeFileSync(join(root, '.env'), 'internal');
  writeFileSync(join(mount, 'hidden.md'), 'mounted');
  symlinkSync(mount, join(root, 'alias'), 'junction');
  expect(workspace.listFiles()).toEqual(['notes/README.md']);
  expect(workspace.listFiles('NOTES\\read', 1)).toEqual(['notes/README.md']);
  expect(workspace.listFiles('missing')).toEqual([]);
  expect(() => new Workspace(join(home, 'logs'), [], home)).toThrow();
  const bytes = Buffer.from('attachment');
  const path = workspace.saveInboxFile('..\\folder\\my <notes>.txt', bytes);
  expect(path).toMatch(/^inbox\/\d{8}\/my__notes_\.txt$/);
  const duplicate = workspace.saveInboxFile('..\\folder\\my <notes>.txt', Buffer.from('other'));
  expect(duplicate).not.toBe(path);
  expect(readFileSync(workspace.resolve(path))).toEqual(bytes);
  expect(readFileSync(workspace.resolve(duplicate), 'utf8')).toBe('other');
  expect(() => workspace.saveInboxFile('credential.PFX. ', bytes)).toThrow();
  expect(() => workspace.saveInboxFile('too-large.txt', Buffer.alloc(FILE_LIMIT + 1))).toThrow();
});

test('skills CRUD validates drafts, refuses symlinked skills and protects seed names on restart', () => {
  const { home } = workspaceFixture();
  const path = join(home, 'skills');
  const skills = new Skills(path);
  expect(skills.get('missing')).toBeUndefined();
  expect(skills.get('deep-research')).toMatchObject({ builtin: true, body: expect.any(String) });
  const draft = { name: 'r2-custom', description: 'Local task', privacy_floor: 'SENSITIVE', body: ' steps ' };
  expect(skills.save(draft)).toMatchObject({ body: 'steps', requires_network: false, builtin: false, updatedAt: expect.any(Number) });
  expect(skills.list().find(skill => skill.name === draft.name)).toEqual({
    name: draft.name, description: 'Local task', privacy_floor: 'SENSITIVE', requires_network: false, builtin: false,
    updatedAt: expect.any(Number),
  });
  expect(() => skills.save({ ...draft, unknown: true })).toThrow();
  skills.save({ ...draft, body: 'updated', requires_network: true });
  expect(new Skills(path).get(draft.name)).toMatchObject({ body: 'updated', requires_network: true });
  expect(skills.catalog('STRICT_LOCAL').map(skill => skill.name)).not.toContain(draft.name);
  symlinkSync(join(path, draft.name), join(path, 'linked'), 'junction');
  expect(() => skills.get('linked')).toThrow();
  expect(() => skills.save({ ...draft, name: 'linked' })).toThrow();
  expect(() => skills.delete('linked')).toThrow();
  expect(() => skills.delete('deep-research')).toThrow(/内置/);
  expect(skills.delete(draft.name)).toBe(true);
  expect(skills.delete(draft.name)).toBe(false);
  expect(new Skills(path).get(draft.name)).toBeUndefined();
});

test('event history preserves existing timestamps and initializes the v5 hot-path indexes', () => {
  const { home } = workspaceFixture();
  const path = join(home, 'history.db');
  const first = store(path);
  const turn = first.begin('main', 'PUBLIC');
  first.append(turn, 'event', { type: 'start', turn, text: 'hello' });
  first.append(turn, 'event', { type: 'delta', turn, text: 'world', at: '2026-01-02T03:04:05.000Z' });
  const interrupted = first.finish(turn, 'interrupted');
  first.db.close();
  const reopened = store(path);
  expect(reopened.db.pragma('user_version', { simple: true })).toBe(5);
  const events = reopened.events('main');
  const history = reopened.transcript('main');
  expect(events.map(event => event.at)).toEqual([history[0].at, '2026-01-02T03:04:05.000Z', history[2].at]);
  expect(events[2]).toEqual(interrupted);
  expect(JSON.parse(JSON.stringify(events[2]))).toEqual({ ...interrupted, at: history[2].at });
  for (const [name, columns] of Object.entries({
    job_runs_job_outcome: ['job_id', 'outcome'],
    job_runs_job_started: ['job_id', 'started_at'],
    outbound_outbox_status_expiry_attempt: ['status', 'expires_at', 'next_attempt_at'],
    outbound_outbox_channel_status_created: ['target_channel', 'status', 'created_at'],
  })) {
    expect(reopened.db.prepare('SELECT name FROM pragma_index_info(?) ORDER BY seqno').pluck().all(name))
      .toEqual(columns);
  }
});

test('vault indexing batches chunks, ignores lower-ranked private hits and fails closed on returned private hits', async () => {
  const { home, mount } = workspaceFixture();
  const db = store();
  new Memories(db, undefined); // Loads the SQLite vector extension.
  for (let i = 0; i < 33; i++) {
    writeFileSync(join(mount, 'note-' + i + '.md'), (i < 10 ? 'roadmap' : 'calendar') + ' public note ' + i);
  }
  writeFileSync(join(mount, 'private.md'),
    '---\nprivacy: strict_local\n---\nroadmap vaultsecret ' + 'detail '.repeat(60));
  const cloud = { provider: 'openai', model: 'fixture', key_env: 'PEPSIDOT_R2_CLOUD_KEY' };
  const config = configSchema.parse({ vaults: [{ id: 'lab', path: mount }], cloud });
  const embed = vi.fn<Embed>(async (_scope, texts, _signal, purpose) => {
    if (purpose === 'query') return [texts[0] === 'semantic' ? [1, 0, 0] : [0, -1, 0]];
    return texts.map(text => text.includes('vaultsecret') ? [0.8, 0.6, 0] :
      text.includes('roadmap') ? [1, 0, 0] : [0, 0, 1]);
  });
  const vault = new Vaults(db, config, home, embed);
  cleanup.push(() => vault.close());
  await vault.refresh();
  expect(embed.mock.calls.map(([, texts]) => texts.length)).toEqual([16, 16, 2]);
  await vault.refresh();
  expect(embed).toHaveBeenCalledTimes(3);
  const scope: Scope = { privacy: 'PUBLIC' };
  const upgrade = vi.fn((privacy: Scope['privacy']) => { scope.privacy = higherPrivacy(scope.privacy, privacy); });
  const hits = await vault.search('roadmap', scope, signal(), upgrade);
  expect(hits).toHaveLength(6);
  expect(upgrade.mock.calls).toEqual(Array.from({ length: 6 }, () => ['PUBLIC']));
  expect(scope.privacy).toBe('PUBLIC');
  expect(await vault.search('semantic', scope, signal(), upgrade)).toHaveLength(6);
  expect(scope.privacy).toBe('PUBLIC');
  expect(await vault.search('vaultsecret', scope, signal(), upgrade)).toMatchObject([{ privacy: 'STRICT_LOCAL' }]);
  expect(scope.privacy).toBe('STRICT_LOCAL');
  vi.stubEnv(cloud.key_env, 'fixture-r2-key');
  const send = vi.fn<Fetch>(async () => { throw new Error('offline'); });
  const router = new SdkModelRouter(config, new OutboundNetworkAuditor(db, send));
  await expect(router.generate(scope, request())).rejects.toThrow(/Ollama/);
  expect(send.mock.calls.map(([url]) => new URL(String(url)).host)).toEqual(['127.0.0.1:11434']);
});

test('memory rebuild coalesces concurrent callers, reports counts and merges lexical and vector hits', async () => {
  const db = store();
  const gate = Promise.withResolvers<void>();
  const embed = vi.fn<Embed>(async (_scope, texts, _signal, purpose) => {
    if (purpose === 'document') await gate.promise;
    return texts.map(() => [1, 0]);
  });
  const memories = new Memories(db, 'fixture', embed);
  const lexical = memories.save(fact('roadmap update'));
  const semantic = memories.save(fact('vector companion', 'SENSITIVE'));
  const previous = memories.save(fact('old roadmap'));
  memories.save(fact('archived roadmap'), { replaces: previous.id });
  memories.archive(memories.list().find(row => row.content === 'archived roadmap')!.id);
  expect(memories.stats()).toMatchObject({ vectorized: 0, pendingVector: 2 });
  const first = memories.rebuild(signal());
  const second = memories.rebuild(signal());
  expect(second).toBe(first);
  gate.resolve();
  await Promise.all([first, second]);
  expect(embed).toHaveBeenCalledOnce();
  expect(memories.stats()).toEqual({
    total: 4, active: 2, superseded: 1, archived: 1, byKind: { fact: 4 },
    byPrivacy: { STANDARD: 3, SENSITIVE: 1 }, embeddingModel: 'fixture', embeddingDim: 2,
    vectorized: 2, pendingVector: 0,
  });
  const query = () => memories.search('roadmap', { privacy: 'PUBLIC' }, signal());
  expect((await query()).map(row => row.id)).toEqual([lexical.id, semantic.id]);
  expect(db.db.prepare('SELECT access_count FROM memories WHERE id=?').pluck().get(lexical.id)).toBe(1);
});

test('consolidation coalesces triggers and extracts a balanced JSON object after model reasoning', async () => {
  const db = store();
  const memories = new Memories(db, undefined);
  const first = memories.save({ ...fact('weekly demo'), kind: 'episode' });
  const second = memories.save({ ...fact('demo weekly'), kind: 'episode' });
  const gate = Promise.withResolvers<void>();
  const content = 'Weekly demo for project "[R2]"}';
  const generate = vi.fn<ModelRouter['generate']>(async () => {
    await gate.promise;
    return result('<think>{"groups":[]}</think>\nPreamble [draft] {example}\n' +
      'Here is the result\n' + JSON.stringify({ groups: [{ ids: [first.id, second.id], content }] }) + '\nDone.');
  });
  const consolidation = new Consolidator(db, memories, { generate });
  const run = consolidation.run(signal());
  expect(consolidation.running).toBe(true);
  expect(consolidation.run(signal())).toBe(run);
  gate.resolve();
  await run;
  expect(consolidation.running).toBe(false);
  expect(generate).toHaveBeenCalledOnce();
  expect(consolidation.list()).toMatchObject([{ status: 'succeeded', archived: 2, created: 1 }]);
  expect(memories.list().find(row => row.status === 'active')?.content).toBe(content);
});

test.each(['STRICT_LOCAL', 'PUBLIC'] as const)('extraction backs off transient failures and recovers on wake (%s)', async privacy => {
  const db = store();
  const memories = new Memories(db, undefined);
  const candidate = memories.save(fact('current favorite color'));
  const turn = db.begin('main', privacy);
  db.append(turn, 'message', { role: 'user', text: 'My favorite color is green.' });
  db.finish(turn, 'finished');
  let online = false;
  const content = 'Favorite color is green [theme] and "mint"';
  const generate = vi.fn<ModelRouter['generate']>(async () => {
    if (!online) throw privacy === 'STRICT_LOCAL' ? new Error('Ollama offline') : new BudgetError('budget cap');
    return result('<think>[]</think>\nDraft: [invalid]\n' + JSON.stringify([{ kind: 'fact', content }]) + '\nEnd.');
  });
  const extractor = new FactExtractor(db, memories, { generate });
  cleanup.push(() => extractor.close());
  const state = () => db.db.prepare('SELECT extract_status FROM turns WHERE id=?').pluck().get(turn);
  const retry = () => db.db.prepare('SELECT retry_at FROM extraction_retries WHERE turn=?').pluck().get(turn);
  extractor.wake();
  await vi.waitFor(() => {
    expect(generate).toHaveBeenCalledOnce();
    expect(state()).toBe('pending');
    expect(retry()).toBeGreaterThan(Date.now());
  });
  extractor.wake(false);
  expect(state()).toBe('pending');
  online = true;
  extractor.wake();
  await vi.waitFor(() => expect(state()).toBe('done'));
  expect(generate).toHaveBeenCalledTimes(2);
  expect(retry()).toBeUndefined();
  expect(memories.list().some(row => row.content === content)).toBe(true);
  expect(db.db.prepare('SELECT access_count,last_accessed_at FROM memories WHERE id=?').get(candidate.id))
    .toEqual({ access_count: 0, last_accessed_at: null });
});

function localStream() {
  const chunk = (delta: object, finish_reason: string | null) => 'data: ' + JSON.stringify({
    id: 'r2', created: 1, model: 'fixture', choices: [{ index: 0, delta, finish_reason }],
  }) + '\n\n';
  return new Response(chunk({ content: 'ok' }, null) + chunk({}, 'stop') + 'data: [DONE]\n\n',
    { headers: { 'content-type': 'text/event-stream' } });
}

test.each(['ollama', 'openai_compatible'] as const)('model probes reuse and expire cached checks, and invalidate on failure (%s)', async provider => {
  const db = store();
  const endpoint = 'http://127.0.0.1:11434';
  const base_url = provider === 'ollama' ? endpoint : endpoint + '/v1';
  const config = configSchema.parse({ local_llm: { model: 'fixture', provider, base_url } });
  const probePath = provider === 'ollama' ? '/api/show' : '/v1/models';
  let now = Date.now();
  vi.spyOn(Date, 'now').mockImplementation(() => now);
  let offline = false;
  const send = vi.fn<Fetch>(async url => {
    if (offline) throw new Error('offline fixture');
    if (new URL(String(url)).pathname === probePath) {
      return Response.json(provider === 'ollama' ? { model_info: {} } : { data: [{ id: 'fixture' }] });
    }
    return localStream();
  });
  const router = new SdkModelRouter(config, new OutboundNetworkAuditor(db, send));
  const generate = () => router.generate({ privacy: 'STRICT_LOCAL' }, request());
  const probes = () => send.mock.calls.filter(([url]) => new URL(String(url)).pathname === probePath);
  await expect(generate()).resolves.toMatchObject({ text: 'ok' });
  await expect(generate()).resolves.toMatchObject({ text: 'ok' });
  expect(probes()).toHaveLength(1);
  now += 45_001;
  await expect(generate()).resolves.toMatchObject({ text: 'ok' });
  expect(probes()).toHaveLength(2);
  offline = true;
  await expect(generate()).rejects.toThrow();
  expect(probes()).toHaveLength(2);
  offline = false;
  await expect(generate()).resolves.toMatchObject({ text: 'ok' });
  expect(probes()).toHaveLength(3);
});

test('router traces failures and preserves the primary cloud error if the default local fallback is offline', async () => {
  const cloud = { provider: 'openai', model: 'fixture', key_env: 'PEPSIDOT_R2_CLOUD_KEY' };
  vi.stubEnv(cloud.key_env, 'fixture-r2-key');
  const trace = vi.fn<NonNullable<Scope['trace']>>();
  const send: Fetch = async input => {
    if (new URL(String(input)).hostname === '127.0.0.1') throw new Error('Ollama is offline');
    return Response.json({ error: { message: 'fixture request denied: fixture-r2-key' } }, { status: 401 });
  };
  const router = new SdkModelRouter(configSchema.parse({ cloud }), new OutboundNetworkAuditor(store(), send));
  await expect(router.generate({ privacy: 'PUBLIC', trace }, request())).rejects.toThrow('fixture request denied: [REDACTED]');
  expect(trace.mock.calls.map(([step]) => step).filter(step => step.attempt)).toMatchObject([
    { provider: 'openai', attempt: 'HTTP 401 fixture request denied: [REDACTED]' },
    { provider: 'ollama', attempt: 'Ollama is offline' },
  ]);
});

test('compatible embeddings use model-specific purpose prefixes', async () => {
  const send = vi.fn<Fetch>(async () => Response.json({ data: [{ index: 0, embedding: [1] }] }));
  const network = new OutboundNetworkAuditor(store(), send);
  for (const model of ['nomic-embed-text:v1', 'qwen3-embedding:4b']) {
    const config = configSchema.parse({ local_embedding: {
      provider: 'openai_compatible', model, base_url: 'http://127.0.0.1:11435/v1',
    } });
    const embed = localEmbeddings(config, network)!;
    await embed({ privacy: 'PUBLIC' }, ['hello'], signal(), 'document');
    await embed({ privacy: 'PUBLIC' }, ['hello'], signal(), 'query');
  }
  const inputs = await Promise.all(send.mock.calls.map(async ([, init]) => (await new Response(init?.body).json()).input[0]));
  expect(inputs).toEqual([
    'search_document: hello', 'search_query: hello', 'hello',
    'Instruct: Retrieve personal memory facts that answer the question.\nQuery: hello',
  ]);
});

test('budget settles invalid reported token counts using the reservation estimate', async () => {
  const db = store();
  const ledger = new BudgetLedger(db, configSchema.parse({}).budget);
  const price = { input_per_1m: 10, output_per_1m: 20 };
  const hold = await ledger.reserve({ provider: 'openai', model: 'fixture', slot: 'main', priority: 'P0',
    price, estimatedInput: 100, maxOutput: 100 });
  expect(ledger.settle(hold, price, { input: Number.NaN, output: Infinity, cached: -1 })).toBe(hold.estimated);
  expect(db.db.prepare('SELECT input_tokens,output_tokens,cached_tokens,status FROM usage_ledger').get())
    .toEqual({ input_tokens: 0, output_tokens: 0, cached_tokens: 0, status: 'settled' });
});

test('PII masks GitHub fine-grained, Slack and Telegram tokens across streamed chunks', () => {
  const vault = new PiiVault();
  const tokens = ['github_pat_' + 'aB_0'.repeat(7), 'xoxb-' + '457-abc'.repeat(2), '123456789:' + 'ABC_123'.repeat(5)];
  const text = tokens.join(' / ');
  expect(vault.mask(text)).toBe('<KEY_1> / <KEY_2> / <KEY_3>');
  expect(vault.restore(vault.mask(text))).toBe(text);
  let safe = '';
  const stream = vault.stream(chunk => { safe += chunk; });
  for (const char of text) stream.push(char);
  stream.flush();
  expect(safe).toBe('<KEY_1> / <KEY_2> / <KEY_3>');
});

test('stdio MCP preserves child runtime paths, excludes L3 tools and stores a bounded startup stderr tail', async () => {
  vi.stubEnv('XDG_CONFIG_HOME', 'test-config-home');
  vi.stubEnv('LOCALAPPDATA', 'test-local-appdata');
  vi.stubEnv('PEPSIDOT_R2_HIDDEN_ENV', 'test-secret');
  expect(childEnvironment()).toMatchObject({ XDG_CONFIG_HOME: 'test-config-home', LOCALAPPDATA: 'test-local-appdata' });
  expect(childEnvironment()).not.toHaveProperty('PEPSIDOT_R2_HIDDEN_ENV');
  const server = [
    "import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';",
    "import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';",
    "const server = new McpServer({ name: 'fixture', version: '1.0.0' });",
    "for (const name of ['ok', 'hidden']) server.registerTool(name, {}, () => ({ content: [] }));",
    'await server.connect(new StdioServerTransport());',
  ].join('\n');
  const mcp = configSchema.parse({ mcp: [
    { name: 'fixture', transport: 'stdio', command: process.execPath, args: ['--input-type=module', '-e', server],
      permissions: { ok: 'L0', hidden: 'L3' } },
    { name: 'broken', transport: 'stdio', command: process.execPath, args: ['-e',
      "process.stderr.write('x'.repeat(3000) + 'startup failed', () => process.exit(1))"] },
  ] }).mcp;
  const manager = new MCPHostManager(mcp, new OutboundNetworkAuditor(store()), process.cwd());
  const fail = vi.fn();
  const discovered = await manager.discover({ privacy: 'PUBLIC' }, signal(), fail);
  cleanup.push(async () => { await discovered.close(); });
  expect(Object.keys(discovered.tools)).toEqual(['mcp_fixture_ok']);
  expect(fail).toHaveBeenCalledWith('broken');
  const health = manager.health('broken');
  expect(health).toMatchObject({ status: 'error', stderr: expect.stringMatching(/startup failed$/) });
  expect(Buffer.byteLength(health!.stderr!)).toBeLessThanOrEqual(2048);
});
