import type { HonoRequest } from 'hono';

export class HttpError extends Error {
  constructor(readonly status: 400 | 403 | 404 | 409 | 413 | 429 | 503, message: string) {
    super(message);
  }
}

export async function readJson(request: HonoRequest) {
  try { return await request.json<unknown>(); }
  catch (error) {
    if (error instanceof SyntaxError) throw new HttpError(400, '请求正文必须为 JSON');
    throw error;
  }
}
