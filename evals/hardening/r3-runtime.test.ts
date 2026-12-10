import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type BrowserContext } from 'playwright';
import { afterEach, expect, test, vi } from 'vitest';
import { AgentLoop } from '../../packages/core/agent.js';
import { Memories } from '../../packages/memory/memories.js';
import { Store } from '../../packages/memory/store.js';
import { Vaults } from '../../packages/memory/vaults.js';
import { BudgetLedger } from '../../packages/router/budget.js';
import type { Generation } from '../../packages/router/models.js';
import { OutboundNetworkAuditor, type Scope } from '../../packages/router/network.js';
import { configSchema } from '../../packages/shared/config.js';
import type { Event } from '../../packages/shared/protocol.js';
import { ApprovalHub } from '../../packages/tools/approval.js';
import { BrowserSandbox } from '../../packages/tools/browser.js';
import { MCPHostManager } from '../../packages/tools/mcp.js';
import { Skills } from '../../packages/tools/skills.js';
import { builtins, type Meta } from '../../packages/tools/tools.js';
import { FILE_LIMIT, Workspace, WorkspaceMutationJournal } from '../../packages/tools/workspace.js';

const cleanup: (() => unknown | Promise<unknown>)[] = [];
afterEach(async () => {
  try { while (cleanup.length) await cleanup.pop()!(); }
  finally { vi.restoreAllMocks(); }
});

function fixture() {
  const home = mkdtempSync(join(tmpdir(), 'pepsidot-r3-'));
  const dirs = Object.fromEntries(['work', 'snapshots', 'trash', 'vault'].map(name => [name, join(home, name)]));
  for (const path of Object.values(dirs)) mkdirSync(path);
  const store = new Store(':memory:');
  cleanup.push(() => rmSync(home, { recursive: true, force: true, maxRetries: 6 }), () => store.db.close());
  const workspace = new Workspace(dirs.work, [], home, ['sensitive.md']);
  const journal = new WorkspaceMutationJournal(store, workspace, dirs.snapshots, dirs.trash);
  return { home, dirs, store, workspace, journal };
}

const signal = () => new AbortController().signal;
function meta(scope: Meta['scope']): Meta {
  return { scope, signal: signal(), taint: vi.fn(), sensitive: vi.fn(), mutation: vi.fn() };
}

const definitions = ['zeta', 'alpha'].map(name => ({ name, inputSchema: { type: 'object' } }));
const protocolVersion = '2025-11-25';
const initialize = { protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'r3-fixture', version: '1' } };
const stdioScript = `
const { createInterface } = require('node:readline');
createInterface({ input: process.stdin }).on('line', line => {
  const request = JSON.parse(line);
  if (request.id === undefined) return;
  const result = request.method === 'initialize' ? ${JSON.stringify(initialize)} :
    request.method === 'tools/list' ? { tools: ${JSON.stringify(definitions)} } :
    { content: [{ type: 'text', text: String(process.pid) }] };
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: request.id, result }) + '\\n');
});
`;

test('keeps the shared prompt prefix stable and sends clock and recall before the raw user message', async () => {
  const { home, workspace, store } = fixture();
  const config = configSchema.parse({
    local_embedding: { provider: 'none' },
    mcp: ['z_server', 'a_server'].map(name => ({ name, transport: 'stdio', command: process.execPath,
      args: ['-e', stdioScript] })),
  });
  const skills = new Skills(join(home, 'skills'));
  const skillNames = skills.list().map(skill => skill.name);
  expect(skillNames).toEqual([...skillNames].sort());
  const memories = new Memories(store, undefined);
  memories.save({ kind: 'fact', content: 'apples are red', importance: 0.9, privacy_level: 'STANDARD' });
  memories.save({ kind: 'fact', content: 'pears are green', importance: 0.9, privacy_level: 'STANDARD' });
  const mcp = new MCPHostManager(config.mcp, new OutboundNetworkAuditor(store), workspace.root, { idleTtlMs: 60_000 });
  cleanup.push(() => mcp.close());
  const responses: Generation[] = [];
  const events: Event[] = [];
  const loop = new AgentLoop(store, config, workspace, { async generate(_scope, request) {
    responses.push(request);
    return { text: 'answered', calls: [], meta: { slot: 'main', provider: 'fixture', model: 'fixture' } };
  } }, {}, new ApprovalHub(store), mcp, () => ['SOUL profile', 'USER profile'], memories, skills);
  const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-12-10T12:00:45Z'));
  await loop.run('main', 'apples', false, signal(), event => events.push(event));
  clock.mockReturnValue(Date.parse('2026-12-10T12:01:10Z'));
  await loop.run('main', 'pears', false, signal(), event => events.push(event));
  const [first, second] = responses;
  expect(first.messages[0]).toEqual(second.messages[0]);
  const prefix = first.messages[0].text;
  expect(prefix).toContain('SOUL profile\n\nUSER profile');
  expect(prefix).toContain('MCP 工具组');
  expect(prefix.indexOf('z_server')).toBeLessThan(prefix.indexOf('a_server'));
  expect(prefix).not.toContain('当前时间');
  expect(second.messages.slice(1, -2)).toEqual([
    { role: 'user', text: 'apples' }, { role: 'assistant', text: 'answered', calls: [] },
  ]);
  for (const [request, minute, raw, recall] of [
    [first, '00', 'apples', 'apples are red'], [second, '01', 'pears', 'pears are green'],
  ] as const) {
    expect(request.messages.at(-2)?.text).toContain(`当前时间 2026-12-10T12:${minute}:00Z`);
    expect(request.messages.at(-2)?.text).toContain('<recalled_memory_data>');
    expect(request.messages.at(-2)?.text).toContain(recall);
    expect(request.messages.at(-1)).toEqual({ role: 'user', text: raw });
    const keys = Object.keys(request.tools);
    expect(keys).toEqual([...keys].sort());
    expect(keys).toContain('mcp_a_server_alpha');
  }
  expect(events.at(-1)).toMatchObject({ type: 'done', status: 'finished',
    meta: { slot: 'main', provider: 'fixture', model: 'fixture', compacted: false,
      maxContextTokens: config.context_tokens, contextTokens: expect.any(Number),
      totalUsd: 0, durationMs: expect.any(Number) } });
});

test('shares stdio leases and attributes pooled HTTP calls to the current privacy and turn', async () => {
  const { workspace, store } = fixture();
  const config = configSchema.parse({ mcp: [
    { name: 'stdio', transport: 'stdio', command: process.execPath, args: ['-e', stdioScript] },
    { name: 'http', transport: 'http', url: 'https://fixture.invalid/mcp' },
  ] });
  let initializations = 0;
  const sent: string[] = [];
  const network = new OutboundNetworkAuditor(store, async (_url, init) => {
    if (init?.method === 'GET') return new Response(null, { status: 405 });
    const request = JSON.parse(Buffer.from(init?.body as Uint8Array).toString()) as { method: string; id?: number };
    sent.push(request.method);
    if (request.id === undefined) return new Response(null, { status: 202 });
    if (request.method === 'initialize') initializations++;
    const result = request.method === 'initialize' ? initialize : request.method === 'tools/list' ? { tools: definitions } :
      { content: [{ type: 'text', text: 'http response' }] };
    return Response.json({ jsonrpc: '2.0', id: request.id, result });
  });
  const pool = new MCPHostManager(config.mcp, network, workspace.root, { idleTtlMs: 60_000 });
  cleanup.push(() => pool.close());
  const fail = vi.fn();
  const firstScope: Scope & { turn: string } = { turn: 'first', privacy: 'PUBLIC' };
  const secondScope = { turn: 'second', privacy: 'SENSITIVE' } as const;
  const [first, second] = await Promise.all([
    pool.discover(firstScope, signal(), fail), pool.discover(secondScope, signal(), fail),
  ]);
  expect(fail).not.toHaveBeenCalled();
  expect(Object.keys(first.groups)).toEqual(['stdio', 'http']);
  const firstPid = await first.tools.mcp_stdio_alpha.run({}, meta(firstScope));
  firstScope.privacy = 'STRICT_LOCAL';
  await first.close();
  expect(await second.tools.mcp_stdio_alpha.run({}, meta(secondScope))).toBe(firstPid);
  await second.tools.mcp_http_alpha.run({}, meta(secondScope));
  expect(store.db.prepare("SELECT turn,privacy FROM outbound_audit WHERE kind='mcp' ORDER BY seq DESC LIMIT 1").get())
    .toEqual({ turn: 'second', privacy: 'SENSITIVE' });
  const count = sent.length;
  expect(Object.keys((await pool.discover(firstScope, signal(), fail)).tools)).toEqual([]);
  expect(Object.keys((await pool.discover({ ...secondScope, localOnly: true }, signal(), fail)).tools)).toEqual([]);
  await expect(second.tools.mcp_http_alpha.run({}, meta(firstScope))).rejects.toThrow('STRICT_LOCAL');
  await expect(second.tools.mcp_http_alpha.run({}, meta({ ...secondScope, localOnly: true }))).rejects.toThrow('STRICT_LOCAL');
  expect(sent).toHaveLength(count);
  await second.close();
  const later = await pool.discover(secondScope, signal(), fail);
  expect(await later.tools.mcp_stdio_alpha.run({}, meta(secondScope))).toBe(firstPid);
  expect(initializations).toBe(1);
  await pool.close();
  await expect(later.tools.mcp_stdio_alpha.run({}, meta(secondScope))).rejects.toThrow();
  await later.close();
});

test('indexes uppercase Markdown in batches and stops a refresh without discarding indexed files', async () => {
  const { dirs, home, store } = fixture();
  const config = configSchema.parse({ local_embedding: { provider: 'none' },
    vaults: [{ id: 'notes', path: dirs.vault, include_globs: ['**/*.md', '**/*.markdown'] }] });
  const vaults = new Vaults(store, config, home);
  cleanup.push(() => vaults.close());
  const transaction = vi.spyOn(store, 'transaction');
  const nested = join(dirs.vault, 'nested');
  mkdirSync(nested);
  for (let index = 0; index < 49; index++) {
    writeFileSync(join(nested, index + (index % 2 ? '.MD' : '.MARKDOWN')), '# Heading\nSome fixture text');
  }
  await vaults.refresh();
  expect(transaction).toHaveBeenCalledTimes(3);
  const count = () => store.db.prepare('SELECT count(*) FROM vault_files').pluck().get();
  expect(count()).toBe(49);
  config.privacy_rules = ['nested/0.markdown'];
  await vaults.refresh();
  expect(store.db.prepare("SELECT privacy_level FROM vault_files WHERE rel_path='nested/0.MARKDOWN'").pluck().get())
    .toBe('STRICT_LOCAL');
  expect(transaction).toHaveBeenCalledTimes(6);
  const refresh = vaults.refresh();
  await vaults.close();
  await refresh;
  expect(count()).toBe(49);
  await vaults.refresh();
  expect(transaction).toHaveBeenCalledTimes(6);
});

test('journals delete_file, reports a recreated target conflict, and removes the trash after undo', async () => {
  const { dirs, store, workspace, journal } = fixture();
  const scope = { turn: store.begin('main', 'PUBLIC'), privacy: 'PUBLIC' } as const;
  const toolMeta = meta(scope);
  const tools = builtins(workspace, journal, store, configSchema.parse({}), new Memories(store, undefined), dirs.trash);
  const path = join(dirs.work, 'sensitive.md');
  const body = '---\nprivacy: sensitive\n---\ncontents\n';
  writeFileSync(path, body);
  await tools.delete_file.run({ paths: ['sensitive.md'] }, toolMeta);
  expect(toolMeta.sensitive).toHaveBeenCalled();
  expect(toolMeta.mutation).toHaveBeenCalledOnce();
  const mutation = vi.mocked(toolMeta.mutation).mock.calls[0][0];
  expect(mutation).toMatchObject({ afterHash: '', status: 'applied', diff: expect.stringContaining('+++ /dev/null') });
  expect(existsSync(path)).toBe(false);
  expect(readdirSync(dirs.trash)).toEqual([mutation.id + '-sensitive.md']);
  writeFileSync(path, 'replacement');
  expect(journal.undo(mutation.id)).toEqual({ conflict: { before: body, after: '', current: 'replacement' } });
  unlinkSync(path);
  expect(journal.undo(mutation.id)).toMatchObject({ mutation: { status: 'undone' } });
  expect(readFileSync(path, 'utf8')).toBe(body);
  expect(readdirSync(dirs.trash)).toEqual([]);
  expect(store.db.pragma('user_version', { simple: true })).toBe(5);
});

test('recovers an interrupted large-file deletion and restores its verified trash copy', () => {
  const { dirs, store, journal } = fixture();
  const path = join(dirs.work, 'large.bin');
  const bytes = Buffer.alloc(FILE_LIMIT + 1, 0x80);
  writeFileSync(path, bytes);
  const mutation = journal.remove(store.begin('main', 'PUBLIC'), 'large.bin');
  store.mutationStatus(mutation.id, 'writing');
  journal.recover();
  expect(store.mutation(mutation.id)?.status).toBe('applied');
  expect(readdirSync(dirs.snapshots)).toEqual([]);
  expect(journal.undo(mutation.id)).toMatchObject({ mutation: { status: 'undone' } });
  expect(readFileSync(path).equals(bytes)).toBe(true);
  expect(readdirSync(dirs.trash)).toEqual([]);
});

test('aggregates billed input, output and cached tokens by model', async () => {
  const { store } = fixture();
  const ledger = new BudgetLedger(store, configSchema.parse({}).budget);
  const price = { input_per_1m: 1, output_per_1m: 2, cached_input_per_1m: 0.5 };
  for (const usage of [{ input: 10, output: 2, cached: 3 }, { input: 15, output: 9, cached: 10 }]) {
    const reservation = await ledger.reserve({ slot: 'main', priority: 'P0', provider: 'openai',
      model: 'r3', price, estimatedInput: usage.input, maxOutput: usage.output });
    ledger.settle(reservation, price, usage);
  }
  expect(ledger.report().models).toEqual([{ provider: 'openai', model: 'r3', requests: 2,
    usd: expect.any(Number), inputTokens: 25, outputTokens: 11, cachedTokens: 13 }]);
});

test('reopens a closed browser context and evicts the least recently used session page', async () => {
  const { home, store } = fixture();
  const origin = 'https://browser.fixture.invalid';
  const sandbox = new BrowserSandbox(join(home, 'browser'), store, {
    channel: process.platform === 'win32' ? 'msedge' : undefined, origin,
    route: route => route.fulfill({ contentType: 'text/html', body: '<title>Fixture</title><p>Working page</p>' }),
  });
  cleanup.push(() => sandbox.close());
  const tools = sandbox.tools();
  const sessionMeta = (session: string) => meta({ turn: 'browser', privacy: 'PUBLIC', session });
  const open = (session: string) => tools.browser_open.run({ url: origin }, sessionMeta(session));
  expect(await open('first')).toContain('Working page');
  const live = sandbox as unknown as { started?: Promise<BrowserContext>; page: (meta: Meta, create: boolean) => Promise<unknown> };
  await (await live.started)!.close();
  expect(live.started).toBeUndefined();
  expect(await open('first')).toContain('Working page');
  for (let index = 2; index <= 8; index++) await live.page(sessionMeta(String(index)), true);
  await tools.browser_snapshot.run({}, sessionMeta('first'));
  await live.page(sessionMeta('ninth'), true);
  await expect(tools.browser_snapshot.run({}, sessionMeta('2'))).rejects.toThrow();
  expect(await tools.browser_snapshot.run({}, sessionMeta('first'))).toContain('Working page');
});
