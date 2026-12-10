import type Database from 'better-sqlite3';
import type { Privacy, SessionSummary } from '../shared/protocol.js';

export type SummaryScope = 'PUBLIC' | 'STRICT_LOCAL';
type Checkpoint = { summary_text: string; compacted_until_seq: number };
type SessionPatch = Partial<Pick<SessionSummary, 'title' | 'pinned' | 'archived' | 'draft_text'>>;

export class Sessions {
  constructor(private db: Database.Database) {}

  get(id: string) {
    return this.db.prepare<[string], SessionSummary>('SELECT * FROM sessions WHERE id=?').get(id);
  }

  create(id: string, title?: string, privacy: SummaryScope = 'PUBLIC') {
    const now = Date.now();
    this.db.prepare(`INSERT INTO sessions(id,title,title_custom,privacy_mode,created_at,updated_at)
      VALUES(?,?,?,?,?,?) ON CONFLICT(id) DO NOTHING`)
      .run(id, title ?? (id === 'main' ? '主会话' : id), Number(title !== undefined), privacy, now, now);
    return this.get(id)!;
  }

  list(kind: 'user' | 'system' | 'all', q: string, archived: boolean) {
    const filter = q ? `AND (
      instr(lower(title),lower(?))>0 OR instr(lower(last_message_preview),lower(?))>0 OR EXISTS (
        SELECT 1 FROM turns t JOIN transcript tr ON tr.turn=t.id WHERE t.session=s.id AND tr.kind='message'
        AND instr(lower(json_extract(tr.body,'$.text')),lower(?))>0
      )
    )` : '';
    return this.db.prepare<(number|string)[], Omit<SessionSummary,'draft_text'>>(`
      SELECT id,title,kind,privacy_mode,pinned,archived,last_message_preview,turn_count,created_at,updated_at FROM sessions s
      WHERE archived=? AND (?='all' OR kind=?) ${filter} ORDER BY pinned DESC,updated_at DESC,id
    `).all(Number(archived),kind,kind,...(q ? [q,q,q] : []));
  }

  patch(id: string, patch: SessionPatch) {
    this.db.prepare(`UPDATE sessions SET title=COALESCE(@title,title), title_custom=MAX(title_custom,@custom),
      pinned=COALESCE(@pinned,pinned), archived=COALESCE(@archived,archived), draft_text=COALESCE(@draft,draft_text)
      WHERE id=@id`).run({ id, title: patch.title ?? null, custom: Number(patch.title !== undefined),
      pinned: patch.pinned ?? null, archived: patch.archived ?? null, draft: patch.draft_text ?? null });
    return this.get(id);
  }

  finish(turn: string) {
    this.db.prepare(`UPDATE sessions SET updated_at=@now, turn_count=(SELECT COUNT(*) FROM turns WHERE session=sessions.id),
      last_message_preview=COALESCE((SELECT substr(json_extract(body,'$.text'),1,120) FROM transcript
        WHERE turn=@turn AND kind='message' AND json_extract(body,'$.role') IN ('assistant','user') ORDER BY seq DESC LIMIT 1),last_message_preview),
      title=CASE WHEN title_custom=0 AND turn_count=0 THEN COALESCE(NULLIF((SELECT substr(trim(json_extract(body,'$.text')),1,24)
        FROM transcript WHERE turn=@turn AND kind='event' AND json_extract(body,'$.type')='start' ORDER BY seq LIMIT 1),''),title)
        ELSE title END WHERE id=(SELECT session FROM turns WHERE id=@turn)`).run({ now: Date.now(), turn });
  }

  checkpoint(session: string, privacy: SummaryScope) {
    return this.db.prepare<[string,SummaryScope], Checkpoint>(
      'SELECT summary_text,compacted_until_seq FROM session_summaries WHERE session_id=? AND privacy_scope=?',
    ).get(session, privacy);
  }

  saveCheckpoint(session: string, privacy: SummaryScope, text: string, seq: number) {
    this.db.prepare(`INSERT INTO session_summaries VALUES(?,?,?,?,?)
      ON CONFLICT(session_id,privacy_scope) DO UPDATE SET summary_text=excluded.summary_text,
      compacted_until_seq=excluded.compacted_until_seq, updated_at=excluded.updated_at
      WHERE excluded.compacted_until_seq > session_summaries.compacted_until_seq`).run(session, privacy, text, seq, Date.now());
  }

  retryInput(session: string, turn: string) {
    return this.db.prepare<[string,string,string], { text: string; privacy: Privacy }>(`
      SELECT json_extract(tr.body,'$.text') text,t.privacy FROM turns t JOIN transcript tr ON tr.turn=t.id
      WHERE t.id=? AND t.session=? AND t.status='interrupted' AND tr.kind='event' AND json_extract(tr.body,'$.type')='start'
      AND t.rowid=(SELECT MAX(rowid) FROM turns WHERE session=?)
    `).get(turn,session,session);
  }

  purge(id: string) {
    this.db.transaction(() => {
      if (this.db.prepare("SELECT 1 FROM turns WHERE session=? AND status='running'").get(id)) {
        throw new Error('会话仍有运行中的回合，无法清除');
      }
      const turns = 'SELECT id FROM turns WHERE session=?';
      this.db.prepare(`DELETE FROM approval_items WHERE ticket IN (SELECT id FROM approval_tickets WHERE turn IN (${turns}))`).run(id);
      for (const [table, field] of [['approval_tickets','turn'],['workspace_mutations','turn'],['transcript','turn'],['turn_traces','turn_id']]) {
        this.db.prepare(`DELETE FROM ${table} WHERE ${field} IN (${turns})`).run(id);
      }
      for (const [table, field] of [['memories','source_turn_id'],['job_runs','turn_id'],['usage_ledger','turn_id']]) {
        this.db.prepare(`UPDATE ${table} SET ${field}=NULL WHERE ${field} IN (${turns})`).run(id);
      }
      this.db.prepare('UPDATE mail_events SET linked_session=NULL WHERE linked_session=?').run(id);
      this.db.prepare('DELETE FROM turns WHERE session=?').run(id);
      this.db.prepare('DELETE FROM sessions WHERE id=?').run(id);
    }).immediate();
  }

  page(session: string, before: number, limit: number) {
    const rows = this.db.prepare<[string,number,number], { id: string; seq: number }>(`
      SELECT t.id,(SELECT tr.seq FROM transcript tr WHERE tr.turn=t.id AND tr.kind='event' ORDER BY tr.seq LIMIT 1) AS seq
      FROM turns t WHERE t.session=? AND seq<? ORDER BY seq DESC LIMIT ?
    `).all(session,before,limit+1);
    return { turns: rows.slice(0,limit).map(row => row.id), nextBeforeSeq: rows.length > limit ? rows[limit-1].seq : null };
  }

  outline(session: string) {
    return this.db.prepare(`SELECT tr.turn, tr.at, substr(json_extract(tr.body,'$.text'),1,100) AS text FROM turns t
      JOIN transcript tr ON tr.turn=t.id WHERE t.session=? AND tr.kind='event'
      AND json_extract(tr.body,'$.type')='start' ORDER BY tr.seq`).all(session);
  }
}
