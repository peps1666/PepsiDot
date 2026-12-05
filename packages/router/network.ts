import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { Readable } from 'node:stream';
import type { Store } from '../memory/store.js';
import type { Message, Privacy, Priority, Slot } from '../shared/protocol.js';
import type { PiiVault } from './pii.js';

export type Scope = {
  session?: string;
  turn?: string; privacy: Privacy; priority?: Priority; slot?: Slot; localOnly?: boolean; vault?: PiiVault;
  onUsage?: (usd: number) => void;
  trace?: (step: { slot: Slot; provider: string; model: string; messages: Message[]; attempt?: string }) => void;
};
export type Fetch = typeof globalThis.fetch;

async function fetchLoopback(url: URL, request: Request): Promise<Response> {
  const send = url.protocol === 'https:' ? httpsRequest : httpRequest;
  const payload = request.body ? Buffer.from(await request.arrayBuffer()) : undefined;
  const headers = Object.fromEntries(request.headers);
  if (payload) headers['content-length'] = String(payload.length);
  return new Promise((resolve, reject) => {
    const connection = send(url, { method: request.method, signal: request.signal, headers, agent: false }, reply => {
      const status = reply.statusCode ?? 502;
      if (status >= 300 && status < 400) {
        reply.destroy();
        reject(new Error('本地模型响应发生重定向'));
        return;
      }
      const responseHeaders = new Headers();
      for (const [key, value] of Object.entries(reply.headers)) {
        for (const item of Array.isArray(value) ? value : value ? [value] : []) responseHeaders.append(key, item);
      }
      const noBody = request.method === 'HEAD' || [204, 205, 304].includes(status);
      if (noBody) reply.resume();
      resolve(new Response(noBody ? null : Readable.toWeb(reply) as ReadableStream<Uint8Array>, {
        status, headers: responseHeaders,
      }));
    });
    connection.on('error', reject);
    connection.end(payload);
  });
}

export class OutboundNetworkAuditor {
  constructor(private store: Store, private transport?: Fetch) {}

  for(scope: Scope, kind: string, localOrigin?: string): Fetch {
    return async (input, init) => {
      const request = new Request(input, { ...init, redirect: 'error' });
      const url = new URL(request.url);
      // Normalize localhost to a literal address so private requests never rely on DNS.
      const isOllama = ['ollama', 'ollama_summary', 'ollama_embed'].includes(kind);
      if (isOllama && url.hostname === 'localhost') url.hostname = '127.0.0.1';
      const loopback = ['127.0.0.1', '[::1]'].includes(url.hostname);
      const denied = scope.privacy === 'STRICT_LOCAL' &&
        !(isOllama && loopback && url.origin === localOrigin);
      if (denied) {
        this.store.audit(scope.turn, kind, url.host, scope.privacy, 0, true);
        throw new Error('STRICT_LOCAL 已拦截出站请求');
      }
      const bytes = loopback ? 0 :
        Buffer.byteLength(request.method + url.pathname + url.search) +
        [...request.headers].reduce((size, pair) => size + Buffer.byteLength(pair.join(': ')) + 2, 0) +
        (request.body ? (await request.clone().arrayBuffer()).byteLength : 0);
      this.store.audit(scope.turn, kind, url.host, scope.privacy, bytes, false);
      if (!this.transport && isOllama && loopback) return fetchLoopback(url, request);
      return (this.transport ?? fetch)(url, {
        method: request.method,
        headers: request.headers,
        body: request.body,
        signal: request.signal,
        redirect: 'error',
        ...(request.body && { duplex: 'half' }),
      });
    };
  }
}
