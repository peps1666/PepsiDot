import {
  closeSync, constants, existsSync, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync,
  readdirSync, readSync, realpathSync, renameSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { basename, dirname, extname, isAbsolute, join, matchesGlob, relative, resolve, sep, win32 } from 'node:path';
import { createTwoFilesPatch } from 'diff';
import { parse } from 'yaml';
import type { Store } from '../memory/store.js';
import type { Conflict, Mutation } from '../shared/protocol.js';

export const FILE_LIMIT = 512 * 1024;
const hash = (body: Uint8Array) => createHash('sha256').update(body).digest('hex');
const isMissing = (error: unknown) => (error as NodeJS.ErrnoException).code === 'ENOENT';
const within = (root: string, path: string) => {
  const offset = relative(root, path);
  return offset !== '..' && !offset.startsWith('..' + sep) && !isAbsolute(offset);
};
const blocked = /^(?:\.(?:env(?:\..*)?|ssh|aws|gnupg|pepsidot|git|npmrc|netrc|docker|kube)|(?:ntuser\.dat|id_(?:rsa|ed25519|ecdsa|dsa))|.*\.(?:pem|key|pfx|p12))$/i;
const skipped = /^(?:\.git|node_modules|dist|\.pepsidot-.*\.tmp)$/i;
const frontmatter = /^\uFEFF?---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/;

export function markedPrivate(text: string): boolean {
  const front = text.match(frontmatter);
  if (!front) return /^\uFEFF?---[ \t]*\r?\n/.test(text) && /strict[_ -]local/i.test(text);
  try {
    return String(parse(front[1])?.privacy).toLowerCase() === 'strict_local';
  } catch {
    return true;
  }
}

export class Workspace {
  readonly root: string;
  private readonly protectedPaths: string[];

  constructor(root: string, private readonly rules: string[], home: string, private readonly sensitiveRules: string[] = [],
    readOnlyMounts: string[] = []) {
    this.root = realpathSync(root);
    const dataHome = realpathSync(home);
    if (!relative(dataHome, this.root) || ['data', 'skills', 'logs'].some(name => within(join(dataHome, name), this.root))) {
      throw new Error('工作区与内部数据目录重叠');
    }
    this.protectedPaths = ['config.yaml', 'SOUL.md', 'USER.md', 'HEARTBEAT.md', 'data', 'skills', 'logs']
      .map(name => join(dataHome, name));
    for (const mount of readOnlyMounts) this.protectedPaths.push(existsSync(mount) ? realpathSync(mount) : resolve(mount));
  }

  resolve(input: string, allowMissing = false): string {
    const pieces = input === '.' ? [] : input.split(/[\\/]/);
    if (pieces.some(part => !part || part === '.' || part === '..' ||
      /[:*?"<>|\x00-\x1f]|[. ]$|~\d/i.test(part) ||
      /^(?:con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(?:\.|$)/i.test(part) || blocked.test(part))) {
      throw new Error('L3 路径沙箱拦截');
    }
    let path = this.root;
    if (this.protectedPaths.some(root => within(root, path))) throw new Error('L3 路径沙箱拦截');
    let missing = false;
    for (const piece of pieces) {
      path = join(path, piece);
      if (this.protectedPaths.some(protectedPath => within(protectedPath, path))) {
        throw new Error('L3 路径沙箱拦截');
      }
      if (missing) continue;
      let stat;
      try {
        stat = lstatSync(path);
      } catch (error) {
        if (isMissing(error) && allowMissing) {
          missing = true;
          continue;
        }
        throw error;
      }
      if (stat.isSymbolicLink() || !within(this.root, realpathSync(path)) ||
        (!stat.isFile() && !stat.isDirectory()) || (stat.isFile() && stat.nlink !== 1)) {
        throw new Error('L3 路径沙箱拦截');
      }
    }
    return path;
  }

  createParents(input: string) {
    const target = this.resolve(input, true);
    const parents = relative(this.root, dirname(target)).split(sep);
    if (target === this.root || !parents[0]) return;
    for (let i = 1; i <= parents.length; i++) {
      const path = parents.slice(0, i).join(sep);
      try { mkdirSync(this.resolve(path, true)); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        if (!lstatSync(this.resolve(path)).isDirectory()) throw new Error('工作区父路径不是目录');
      }
    }
  }

  readOptional(input: string, prefix?: number): Buffer | null {
    const path = this.resolve(input, true);
    const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0);
    let fd;
    try {
      fd = openSync(path, flags);
    } catch (error) {
      if (isMissing(error)) return null;
      throw error;
    }
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.nlink !== 1 || (prefix === undefined && stat.size > FILE_LIMIT)) {
        throw new Error('仅支持单链接、512 KiB 以内的普通文件');
      }
      if (prefix !== undefined) {
        const head = Buffer.alloc(Math.min(prefix, stat.size));
        return head.subarray(0, readSync(fd, head, 0, head.length, 0));
      }
      const body = readFileSync(fd);
      if (body.length > FILE_LIMIT) throw new Error('文件超过 512 KiB');
      return body;
    } finally {
      closeSync(fd);
    }
  }

  isPrivate(input: string, body?: string): boolean {
    const path = relative(this.root, resolve(this.root, input)).replaceAll(sep, '/');
    return this.rules.some(rule => matchesGlob(path.toLowerCase(), rule.toLowerCase()) ||
      matchesGlob(path.toLowerCase() + '/', rule.toLowerCase())) || (body !== undefined && markedPrivate(body));
  }

  list(input: string) {
    return readdirSync(this.resolve(input), { withFileTypes: true }).flatMap(entry => {
      const path = input === '.' ? entry.name : `${input}/${entry.name}`;
      try {
        this.resolve(path);
        return [{ name: entry.name, directory: entry.isDirectory() }];
      } catch {
        return [];
      }
    });
  }

  *walkFiles(input = '.'): Generator<string> {
    const target = this.resolve(input);
    const start = relative(this.root, target).replaceAll(sep, '/') || '.';
    if (start.split('/').some(part => skipped.test(part))) return;
    if (lstatSync(target).isFile()) {
      yield start;
      return;
    }
    const pending = [start];
    while (pending.length) {
      const folder = pending.pop()!;
      let entries: ReturnType<Workspace['list']>;
      try { entries = this.list(folder); }
      catch (error) {
        if (folder === start) throw error;
        continue;
      }
      for (const { name, directory } of entries) {
        if (skipped.test(name)) continue;
        const path = folder === '.' ? name : folder + '/' + name;
        if (directory) pending.push(path);
        else yield path;
      }
    }
  }

  listFiles(query?: string, limit = 200): string[] {
    const match = (query ?? '').replaceAll('\\', '/').toLowerCase();
    const paths: string[] = [];
    if (limit <= 0) return paths;
    for (const path of this.walkFiles()) {
      if (!path.toLowerCase().includes(match)) continue;
      paths.push(path);
      if (paths.length >= limit) break;
    }
    return paths;
  }

  saveInboxFile(filename: string, bytes: Buffer): string {
    if (bytes.length > FILE_LIMIT) throw new Error('文件超过 512 KiB');
    const original = win32.basename(filename).replace(/[. ]+$/, '');
    const extension = extname(original);
    if (/\.(?:pem|key|pfx|p12)$/i.test(original)) throw new Error('禁止上传密钥文件');
    const clean = (value: string) => value.replace(/[^\p{L}\p{N}_.-]/gu, '_');
    const stem = clean(original.slice(0, original.length - extension.length)).replace(/^[.-]+/, '');
    let name = (Array.from(stem).slice(0, 48).join('') || 'attachment') + clean(extension).slice(0, 24);
    if (blocked.test(name) || /^(?:con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(?:\.|$)/i.test(name)) name = '_' + name;
    const date = new Date().toISOString().slice(0, 10).replaceAll('-', '');
    const folder = 'inbox/' + date;
    let path = folder + '/' + name;
    while (existsSync(this.resolve(path, true))) path = folder + '/' + randomUUID() + '-' + name;
    this.createParents(path);
    atomicWrite(this.resolve(path, true), bytes, () => {
      if (existsSync(this.resolve(path, true))) throw new Error('上传目标已存在');
    });
    return path;
  }

  referencesPrivate(text: string): boolean {
    return this.references(text, (path, text) => this.isPrivate(path, text));
  }

  isSensitive(path: string, text = '') {
    const normalized = relative(this.root, resolve(this.root, path)).replaceAll(sep, '/').toLowerCase();
    return this.sensitiveRules.some(rule => matchesGlob(normalized, rule.toLowerCase()) ||
      matchesGlob(normalized + '/', rule.toLowerCase())) || markedSensitive(text);
  }

  referencesSensitive(text: string) {
    return this.references(text, (path, body) => this.isSensitive(path, body));
  }

  private references(text: string, match: (path: string, text: string) => boolean): boolean {
    const paths = (text.match(/[`"“][^`"”\r\n]+[`"”]|[\p{L}\p{N}_./\\-]+\.[A-Za-z0-9]+/gu) ?? [])
      .flatMap(value => {
        const name = value.replace(/^[`"“]|[`"”]$/g, '');
        const chars = Array.from(name);
        // Chinese instructions may adjoin a filename without a separating space.
        return [name, ...chars.slice(0, 24).flatMap((char, index) => /\p{Script=Han}/u.test(char) ?
          [chars.slice(index + 1).join('')] : [])];
      });
    return paths.some(path => {
      try {
        const body = this.readOptional(path, 16_384);
        return body !== null && match(path, body.toString('utf8'));
      } catch { return false; }
    });
  }
}

export function markedSensitive(text: string) {
  const front = text.match(frontmatter);
  if (!front) return false;
  try { return String(parse(front[1])?.privacy).toLowerCase() === 'sensitive'; }
  catch { return false; }
}

export function atomicWrite(path: string, body: Buffer | string, verify = () => {}) {
  const temp = join(dirname(path), `.pepsidot-${randomUUID()}.tmp`);
  const fd = openSync(temp, 'wx', 0o600);
  let written = false;
  let renamed = false;
  try {
    try {
      writeFileSync(fd, body);
      fsyncSync(fd);
      written = true;
    } finally {
      try { closeSync(fd); }
      catch (error) { if (written) throw error; }
    }
    let pause: Int32Array | undefined;
    for (let attempt = 0; ; attempt++) {
      verify();
      try {
        renameSync(temp, path);
        renamed = true;
        break;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (process.platform !== 'win32' || attempt >= 3 || (code !== 'EPERM' && code !== 'EBUSY')) throw error;
        pause ??= new Int32Array(new SharedArrayBuffer(4));
        Atomics.wait(pause, 0, 0, 10 * (attempt + 1));
      }
    }
  } finally {
    if (!renamed) try { unlinkSync(temp); } catch { /* Preserve the write error. */ }
  }
}

export class WorkspaceMutationJournal {
  constructor(private store: Store, private workspace: Workspace, private snapshotDir: string, private trash: string) {}

  private snapshot(body: Buffer) {
    const key = hash(body);
    const path = join(this.snapshotDir, key);
    if (!existsSync(path)) atomicWrite(path, body);
    return key;
  }

  private load(key: string) {
    const body = readFileSync(join(this.snapshotDir, key));
    if (hash(body) !== key) throw new Error('快照校验失败');
    return body;
  }

  write(turn: string, input: string, before: Buffer | null, body: string): Mutation {
    const after = Buffer.from(body);
    if (after.length > FILE_LIMIT) throw new Error('文件超过 512 KiB');
    const diskPath = this.workspace.resolve(input, true);
    const path = relative(this.workspace.root, diskPath).replaceAll(sep, '/');
    const mutation: Mutation = {
      id: randomUUID(), path, beforeHash: before === null ? null : this.snapshot(before),
      afterHash: this.snapshot(after),
      diff: createTwoFilesPatch(before === null ? '/dev/null' : `a/${path}`, `b/${path}`,
        before?.toString('utf8') ?? '', body, '', ''),
      status: 'writing',
    };
    this.store.saveMutation(turn, mutation);
    try {
      this.workspace.createParents(path);
      atomicWrite(this.workspace.resolve(path, true), after, () => this.verify(path, mutation.beforeHash));
    } catch (error) {
      this.store.mutationStatus(mutation.id, 'failed');
      throw error;
    }
    mutation.status = 'applied';
    this.store.mutationStatus(mutation.id, mutation.status);
    return mutation;
  }

  private verify(path: string, expected: string | null) {
    const current = this.workspace.readOptional(path);
    if ((current === null ? null : hash(current)) !== expected) throw new Error('磁盘文件已变化，操作已拦截');
  }

  recover() {
    const rows = this.store.db.prepare<[], { id: string }>(
      "SELECT id FROM workspace_mutations WHERE status IN ('writing', 'undoing')",
    ).all();
    for (const row of rows) {
      const mutation = this.store.mutation(String(row.id))!;
      try {
        const body = this.workspace.readOptional(mutation.path);
        const current = body === null ? null : hash(body);
        const wasWriting = mutation.status === 'writing';
        const status = current === mutation.afterHash ? 'applied' :
          current === mutation.beforeHash ? wasWriting ? 'failed' : 'undone' : 'uncertain';
        this.store.mutationStatus(mutation.id, status);
      } catch {
        this.store.mutationStatus(mutation.id, 'uncertain');
      }
    }
  }

  undo(id: string): { mutation: Mutation } | { conflict: Conflict } {
    const claim = this.store.db.prepare("UPDATE workspace_mutations SET status='undoing' WHERE id=? AND status='applied'");
    if (!claim.run(id).changes) throw new Error('该改动无法撤销');
    let status: 'applied' | 'undone' = 'applied';
    try {
      const mutation = this.store.mutation(id)!;
      const diskPath = this.workspace.resolve(mutation.path, true);
      const current = this.workspace.readOptional(mutation.path);
      const before = mutation.beforeHash === null ? null : this.load(mutation.beforeHash);
      if (current === null || hash(current) !== mutation.afterHash) {
        return { conflict: {
          before: before?.toString('utf8') ?? null,
          after: this.load(mutation.afterHash).toString('utf8'),
          current: current?.toString('utf8') ?? null,
        } };
      }
      const verify = () => this.verify(mutation.path, mutation.afterHash);
      if (before === null) {
        // The workspace and the trash directory may be on different disks.
        atomicWrite(join(this.trash, mutation.id + '-' + basename(diskPath)), current);
        verify();
        unlinkSync(diskPath);
      } else {
        atomicWrite(diskPath, before, verify);
      }
      mutation.status = status = 'undone';
      return { mutation };
    } finally {
      this.store.mutationStatus(id, status);
    }
  }
}
