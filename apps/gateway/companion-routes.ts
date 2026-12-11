import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Hono } from 'hono';
import { z } from 'zod';
import type { MemoryKind, MemoryPrivacy, SessionSummary } from '../../packages/shared/protocol.js';
import type { AppDependencies } from './app.js';
import { queryText } from './validation.js';

const chronicleQuery = z.object({
  q: queryText,
  kind: z.enum(['all', 'memory', 'session', 'mail', 'consolidation']).default('all'),
  days: z.coerce.number().int().min(1).max(365).default(30),
  limit: z.coerce.number().int().min(1).max(200).default(80),
});

const memoryLabels: Record<MemoryKind, string> = {
  fact: '事实', preference: '偏好', episode: '事件', person: '人脉', todo_context: '待办背景',
};

type ChronicleItem = {
  id: string;
  kind: Exclude<z.infer<typeof chronicleQuery>['kind'], 'all'>;
  subkind: string;
  title: string;
  summary: string;
  privacy: MemoryPrivacy;
  at: number;
  from?: string;
  urgency?: string;
  sessionId?: string;
  turnCount?: number;
};

type MailHighlightRow = {
  id: string; account_id: string; from_addr: string; subject: string; title: string; urgency: string;
  category: string; received_at: number; summary_json: string; action_items_json: string; linked_session: string | null;
};

function profileLines(home: string, name: 'USER.md' | 'SOUL.md') {
  try { return readFileSync(join(home, name), 'utf8').split(/\r?\n/).map(line => line.trim()); }
  catch { return []; }
}

const genericHeadings = new Set(['主人画像', '主人档案', '用户画像', '用户档案', '个人资料', '用户资料', 'user', 'user.md']);

function ownerName(lines: string[]) {
  for (const line of lines) {
    const name = line.match(/^(?:[-*+]\s+)?(?:\*\*)?(?:姓名|称呼|Name)(?:\*\*)?\s*[:：](?:\*\*)?\s*(.+)$/i)?.[1]
      .trim().replace(/^\*\*|\*\*$/g, '').trim();
    if (name) return name.slice(0, 32).trimEnd();
  }
  for (const line of lines) {
    const heading = line.match(/^#\s+(.+?)\s*#*$/)?.[1].trim();
    if (heading && !genericHeadings.has(heading.toLowerCase())) return heading.slice(0, 32).trimEnd();
  }
  return null;
}

function personaTagline(lines: string[]) {
  for (const line of lines) {
    if (!line || /^#/.test(line)) continue;
    const sentence = line.match(/^.*?(?:[。！？]|[.!?](?=\s|$)|$)/)?.[0];
    if (sentence && sentence.length <= 80) return sentence;
  }
  return null;
}

function greeting(hour: number) {
  if (hour < 5 || hour >= 23) return '夜深了';
  if (hour < 12) return '早上好';
  if (hour < 14) return '中午好';
  if (hour < 18) return '下午好';
  return '晚上好';
}

export function registerCompanion(app: Hono, { store, config, home, options }:
  Pick<AppDependencies<object>, 'store' | 'config' | 'home' | 'options'>) {
  const { db } = store;
  const { timezone } = config.budget;
  const clock = options.now ?? Date.now;
  const hourFormat = new Intl.DateTimeFormat('en', { timeZone: timezone, hour: 'numeric', hourCycle: 'h23' });

  app.get('/api/today', c => {
    const now = clock();
    const todos = db.prepare(`SELECT id,content,privacy_level,importance,updated_at FROM memories
      WHERE kind='todo_context' AND status='active' ORDER BY importance DESC,updated_at DESC LIMIT 8`).all();
    const recentMemories = db.prepare(`SELECT id,kind,content,privacy_level,importance,updated_at FROM memories
      WHERE kind<>'todo_context' AND status='active' ORDER BY updated_at DESC LIMIT 6`).all();
    const mailHighlights = db.prepare<[], MailHighlightRow>(`SELECT id,account_id,from_addr,subject,title,urgency,
      category,received_at,summary_json,action_items_json,linked_session FROM mail_events
      WHERE is_valuable=1 ORDER BY received_at DESC LIMIT 5`).all().map(({ summary_json, action_items_json, ...row }) => ({
      ...row, summary: JSON.parse(summary_json) as string[], action_items: JSON.parse(action_items_json) as string[],
    }));
    const upcomingJobs = db.prepare(`SELECT id,name,kind,next_run_at,status FROM scheduled_jobs
      WHERE status IN ('active','waiting_network') ORDER BY next_run_at LIMIT 5`).all();
    const recentSessions = db.prepare<[], Omit<SessionSummary, 'draft_text'>>(`SELECT id,title,kind,privacy_mode,
      pinned,archived,last_message_preview,turn_count,created_at,updated_at FROM sessions
      WHERE kind='user' AND archived=0 ORDER BY pinned DESC,updated_at DESC,id LIMIT 5`).all();
    const recentChanges = db.prepare(`SELECT m.id,m.path,m.status,m.turn,t.session
      FROM workspace_mutations m JOIN turns t ON t.id=m.turn ORDER BY m.rowid DESC LIMIT 5`).all();
    const counts = db.prepare<[number], {
      activeMemories: number; pendingApprovals: number; valuableMail: number; activeJobs: number;
    }>(`SELECT
      (SELECT count(*) FROM memories WHERE status='active') AS activeMemories,
      (SELECT count(*) FROM approval_tickets a WHERE a.expires_at>? AND EXISTS (
        SELECT 1 FROM approval_items i WHERE i.ticket=a.id AND i.status='PENDING'
      )) AS pendingApprovals,
      (SELECT count(*) FROM mail_events WHERE is_valuable=1) AS valuableMail,
      (SELECT count(*) FROM scheduled_jobs WHERE status IN ('active','waiting_network')) AS activeJobs`).get(now)!;
    return c.json({ now: new Date(now).toISOString(), timezone, greeting: greeting(Number(hourFormat.format(now))),
      ownerName: ownerName(profileLines(home, 'USER.md')), personaTagline: personaTagline(profileLines(home, 'SOUL.md')),
      todos, recentMemories, mailHighlights, upcomingJobs, recentSessions, recentChanges, counts });
  });

  app.get('/api/chronicle', c => {
    const { q, kind, days, limit } = chronicleQuery.parse(c.req.query());
    const now = clock();
    const since = now - days * 86_400_000;
    const items: ChronicleItem[] = [];
    if (kind === 'all' || kind === 'memory') {
      const memories = db.prepare<[number, number], {
        id: string; kind: MemoryKind; content: string; privacy_level: MemoryPrivacy; updated_at: number;
      }>(`SELECT id,kind,content,privacy_level,updated_at FROM memories
        WHERE status='active' AND updated_at BETWEEN ? AND ?`).all(since, now);
      for (const row of memories) items.push({ id: row.id, kind: 'memory', subkind: row.kind,
        title: memoryLabels[row.kind], summary: row.content, privacy: row.privacy_level, at: row.updated_at });
    }
    if (kind === 'all' || kind === 'session') {
      const sessions = db.prepare<[number, number], Pick<SessionSummary, 'id' | 'title' | 'last_message_preview' |
        'privacy_mode' | 'updated_at' | 'turn_count'>>(`SELECT id,title,last_message_preview,privacy_mode,updated_at,turn_count
        FROM sessions WHERE kind='user' AND archived=0 AND turn_count>0 AND updated_at BETWEEN ? AND ?`).all(since, now);
      for (const row of sessions) items.push({ id: row.id, kind: 'session', subkind: 'chat', title: row.title,
        summary: row.last_message_preview || '对话记录', privacy: row.privacy_mode, at: row.updated_at,
        sessionId: row.id, turnCount: row.turn_count });
    }
    if (kind === 'all' || kind === 'mail') {
      const mail = db.prepare<[number, number], Omit<MailHighlightRow, 'account_id' | 'action_items_json'> & {
        privacy_level: MemoryPrivacy;
      }>(`SELECT id,from_addr,subject,title,urgency,category,received_at,summary_json,linked_session,privacy_level
        FROM mail_events WHERE is_valuable=1 AND received_at BETWEEN ? AND ?`).all(since, now);
      for (const row of mail) items.push({ id: row.id, kind: 'mail', subkind: row.category || '邮件',
        title: row.title || row.subject, summary: (JSON.parse(row.summary_json) as string[]).join(' · ') || row.subject,
        privacy: row.privacy_level, at: row.received_at, from: row.from_addr, urgency: row.urgency,
        sessionId: row.linked_session ?? undefined });
    }
    if (kind === 'all' || kind === 'consolidation') {
      const runs = db.prepare<[number, number], {
        id: string; privacy_bucket: 'PUBLIC_STANDARD' | 'SENSITIVE' | 'STRICT_LOCAL'; started_at: number;
        archived: number; created: number;
      }>(`SELECT id,privacy_bucket,started_at,json_array_length(archived_ids_json) AS archived,
        json_array_length(created_ids_json) AS created FROM consolidation_runs
        WHERE status='succeeded' AND started_at BETWEEN ? AND ?`).all(since, now);
      for (const row of runs) items.push({ id: row.id, kind: 'consolidation', subkind: row.privacy_bucket,
        title: '夜间记忆整理', summary: `归档 ${row.archived} 条 · 生成 ${row.created} 条洞察`,
        privacy: row.privacy_bucket === 'PUBLIC_STANDARD' ? 'PUBLIC' : row.privacy_bucket, at: row.started_at });
    }
    const search = q.toLowerCase();
    const matches = search ? items.filter(item => [item.title, item.summary, item.subkind, item.from]
      .some(value => value?.toLowerCase().includes(search))) : items;
    return c.json({ days, timezone, items: matches.sort((a, b) => b.at - a.at).slice(0, limit) });
  });
}
