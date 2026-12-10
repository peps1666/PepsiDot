import {
  closeSync, constants, copyFileSync, existsSync, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync,
  readdirSync, readSync, realpathSync, renameSync, unlinkSync, writeFileSync, type Stats,
} from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { basename, dirname, extname, isAbsolute, join, matchesGlob, relative, resolve, sep, win32 } from 'node:path';
import { createTwoFilesPatch } from 'diff';
import { parse } from 'yaml';
import type { Store } from '../memory/store.js';
import type { Conflict, Mutation } from '../shared/protocol.js';

export const FILE_LIMIT = 512 * 1024;
const hash = (body: Uint8Array) => createHash('sha256').update(body).digest('hex');
const isMissing = (error: unknown) => (error as NodeJS.ErrnoException).code === 'ENOENT';
const readFlags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0);
const within = (root: string, path: string) => {
  const offset = relative(root, path);
  return offset !== '..' && !offset.startsWith('..' + sep) && !isAbsolute(offset);
};
const blocked = /^(?:\.(?:env(?:\..*)?|ssh|aws|gnupg|pepsidot|git|npmrc|netrc|docker|kube)|(?:ntuser\.dat|id_(?:rsa|ed25519|ecdsa|dsa))|.*\.(?:pem|key|pfx|p12))$/i;
const invalidName = (part: string) => !part || part === '.' || part === '..' ||
  /[\\/:*?"<>|\x00-\x1f]|[. ]$|~\d/i.test(part) ||
  /^(?:con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(?:\.|$)/i.test(part) || blocked.test(part);
const skipped = /^(?:\.git|node_modules|dist|\.pepsidot-.*\.tmp)$/i;
const frontmatter = /^\uFEFF?---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/;
type ScanRead = { before: Stats; signal: AbortSignal };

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
    if (pieces.some(invalidName)) {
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

  // Lexical checks for entries from an already validated directory. The walker
  // still has to lstat and canonicalize each entry before opening or descending.
  scanChild(directory: string, name: string) {
    if (invalidName(name) || !within(this.root, directory)) return;
    const path = join(directory, name);
    if (!this.protectedPaths.some(root => within(root, path))) return path;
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

  readOptional(input: string, prefix?: number): Buffer | null;
  readOptional(input: string, scan: ScanRead): Promise<Buffer | null>;
  readOptional(input: string, prefix?: number | ScanRead): Buffer | null | Promise<Buffer | null> {
    if (typeof prefix === 'object') return this.readScanned(input, prefix);
    const path = this.resolve(input, true);
    let fd;
    try {
      fd = openSync(path, readFlags);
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

  // The scan passes a path and lstat from its validated directory walk.
  // Open the file directly and verify its identity before and after reading.
  private async readScanned(path: string, { before, signal }: ScanRead) {
    signal.throwIfAborted();
    if (!before.isFile() || before.nlink !== 1 || before.size > FILE_LIMIT ||
      !within(this.root, path) || relative(this.root, path).split(sep).some(invalidName) ||
      this.protectedPaths.some(root => within(root, path))) return null;
    const same = (stat: Stats) => stat.isFile() && stat.nlink === 1 && before.dev === stat.dev &&
      before.ino === stat.ino && before.size === stat.size && before.mtimeMs === stat.mtimeMs;
    const file = await open(path, readFlags | (constants.O_NONBLOCK ?? 0));
    try {
      if (!same(await file.stat()) || await realpath(path) !== path) return null;
      const bytes = Buffer.alloc(before.size);
      let offset = 0;
      while (offset < bytes.length) {
        signal.throwIfAborted();
        const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset);
        if (!bytesRead) return null;
        offset += bytesRead;
      }
      return same(await file.stat()) && same(await lstat(path)) ? bytes : null;
    } finally { await file.close(); }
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
    const pending = [{ path: start, directory: true }];
    while (pending.length) {
      const { path: folder, directory } = pending.pop()!;
      if (!directory) {
        yield folder;
        continue;
      }
      let entries: ReturnType<Workspace['list']>;
      try { entries = this.list(folder); }
      catch (error) {
        if (folder === start) throw error;
        continue;
      }
      const children = entries.filter(({ name }) => !skipped.test(name)).map(entry => ({
        path: folder === '.' ? entry.name : folder + '/' + entry.name,
        directory: entry.directory,
        order: entry.name + (entry.directory ? '/' : ''),
      }));
      children.sort((left, right) => left.order > right.order ? -1 : Number(left.order < right.order));
      for (const child of children) {
        pending.push(child);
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

export function atomicWrite(path: string, body: Buffer | string, verify = () => {}, exclusive = false) {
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
        if (exclusive) linkSync(temp, path);
        else renameSync(temp, path);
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
    if (exclusive || !renamed) try { unlinkSync(temp); } catch { /* Best effort cleanup. */ }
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

  private trashPath(mutation: Mutation) {
    return join(this.trash, mutation.id + '-' + basename(mutation.path));
  }

  remove(turn: string, input: string): Mutation {
    const diskPath = this.workspace.resolve(input);
    const path = relative(this.workspace.root, diskPath).replaceAll(sep, '/');
    const before = this.deletionSource(diskPath);
    const body = before.bytes;
    const text = body?.toString('utf8');
    const isText = body && text !== undefined && !text.includes('\0') && Buffer.from(text).equals(body);
    const mutation: Mutation = {
      id: randomUUID(), path, beforeHash: body ? this.snapshot(body) : before.sha,
      afterHash: '', status: 'writing',
      diff: isText ? createTwoFilesPatch(`a/${path}`, '/dev/null', text!, '', '', '') :
        `Deleted ${path} (${before.size} bytes)`,
    };
    this.store.saveMutation(turn, mutation);
    const target = this.trashPath(mutation);
    const verify = () => {
      if (this.deletionSource(this.workspace.resolve(path)).sha !== before.sha) throw new Error('磁盘文件已变化，操作已拦截');
    };
    try {
      verify();
      try { renameSync(diskPath, target); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EXDEV') throw error;
        copyFileSync(diskPath, target, constants.COPYFILE_EXCL);
        verify();
        if (this.deletionSource(target).sha !== before.sha) throw new Error('回收文件校验失败');
        unlinkSync(diskPath);
      }
    } catch (error) {
      this.recoverDeletion(mutation);
      throw error;
    }
    mutation.status = 'applied';
    this.store.mutationStatus(mutation.id, mutation.status);
    return mutation;
  }

  private deletionSource(path: string) {
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.nlink !== 1) throw new Error('仅支持删除单链接普通文件');
    const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      const check = (candidate: typeof stat) => {
        if (!candidate.isFile() || candidate.nlink !== 1 || candidate.dev !== stat.dev || candidate.ino !== stat.ino ||
          candidate.size !== stat.size || candidate.mtimeMs !== stat.mtimeMs) throw new Error('磁盘文件已变化，操作已拦截');
      };
      check(fstatSync(fd));
      const digest = createHash('sha256');
      const bytes = stat.size <= FILE_LIMIT ? Buffer.alloc(stat.size) : undefined;
      const buffer = bytes ?? Buffer.alloc(64 * 1024);
      let offset = 0;
      while (offset < stat.size) {
        const start = bytes ? offset : 0;
        const count = readSync(fd, buffer, start, Math.min(buffer.length - start, stat.size - offset), offset);
        if (!count) throw new Error('磁盘文件已变化，操作已拦截');
        digest.update(buffer.subarray(start, start + count));
        offset += count;
      }
      check(fstatSync(fd));
      check(lstatSync(path));
      return { sha: digest.digest('hex'), size: stat.size, bytes };
    } finally { closeSync(fd); }
  }

  private removeTrash(mutation: Mutation) {
    try { unlinkSync(this.trashPath(mutation)); }
    catch (error) { if (!isMissing(error)) throw error; }
  }

  private deletionCopy(mutation: Mutation) {
    const target = this.trashPath(mutation);
    try {
      const source = this.deletionSource(target);
      if (source.sha === mutation.beforeHash) return { ...source, path: target };
    } catch (error) { if (!isMissing(error)) throw error; }
    const bytes = this.load(mutation.beforeHash!);
    return { bytes, size: bytes.length, sha: mutation.beforeHash!, path: undefined };
  }

  private recoverDeletion(mutation: Mutation) {
    let status: Mutation['status'] = 'uncertain';
    try {
      const diskPath = this.workspace.resolve(mutation.path, true);
      let current: string | undefined;
      try { current = this.deletionSource(diskPath).sha; }
      catch (error) { if (!isMissing(error)) throw error; }
      if (current === mutation.beforeHash) {
        this.removeTrash(mutation);
        status = mutation.status === 'writing' ? 'failed' : 'undone';
      } else if (current === undefined || mutation.status === 'undoing') {
        this.deletionCopy(mutation);
        status = 'applied';
      }
    } finally {
      this.store.mutationStatus(mutation.id, status);
    }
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
        if (mutation.afterHash === '') {
          this.recoverDeletion(mutation);
          continue;
        }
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
    let status: 'applied' | 'undone' | 'undoing' = 'applied';
    try {
      const mutation = this.store.mutation(id)!;
      const diskPath = this.workspace.resolve(mutation.path, true);
      if (mutation.afterHash === '') {
        const before = this.deletionCopy(mutation);
        const conflict = () => ({ conflict: { before: before.bytes?.toString('utf8') ?? null,
          after: '', current: this.workspace.readOptional(mutation.path, FILE_LIMIT)?.toString('utf8') ?? null } });
        if (existsSync(diskPath)) return conflict();
        this.workspace.createParents(mutation.path);
        try {
          if (before.bytes) atomicWrite(this.workspace.resolve(mutation.path, true), before.bytes, undefined, true);
          else copyFileSync(before.path!, this.workspace.resolve(mutation.path, true), constants.COPYFILE_EXCL);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'EEXIST') return conflict();
          throw error;
        }
        status = 'undoing';
        if (this.deletionSource(diskPath).sha !== mutation.beforeHash) throw new Error('恢复文件校验失败');
        this.removeTrash(mutation);
        mutation.status = status = 'undone';
        return { mutation };
      }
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
