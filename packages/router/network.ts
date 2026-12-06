import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { Readable } from 'node:stream';
import type { Store } from '../memory/store.js';
import { isLoopback, isPrivateLan, localEndpoint, type Config } from '../shared/config.js';
import type { Message, Privacy, Priority, Slot } from '../shared/protocol.js';
import type { PiiVault } from './pii.js';

export type Scope = {
  session?: string;
  turn?: string; privacy: Privacy; priority?: Priority; slot?: Slot; localOnly?: boolean; vault?: PiiVault;
  onUsage?: (usd: number) => void;
  trace?: (step: { slot: Slot; provider: string; model: string; messages: Message[]; attempt?: string }) => void;
};
export type Fetch = typeof globalThis.fetch;

export function compatibleConnection(backend: Extract<Config['local_llm'], { provider: 'openai_compatible' }>) {
  const url = localEndpoint(backend.base_url);
  const apiKey = (backend.api_key_env && process.env[backend.api_key_env]) || 'not-needed';
  return { origin: url.origin, baseURL: url.href.replace(/\/+$/, ''), apiKey,
    headers: { authorization: `Bearer ${apiKey}` } };
}

async function fetchLocal(url: URL, request: Request): Promise<Response> {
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

  mailImap(host: string, port: number, privacy: Privacy, blocked = false) {
    // IMAP transports credentials to the configured mail origin over TLS. LLM requests are audited separately.
    this.store.audit(undefined,'mail_imap',host + ':' + port,privacy,0,blocked);
  }

  for(scope: Scope, kind: string, localOrigin?: string, allowPrivateLan = false): Fetch {
    return async (input, init) => {
      const request = new Request(input, { ...init, redirect: 'error' });
      const localKind = ['ollama', 'ollama_summary', 'ollama_embed', 'local_llm', 'local_summary', 'local_embed'].includes(kind);
      const url = localKind ? localEndpoint(request.url) : new URL(request.url);
      const loopback = url.hostname !== 'localhost' && isLoopback(url.hostname);
      const approvedLocal = localKind && url.origin === localOrigin &&
        (loopback || (allowPrivateLan && isPrivateLan(url.hostname)));
      const denied = (localKind || scope.privacy === 'STRICT_LOCAL') && !approvedLocal;
      if (denied) {
        this.store.audit(scope.turn, kind, url.host, scope.privacy, 0, true);
        throw new Error(scope.privacy === 'STRICT_LOCAL' ? 'STRICT_LOCAL 已拦截出站请求' : '本地模型请求偏离配置端点');
      }
      const bytes = loopback || approvedLocal ? 0 :
        Buffer.byteLength(request.method + url.pathname + url.search) +
        [...request.headers].reduce((size, pair) => size + Buffer.byteLength(pair.join(': ')) + 2, 0) +
        (request.body ? (await request.clone().arrayBuffer()).byteLength : 0);
      this.store.audit(scope.turn, kind, url.host, scope.privacy, bytes, false);
      if (!this.transport && approvedLocal) return fetchLocal(url, request);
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
