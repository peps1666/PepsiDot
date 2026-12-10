import type { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { z } from 'zod';
import { FILE_LIMIT, type Workspace } from '../../packages/tools/workspace.js';
import { HttpError, readJson } from './http-error.js';
import { queryText } from './validation.js';

export const inboxPath = '/api/workspace/inbox';
const fileLimit = z.coerce.number().int().min(1).max(500).default(200);
const inboxInput = z.strictObject({
  filename: z.string().trim().min(1).max(255),
  contentBase64: z.string().min(1),
});

export function registerWorkspace(app: Hono, workspace: Workspace) {
  app.get('/api/workspace/files', c => {
    const query = queryText.parse(c.req.query('q'));
    const limit = fileLimit.parse(c.req.query('limit'));
    return c.json({ files: workspace.listFiles(query, limit) });
  });

  app.post(inboxPath, bodyLimit({ maxSize: 800_000, onError: c => c.json({ error: '请求正文过大' }, 413) }), async c => {
    const { filename, contentBase64 } = inboxInput.parse(await readJson(c.req));
    const bytes = Buffer.from(contentBase64, 'base64');
    if (bytes.toString('base64') !== contentBase64) throw new HttpError(400, '文件内容必须为有效的 Base64');
    if (bytes.length > FILE_LIMIT) throw new HttpError(400, '文件超过 512 KiB');
    try { return c.json({ path: workspace.saveInboxFile(filename, bytes) }, 201); }
    catch (error) {
      if (error instanceof Error && ['文件超过 512 KiB', '禁止上传密钥文件'].includes(error.message)) {
        throw new HttpError(400, error.message);
      }
      throw error;
    }
  });
}
