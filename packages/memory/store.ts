import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { sql } from 'drizzle-orm';
import { randomUUID } from 'node:crypto';
import type { ApprovalItem, Event, Message, Mutation, Privacy, Ticket } from '../shared/protocol.js';
import { migrateV2 } from './migration.js';
import { migrateV3 } from './migration-v3.js';
import { migrateV4 } from './migration-v4.js';
import { migrateV5 } from './migration-v5.js';
import { Sessions } from './sessions.js';

export class Store {
  readonly db: Database.Database;
  readonly sessions: Sessions;

  constructor(path: string) {
    this.db = new Database(path);
    this.db.pragma('journal_mode = WAL');
    this.db.pragma('synchronous = FULL');
    this.db.pragma('foreign_keys = ON');
    this.db.pragma('busy_timeout = 5000');
    const version = this.db.pragma('user_version', { simple: true });
    this.sessions = new Sessions(this.db);
    if (![0, 1, 2, 3, 4, 5].includes(Number(version))) {
      this.db.close();
      throw new Error('数据格式版本超出当前网关支持范围');
    }
    const statements = `
      CREATE TABLE IF NOT EXISTS turns (
        id TEXT PRIMARY KEY, session TEXT NOT NULL, status TEXT NOT NULL, privacy TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS transcript (
        seq INTEGER PRIMARY KEY, turn TEXT NOT NULL REFERENCES turns(id),
        kind TEXT NOT NULL, body TEXT NOT NULL, privacy TEXT NOT NULL,
        at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
      );
      CREATE INDEX IF NOT EXISTS turns_session ON turns(session);
      CREATE TABLE IF NOT EXISTS workspace_mutations (
        id TEXT PRIMARY KEY, turn TEXT NOT NULL REFERENCES turns(id),
        path TEXT NOT NULL, beforeHash TEXT, afterHash TEXT NOT NULL, diff TEXT NOT NULL,
        status TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS approval_tickets (
        id TEXT PRIMARY KEY, turn TEXT NOT NULL REFERENCES turns(id)
      );
      CREATE TABLE IF NOT EXISTS approval_items (
        id TEXT PRIMARY KEY, ticket TEXT NOT NULL REFERENCES approval_tickets(id),
        name TEXT NOT NULL, input TEXT NOT NULL, hash TEXT NOT NULL, status TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS outbound_audit (
        seq INTEGER PRIMARY KEY, turn TEXT, kind TEXT NOT NULL, host TEXT NOT NULL,
        privacy TEXT NOT NULL, publicBytes INTEGER NOT NULL, blocked INTEGER NOT NULL
      );
      PRAGMA user_version = 1;
    `.split(';').map(statement => statement.trim()).filter(Boolean);
    try {
      if (version === 0) drizzle(this.db).transaction(tx => {
        for (const statement of statements) tx.run(sql.raw(statement));
      });
      if (Number(version) < 2) migrateV2(this.db);
      if (Number(version) < 3) migrateV3(this.db);
      if (Number(version) < 4) migrateV4(this.db);
      if (Number(version) < 5) migrateV5(this.db);
      this.db.exec(`
        CREATE INDEX IF NOT EXISTS turn_traces_created_at ON turn_traces(created_at);
        CREATE INDEX IF NOT EXISTS usage_ledger_turn_id ON usage_ledger(turn_id);
        CREATE INDEX IF NOT EXISTS approval_tickets_turn ON approval_tickets(turn);
        CREATE INDEX IF NOT EXISTS memories_status_updated_at ON memories(status, updated_at);
      `);
      // Minimal v1 databases can have an incomplete approval schema or no mutations table.
      if (this.db.prepare("SELECT 1 FROM pragma_table_info('approval_items') WHERE name='status'").get()) {
        this.db.exec('CREATE INDEX IF NOT EXISTS approval_items_ticket_status ON approval_items(ticket, status)');
      }
      if (this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='workspace_mutations'").get()) {
        this.db.exec(`
          CREATE INDEX IF NOT EXISTS workspace_mutations_turn ON workspace_mutations(turn);
          CREATE INDEX IF NOT EXISTS workspace_mutations_status ON workspace_mutations(status);
        `);
      }
      const tableColumns = this.db.prepare<[string], { name: string }>('SELECT name FROM pragma_table_info(?)');
      this.transaction(() => {
        const outbox = new Set(tableColumns.all('outbound_outbox').map(row => row.name));
        if (outbox.has('status') && outbox.has('expires_at') && !outbox.has('next_attempt_at')) {
          this.db.exec('ALTER TABLE outbound_outbox ADD COLUMN next_attempt_at INTEGER NOT NULL DEFAULT 0');
        }
      });
      for (const [table, indexes] of [
        ['job_runs', [
          ['job_runs_job_outcome', 'job_id', 'outcome'],
          ['job_runs_job_started', 'job_id', 'started_at DESC'],
        ]],
        ['outbound_outbox', [
          ['outbound_outbox_status_expiry_attempt', 'status', 'expires_at', 'next_attempt_at'],
          ['outbound_outbox_channel_status_created', 'target_channel', 'status', 'created_at DESC'],
        ]],
      ] as const) {
        const columns = new Set(tableColumns.all(table).map(row => row.name));
        for (const [name, ...fields] of indexes) {
          if (fields.every(field => columns.has(field.replace(/ DESC$/, '')))) {
            this.db.exec('CREATE INDEX IF NOT EXISTS ' + name + ' ON ' + table + '(' + fields.join(', ') + ')');
          }
        }
      }
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  transaction<T>(run: () => T): T {
    return this.db.transaction(run).immediate();
  }

  recover() {
    this.transaction(() => {
      this.db.exec(`
        UPDATE approval_items SET status = 'PENDING_VERIFICATION' WHERE status = 'DISPATCHING';
        UPDATE approval_items SET status = 'DENIED' WHERE status IN ('PENDING','APPROVED');
        UPDATE turns SET extract_status = 'pending' WHERE extract_status = 'processing';
        UPDATE job_runs SET outcome = 'failed',finished_at = unixepoch()*1000 WHERE outcome = 'running';
      `);
      const released = this.db.prepare("UPDATE usage_ledger SET status='released' WHERE status='reserved'").run().changes;
      if (released) console.warn(`PepsiDot 重启释放 ${released} 笔未完成的预算冻结`);
      const interrupted = this.db.prepare<[], { id: string }>("SELECT id FROM turns WHERE status = 'running'").all();
      for (const { id } of interrupted) this.finish(String(id), 'interrupted');
    });
  }

  begin(session: string, privacy: Privacy) {
    const id = randomUUID();
    this.db.prepare("INSERT INTO turns(id,session,status,privacy) VALUES (?, ?, 'running', ?)").run(id, session, privacy);
    return id;
  }

  privacy(session: string): Privacy {
    return this.db.prepare<[string], { privacy: Privacy }>("SELECT privacy FROM turns WHERE session = ? AND status = 'running' LIMIT 1")
      .get(session)?.privacy ?? 'PUBLIC';
  }

  taint(turn: string, privacy: Privacy = 'STRICT_LOCAL') {
    this.transaction(() => {
      this.db.prepare('UPDATE turns SET privacy = ? WHERE id = ?').run(privacy, turn);
      this.db.prepare('UPDATE transcript SET privacy = ? WHERE turn = ?').run(privacy, turn);
    });
  }

  append(turn: string, kind: 'event' | 'message', body: Message | Event) {
    this.db.prepare('INSERT INTO transcript (turn, kind, body, privacy) SELECT id, ?, ?, privacy FROM turns WHERE id = ?')
      .run(kind, JSON.stringify(body), turn);
  }

  messages(session: string, privacy: Privacy = 'PUBLIC'): Message[] {
    return this.messageRows(session, privacy).map(row => row.message);
  }

  messageRows(session: string, privacy: Privacy, after = 0) {
    return this.db.prepare<[string, Privacy, number], { seq: number; body: string }>(`
      SELECT tr.seq,tr.body FROM transcript tr JOIN turns t ON t.id = tr.turn
      WHERE t.session = ? AND t.status = 'finished' AND tr.kind = 'message'
        AND (? = 'STRICT_LOCAL' OR t.privacy <> 'STRICT_LOCAL') AND tr.seq > ? ORDER BY tr.seq
    `).all(session, privacy, after).map(row => ({ seq: row.seq, message: JSON.parse(row.body) as Message }));
  }

  events(session: string, query = '', turns?: string[]): Event[] {
    return this.db.prepare<[string, string, string | null, string | null], { body: string; at: string }>(`
      SELECT tr.body,tr.at FROM transcript tr JOIN turns t ON t.id = tr.turn
      WHERE t.session = ? AND tr.kind = 'event' AND instr(tr.body, ?) > 0
        AND (? IS NULL OR t.id IN (SELECT value FROM json_each(?))) ORDER BY tr.seq
    `).all(session, query, turns ? JSON.stringify(turns) : null, turns ? JSON.stringify(turns) : null)
      .map(row => {
        const event = JSON.parse(row.body) as Event;
        if (event.at !== undefined) return event;
        if (event.type === 'done' && event.status === 'interrupted') {
          // Recovery markers retain their legacy enumerable shape for in-process callers.
          return Object.defineProperties(event, {
            at: { value: row.at },
            toJSON: { value: () => ({ ...event, at: row.at }) },
          });
        }
        return { ...event, at: row.at };
      });
  }

  transcript(session: string, query = '') {
    return this.db.prepare<[string, string], { turn: string; kind: string; privacy: Privacy; at: string; body: string }>(`
      SELECT tr.turn, tr.kind, tr.privacy, tr.at, tr.body FROM transcript tr JOIN turns t ON t.id = tr.turn
      WHERE t.session = ? AND instr(tr.body, ?) > 0 ORDER BY tr.seq
    `).all(session, query).map(row => ({ ...row, body: JSON.parse(row.body) }));
  }

  finish(turn: string, status: Extract<Event, { type: 'done' }>['status'], extract = true,
    meta?: Extract<Event, { type: 'done' }>['meta']) {
    const event = { type: 'done', turn, status, ...(meta && { meta }) } as const;
    this.transaction(() => {
      this.db.prepare('UPDATE turns SET status = ?, extract_status = ? WHERE id = ?')
        .run(status, status === 'finished' && extract ? 'pending' : 'skipped', turn);
      this.append(turn, 'event', event);
      this.sessions.finish(turn);
    });
    return event;
  }

  mutation(id: string): Mutation | undefined {
    return this.db.prepare(`
      SELECT id, path, beforeHash, afterHash, diff, status FROM workspace_mutations WHERE id = ?
    `).get(id) as Mutation | undefined;
  }

  mutations(session: string, turns?: string[]): Mutation[] {
    return this.db.prepare(`
      SELECT m.id, m.path, m.beforeHash, m.afterHash, m.diff, m.status FROM workspace_mutations m
      JOIN turns t ON t.id = m.turn WHERE t.session = ? AND (? IS NULL OR t.id IN (SELECT value FROM json_each(?))) ORDER BY m.rowid
    `).all(session, turns ? JSON.stringify(turns) : null, turns ? JSON.stringify(turns) : null) as Mutation[];
  }

  saveMutation(turn: string, mutation: Mutation) {
    this.db.prepare('INSERT INTO workspace_mutations VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(mutation.id, turn, mutation.path, mutation.beforeHash, mutation.afterHash, mutation.diff, mutation.status);
  }

  mutationStatus(id: string, status: Mutation['status']) {
    this.db.prepare('UPDATE workspace_mutations SET status = ? WHERE id = ?').run(status, id);
  }

  ticket(id: string): Ticket | undefined {
    const row = this.db.prepare<[string], { turn: string; expires_at: number }>('SELECT turn, expires_at FROM approval_tickets WHERE id = ?').get(id);
    if (!row) return;
    const items = this.db.prepare<[string], Omit<ApprovalItem, 'input'> & { input: string }>(
      'SELECT id, name, input, hash, status, idempotency_key AS idempotencyKey, result_summary AS resultSummary FROM approval_items WHERE ticket = ? ORDER BY rowid',
    )
      .all(id).map(item => ({ ...item, input: JSON.parse(String(item.input)) }) as ApprovalItem);
    return { id, turn: row.turn, expiresAt: row.expires_at, items };
  }

  tickets(session: string, turns?: string[]): Ticket[] {
    return this.db.prepare<[string, string | null, string | null], { id: string }>(
      'SELECT a.id FROM approval_tickets a JOIN turns t ON t.id = a.turn WHERE t.session = ? AND (? IS NULL OR t.id IN (SELECT value FROM json_each(?))) ORDER BY a.rowid',
    )
      .all(session, turns ? JSON.stringify(turns) : null, turns ? JSON.stringify(turns) : null).map(row => this.ticket(String(row.id))!);
  }

  audit(turn: string | undefined, kind: string, host: string, privacy: Privacy, publicBytes: number, blocked: boolean, mode?: string) {
    this.db.prepare('INSERT INTO outbound_audit (turn, kind, host, privacy, publicBytes, blocked, egress_mode) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(turn ?? null, kind, host, privacy, publicBytes, Number(blocked), mode ?? null);
  }
}
