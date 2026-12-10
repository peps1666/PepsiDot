import { ApiError, api, errorMessage } from './api.js';
import type { OptionalReply, OptionalRequest } from './optional-api.js';

self.onmessage = async ({ data }: MessageEvent<OptionalRequest>) => {
  let reply: OptionalReply<unknown>;
  try {
    reply = { value: await api(data.path, data.method, data.body) };
  } catch (error) {
    reply = { error: errorMessage(error), status: error instanceof ApiError ? error.status : undefined };
  }
  self.postMessage(reply);
};
