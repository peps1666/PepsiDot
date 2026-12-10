import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterEach, expect, test, vi } from 'vitest';
import { ChannelEgressGate } from '../../packages/channels/egress.js';
import { feishuAdapter } from '../../packages/channels/feishu.js';
import { ChannelHub } from '../../packages/channels/hub.js';
import { telegramAdapter, telegramKeyboard } from '../../packages/channels/telegram.js';
import type { ChannelAdapter, ChannelHandlers, ChannelPayload } from '../../packages/channels/types.js';
import { bodyLimit, MailDigestEngine, parsePart } from '../../packages/connectors/mail-digest.js';
import { MailWatcher, type MailClient } from '../../packages/connectors/mail-watcher.js';
import { Store } from '../../packages/memory/store.js';
import type { ModelRouter } from '../../packages/router/models.js';
import { OutboundNetworkAuditor } from '../../packages/router/network.js';
import { configSchema } from '../../packages/shared/config.js';
import type { Event, Ticket } from '../../packages/shared/protocol.js';
import { ApprovalHub } from '../../packages/tools/approval.js';
import { Workspace, WorkspaceMutationJournal } from '../../packages/tools/workspace.js';

const transport = vi.hoisted(() => ({
  feishu: vi.fn(),
  telegram: vi.fn(),
  incomingFeishu: {} as Record<string, (payload: unknown) => void>,
  callbacks: [] as { pattern: RegExp; handler: (ctx: unknown) => Promise<void> }[],
}));

vi.mock('@larksuiteoapi/node-sdk', () => ({
  LoggerLevel: { error: 0 },
  Client: class { im = { message: { create: transport.feishu } }; },
  EventDispatcher: class {
    register(handlers: typeof transport.incomingFeishu) {
      transport.incomingFeishu = handlers;
      return this;
    }
  },
  WSClient: class { async start() {} close() {} },
}));

vi.mock('grammy', async importOriginal => ({
  ...await importOriginal<typeof import('grammy')>(),
  Bot: class {
    api = { sendMessage: transport.telegram };
    on() {}
    callbackQuery(pattern: RegExp, handler: (ctx: unknown) => Promise<void>) {
      transport.callbacks.push({ pattern, handler });
    }
    catch() {}
    async start() {}
    isRunning() { return false; }
  },
}));

const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  transport.feishu.mockReset();
  transport.telegram.mockReset();
  transport.callbacks.length = 0;
});

function store() {
  const result = new Store(':memory:');
  cleanup.push(() => { if (result.db.open) result.db.close(); });
  return result;
}

function workspace(db: Store) {
  const home = mkdtempSync(join(tmpdir(), 'pepsidot-hardening-'));
  cleanup.push(() => rmSync(home, { recursive: true, force: true }));
  for (const name of ['work', 'snapshots', 'trash']) mkdirSync(join(home, name));
  const work = new Workspace(join(home, 'work'), [], home);
  const journal = new WorkspaceMutationJournal(db, work, join(home, 'snapshots'), join(home, 'trash'));
  return { work, journal, home };
}

test('approval hashes persisted inputs and resolves previously decided, expired, and shutdown waits', async () => {
  const db = store();
  const turn = db.begin('main', 'PUBLIC');
  const hub = new ApprovalHub(db);
  const call = { id: randomUUID(), name: 'fixture', input: { unset: undefined, nested: { keep: true, drop: undefined }, list: [undefined] } };
  const ticket = hub.create(turn, [call]);
  const [item] = ticket.items;
  expect(hub.decide(ticket.id, { [item.id]: item.hash }).items[0].status).toBe('APPROVED');
  await hub.wait(ticket.id, new AbortController().signal);

  const short = new ApprovalHub(db, 0);
  const expired = short.create(turn, [call]);
  await short.wait(expired.id, new AbortController().signal);
  expect(db.ticket(expired.id)?.items[0].status).toBe('EXPIRED');

  const pending = hub.create(turn, [call]);
  const abort = new AbortController();
  const waiting = hub.wait(pending.id, abort.signal);
  db.db.close();
  abort.abort();
  await waiting;
});

test('workspace creates nested files and claims undo before checking the base file', () => {
  const db = store();
  const { home, journal, work } = workspace(db);
  const turn = db.begin('main', 'PUBLIC');
  const input = 'new/deep/file.txt';
  const path = work.resolve(input, true);
  expect(work.readOptional(input)).toBeNull();
  const mutation = journal.write(turn, input, null, 'created');
  expect(readFileSync(path, 'utf8')).toBe('created');
  expect(() => new Workspace(home, [], home)).toThrow();
  const parent = new Workspace(dirname(home), [], home);
  expect(() => parent.resolve(basename(home) + '/HEARTBEAT.md', true)).toThrow();
  symlinkSync(home, join(work.root, 'escape'), 'junction');
  expect(() => work.resolve('escape/new/file.txt', true)).toThrow();

  writeFileSync(path, 'changed');
  expect(journal.undo(mutation.id)).toHaveProperty('conflict.current', 'changed');
  expect(db.mutation(mutation.id)?.status).toBe('applied');
  writeFileSync(path, 'created');

  const read = db.mutation.bind(db);
  vi.spyOn(db, 'mutation').mockImplementationOnce(id => {
    expect(() => journal.undo(id)).toThrow('该改动无法撤销');
    return read(id);
  });
  expect(journal.undo(mutation.id)).toHaveProperty('mutation.status', 'undone');
  expect(work.readOptional(input)).toBeNull();
  expect(() => journal.undo(mutation.id)).toThrow();
});

const passwordEnv = 'PEPSIDOT_HARDENING_FIXTURE_PASS';
const account = configSchema.parse({ mail: { accounts: [{
  id: 'fixture', label: 'Fixture', host: '127.0.0.1', username: 'fixture', password_env: passwordEnv,
}] } }).mail.accounts[0];
const digest = { is_valuable: true, urgency: 'normal', category: 'fixture', title: 'valid', summary: [], action_items: [] };

test('manual mail sync interrupts reconnect backoff and isolates a poison message across UID batches', async () => {
  vi.stubEnv(passwordEnv, 'fixture');
  const db = store();
  let upper = 0;
  const fetches: string[] = [];
  const clients: EventEmitter[] = [];
  const watch = new MailWatcher(account, db, new MailDigestEngine({
    async generate(_scope, request) {
      if (request.messages.some(message => 'text' in message && message.text.includes('poison'))) {
        throw new Error('malformed digest');
      }
      return { text: JSON.stringify(digest), calls: [] };
    },
  }), async (_account, _rows, commit) => { commit(); }, new OutboundNetworkAuditor(db), () => {
    const client = new EventEmitter();
    clients.push(client);
    let usable = false;
    Object.defineProperty(client, 'usable', { get: () => usable });
    return Object.assign(client, {
      async connect() { usable = true; },
      close() { usable = false; client.emit('close'); },
      async mailboxOpen() {},
      async noop() {},
      async status() { return { uidNext: upper + 1, uidValidity: 1n }; },
      async fetchAll(range: string) {
        fetches.push(range);
        const [first, last] = range.split(':').map(Number);
        return [1, 51].filter(uid => uid >= first && uid <= last)
          .map(uid => ({ uid, envelope: { subject: uid === 1 ? 'poison' : 'valid' } }));
      },
    }) as unknown as MailClient;
  });
  cleanup.push(() => watch.close());
  await watch.sync();
  clients[0].emit('error');
  await vi.waitFor(() => expect(watch.status()[0].status).toBe('backoff'));
  upper = 51;
  expect((await watch.sync())[0]).toMatchObject({ status: 'idle', error: expect.stringContaining('UID 1') });
  expect(clients).toHaveLength(2);
  expect(fetches).toEqual(['1:50', '51:51']);
  expect(db.db.prepare('SELECT uid FROM mail_events').all()).toEqual([{ uid: 51 }]);
  expect(db.db.prepare('SELECT last_uid FROM mail_watermarks').pluck().get()).toBe(51);
});

test.each(['STANDARD', 'SENSITIVE'] as const)('%s mail applies its account privacy to the digest after model masking', async privacy => {
  const phone = '13800138000';
  const engine = new MailDigestEngine({
    async generate(scope, request) {
      const masked = scope.vault!.transform(request.messages);
      const prompt = JSON.stringify(masked);
      expect(prompt).toContain('<PHONE_1>');
      expect(prompt).not.toContain(phone);
      scope.privacy = 'SENSITIVE';
      return { text: JSON.stringify({ ...digest, summary: ['Reach <PHONE_1> or ' + phone] }), calls: [] };
    },
  });
  const result = await engine.generate({ ...account, privacy }, { from: 'sender@example.test', subject: 'Call ' + phone,
    body: 'Call ' + phone, attachments: [], listUnsubscribe: false }, AbortSignal.timeout(2000));
  const contact = privacy === 'STANDARD' ? phone : '<PHONE_1>';
  expect(result).toMatchObject({ privacy_level: privacy, subject: 'Call ' + contact,
    summary: ['Reach ' + contact + ' or ' + contact] });
});

test('MIME truncation drops the incomplete UTF-8 suffix', async () => {
  const source = Buffer.from('a'.repeat(bodyLimit - 1) + '中');
  const result = await parsePart({ type: 'text/plain', parameters: { charset: 'utf-8' } }, source);
  expect(result.endsWith('a')).toBe(true);
  expect(result).toHaveLength(bodyLimit - 1);
});

test('IM reply keeps assistant reply, error, and file summary while masking SENSITIVE content', async () => {
  const db = store();
  const { work } = workspace(db);
  const sent: ChannelPayload[] = [];
  const turn = db.begin('main', 'SENSITIVE');
  let handlers!: ChannelHandlers;
  const adapter: ChannelAdapter = {
    channel: 'telegram', owner: 'owner', start(value) { handlers = value; return () => {}; },
    async send(payload) { sent.push(payload); },
  };
  const router: ModelRouter = { async generate() { throw new Error('Unexpected summary'); } };
  const gate = new ChannelEgressGate(db, router, configSchema.parse({}));
  const hub = new ChannelHub([adapter], db, work, gate, new ApprovalHub(db), {
    busy: () => true, steer() {}, cancel() {}, approval() {},
    enqueue(_session, _text, _strict, emit) {
      const events: Event[] = [
        { type: 'delta', turn, text: 'Call 13800138000' },
        { type: 'mutation', turn, mutation: { id: 'id', path: 'notes.md', beforeHash: null,
          afterHash: 'hash', diff: '+++ b/notes.md\n+one\n-two', status: 'applied' } },
        { type: 'error', turn, text: 'Partial failure' },
        { type: 'done', turn, status: 'failed' },
      ];
      events.forEach(emit);
    },
  });
  hub.start();
  cleanup.push(() => hub.close());
  await handlers.receive({ privateChat: true, user: 'owner', id: 'message', text: 'Go' });
  const text = (sent[0] as { text: string }).text;
  expect(text).toContain('Call <PHONE_1>');
  expect(text).toContain('Partial failure');
  expect(text).toContain('notes.md（+1 / -1 行）');
  expect(text).not.toContain('13800138000');
});

test('Feishu and Telegram chunk text without splitting characters and ignore malformed inbound events', async () => {
  transport.feishu.mockResolvedValue({ code: 0 });
  transport.telegram.mockResolvedValue({});
  const feishu = feishuAdapter('owner', 'fixture', 'fixture');
  const telegram = telegramAdapter('owner', 'fixture');
  const receive = vi.fn().mockResolvedValue(undefined);
  const decide = vi.fn();
  const resolve = vi.fn();
  cleanup.push(feishu.start({ receive, decide, resolve }), telegram.start({ receive, decide, resolve }));

  const message = { sender: { sender_id: { open_id: 'owner' } }, message: { chat_type: 'p2p', message_id: 'id' } };
  for (const content of ['{', 'null', '{"text":42}']) {
    transport.incomingFeishu['im.message.receive_v1']({ ...message, message: { ...message.message, content } });
  }
  expect(receive).not.toHaveBeenCalled();

  const text = 'a'.repeat(1799) + '🐋\n' + '字'.repeat(1800);
  await feishu.send({ text });
  await telegram.send({ text });
  const feishuChunks = transport.feishu.mock.calls.map(([payload]) => JSON.parse(payload.data.content).text as string);
  const telegramChunks = transport.telegram.mock.calls.map(([, part]) => part as string);
  for (const chunks of [feishuChunks, telegramChunks]) {
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.join('')).toBe(text);
    expect(chunks.every(part => !/[\uD800-\uDFFF]/u.test(part) && Array.from(part).length <= 1800)).toBe(true);
  }

  const id = randomUUID();
  const ticket: Ticket = { id, turn: 'turn', expiresAt: Date.now() + 10000,
    items: [{ id: randomUUID(), name: 'x'.repeat(53), input: '🐋', status: 'PENDING', hash: 'hash' }] };
  expect(telegramKeyboard(ticket, new Set()).inline_keyboard[0][0].text.endsWith('🐋')).toBe(true);
  await telegram.send({ ticket });
  const callback = transport.callbacks.find(entry => entry.pattern.test('toggle:' + id + ':99'))!;
  const answerCallbackQuery = vi.fn();
  await callback.handler({ match: callback.pattern.exec('toggle:' + id + ':99'), from: { id: 'owner' }, chat: { type: 'private' }, answerCallbackQuery });
  expect(answerCallbackQuery).toHaveBeenCalledOnce();
  expect(decide).not.toHaveBeenCalled();
});

test('IM delivery retries transient errors and close aborts a blocked local summary', async () => {
  const db = store();
  const { work } = workspace(db);
  const turn = db.begin('main', 'STRICT_LOCAL');
  let handlers!: ChannelHandlers;
  const send = vi.fn().mockRejectedValueOnce({ status: 429 }).mockResolvedValue(undefined);
  const adapter: ChannelAdapter = {
    channel: 'telegram', owner: 'owner', start(value) { handlers = value; return () => {}; }, send,
  };
  const generate = vi.fn<ModelRouter['generate']>(() => new Promise(() => {}));
  const gate = new ChannelEgressGate(db, { generate }, configSchema.parse({
    confirm_strict_local_egress: true, strict_local_channel_egress: 'summary_only',
  }));
  await gate.send(adapter, { privacy: 'PUBLIC' }, { text: 'retry once' });
  expect(send).toHaveBeenCalledTimes(2);
  expect(db.db.prepare("SELECT egress_mode FROM outbound_audit WHERE kind='channel_im'").pluck().all()).toEqual(['full']);

  const hub = new ChannelHub([adapter], db, work, gate, new ApprovalHub(db), {
    busy: () => true, steer() {}, cancel() {}, approval() {},
    enqueue(_session, _text, _strict, emit) {
      emit({ type: 'delta', turn, text: 'local result' });
      emit({ type: 'done', turn, status: 'finished' });
    },
  });
  hub.start();
  cleanup.push(() => hub.close());
  await handlers.receive({ privateChat: true, user: 'owner', id: 'message', text: 'Go' });
  expect(generate).toHaveBeenCalledOnce();
  const signal = generate.mock.calls[0][1].signal;
  await hub.close();
  expect(signal.aborted).toBe(true);
  expect(send).toHaveBeenCalledTimes(2);
}, 2000);
