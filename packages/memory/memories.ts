import { randomUUID } from 'node:crypto';
import { setImmediate } from 'node:timers/promises';
import { load } from 'sqlite-vec';
import { z } from 'zod';
import type { MemoryDraft, MemoryRecord, Privacy } from '../shared/protocol.js';
import type { Scope } from '../router/network.js';
import { higherPrivacy } from '../router/pii.js';
import type { Store } from './store.js';

export const memoryDraft = z.object({
  kind: z.enum(['fact', 'preference', 'episode', 'person', 'todo_context']),
  content: z.string().trim().min(1).max(2000),
  importance: z.number().min(0).max(1).default(0.5),
  privacy_level: z.enum(['PUBLIC', 'STANDARD', 'SENSITIVE', 'STRICT_LOCAL']).default('STANDARD'),
});
export type Embed = (scope: Scope, texts: string[], signal: AbortSignal, purpose: 'document' | 'query') => Promise<number[][]>;

export function tokens(text: string, index = false) {
  const words = text.toLowerCase().match(/\p{Script=Han}+|(?:(?!\p{Script=Han})[\p{L}\p{N}])+/gu) ?? [];
  return words.flatMap(word => {
    if (!/^\p{Script=Han}+$/u.test(word)) return [word];
    const chars = Array.from(word);
    if (chars.length === 1) return chars;
    const pairs = chars.slice(1).map((char, i) => chars[i] + char);
    return index ? [...chars, ...pairs] : pairs;
  });
}
const columns = 'id, kind, content, importance, privacy_level, status, updated_at';
const maxCosineDistance = 0.45;

export function encodeMemory(value: unknown) {
  return '<recalled_memory_data>' + JSON.stringify(value).replaceAll('<', '\\u003c') + '</recalled_memory_data>';
}

export class Memories {
  private embeddingChecked = false;
  private rebuilding?: Promise<void>;
  constructor(private store: Store, private model: string | undefined, private embed?: Embed) {
    load(store.db);
  }

  get(id: string) {
    return this.store.db.prepare<[string], MemoryRecord>(`SELECT ${columns} FROM memories WHERE id = ?`).get(id);
  }

  list(query = '') {
    return query ? this.lexical(query) : this.store.db.prepare<[], MemoryRecord>(
      `SELECT ${columns} FROM memories ORDER BY updated_at DESC`,
    ).all();
  }

  stats() {
    const db = this.store.db;
    const totals = { total: 0, active: 0, superseded: 0, archived: 0 };
    const byKind: Record<string, number> = {};
    const byPrivacy: Record<string, number> = {};
    const rows = db.prepare<[], Pick<MemoryRecord, 'kind' | 'privacy_level' | 'status'> & { count: number }>(`
      SELECT kind, privacy_level, status, count(*) AS count FROM memories GROUP BY kind, privacy_level, status
    `).all();
    for (const { kind, privacy_level, status, count } of rows) {
      totals.total += count;
      totals[status] += count;
      byKind[kind] = (byKind[kind] ?? 0) + count;
      byPrivacy[privacy_level] = (byPrivacy[privacy_level] ?? 0) + count;
    }
    const embeddingModel = this.getMeta('embedding_model') ?? this.model ?? null;
    const embeddingDim = Number(this.getMeta('embedding_dim')) || null;
    const vectorized = db.prepare("SELECT 1 FROM sqlite_master WHERE name='memories_vec'").get()
      ? db.prepare<[], { count: number }>(`
        SELECT count(*) AS count FROM memories_vec v JOIN memories m ON m.id=v.memory_id WHERE m.status='active'
      `).get()!.count : 0;
    return { ...totals, byKind, byPrivacy, embeddingModel, embeddingDim, vectorized, pendingVector: totals.active - vectorized };
  }

  private lexical(query: string) {
    const parts = [...new Set(tokens(query))];
    if (!parts.length) return [];
    const match = parts.map(term => '"' + term + '"').join(' OR ');
    return this.store.db.prepare<[string], MemoryRecord>(`
      SELECT ${columns} FROM memories_fts f JOIN memories m ON m.rowid = f.rowid
      WHERE memories_fts MATCH ? AND m.status = 'active' ORDER BY bm25(memories_fts) LIMIT 30
    `).all(match);
  }

  async vector(scope: Scope, texts: string[], signal: AbortSignal, purpose: 'document' | 'query' = 'document') {
    if (!this.embed || !this.model) return;
    signal.throwIfAborted();
    try {
      const values = await this.embed(scope, texts, signal, purpose);
      signal.throwIfAborted();
      if (!Array.isArray(values) || values.length !== texts.length || !values[0]?.length || values[0].length > 8192 ||
        values.some(row => !Array.isArray(row) || row.length !== values[0].length ||
          row.some(value => !Number.isFinite(value)))) return;
      const dim = values[0].length;
      const model = this.getMeta('embedding_model');
      if (model !== this.model || this.getMeta('embedding_dim') !== String(dim)) {
        this.store.db.transaction(() => {
          this.store.db.exec(`DROP TABLE IF EXISTS memories_vec;
            CREATE VIRTUAL TABLE memories_vec USING vec0(memory_id TEXT PRIMARY KEY,
              embedding FLOAT[${dim}] distance_metric=cosine);`);
          const put = this.store.db.prepare('INSERT OR REPLACE INTO memory_meta VALUES (?,?)');
          put.run('embedding_model', this.model);
          put.run('embedding_dim', String(dim));
        })();
      }
      this.embeddingChecked = true;
      return values;
    } catch {
      signal.throwIfAborted();
      return;
    }
  }

  private getMeta(key: string) {
    return this.store.db.prepare<[string], { value: string }>('SELECT value FROM memory_meta WHERE key = ?').get(key)?.value;
  }

  private putVector(id: string, vector: number[]) {
    if (this.getMeta('embedding_dim') !== String(vector.length)) return;
    this.store.db.prepare('DELETE FROM memories_vec WHERE memory_id = ?').run(id);
    this.store.db.prepare('INSERT INTO memories_vec VALUES (?,?)').run(id, JSON.stringify(vector));
  }

  rebuild(signal: AbortSignal) {
    this.rebuilding ??= Promise.resolve().then(() => this.rebuildBatch(signal))
      .finally(() => { this.rebuilding = undefined; });
    return this.rebuilding;
  }

  private async rebuildBatch(signal: AbortSignal) {
    if (!this.embed || !this.model) return;
    const db = this.store.db;
    let dimension: number | undefined;
    while (!signal.aborted) {
      const missing = this.getMeta('embedding_model') === this.model ?
        'AND id NOT IN (SELECT memory_id FROM memories_vec)' : '';
      const active = `SELECT ${columns} FROM memories WHERE status = 'active'`;
      const batch = db.prepare<[], MemoryRecord>(`${active} ${missing} LIMIT 32`).all();
      if (!batch.length && !this.embeddingChecked) batch.push(...db.prepare<[], MemoryRecord>(`${active} LIMIT 1`).all());
      if (!batch.length) return;
      const privacy = batch.reduce<Privacy>((level, row) =>
        higherPrivacy(level, row.privacy_level === 'STANDARD' ? 'PUBLIC' : row.privacy_level), 'PUBLIC');
      const values = await this.vector({ privacy }, batch.map(row => row.content), signal);
      if (!values || (dimension !== undefined && values[0].length !== dimension)) return;
      dimension = values[0].length;
      this.store.transaction(() => {
        batch.forEach((row, i) => {
          const current = this.get(row.id);
          if (current?.content === row.content && current.privacy_level === row.privacy_level &&
            current.status === 'active') this.putVector(row.id, values[i]);
        });
      });
      await setImmediate();
    }
  }

  async search(query: string, scope: Scope, signal: AbortSignal, upgrade: (privacy: Privacy) => void = () => {},
    touchAccess = true) {
    if (!this.store.db.prepare("SELECT 1 FROM memories WHERE status = 'active' LIMIT 1").get()) return [];
    const embeddings = await this.vector(scope, [query], signal, 'query');
    const nearest = embeddings ? this.store.db.prepare<[string], { memory_id: string; distance: number }>(
      'SELECT memory_id, distance FROM memories_vec WHERE embedding MATCH ? AND k = 30 ORDER BY distance',
    ).all(JSON.stringify(embeddings[0])).filter(row => row.distance <= maxCosineDistance) : [];
    const lexical = this.lexical(query);
    const records = new Map(lexical.map(row => [row.id, row]));
    const missing = nearest.flatMap(({ memory_id }) => records.has(memory_id) ? [] : [memory_id]);
    if (missing.length) {
      const rows = this.store.db.prepare<string[], MemoryRecord>(`
        SELECT ${columns} FROM memories WHERE status = 'active' AND id IN (${missing.map(() => '?').join(',')})
      `).all(...missing);
      for (const row of rows) records.set(row.id, row);
    }
    const scores = new Map<string, number>();
    const bump = (id: string, i: number) => scores.set(id, (scores.get(id) ?? 0) + 1 / (61 + i));
    lexical.forEach((row, i) => bump(row.id, i));
    nearest.forEach((row, i) => bump(row.memory_id, i));
    const now = Date.now();
    const ranked = [...scores].flatMap(([id, rrf]) => {
      const row = records.get(id);
      if (row?.status !== 'active') return [];
      // Normalize each rank contribution to [0, 1] so secondary signals cannot swamp relevance.
      const score = 61 * rrf + 0.005 * row.importance +
        0.003 * Math.exp(-Math.max(0, now - row.updated_at) / (30 * 86_400_000));
      return [{ ...row, score }];
    }).sort((a, b) => b.score - a.score);
    const top = ranked.slice(0, 8);
    if (top.some(row => row.privacy_level === 'STRICT_LOCAL')) upgrade('STRICT_LOCAL');
    else if (top.some(row => row.privacy_level === 'SENSITIVE')) upgrade('SENSITIVE');
    if (touchAccess && top.length) this.store.transaction(() => {
      const hit = this.store.db.prepare('UPDATE memories SET access_count = access_count + 1,last_accessed_at = ? WHERE id = ?');
      for (const row of top) hit.run(now, row.id);
    });
    return top;
  }

  save(draft: MemoryDraft, options: { id?: string; turn?: string; replaces?: string; embedding?: number[] } = {}) {
    const db = this.store.db;
    const now = Date.now();
    return this.store.transaction(() => {
      const duplicate = !options.id && db.prepare<[string, string, string, string], { id: string }>(
        "SELECT id FROM memories WHERE content = ? AND kind = ? AND privacy_level = ? AND status = 'active' ORDER BY id = ?",
      ).get(draft.content, draft.kind, draft.privacy_level, options.replaces ?? '');
      const id = options.id ?? (duplicate ? duplicate.id : randomUUID());
      if (options.id && !this.get(id)) throw new Error('记忆不存在');
      if (!duplicate) db.prepare(`
        INSERT INTO memories (id,kind,content,tokens_cjk,privacy_level,importance,source_turn_id,created_at,updated_at)
        VALUES (?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET kind=excluded.kind,content=excluded.content,
          tokens_cjk=excluded.tokens_cjk,privacy_level=excluded.privacy_level,importance=excluded.importance,updated_at=excluded.updated_at
      `).run(id, draft.kind, draft.content, tokens(draft.content, true).join(' '), draft.privacy_level, draft.importance,
        options.turn ?? null, now, now);
      if (options.embedding) this.putVector(id, options.embedding);
      else if (!duplicate) this.clearVector(id);
      if (options.replaces && options.replaces !== id) {
        db.prepare("UPDATE memories SET status='superseded',superseded_by=?,updated_at=? WHERE id=? AND kind=? AND status='active'")
          .run(id, now, options.replaces, draft.kind);
        if (this.get(options.replaces)?.status === 'superseded') this.clearVector(options.replaces);
      }
      return this.get(id)!;
    });
  }

  private clearVector(id: string) {
    if (this.getMeta('embedding_dim')) this.store.db.prepare('DELETE FROM memories_vec WHERE memory_id = ?').run(id);
  }

  archive(id: string) {
    this.store.db.transaction(() => {
      this.store.db.prepare("UPDATE memories SET status = 'archived',updated_at = ? WHERE id = ?").run(Date.now(), id);
      this.clearVector(id);
    })();
  }
}
