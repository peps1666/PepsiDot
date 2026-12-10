import { ApiError, type Api } from './api.js';

export type OptionalRequest = { path: string; method: string; body?: object };
export type OptionalReply<T> = { value: T } | { error: string; status?: number };

// A legacy gateway returns a real HTTP 404 for these routes. Fetching in a
// worker keeps those expected resource errors out of the workbench console.
export const optionalApi: Api = <T>(path: string, method = 'GET', body?: object, signal?: AbortSignal) =>
  new Promise<T>((resolve, reject) => {
    if (signal?.aborted) { reject(signal.reason); return; }
    const worker = new Worker(new URL('./optional-api.worker.ts', import.meta.url), { type: 'module' });
    const dispose = () => {
      signal?.removeEventListener('abort', abort);
      worker.terminate();
    };
    const abort = () => { dispose(); reject(signal?.reason); };
    signal?.addEventListener('abort', abort, { once: true });
    worker.onmessage = ({ data }: MessageEvent<OptionalReply<T>>) => {
      dispose();
      if ('value' in data) resolve(data.value);
      else reject(data.status === undefined ? new Error(data.error) : new ApiError(data.error, data.status));
    };
    worker.onerror = event => {
      event.preventDefault();
      dispose();
      reject(new Error('无法连接网关'));
    };
    worker.postMessage({ path, method, body } satisfies OptionalRequest);
  });
