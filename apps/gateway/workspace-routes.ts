import { randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, linkSync, lstatSync, openSync, readdirSync, readFileSync, unlinkSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import type { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { z } from 'zod';
import type { Store } from '../../packages/memory/store.js';
import { atomicWrite, FILE_LIMIT, type Workspace } from '../../packages/tools/workspace.js';
import type { Broadcast } from './app.js';
import { HttpError, readJson } from './http-error.js';
import { queryText } from './validation.js';

export const inboxPath = '/api/workspace/inbox';
const fileLimit = z.coerce.number().int().min(1).max(500).default(200);
const workspacePath = z.string().min(1).max(1024);
const trashName = z.string().min(1).max(255).refine(name =>
  name !== '.' && !name.includes('..') && !/[\\/\x00-\x1f:*?"<>|]|[. ]$/.test(name));
const mutationPrefix = /^([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})-(.+)$/i;
const inboxInput = z.strictObject({
  filename: z.string().trim().min(1).max(255),
  contentBase64: z.string(),
});

const errorCode = (error: unknown) => (error as NodeJS.ErrnoException).code;
const sandboxError = 'L3 路径沙箱拦截';

function workspaceErrors<T>(read: () => T): T {
  try { return read(); }
  catch (error) {
    if ((error instanceof Error && error.message === sandboxError) || ['ELOOP', 'EMLINK'].includes(errorCode(error) ?? '')) {
      throw new HttpError(403, sandboxError);
    }
    if (errorCode(error) === 'ENOENT') throw new HttpError(404, '找不到工作区文件');
    if (errorCode(error) === 'ENOTDIR') throw new HttpError(400, '工作区路径不是目录');
    throw error;
  }
}

function privacy(workspace: Workspace, path: string, text?: string) {
  return workspace.isPrivate(path, text) ? 'STRICT_LOCAL' : workspace.isSensitive(path, text) ? 'SENSITIVE' : 'PUBLIC';
}

function displayPath(workspace: Workspace, resolved: string) {
  return relative(workspace.root, resolved).split(sep).join('/') || '.';
}

function readPreview(workspace: Workspace, path: string) {
  const resolved = workspace.resolve(path);
  const stat = lstatSync(resolved);
  if (stat.isDirectory()) throw new HttpError(400, '仅支持预览文件');
  if (stat.size > FILE_LIMIT) throw new HttpError(413, '文件超过 512 KiB');
  let bytes;
  try { bytes = workspace.readOptional(path); }
  catch (error) {
    if (error instanceof Error && error.message === '文件超过 512 KiB') throw new HttpError(413, error.message);
    if (error instanceof Error && error.message === '仅支持单链接、512 KiB 以内的普通文件') {
      const current = lstatSync(workspace.resolve(path));
      if (current.size > FILE_LIMIT) throw new HttpError(413, '文件超过 512 KiB');
      throw new HttpError(403, sandboxError);
    }
    throw error;
  }
  if (!bytes) throw new HttpError(404, '找不到工作区文件');
  let content: string | null = null;
  if (!bytes.includes(0)) {
    try { content = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes); }
    catch { /* Invalid UTF-8 is treated as binary. */ }
  }
  const name = displayPath(workspace, resolved);
  return { path: name, size: bytes.length, mtimeMs: stat.mtimeMs,
    privacy: privacy(workspace, name, content ?? undefined), binary: content === null, content };
}

function trashMetadata(store: Store, name: string) {
  const match = mutationPrefix.exec(name);
  const basename = match?.[2] ?? name;
  const mutation = match && store.mutation(match[1]);
  return { originalPath: mutation ? mutation.path : basename, path: mutation ? mutation.path : 'restored/' + basename };
}

function checkTrashDirectory(directory: string) {
  for (const folder of [dirname(directory), directory]) {
    if (!lstatSync(folder).isDirectory()) throw new HttpError(403, sandboxError);
  }
}

function restore(workspace: Workspace, directory: string, name: string, path: string) {
  checkTrashDirectory(directory);
  const source = join(directory, name);
  const original = lstatSync(source);
  if (!original.isFile() || original.nlink !== 1) throw new HttpError(403, sandboxError);
  const fd = openSync(source, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  let bytes: Buffer;
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.dev !== original.dev || stat.ino !== original.ino) {
      throw new HttpError(403, sandboxError);
    }
    if (stat.size > FILE_LIMIT) throw new HttpError(413, '文件超过 512 KiB');
    bytes = readFileSync(fd);
    if (bytes.length > FILE_LIMIT) throw new HttpError(413, '文件超过 512 KiB');
  } finally { closeSync(fd); }

  const checkTarget = () => {
    const target = workspace.resolve(path, true);
    if (lstatSync(target, { throwIfNoEntry: false })) throw new HttpError(409, '恢复目标已存在');
    return target;
  };
  checkTarget();
  workspace.createParents(path);
  const target = checkTarget();
  const staged = join(dirname(target), `.pepsidot-${randomUUID()}.tmp`);
  atomicWrite(staged, bytes, checkTarget);
  try {
    // The exclusive link publishes the complete file and cannot replace a racing writer.
    linkSync(staged, checkTarget());
  } catch (error) {
    if (errorCode(error) === 'EEXIST') throw new HttpError(409, '恢复目标已存在');
    throw error;
  } finally {
    unlinkSync(staged);
  }
  unlinkSync(source);
  return displayPath(workspace, target);
}

export function registerWorkspace(app: Hono, workspace: Workspace, home: string, store: Store, broadcast: Broadcast) {
  const trash = join(home, 'data', 'trash');

  app.get('/api/workspace/files', c => {
    const query = queryText.parse(c.req.query('q'));
    const limit = fileLimit.parse(c.req.query('limit'));
    return c.json({ files: workspace.listFiles(query, limit) });
  });

  app.get('/api/workspace/tree', c => workspaceErrors(() => {
    const requested = workspacePath.default('.').parse(c.req.query('path'));
    const path = displayPath(workspace, workspace.resolve(requested));
    const entries = workspace.list(path).flatMap(({ name, directory }) => {
      const entryPath = path === '.' ? name : `${path}/${name}`;
      try {
        const stat = lstatSync(workspace.resolve(entryPath));
        const head = directory ? undefined : workspace.readOptional(entryPath, 16_384)?.toString('utf8');
        return [{ name, path: entryPath, directory, size: stat.size, mtimeMs: stat.mtimeMs,
          privacy: privacy(workspace, entryPath, head) }];
      } catch (error) {
        if (errorCode(error) === 'ENOENT' || errorCode(error) === 'ELOOP' ||
          (error instanceof Error && error.message === sandboxError)) return [];
        throw error;
      }
    });
    entries.sort((a, b) => Number(b.directory) - Number(a.directory) || a.name.localeCompare(b.name));
    return c.json({ path, entries });
  }));

  app.get('/api/workspace/file', c => {
    if (c.req.header('sec-fetch-site') === 'cross-site') throw new HttpError(403, '仅允许同源的本地连接');
    return c.json(workspaceErrors(() => readPreview(workspace, workspacePath.parse(c.req.query('path')))));
  });

  app.get('/api/workspace/trash', c => {
    try {
      checkTrashDirectory(trash);
      const items = readdirSync(trash).flatMap(name => {
        if (!trashName.safeParse(name).success || /^\.pepsidot-.*\.tmp$/.test(name)) return [];
        const stat = lstatSync(join(trash, name), { throwIfNoEntry: false });
        if (!stat?.isFile() || stat.nlink !== 1) return [];
        return [{ name, originalPath: trashMetadata(store, name).originalPath, size: stat.size,
          deletedAt: stat.mtime.toISOString() }];
      }).sort((a, b) => b.deletedAt.localeCompare(a.deletedAt) || a.name.localeCompare(b.name));
      return c.json({ items });
    } catch (error) {
      if (errorCode(error) === 'ENOENT') return c.json({ items: [] });
      throw error;
    }
  });

  app.post('/api/workspace/trash/:name/restore', c => {
    const name = trashName.parse(c.req.param('name'));
    const path = workspaceErrors(() => restore(workspace, trash, name, trashMetadata(store, name).path));
    broadcast({ topic: 'workspace', action: 'restore' });
    return c.json({ path });
  });

  app.post(inboxPath, bodyLimit({ maxSize: 800_000, onError: c => c.json({ error: '请求正文过大' }, 413) }), async c => {
    const { filename, contentBase64 } = inboxInput.parse(await readJson(c.req));
    const bytes = Buffer.from(contentBase64, 'base64');
    if (bytes.toString('base64') !== contentBase64) throw new HttpError(400, '文件内容必须为有效的 Base64');
    if (bytes.length === 0) throw new HttpError(400, '文件内容不能为空');
    if (bytes.length > FILE_LIMIT) throw new HttpError(400, '文件超过 512 KiB');
    try {
      const path = workspaceErrors(() => workspace.saveInboxFile(filename, bytes));
      broadcast({ topic: 'workspace', action: 'upload' });
      return c.json({ path }, 201);
    } catch (error) {
      if (error instanceof Error && ['文件超过 512 KiB', '禁止上传密钥文件'].includes(error.message)) {
        throw new HttpError(400, error.message);
      }
      if (error instanceof Error && error.message === '上传目标已存在') throw new HttpError(409, error.message);
      throw error;
    }
  });
}
