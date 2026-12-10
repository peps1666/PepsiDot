import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import { Consolidator } from '../../packages/memory/consolidation.js';
import { FactExtractor } from '../../packages/memory/extractor.js';
import { Memories, type Embed } from '../../packages/memory/memories.js';
import { Store } from '../../packages/memory/store.js';
import { TurnTrace } from '../../packages/memory/trace.js';
import { Vaults } from '../../packages/memory/vaults.js';
import { BudgetLedger } from '../../packages/router/budget.js';
import { SdkModelRouter, type ModelRouter } from '../../packages/router/models.js';
import { OutboundNetworkAuditor } from '../../packages/router/network.js';
import { PiiVault } from '../../packages/router/pii.js';
import { configSchema } from '../../packages/shared/config.js';
import type { MemoryDraft, Message, Privacy } from '../../packages/shared/protocol.js';
import { FILE_LIMIT, Workspace } from '../../packages/tools/workspace.js';

const cleaned: (() => void)[] = [];
afterEach(() => {
  while (cleaned.length) cleaned.pop()!();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

function storeFixture() {
  const store = new Store(':memory:');
  cleaned.push(() => store.db.close());
  return store;
}

const signal = () => new AbortController().signal;
const episode = (content: string, privacy_level: MemoryDraft['privacy_level'] = 'STANDARD'): MemoryDraft =>
  ({ kind: 'episode', content, privacy_level, importance: 0.5 });

test('nested immediate transactions roll back to a savepoint and preserve the original failure', () => {
  const store = storeFixture();
  const error = new Error('inner failure');
  store.transaction(() => {
    store.sessions.create('outer');
    expect(() => store.transaction(() => {
      store.sessions.create('inner');
      throw error;
    })).toThrow(error);
    store.sessions.create('after');
  });
  expect(store.sessions.list('all', '', false).map(row => row.id)).toEqual(expect.arrayContaining(['outer', 'after']));
  expect(store.sessions.get('inner')).toBeUndefined();
  expect(() => store.transaction(() => {
    store.transaction(() => store.sessions.create('inner'));
    throw error;
  })).toThrow(error);
  expect(store.sessions.get('inner')).toBeUndefined();
  expect(store.db.pragma('user_version', { simple: true })).toBe(5);
  const indexes = store.db.prepare("SELECT name FROM sqlite_master WHERE type='index'").pluck().all();
  expect(indexes).toEqual(expect.arrayContaining([
    'turn_traces_created_at', 'usage_ledger_turn_id', 'approval_tickets_turn', 'approval_items_ticket_status',
    'workspace_mutations_turn', 'workspace_mutations_status', 'memories_status_updated_at',
  ]));
});

test('PII vault separates phone and card detection, preserving timestamps and split redactions', () => {
  const vault = new PiiVault();
  const time = '1764912345675'; // Also passes Luhn, so a checksum alone would mask it.
  expect(vault.mask(time + ' / 5577000012345678')).toBe(time + ' / 5577000012345678');
  expect(vault.mask('138-1234-5678 / 138 1234 5678 / +86 13812345678 / 4111 1111 1111 1111'))
    .toBe('<PHONE_1> / <PHONE_2> / <PHONE_3> / <CARD_4>');

  let safe = '';
  let visible = '';
  const stream = vault.stream((chunk, restored) => { safe += chunk; visible += restored; });
  const key = 'sk-proj-AbCd0123456789';
  const expected = 'first 138 1234 5678 / ' + key + ' / 138-1234-5678.';
  for (const chunk of ['first 13', '8 12', '34 56', '78 / sk-', 'proj-AbCd01', '23456789 / <PH', 'ONE_1', '>.']) {
    stream.push(chunk);
  }
  stream.flush();
  expect(safe).toBe('first <PHONE_2> / <KEY_5> / <PHONE_1>.');
  expect(visible).toBe(expected);
});

const cloud = { provider: 'openai', model: 'fixture', key_env: 'PEPSIDOT_HARDENING_KEY' } as const;
const config = () => configSchema.parse({ cloud, pricing: { fixture: { input_per_1m: 10, output_per_1m: 20 } } });
const request = (messages: Message[]) => ({ messages, tools: {}, signal: signal(), onText() {} });

test('the provider receives the original toolCallId and tool name with masked call input and text', async () => {
  vi.stubEnv(cloud.key_env, 'fixture-key');
  const store = storeFixture();
  const call = { id: 'sk-abcdefghijklmn', name: 'ghp_abcdefghijklmnop', input: { id: '13812345678' } };
  let messages: unknown;
  const send = vi.fn<typeof fetch>(async (_url, init) => {
    const body = await new Response(init?.body).json();
    messages = body.messages;
    const chunk = (delta: object, finish_reason: string | null) => 'data: ' + JSON.stringify({
      id: 'hardening', object: 'chat.completion.chunk', created: 1, model: 'fixture', choices: [{ index: 0, delta, finish_reason }],
    }) + '\n\n';
    return new Response(chunk({ content: 'done' }, null) + chunk({}, 'stop') + 'data: [DONE]\n\n',
      { headers: { 'content-type': 'text/event-stream' } });
  });
  const options = config();
  const ledger = new BudgetLedger(store, options.budget);
  const router = new SdkModelRouter(options, new OutboundNetworkAuditor(store, send), ledger);
  await expect(router.generate({ privacy: 'PUBLIC' }, request([
    { role: 'assistant', text: '', calls: [call] }, { role: 'tool', text: 'dial 13812345678', call },
  ]))).resolves.toMatchObject({ text: 'done' });
  expect(send).toHaveBeenCalledTimes(1);
  expect(store.db.prepare('SELECT status FROM usage_ledger').pluck().get()).toBe('settled');
  expect(messages).toEqual(expect.arrayContaining([
    expect.objectContaining({ role: 'assistant', tool_calls: [
      expect.objectContaining({ id: call.id, function: { name: call.name, arguments: '{"id":"<PHONE_1>"}' } }),
    ] }),
    expect.objectContaining({ role: 'tool', tool_call_id: call.id, content: 'dial <PHONE_1>' }),
  ]));
});

test.each([401, 429, 500, 'network'] as const)('a cloud failure before provider output releases the hold (%s)', async failure => {
  vi.stubEnv(cloud.key_env, 'fixture-key');
  const store = storeFixture();
  const options = config();
  const ledger = new BudgetLedger(store, options.budget);
  const network = new OutboundNetworkAuditor(store, async input => {
    if (new URL(String(input)).pathname === '/api/show') return new Response('offline', { status: 503 });
    if (failure === 'network') throw new Error('network failure');
    return Response.json({ error: { message: 'fixture cloud failure' } }, { status: failure });
  });
  const router = new SdkModelRouter(options, network, ledger);
  const onUsage = vi.fn();
  await expect(router.generate({ privacy: 'PUBLIC', onUsage }, request([{ role: 'user', text: 'hello' }]))).rejects.toThrow();
  expect(store.db.prepare('SELECT status,actual_usd FROM usage_ledger').all()).toEqual([{ status: 'released', actual_usd: null }]);
  expect(ledger.report().day).toMatchObject({ spent: 0, frozen: 0 });
  expect(onUsage).not.toHaveBeenCalled();
});

function finishTurn(store: Store, privacy: Privacy, text: string) {
  const id = store.begin('main', privacy);
  store.append(id, 'message', { role: 'user', text });
  store.finish(id, 'finished');
  return id;
}

const state = (store: Store, turn: string) => store.db.prepare('SELECT extract_status FROM turns WHERE id=?').pluck().get(turn);
const result = (text: string) => ({ text, calls: [] });

test('extraction bounds poison retries, skips empty turns and retries offline private turns', async () => {
  const store = storeFixture();
  const memories = new Memories(store, undefined);
  let now = Date.now();
  vi.spyOn(Date, 'now').mockImplementation(() => now);
  const bad = finishTurn(store, 'PUBLIC', 'bad response');
  const offline = finishTurn(store, 'STRICT_LOCAL', 'private fact');
  const empty = finishTurn(store, 'PUBLIC', ' \n ');
  const original = memories.save({ ...episode('Private original record', 'STRICT_LOCAL'), kind: 'fact' });
  let recovered = false;
  const generate = vi.fn<ModelRouter['generate']>(async scope => {
    if (scope.turn === bad) return result('invalid json');
    expect(scope.turn).toBe(offline);
    expect(scope.privacy).toBe('STRICT_LOCAL');
    if (!recovered) throw new Error('Ollama offline');
    return result(JSON.stringify([
      { kind: 'fact', content: 'Private replacement <PHONE_1>', replaces: original.id },
      { kind: 'fact', content: 'Recovered private fact' },
    ]));
  });
  const extractor = new FactExtractor(store, memories, { generate });
  try {
    for (let attempt = 1; attempt <= 4; attempt++) {
      extractor.wake();
      await vi.waitFor(() => {
        expect(generate.mock.calls.filter(([scope]) => scope.turn === offline)).toHaveLength(attempt);
        expect(state(store, offline)).toBe('pending');
      });
      now += 60_000;
    }
    expect(generate.mock.calls.filter(([scope]) => scope.turn === bad)).toHaveLength(3);
    expect(state(store, bad)).toBe('failed');
    expect(state(store, empty)).toBe('skipped');
    recovered = true;
    extractor.wake();
    await vi.waitFor(() => expect(state(store, offline)).toBe('done'));
    expect(memories.get(original.id)).toMatchObject({ status: 'active', content: 'Private original record' });
    expect(memories.list().map(row => row.content)).toEqual(expect.arrayContaining(['Recovered private fact']));
    expect(memories.list().some(row => row.content.includes('<PHONE_'))).toBe(false);
  } finally { await extractor.close(); }
});

test('a wake received during extraction runs another pass', async () => {
  const store = storeFixture();
  const memories = new Memories(store, undefined);
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const first = finishTurn(store, 'PUBLIC', 'first');
  const extractor = new FactExtractor(store, memories, {
    async generate(scope) {
      if (scope.turn === first) await gate;
      return result('[]');
    },
  });
  try {
    extractor.wake();
    const second = finishTurn(store, 'PUBLIC', 'second');
    extractor.wake();
    release();
    await vi.waitFor(() => expect(state(store, second)).toBe('skipped'));
  } finally { release(); await extractor.close(); }
});

function submitted(messages: Message[]) {
  const prompt = messages[1].text;
  return JSON.parse(prompt.slice(prompt.indexOf('>') + 1, prompt.lastIndexOf('<'))) as { id: string; content: string }[];
}

test('consolidation keeps batch taint isolated and merges the last boundary pair with vectors', async () => {
  const store = storeFixture();
  const embed = vi.fn<Embed>(async (_scope, texts) => texts.map(() => [1, 0]));
  const memories = new Memories(store, 'fixture', embed);
  for (let i = 0; i < 13; i++) memories.save(episode(i === 0 ? 'call 13812345678' : 'event ' + i));
  const scopes: Privacy[] = [];
  const consolidate = new Consolidator(store, memories, {
    async generate(scope, req) {
      scopes.push(scope.privacy);
      const batch = submitted(req.messages);
      expect(batch.length).toBe(scopes.length === 1 ? 12 : 2);
      if (scope.vault!.mask(req.messages[1].text) !== req.messages[1].text) scope.privacy = 'SENSITIVE';
      return result(JSON.stringify({ groups: [{
        ids: batch.slice(0, 2).map(row => row.id), content: batch[0].content.startsWith('call') ? 'call summary' : 'event summary',
      }] }));
    },
  });
  await consolidate.run(signal());
  expect(scopes).toEqual(['PUBLIC', 'PUBLIC']);
  expect(memories.list('summary')).toEqual(expect.arrayContaining([
    expect.objectContaining({ content: 'call summary', privacy_level: 'SENSITIVE' }),
    expect.objectContaining({ content: 'event summary', privacy_level: 'STANDARD' }),
  ]));
  expect(store.db.prepare('SELECT count(*) FROM memories_vec').pluck().get()).toBe(2);
  const [run] = consolidate.list();
  expect(run).toMatchObject({ status: 'succeeded', archived: 4, created: 2 });
  expect(consolidate.restore(run.id)).toBe(true);
  await vi.waitFor(() => expect(store.db.prepare('SELECT count(*) FROM memories_vec').pluck().get()).toBe(13));
});

test('shutdown during consolidation leaves no failed run and retains its inputs', async () => {
  const store = storeFixture();
  const memories = new Memories(store, undefined);
  const originals = [memories.save(episode('first')), memories.save(episode('second'))];
  const abort = new AbortController();
  const consolidate = new Consolidator(store, memories, {
    async generate() {
      abort.abort();
      throw new Error('shutdown');
    },
  });
  await consolidate.run(abort.signal);
  expect(consolidate.list()).toEqual([]);
  expect(originals.map(row => memories.get(row.id)?.status)).toEqual(['active', 'active']);
});

test('vault metadata skips unchanged reads and removed mounts purge lexical and vector rows', async () => {
  const home = mkdtempSync(join(tmpdir(), 'pepsidot-vault-hardening-'));
  cleaned.push(() => rmSync(home, { recursive: true, force: true }));
  const path = join(home, 'vault');
  mkdirSync(path);
  writeFileSync(join(path, 'notes.md'), '# Sea\nsubmarine');
  writeFileSync(join(path, 'large.md'), 'a'.repeat(FILE_LIMIT + 1));
  const store = storeFixture();
  const options = configSchema.parse({ vaults: [{ id: 'notes', path }] });
  const read = vi.spyOn(Workspace.prototype, 'readOptional');
  const vaults = new Vaults(store, options, home, async (_scope, texts) => texts.map(() => [1, 0]));
  try {
    await vaults.refresh();
    expect(read).toHaveBeenCalledTimes(1);
    expect(store.db.prepare('SELECT count(*) FROM vault_chunks_vec').pluck().get()).toBe(1);
    await vaults.refresh();
    expect(read).toHaveBeenCalledTimes(1);
    expect(await vaults.search('submarine', { privacy: 'PUBLIC' }, signal(), () => {})).toHaveLength(1);
    options.vaults = [];
    await vaults.refresh();
    for (const table of ['vault_files', 'vault_chunks', 'vault_chunks_vec']) {
      expect(store.db.prepare('SELECT count(*) FROM ' + table).pluck().get()).toBe(0);
    }
  } finally { await vaults.close(); }
});

test('memory rebuild visits all batches once and recall taints only the returned memories', async () => {
  const store = storeFixture();
  const embed = vi.fn<Embed>(async (_scope, texts) => texts.map(() => [1, 0]));
  const memories = new Memories(store, 'fixture', embed);
  for (let i = 0; i < 35; i++) memories.save(episode('episode ' + i, 'SENSITIVE'));
  await memories.rebuild(signal());
  expect(embed.mock.calls.map(([scope, texts]) => [scope.privacy, texts.length])).toEqual([['SENSITIVE', 32], ['SENSITIVE', 3]]);
  const lexical = new Memories(store, undefined);
  for (let i = 0; i < 10; i++) lexical.save(episode('telescope ' + i));
  lexical.save(episode('telescope incident with further explanatory content', 'STRICT_LOCAL'));
  const upgrade = vi.fn();
  const top = await lexical.search('telescope', { privacy: 'PUBLIC' }, signal(), upgrade);
  expect(top).toHaveLength(8);
  expect(top.every(row => row.privacy_level === 'STANDARD')).toBe(true);
  expect(upgrade).not.toHaveBeenCalled();
  await lexical.search('incident', { privacy: 'PUBLIC' }, signal(), upgrade);
  expect(upgrade).toHaveBeenCalledWith('STRICT_LOCAL');
});

test('pending turns block purge and trace payloads are bounded', () => {
  const store = storeFixture();
  const turn = store.begin('main', 'PUBLIC');
  expect(() => store.sessions.purge('main')).toThrow('运行中的回合');
  const trace = new TurnTrace(store, new PiiVault(), 'main', turn);
  const large = 'a'.repeat(512 * 1024);
  const call = { id: 'test', name: 'read', input: { large } };
  trace.generation({ slot: 'main', model: 'fixture', provider: 'fixture', messages: [{ role: 'assistant', calls: [call], text: '' }] });
  trace.event({ type: 'tool', turn, call });
  trace.event({ type: 'error', turn, text: large });
  trace.delegate({ status: 'failed', privacy: 'PUBLIC', text: large, elapsedMs: 1, usd: 0 });
  trace.finish('PUBLIC', 'main');
  const row = store.db.prepare<[], { prompt_snapshot_json: string; tool_steps_json: string }>(
    'SELECT prompt_snapshot_json,tool_steps_json FROM turn_traces',
  ).get()!;
  const [tool, error, delegate] = JSON.parse(row.tool_steps_json);
  expect(tool.call.input).toHaveLength(4000);
  expect(error.text).toHaveLength(4000);
  expect(delegate.report.text).toHaveLength(4000);
  expect(JSON.parse(row.prompt_snapshot_json)[0].messages[0].calls[0].input).toHaveLength(4000);
});

test('saving an existing exact fact still supersedes the requested older fact', () => {
  const store = storeFixture();
  const memories = new Memories(store, undefined);
  const old = memories.save({ ...episode('old preference'), kind: 'preference' });
  const draft = { ...episode('new preference'), kind: 'preference' } as const;
  const current = memories.save(draft);
  expect(memories.save(draft, { replaces: old.id }).id).toBe(current.id);
  expect(memories.get(old.id)?.status).toBe('superseded');
  expect(memories.list()).toHaveLength(2);
});
