import { randomUUID } from 'node:crypto';
import type { Hono } from 'hono';
import { z } from 'zod';
import { privateSession } from '../../packages/channels/hub.js';
import { ForkTurnNotFound } from '../../packages/memory/sessions.js';
import type { Store } from '../../packages/memory/store.js';
import type { Event, Message } from '../../packages/shared/protocol.js';
import type { AppDependencies } from './app.js';
import { HttpError, readJson } from './http-error.js';
import { message, queryText, sessionName, uuid } from './validation.js';

function codeBlock(text: string, language = '') {
  const preview = text.length > 2000 ? text.slice(0, 2000) + '\n…' : text;
  const fence = '`'.repeat(Math.max(3, ...Array.from(preview.matchAll(/`+/g), match => match[0].length + 1)));
  return `${fence}${language}\n${preview}\n${fence}`;
}

function markdownTranscript(title: string, rows: ReturnType<Store['transcript']>) {
  const turns = new Map<string, typeof rows>();
  for (const row of rows) {
    const turn = turns.get(row.turn);
    if (turn) turn.push(row);
    else turns.set(row.turn, [row]);
  }
  const sections = ['# ' + title.replace(/\s+/g, ' ')];
  let number = 0;
  for (const turn of turns.values()) {
    sections.push(`## Turn ${++number} · ${turn[0].at}`);
    let streamed = '';
    const flush = () => {
      if (streamed.trim()) sections.push('### Assistant\n\n' + streamed);
      streamed = '';
    };
    const hasUser = turn.some(row => row.kind === 'message' && (row.body as Message).role === 'user');
    const results = new Set(turn.flatMap(row => {
      const body = row.body as Event;
      return row.kind === 'event' && body.type === 'tool_result' ? [body.call.id] : [];
    }));
    for (const row of turn) {
      if (row.kind === 'message') {
        const body = row.body as Message;
        if (body.role === 'user') {
          flush();
          sections.push('### User\n\n' + body.text);
        }
        if (body.role === 'assistant') {
          if (body.text.trim()) sections.push('### Assistant\n\n' + body.text);
          else flush();
          streamed = '';
        }
        if (body.role === 'tool' && !results.has(body.call.id)) {
          flush();
          sections.push(`**Tool · ${body.call.name}**\n\n${codeBlock(body.text)}`);
        }
      } else {
        const event = row.body as Event;
        if (event.type === 'delta') streamed += event.text;
        if (event.type === 'tool') flush();
        if (event.type === 'tool_result') sections.push(`**Tool · ${event.call.name}**\n\n${codeBlock(event.text)}`);
        if (event.type === 'mutation') sections.push(`**Diff · ${event.mutation.path}**\n\n${codeBlock(event.mutation.diff, 'diff')}`);
        if (!hasUser && (event.type === 'start' || event.type === 'steer')) sections.push('### User\n\n' + event.text);
      }
    }
    flush();
  }
  return sections.join('\n\n') + '\n';
}

export function registerSessions<State extends object>(app: Hono, {
  store, state, lane, clients, enqueue, broadcast,
}: Pick<AppDependencies<State>, 'store' | 'state' | 'lane' | 'clients' | 'enqueue' | 'broadcast'>) {
  store.sessions.create('main');
  app.get('/api/sessions', c => c.json(store.sessions.list(
    z.enum(['user','system','all']).default('user').parse(c.req.query('kind')),
    queryText.parse(c.req.query('q')), c.req.query('archived') === '1')));
  app.post('/api/sessions', async c => {
    const { id: named, title, privacy_mode } = z.strictObject({
      id: sessionName.optional(), title: z.string().trim().min(1).max(100).optional(),
      privacy_mode: z.enum(['PUBLIC','STRICT_LOCAL']).default('PUBLIC'),
    }).parse(await readJson(c.req));
    const id = named ?? 'chat-' + randomUUID().slice(0, 12);
    if (store.sessions.get(id)) return c.json({ error: '会话已存在' }, 409);
    const session = store.sessions.create(id, title, privateSession(id) ? 'STRICT_LOCAL' : privacy_mode);
    broadcast({ topic: 'sessions', session: id, action: 'create' });
    return c.json(session, 201);
  });
  app.post('/api/sessions/:session/fork', async c => {
    const id = sessionName.parse(c.req.param('session'));
    const options = z.strictObject({
      fromTurnId: uuid.optional(), title: z.string().trim().min(1).max(100).optional(),
    }).parse(await readJson(c.req));
    let forked;
    try { forked = store.sessions.fork(id, options); }
    catch (error) {
      if (error instanceof ForkTurnNotFound) throw new HttpError(404, error.message);
      throw error;
    }
    if (!forked) return c.json({ error: '会话不存在' }, 404);
    broadcast({ topic: 'sessions', session: forked.id, action: 'create' });
    return c.json(forked, 201);
  });
  app.patch('/api/sessions/:session', async c => {
    const id = sessionName.parse(c.req.param('session'));
    const patch = z.strictObject({
      title: z.string().trim().min(1).max(100).optional(), pinned: z.boolean().optional(),
      archived: z.boolean().optional(), draft_text: z.string().max(24_000).optional(),
    }).parse(await readJson(c.req));
    const updated = store.sessions.patch(id, { ...patch,
      pinned: patch.pinned === undefined ? undefined : Number(patch.pinned),
      archived: patch.archived === undefined ? undefined : Number(patch.archived) });
    if (updated) broadcast({ topic: 'sessions', session: id, action: 'update' });
    return updated ? c.json(updated) : c.json({ error: '会话不存在' }, 404);
  });
  app.delete('/api/sessions/:session', c => {
    const id = sessionName.parse(c.req.param('session'));
    if (!store.sessions.get(id)) return c.json({ error: '会话不存在' }, 404);
    const purge = c.req.query('purge') === '1';
    if (purge) {
      if (lane.busy(id)) return c.json({ error: '请等待当前会话完成' }, 409);
      store.sessions.purge(id);
      if (id === 'main') store.sessions.create(id);
    } else {
      if (id === 'main') return c.json({ error: '主会话无法归档' }, 409);
      store.sessions.patch(id, { archived: 1 });
    }
    broadcast({ topic: 'sessions', session: id, action: purge ? 'purged' : 'delete' });
    if (purge) for (const [socket, session] of clients) if (session === id) socket.close();
    return c.json({ deleted: true });
  });
  app.get('/api/sessions/:session/history', c => {
    const id = sessionName.parse(c.req.param('session'));
    const before = z.coerce.number().int().positive().default(Number.MAX_SAFE_INTEGER).parse(c.req.query('beforeSeq'));
    const limit = z.coerce.number().int().min(1).max(100).default(50).parse(c.req.query('limit'));
    return c.json(state(id, '', limit, before));
  });
  app.get('/api/sessions/:session/metadata', c => {
    const session = store.sessions.get(sessionName.parse(c.req.param('session')));
    return session ? c.json(session) : c.json({ error:'会话不存在' },404);
  });
  app.get('/api/sessions/:session/outline', c => c.json(store.sessions.outline(sessionName.parse(c.req.param('session')))));
  app.post('/api/sessions/:session/retry', async c => {
    const id = sessionName.parse(c.req.param('session'));
    const { turn } = z.object({ turn: uuid }).parse(await readJson(c.req));
    const input = store.sessions.retryInput(id, turn);
    if (!input || lane.busy(id)) return c.json({ error: '当前轮次无法继续' }, 409);
    enqueue(id, input.text, input.privacy === 'STRICT_LOCAL', undefined, undefined, undefined, undefined, true);
    return c.json({ accepted: true }, 202);
  });
  app.get('/api/sessions/:session', c => c.json(state(sessionName.parse(c.req.param('session')), queryText.parse(c.req.query('q')))));
  app.get('/api/sessions/:session/transcript', c => {
    const session = sessionName.parse(c.req.param('session'));
    const transcript = store.transcript(session, queryText.parse(c.req.query('q')));
    const filename = session.replaceAll(':','-');
    if (c.req.query('format') === 'md') {
      c.header('Content-Type', 'text/markdown; charset=utf-8');
      c.header('Content-Disposition', `attachment; filename="${filename}.md"`);
      return c.body(markdownTranscript(store.sessions.get(session)?.title ?? session, transcript));
    }
    c.header('Content-Type', 'application/x-ndjson; charset=utf-8');
    c.header('Content-Disposition', `attachment; filename="${filename}.jsonl"`);
    return c.body(transcript.map(row => JSON.stringify(row) + '\n').join(''));
  });
  app.post('/api/sessions/:session/chat', async c => {
    const session = sessionName.parse(c.req.param('session'));
    const { text, strict, requestId } = message.parse(await readJson(c.req));
    if (!store.sessions.get(session)) store.sessions.create(session, undefined, privateSession(session) ? 'STRICT_LOCAL' : 'PUBLIC');
    if (/^(?:停|停止|取消|\/stop)$/i.test(text)) lane.cancel(session);
    else enqueue(session, text, strict, undefined, requestId);
    return c.json({ accepted: true }, 202);
  });
  app.post('/api/sessions/:session/cancel', c => {
    lane.cancel(sessionName.parse(c.req.param('session')));
    return c.json({ accepted: true });
  });
  app.post('/api/sessions/:session/steer', async c => {
    const { text, strict } = message.parse(await readJson(c.req));
    lane.steer(sessionName.parse(c.req.param('session')), strict ? `---\nprivacy: strict_local\n---\n${text}` : text);
    return c.json({ accepted: true });
  });
}
