import { createHash, randomUUID } from 'node:crypto';
import { watch, type FSWatcher } from 'node:fs';
import { lstat, readdir, realpath } from 'node:fs/promises';
import { isAbsolute, matchesGlob } from 'node:path';
import { setImmediate as yieldScan } from 'node:timers/promises';
import { load } from 'sqlite-vec';
import { z } from 'zod';
import type { Config } from '../shared/config.js';
import type { Privacy } from '../shared/protocol.js';
import { higherPrivacy } from '../router/pii.js';
import type { Scope } from '../router/network.js';
import { embeddingIdentity } from '../router/embeddings.js';
import { FILE_LIMIT, Workspace } from '../tools/workspace.js';
import { define, type Meta } from '../tools/tools.js';
import { encodeMemory, tokens, type Embed } from './memories.js';
import type { Store } from './store.js';

type Mount = Config['vaults'][number];
type Indexed = { id: string; rel_path: string; mtime_ms: number; sha256: string; privacy_level: Privacy;
  size_bytes: number | null; rules_key: string | null };
type Chunk = { id: string; mount_id: string; rel_path: string; heading: string; content: string; privacy_level: Privacy; };
const projection = 'c.id,f.mount_id,f.rel_path,c.heading,c.content,c.privacy_level';
const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const fileBatchSize = 24;

export function markdownChunks(source: string) {
  const results: { heading: string; content: string }[] = [];
  let heading = '';
  let content: string[] = [];
  let fence: string | undefined;
  const write = () => {
    const chars = Array.from(content.join('\n').trim());
    for (let i = 0; i < chars.length; i += 680) {
      results.push({ heading, content: chars.slice(i, i + 800).join('') });
      if (i + 800 >= chars.length) break;
    }
    content = [];
  };
  for (const line of source.replace(/^\uFEFF?---[^\S\r\n]*\r?\n[\s\S]*?\r?\n---[^\S\r\n]*(?:\r?\n|$)/, '').split(/\r?\n/)) {
    const marker = line.match(/^\s{0,3}(\x60{3,}|~{3,})/);
    if (marker) fence = !fence ? marker[1][0] : fence === marker[1][0] ? undefined : fence;
    const markerHeading = !fence && /^\s{0,3}#{1,6}[ 	]+(.+?)\s*$/.exec(line);
    if (!markerHeading) { content.push(line); continue; }
    write();
    heading = markerHeading[1].replace(/[ 	]+#+$/, '').trim();
  }
  write();
  return results;
}

export class Vaults {
  readonly warnings = new Map<string, string>();
  private mounts = new Map<string, Workspace>();
  private mountKeys = new Map<string, string>();
  private watchers = new Map<string, FSWatcher>();
  private active?: Promise<void>;
  private timer?: ReturnType<typeof setTimeout>;
  private debounce?: ReturnType<typeof setTimeout>;
  private running = false;
  private abort = new AbortController();
  private embeddingModel: string | undefined;

  constructor(private store: Store, private config: Config, private home: string, private embed?: Embed) {
    load(store.db);
    store.db.exec(`CREATE TABLE IF NOT EXISTS vault_file_stats (
      file_id TEXT PRIMARY KEY REFERENCES vault_files(id) ON DELETE CASCADE,
      size_bytes INTEGER NOT NULL,
      rules_key TEXT NOT NULL
    )`);
    this.embeddingModel = embeddingIdentity(config);
  }

  start() {
    if (this.running || this.abort.signal.aborted) return;
    this.running = true;
    void this.poll();
  }

  private async poll() {
    await this.refresh();
    if (this.abort.signal.aborted || !this.config.vaults.length) return;
    const watched = this.config.vaults.every(mount => this.watchers.has(mount.id));
    clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.poll(), watched ? 300_000 : 60_000).unref();
  }

  async close() {
    this.abort.abort();
    clearTimeout(this.timer);
    clearTimeout(this.debounce);
    for (const id of this.watchers.keys()) this.unwatch(id);
    await this.active;
  }

  refresh() {
    if (this.abort.signal.aborted) return Promise.resolve();
    this.active ??= this.update().catch(() => {}).finally(() => { this.active = undefined; });
    return this.active;
  }

  private unwatch(id: string) {
    const watcher = this.watchers.get(id);
    this.watchers.delete(id);
    watcher?.close();
  }

  private watch(id: string, vault: Workspace) {
    if (!this.running || this.abort.signal.aborted || this.watchers.has(id)) return;
    try {
      const watcher = watch(vault.root, { recursive: true, persistent: false }, () => {
        clearTimeout(this.debounce);
        this.debounce = setTimeout(async () => {
          await this.active;
          await this.refresh();
        }, 1_500).unref();
      });
      this.watchers.set(id, watcher);
      watcher.on('error', () => {
        if (this.watchers.get(id) !== watcher) return;
        this.unwatch(id);
        clearTimeout(this.timer);
        if (!this.abort.signal.aborted) this.timer = setTimeout(() => void this.poll(), 60_000).unref();
      });
    } catch { /* Poll when recursive watches are unavailable. */ }
  }

  private async *files(vault: Workspace, mount: Mount) {
    const pending = [{ path: vault.root, rel: '' }];
    const globs = mount.include_globs.map(glob => glob.toLowerCase());
    let visited = 0;
    while (pending.length) {
      this.abort.signal.throwIfAborted();
      const { path, rel } = pending.pop()!;
      let entries;
      try {
        if (await realpath(path) !== path || !(await lstat(path)).isDirectory()) {
          throw new Error('Vault 目录已变化');
        }
        entries = await readdir(path, { withFileTypes: true });
      } catch (error) {
        if (!rel || (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        continue;
      }
      for (const entry of entries) {
        if (++visited % fileBatchSize === 0) await yieldScan();
        this.abort.signal.throwIfAborted();
        if (!entry.isDirectory() && !entry.isFile()) continue;
        const child = vault.scanChild(path, entry.name);
        if (!child) continue;
        const relative = rel ? rel + '/' + entry.name : entry.name;
        if (entry.isDirectory()) pending.push({ path: child, rel: relative });
        else if (/\.(md|markdown)$/i.test(relative) && globs.some(glob => matchesGlob(relative.toLowerCase(), glob))) {
          yield { path: child, rel: relative };
        }
      }
    }
  }

  private async updateFiles(mount: Mount, vault: Workspace) {
    const db = this.store.db;
    const prior = db.prepare<[string], Indexed>(`SELECT f.id,rel_path,mtime_ms,sha256,privacy_level,size_bytes,rules_key
      FROM vault_files f LEFT JOIN vault_file_stats s ON s.file_id=f.id WHERE f.mount_id=?`)
      .all(mount.id);
    const old = new Map(prior.map(row => [row.rel_path,row]));
    const rules = JSON.stringify([vault.root,mount.privacy,this.config.privacy_rules,this.config.privacy_rules_sensitive]);
    const rulesKey = hash(Buffer.from(rules));
    const stats = db.prepare('INSERT OR REPLACE INTO vault_file_stats VALUES (?, ?, ?)');
    const updateMtime = db.prepare('UPDATE vault_files SET mtime_ms=? WHERE id=?');
    const upsertFile = db.prepare(`INSERT INTO vault_files VALUES(?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET
      mtime_ms=excluded.mtime_ms,sha256=excluded.sha256,privacy_level=excluded.privacy_level,indexed_at=excluded.indexed_at`);
    const insertChunk = db.prepare('INSERT INTO vault_chunks VALUES(?,?,?,?,?,?,?)');
    const batch: (() => void)[] = [];
    const flush = () => {
      this.abort.signal.throwIfAborted();
      if (batch.length) this.store.transaction(() => { for (const write of batch) write(); });
      batch.length = 0;
    };
    for await (const { rel, path } of this.files(vault, mount)) {
      const row = old.get(rel);
      let bytes: Buffer | null;
      let mtime: number;
      let size: number;
      try {
        const before = await lstat(path);
        if (!before.isFile() || before.nlink !== 1 || before.size > FILE_LIMIT) continue;
        mtime = before.mtimeMs;
        size = before.size;
        if (row?.mtime_ms === mtime && row.size_bytes === size && row.rules_key === rulesKey) {
          old.delete(rel);
          continue;
        }
        bytes = await vault.readOptional(path, { before, signal: this.abort.signal });
        if (!bytes) continue;
      } catch { continue; }
      old.delete(rel);
      const floor: Privacy = mount.privacy === 'STANDARD' ? 'PUBLIC' : mount.privacy;
      const pathPrivacy = vault.isPrivate(rel) ? 'STRICT_LOCAL' : vault.isSensitive(rel) ? 'SENSITIVE' : 'PUBLIC';
      const body = bytes.toString('utf8');
      const privacy = higherPrivacy(higherPrivacy(floor,pathPrivacy),
        vault.isPrivate(rel,body) ? 'STRICT_LOCAL' : vault.isSensitive(rel,body) ? 'SENSITIVE' : 'PUBLIC');
      const sha = hash(bytes);
      if (row?.sha256 === sha && row.privacy_level === privacy) {
        batch.push(() => {
          if (mtime !== row.mtime_ms) updateMtime.run(mtime,row.id);
          stats.run(row.id, size, rulesKey);
        });
      } else {
        const id = row?.id ?? randomUUID();
        const chunks = markdownChunks(body).map(({ heading, content }, index) =>
          [randomUUID(), id, index, heading, content, tokens(heading + ' ' + content, true).join(' '), privacy] as const);
        batch.push(() => {
          if (row) this.deleteChunks(id);
          upsertFile.run(id,mount.id,rel,mtime,sha,privacy,Date.now());
          stats.run(id, size, rulesKey);
          for (const chunk of chunks) insertChunk.run(...chunk);
        });
      }
      if (batch.length === fileBatchSize) flush();
    }
    flush();
    if (old.size) await this.removeFiles(old.values());
  }

  private async removeFiles(rows: Iterable<{ id: string }>) {
    const remove = this.store.db.prepare('DELETE FROM vault_files WHERE id=?');
    const batch: string[] = [];
    const flush = () => {
      this.abort.signal.throwIfAborted();
      this.store.transaction(() => {
        for (const id of batch) {
          this.deleteChunks(id);
          remove.run(id);
        }
      });
      batch.length = 0;
    };
    for (const { id } of rows) {
      batch.push(id);
      if (batch.length === fileBatchSize) {
        flush();
        await yieldScan();
      }
    }
    if (batch.length) flush();
  }

  private hasVectors() {
    return !!this.store.db.prepare("SELECT 1 FROM sqlite_master WHERE name='vault_chunks_vec'").get();
  }

  private vectorSignature() {
    return this.store.db.prepare<[],{value:string}>("SELECT value FROM memory_meta WHERE key='vault_embedding'").get()?.value;
  }

  private usableVectors() {
    if (!this.embeddingModel || !this.hasVectors()) return false;
    const signature = this.vectorSignature();
    return signature?.slice(0, signature.lastIndexOf(':')) === this.embeddingModel;
  }

  private deleteChunks(id: string) {
    if (this.hasVectors()) this.store.db.prepare('DELETE FROM vault_chunks_vec WHERE chunk_id IN (SELECT id FROM vault_chunks WHERE file_id=?)').run(id);
    this.store.db.prepare('DELETE FROM vault_chunks WHERE file_id=?').run(id);
  }

  private async update() {
    if (this.abort.signal.aborted) return;
    const db = this.store.db;
    const configured = this.config.vaults.map(mount => mount.id);
    const stale = db.prepare<[string],{ id: string }>(`
      SELECT id FROM vault_files WHERE mount_id NOT IN (SELECT value FROM json_each(?))
    `).all(JSON.stringify(configured));
    for (const id of this.mountKeys.keys()) if (!configured.includes(id)) {
      this.mounts.delete(id);
      this.mountKeys.delete(id);
      this.unwatch(id);
    }
    for (const id of this.warnings.keys()) if (!configured.includes(id)) this.warnings.delete(id);
    if (stale.length) await this.removeFiles(stale);
    for (const mount of this.config.vaults) {
      if (this.abort.signal.aborted) return;
      try {
        if (!isAbsolute(mount.path)) throw new Error('Vault 路径需调整');
        const root = await realpath(mount.path);
        const cached = this.mounts.get(mount.id);
        const key = JSON.stringify([mount.path, this.config.privacy_rules, this.config.privacy_rules_sensitive]);
        const vault = cached?.root === root && this.mountKeys.get(mount.id) === key ? cached :
          new Workspace(root,this.config.privacy_rules,this.home,this.config.privacy_rules_sensitive);
        if (vault !== cached) {
          this.mounts.delete(mount.id);
          if (cached?.root !== root) this.unwatch(mount.id);
        }
        this.watch(mount.id, vault);
        await this.updateFiles(mount,vault);
        this.mounts.set(mount.id,vault);
        this.mountKeys.set(mount.id,key);
        this.warnings.delete(mount.id);
      } catch {
        if (this.abort.signal.aborted) return;
        this.unwatch(mount.id);
        this.mounts.delete(mount.id);
        this.mountKeys.delete(mount.id);
        if (!this.warnings.has(mount.id)) console.warn(`PepsiDot 无法索引 Vault ${mount.id}：${mount.path}`);
        this.warnings.set(mount.id,mount.path);
      }
    }
    if (!this.embed || !this.embeddingModel || !this.mounts.size) return;
    const mounted = JSON.stringify([...this.mounts.keys()]);
    let dimension: number | undefined;
    let cursor = 0;
    while (!this.abort.signal.aborted) {
      const reusable = this.usableVectors();
      const missing = reusable ? 'AND c.id NOT IN (SELECT chunk_id FROM vault_chunks_vec)' : '';
      const batch = db.prepare<[number, string], Chunk & { rowid: number }>(`
        SELECT ${projection},c.rowid AS rowid FROM vault_chunks c JOIN vault_files f ON f.id=c.file_id
        WHERE c.rowid>? AND f.mount_id IN (SELECT value FROM json_each(?)) ${missing} ORDER BY c.rowid LIMIT 16
      `).all(cursor, mounted);
      if (!batch.length) return;
      const privacy = batch.reduce<Privacy>((level, row) => higherPrivacy(level,row.privacy_level),'PUBLIC');
      let values: number[][];
      try { values = await this.embed({ privacy }, batch.map(row => row.content), this.abort.signal,'document'); }
      catch { return; }
      const dim = values[0]?.length;
      if (this.abort.signal.aborted || !Array.isArray(values) || !dim || dim > 8192 || values.length !== batch.length ||
        (dimension !== undefined && dimension !== dim) ||
        values.some(row => !Array.isArray(row) || row.length !== dim || row.some(number => !Number.isFinite(number)))) return;
      dimension = dim;
      const key = this.embeddingModel + ':' + dim;
      const reset = this.vectorSignature() !== key;
      this.store.transaction(() => {
        const current = this.vectorSignature();
        if (!this.hasVectors() || current !== key) {
          db.exec(`DROP TABLE IF EXISTS vault_chunks_vec;
            CREATE VIRTUAL TABLE vault_chunks_vec USING vec0(chunk_id TEXT PRIMARY KEY, embedding FLOAT[${dim}] distance_metric=cosine)`);
          db.prepare("INSERT OR REPLACE INTO memory_meta VALUES ('vault_embedding',?)").run(key);
        }
        const insert = db.prepare('INSERT INTO vault_chunks_vec VALUES (?,?)');
        const exists = db.prepare('SELECT 1 FROM vault_chunks WHERE id=?');
        const remove = db.prepare('DELETE FROM vault_chunks_vec WHERE chunk_id=?');
        batch.forEach((row,index) => {
          if (!exists.get(row.id)) return;
          remove.run(row.id);
          insert.run(row.id,JSON.stringify(values[index]));
        });
      });
      // A dimension change deletes vectors skipped before the first unembedded row.
      cursor = reusable && reset ? 0 : batch.at(-1)!.rowid;
    }
  }

  async search(query: string, scope: Scope, signal: AbortSignal, upgrade: (privacy: Privacy)=>void) {
    const db = this.store.db;
    let nearest: { chunk_id: string; distance: number }[] = [];
    if (this.embed && this.mounts.size && this.usableVectors()) try {
      const [vector] = await this.embed(scope,[query],signal,'query');
      signal.throwIfAborted();
      const signature = this.vectorSignature();
      const dimension = Number(signature?.slice((signature.lastIndexOf(':') ?? -1) + 1));
      if (!Array.isArray(vector) || !dimension || vector.length !== dimension ||
        vector.some(number => !Number.isFinite(number))) throw new Error('Vault Embedding 返回了无效的向量');
      nearest = db.prepare<[string],{chunk_id:string;distance:number}>(
        'SELECT chunk_id,distance FROM vault_chunks_vec WHERE embedding MATCH ? AND k=30 ORDER BY distance',
      ).all(JSON.stringify(vector)).filter(row => row.distance <= 0.45);
    } catch { signal.throwIfAborted(); }

    const words = [...new Set(tokens(query))];
    const exact = words.length ? db.prepare<[string],Chunk>(`SELECT ${projection} FROM vault_chunks_fts
      JOIN vault_chunks c ON c.rowid=vault_chunks_fts.rowid JOIN vault_files f ON f.id=c.file_id
      WHERE vault_chunks_fts MATCH ? ORDER BY bm25(vault_chunks_fts) LIMIT 30`).all(words.map(word=>'"'+word+'"').join(' OR ')) : [];
    const ranks = new Map<string,{chunk:Chunk; score:number}>();
    const rank = (row: Chunk, index: number) => {
      if (!this.mounts.has(row.mount_id)) return;
      ranks.set(row.id,{chunk:row,score:(ranks.get(row.id)?.score ?? 0)+1/(61+index)});
    };
    exact.forEach(rank);
    if (nearest.length) {
      const rows = db.prepare<string[], Chunk>(`
        SELECT ${projection} FROM vault_chunks c JOIN vault_files f ON f.id=c.file_id WHERE c.id IN (${nearest.map(() => '?').join(',')})
      `).all(...nearest.map(row => row.chunk_id));
      const chunks = new Map(rows.map(row => [row.id, row]));
      nearest.forEach((row, index) => {
        const chunk = chunks.get(row.chunk_id);
        if (chunk) rank(chunk, index);
      });
    }
    return [...ranks.values()].sort((a,b)=>b.score-a.score).slice(0,6).map(({chunk}) => {
      upgrade(chunk.privacy_level);
      return this.citation(chunk);
    });
  }

  private citation(chunk: Chunk) {
    return { reference: `${chunk.mount_id}:${chunk.rel_path}${chunk.heading ? '#' + chunk.heading : ''}`,
      text: chunk.content, privacy: chunk.privacy_level };
  }

  tools() {
    const upgrade = (meta: Meta) => (privacy: Privacy) => {
      if (privacy === 'STRICT_LOCAL') meta.taint();
      if (privacy === 'SENSITIVE') meta.sensitive?.();
    };
    return {
      vault_search: define('搜索挂载的只读 Markdown 知识库，引用结果中的 reference',
        z.object({query:z.string().min(1).max(2000)}),'L0',true,async ({query},meta)=>
          encodeMemory(await this.search(query,meta.scope,meta.signal,upgrade(meta)))),
      vault_read: define('通过 vault_id:rel/path.md#Heading 引用读取只读知识库切片',
        z.object({reference:z.string().min(3).max(1200)}),'L0',true,({reference},meta)=>{
          const match = /^([^:]+):([^#]+)(?:#(.+))?$/.exec(reference);
          if (!match || !this.mounts.has(match[1])) throw new Error('Vault 不可用或引用无效');
          const rows = this.store.db.prepare<[string,string,string,string],Chunk>(`
            SELECT ${projection} FROM vault_chunks c JOIN vault_files f ON f.id=c.file_id
            WHERE f.mount_id=? AND f.rel_path=? AND (?='' OR c.heading=?) ORDER BY c.chunk_index LIMIT 16
          `).all(match[1],match[2],match[3] ?? '',match[3] ?? '');
          if (!rows.length) throw new Error('找不到 Vault 引用');
          rows.forEach(row=>upgrade(meta)(row.privacy_level));
          return encodeMemory(rows.map(row=>this.citation(row)));
        }),
    };
  }
}
