import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import WebSocket from 'ws';
import { createGateway, listenGateway } from '../../apps/gateway/server.js';
import type { Store } from '../../packages/memory/store.js';
import type { Privacy } from '../../packages/shared/protocol.js';

const now = Date.parse('2026-12-11T04:30:00.000Z');
const day = 86_400_000;
const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const dispose of cleanup.splice(0).reverse()) await dispose();
});

function fixture() {
  const home = mkdtempSync(join(tmpdir(), 'pepsidot-r4-'));
  cleanup.push(() => rmSync(home, { recursive: true, force: true }));
  writeFileSync(join(home, 'config.yaml'), 'local_embedding:\n  provider: none\nbudget:\n  timezone: Asia/Shanghai\n');
  return { home, extraction: false, adapters: [], assetRoot: resolve('apps/web/dist'),
    now: () => now, online: async () => false };
}

function appFixture() {
  const options = fixture();
  const gateway = createGateway(options);
  cleanup.push(gateway.release, gateway.closeServices);
  const get = (path: string) => gateway.app.request('/api' + path, { headers: { host: '127.0.0.1' } });
  return { ...gateway, get };
}

function finishedTurn(store: Store, session: string, text: string, privacy: Privacy = 'PUBLIC') {
  const turn = store.begin(session, privacy);
  store.append(turn, 'event', { type: 'start', turn, text });
  store.append(turn, 'message', { role: 'user', text });
  store.append(turn, 'event', { type: 'delta', turn, text: `${text} reply` });
  store.append(turn, 'message', { role: 'assistant', text: `${text} reply` });
  store.finish(turn, 'finished');
  return turn;
}

function seedMemory(store: Store, id: string, kind: string, content: string, at: number, importance = 0.5, status = 'active') {
  store.db.prepare(`INSERT INTO memories(id,kind,content,tokens_cjk,privacy_level,importance,status,created_at,updated_at)
    VALUES(?,?,?,'','STRICT_LOCAL',?,?,?,?)`).run(id, kind, content, importance, status, at, at);
}

function seedMail(store: Store, uid: number, at: number, valuable = 1, linkedSession: string | null = null) {
  store.db.prepare(`INSERT INTO mail_events(id,account_id,folder,uid,uidvalidity,message_id,from_addr,subject,
    received_at,privacy_level,is_valuable,urgency,category,title,summary_json,action_items_json,linked_session,created_at)
    VALUES(?,'account','INBOX',?,'1',?,'sender@example.test','A subject',?,'SENSITIVE',?,'urgent','work','',
    '["Project update","Due Monday"]','["Reply"]',?,?)`).run(`mail-${uid}`, uid, `message-${uid}`, at, valuable, linkedSession, at);
}

test('forks prior turns without sharing event IDs and broadcasts the new session', async () => {
  const gateway = await listenGateway({ ...fixture(), port: 0 });
  cleanup.push(gateway.close);
  const { store } = gateway;
  const source = store.sessions.create('private-source', '保密对话', 'STRICT_LOCAL');
  const first = finishedTurn(store, source.id, 'first', 'STRICT_LOCAL');
  const running = store.begin(source.id, 'STRICT_LOCAL');
  store.append(running, 'event', { type: 'start', turn: running, text: 'still running' });
  const second = finishedTurn(store, source.id, 'second', 'SENSITIVE');
  store.append(first, 'event', { type: 'delta', turn: first, text: 'late frame' });
  const third = finishedTurn(store, source.id, 'after cutoff', 'STRICT_LOCAL');
  const foreign = finishedTurn(store, 'main', 'another session');
  const socket = new WebSocket(`ws://127.0.0.1:${gateway.port}/ws?session=main`);
  cleanup.push(() => socket.terminate());
  const frames: unknown[] = [];
  socket.on('message', raw => frames.push(JSON.parse(raw.toString())));
  await once(socket, 'open');
  const fork = (session: string, body: object) => gateway.app.request(`/api/sessions/${session}/fork`, {
    method: 'POST', body: JSON.stringify(body),
    headers: { host: '127.0.0.1', 'x-pepsidot': '1', 'content-type': 'application/json' },
  });

  const response = await fork(source.id, { fromTurnId: second, title: '  继续讨论  ' });
  expect(response.status).toBe(201);
  const forked = await response.json();
  expect(forked).toMatchObject({ id: expect.stringMatching(/^private-/), kind: 'user', title: '继续讨论',
    title_custom: 1, privacy_mode: 'STRICT_LOCAL', turn_count: 2, last_message_preview: 'second reply' });
  const cloned = store.db.prepare<[string], { id: string; status: string; privacy: string; extract_status: string }>(
    'SELECT id,status,privacy,extract_status FROM turns WHERE session=? ORDER BY rowid',
  ).all(forked.id);
  expect(cloned).toEqual([
    { id: expect.any(String), status: 'finished', privacy: 'STRICT_LOCAL', extract_status: 'skipped' },
    { id: expect.any(String), status: 'finished', privacy: 'SENSITIVE', extract_status: 'skipped' },
  ]);
  expect(cloned.every(({ id }) => ![first, running, second, third].includes(id))).toBe(true);
  const ids = new Map([[first, cloned[0].id], [second, cloned[1].id]]);
  const original = store.transcript(source.id).filter(row => ids.has(row.turn));
  expect(store.transcript(forked.id)).toEqual(original.map(row => ({ ...row, turn: ids.get(row.turn),
    body: row.kind === 'event' ? { ...row.body, turn: ids.get(row.turn) } : row.body,
  })));
  expect(store.events(forked.id).map(event => event.turn)).toEqual([cloned[0].id, cloned[0].id, cloned[0].id,
    cloned[1].id, cloned[1].id, cloned[1].id, cloned[0].id]);
  expect(store.messages(forked.id, 'STRICT_LOCAL')).toEqual([
    { role: 'user', text: 'first' }, { role: 'assistant', text: 'first reply' },
    { role: 'user', text: 'second' }, { role: 'assistant', text: 'second reply' },
  ]);
  expect(store.sessions.outline(forked.id)).toEqual([
    { turn: cloned[0].id, text: 'first', at: expect.any(String) },
    { turn: cloned[1].id, text: 'second', at: expect.any(String) },
  ]);
  await expect.poll(() => frames).toContainEqual({ type: 'sync', topic: 'sessions', session: forked.id, action: 'create' });
  expect(store.db.pragma('user_version', { simple: true })).toBe(5);

  const missingSession = await fork('missing-session', {});
  expect(missingSession.status).toBe(404);
  expect(await missingSession.json()).toEqual({ error: '会话不存在' });
  for (const fromTurnId of [randomUUID(), running, foreign]) {
    const missingTurn = await fork(source.id, { fromTurnId });
    expect(missingTurn.status).toBe(404);
    expect(await missingTurn.json()).toEqual({ error: '找不到要分支的回合' });
  }
  expect((await fork(source.id, { unexpected: true })).status).toBe(400);
  expect((await fork(source.id, { fromTurnId: 'not-a-uuid' })).status).toBe(400);
  const all = await fork(source.id, {});
  expect(all.status).toBe(201);
  expect(await all.json()).toMatchObject({ title: '保密对话 · 分支', turn_count: 3, last_message_preview: 'after cutoff reply' });
});

test('returns the personalized Today pulse and counts actionable local records', async () => {
  const { get, home, store } = appFixture();
  writeFileSync(join(home, 'USER.md'), '# 主人画像\n\n- **称呼：** 小林\n');
  writeFileSync(join(home, 'SOUL.md'), '# SOUL\n\n记录日常。\n\n其他设定。\n');
  seedMemory(store, 'todo-new', 'todo_context', 'Send the draft', now - 1, 0.6);
  seedMemory(store, 'todo-important', 'todo_context', 'Review the draft', now - 2, 0.9);
  seedMemory(store, 'archived', 'todo_context', 'Archived task', now, 1, 'archived');
  seedMemory(store, 'memory-fact', 'fact', 'Project note', now - 3);
  const session = store.sessions.create('private-project', 'Project', 'STRICT_LOCAL');
  const turn = finishedTurn(store, session.id, 'Review', 'STRICT_LOCAL');
  store.sessions.patch(session.id, { pinned: 1, draft_text: 'unsent' });
  store.sessions.create('archived-chat', 'Archived');
  store.sessions.patch('archived-chat', { archived: 1 });
  finishedTurn(store, 'cron:system', 'Background job');
  seedMail(store, 1, now - 5, 1, session.id);
  seedMail(store, 2, now, 0);
  const insertJob = store.db.prepare(`INSERT INTO scheduled_jobs(id,name,kind,prompt,session_key,next_run_at,status)
    VALUES(?,?,'once','fixture','main',?,?)`);
  insertJob.run('active', 'Later', now + 20, 'active');
  insertJob.run('waiting', 'Soon', now + 10, 'waiting_network');
  insertJob.run('paused', 'Paused', now, 'paused');
  store.db.prepare(`INSERT INTO workspace_mutations(id,turn,path,afterHash,diff,status)
    VALUES('change',?,'notes.md','hash','','applied')`).run(turn);
  const insertTicket = store.db.prepare('INSERT INTO approval_tickets(id,turn,expires_at) VALUES(?,?,?)');
  insertTicket.run('live', turn, now + 100);
  insertTicket.run('expired', turn, now);
  insertTicket.run('resolved', turn, now + 100);
  const insertItem = store.db.prepare(`INSERT INTO approval_items(id,ticket,name,input,hash,status)
    VALUES(?,?,'tool','{}','hash',?)`);
  insertItem.run('pending-one', 'live', 'PENDING');
  insertItem.run('pending-two', 'live', 'PENDING');
  insertItem.run('too-late', 'expired', 'PENDING');
  insertItem.run('done', 'resolved', 'DONE');

  const response = await get('/today');
  expect(response.status).toBe(200);
  const pulse = await response.json();
  expect(pulse).toMatchObject({ now: new Date(now).toISOString(), timezone: 'Asia/Shanghai', greeting: '中午好',
    ownerName: '小林', personaTagline: '记录日常。', counts: { activeMemories: 3, pendingApprovals: 1, valuableMail: 1, activeJobs: 2 } });
  expect(pulse.todos).toEqual([
    { id: 'todo-important', content: 'Review the draft', privacy_level: 'STRICT_LOCAL', importance: 0.9, updated_at: now - 2 },
    { id: 'todo-new', content: 'Send the draft', privacy_level: 'STRICT_LOCAL', importance: 0.6, updated_at: now - 1 },
  ]);
  expect(pulse.recentMemories).toEqual([{ id: 'memory-fact', kind: 'fact', content: 'Project note',
    privacy_level: 'STRICT_LOCAL', importance: 0.5, updated_at: now - 3 }]);
  expect(pulse.mailHighlights).toEqual([{ id: 'mail-1', account_id: 'account', from_addr: 'sender@example.test',
    subject: 'A subject', title: '', urgency: 'urgent', category: 'work', received_at: now - 5,
    summary: ['Project update', 'Due Monday'], action_items: ['Reply'], linked_session: session.id }]);
  expect(pulse.upcomingJobs).toEqual([
    { id: 'waiting', name: 'Soon', kind: 'once', next_run_at: now + 10, status: 'waiting_network' },
    { id: 'active', name: 'Later', kind: 'once', next_run_at: now + 20, status: 'active' },
  ]);
  expect(pulse.recentSessions.map((row: { id: string }) => row.id)).toEqual([session.id, 'main']);
  expect(pulse.recentSessions[0]).not.toHaveProperty('draft_text');
  expect(pulse.recentChanges).toEqual([{ id: 'change', path: 'notes.md', status: 'applied', turn, session: session.id }]);
  writeFileSync(join(home, 'USER.md'), '# USER\n');
  expect((await (await get('/today')).json()).ownerName).toBeNull();
  writeFileSync(join(home, 'USER.md'), '# 小林\n');
  expect((await (await get('/today')).json()).ownerName).toBe('小林');
  unlinkSync(join(home, 'USER.md'));
  unlinkSync(join(home, 'SOUL.md'));
  expect(await (await get('/today')).json()).toMatchObject({ ownerName: null, personaTagline: null });
});

test('merges Chronicle sources and searches before applying the result limit', async () => {
  const { get, store } = appFixture();
  seedMemory(store, 'memory-new', 'preference', 'Café notes', now - 10);
  seedMemory(store, 'memory-old', 'fact', 'Older note', now - 2 * day);
  seedMemory(store, 'memory-archived', 'fact', 'Archived note', now - 1, 0.5, 'archived');
  const session = store.sessions.create('private-chronicle', 'Project planning', 'STRICT_LOCAL');
  finishedTurn(store, session.id, 'Plan', 'STRICT_LOCAL');
  store.db.prepare('UPDATE sessions SET updated_at=? WHERE id=?').run(now - 20, session.id);
  seedMail(store, 1, now - 30, 1, session.id);
  seedMail(store, 2, now - 2, 0);
  const insertRun = store.db.prepare(`INSERT INTO consolidation_runs(id,privacy_bucket,started_at,archived_ids_json,created_ids_json,status)
    VALUES(?,'PUBLIC_STANDARD',?,'["x","y"]','["z"]',?)`);
  insertRun.run('run-success', now - 40, 'succeeded');
  insertRun.run('run-failed', now - 3, 'failed');

  const response = await get('/chronicle');
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ days: 30, timezone: 'Asia/Shanghai', items: [
    { id: 'memory-new', kind: 'memory', subkind: 'preference', title: '偏好', summary: 'Café notes', privacy: 'STRICT_LOCAL', at: now - 10 },
    { id: session.id, kind: 'session', subkind: 'chat', title: 'Project planning', summary: 'Plan reply',
      privacy: 'STRICT_LOCAL', at: now - 20, sessionId: session.id, turnCount: 1 },
    { id: 'mail-1', kind: 'mail', subkind: 'work', title: 'A subject', summary: 'Project update · Due Monday', privacy: 'SENSITIVE',
      at: now - 30, from: 'sender@example.test', urgency: 'urgent', sessionId: session.id },
    { id: 'run-success', kind: 'consolidation', subkind: 'PUBLIC_STANDARD', title: '夜间记忆整理',
      summary: '归档 2 条 · 生成 1 条洞察', privacy: 'PUBLIC', at: now - 40 },
    { id: 'memory-old', kind: 'memory', subkind: 'fact', title: '事实', summary: 'Older note', privacy: 'STRICT_LOCAL', at: now - 2 * day },
  ] });
  const ids = async (query: string) => (await (await get('/chronicle?' + query)).json()).items.map((item: { id: string }) => item.id);
  expect(await ids('kind=memory&days=1')).toEqual(['memory-new']);
  expect(await ids('q=CAF%C3%89')).toEqual(['memory-new']);
  expect(await ids('q=PROJECT')).toEqual([session.id, 'mail-1']);
  expect(await ids('kind=mail&q=SENDER&limit=1')).toEqual(['mail-1']);
  expect(await ids('q=PUBLIC_STANDARD&limit=1')).toEqual(['run-success']);
  expect(await ids('days=1&limit=2')).toEqual(['memory-new', session.id]);
  for (const query of ['days=0', 'days=366', 'limit=201', 'limit=1.5', 'kind=unknown', 'q=' + 'x'.repeat(201)]) {
    expect((await get('/chronicle?' + query)).status).toBe(400);
  }
});
