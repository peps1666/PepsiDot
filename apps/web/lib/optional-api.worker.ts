import { ApiError, api, errorMessage } from './api.js';
import type { OptionalReply, OptionalRequest } from './optional-api.js';

const requests = new Map<number, AbortController>();

self.onmessage = async ({ data }: MessageEvent<OptionalRequest>) => {
  const { id } = data;
  if ('abort' in data) {
    requests.get(id)?.abort();
    return;
  }
  const controller = new AbortController();
  requests.set(id, controller);
  let reply: OptionalReply<unknown>;
  try {
    reply = { id, value: await api(data.path, data.method, data.body, controller.signal) };
  } catch (error) {
    reply = { id, error: errorMessage(error), status: error instanceof ApiError ? error.status : undefined };
  } finally {
    requests.delete(id);
  }
  if (!controller.signal.aborted) self.postMessage(reply);
};
