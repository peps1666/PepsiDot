import { ApiError, type Api } from './api.js';

export type OptionalRequest = { id: number } & ({ path: string; method: string; body?: object } | { abort: true });
export type OptionalReply<T> = { id: number } & ({ value: T } | { error: string; status?: number });

type Pending = { receive: (reply: OptionalReply<unknown>) => void; fail: (error: unknown) => void };
const pending = new Map<number, Pending>();
let worker: Worker | undefined;
let nextId = 0;

// A legacy gateway returns a real HTTP 404 for these routes. Fetching in a
// worker keeps those expected resource errors out of the workbench console.
function getWorker() {
  if (worker) return worker;
  const active = new Worker(new URL('./optional-api.worker.ts', import.meta.url), { type: 'module' });
  worker = active;
  active.onmessage = ({ data }: MessageEvent<OptionalReply<unknown>>) => {
    if (worker === active) pending.get(data.id)?.receive(data);
  };
  const reset = (event: Event) => {
    event.preventDefault();
    if (worker !== active) return;
    worker = undefined;
    active.terminate();
    for (const request of pending.values()) request.fail(new Error('无法连接网关'));
  };
  active.onerror = reset;
  active.onmessageerror = reset;
  return active;
}

export const optionalApi: Api = <T>(path: string, method = 'GET', body?: object, signal?: AbortSignal) =>
  new Promise<T>((resolve, reject) => {
    if (signal?.aborted) { reject(signal.reason); return; }
    const active = getWorker();
    const id = ++nextId;
    const dispose = () => {
      pending.delete(id);
      signal?.removeEventListener('abort', abort);
    };
    const fail = (error: unknown) => { dispose(); reject(error); };
    const abort = () => {
      fail(signal?.reason);
      active.postMessage({ id, abort: true } satisfies OptionalRequest);
    };
    pending.set(id, {
      receive(reply) {
        dispose();
        if ('value' in reply) resolve(reply.value as T);
        else reject(reply.status === undefined ? new Error(reply.error) : new ApiError(reply.error, reply.status));
      },
      fail,
    });
    signal?.addEventListener('abort', abort, { once: true });
    try { active.postMessage({ id, path, method, body } satisfies OptionalRequest); }
    catch (error) { fail(error); }
  });
