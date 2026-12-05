import { lookup } from 'node:dns/promises';
import { request } from 'node:https';
import { BlockList } from 'node:net';
import type { Store } from '../memory/store.js';
import type { Scope } from '../router/network.js';

const excluded = new BlockList();
for (const [network, size] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.168.0.0', 16],
  ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 3],
] as const) excluded.addSubnet(network, size);

export async function publicHttps(input: string) {
  const url = new URL(input);
  if (url.protocol !== 'https:' || url.username || url.password || url.port || url.hostname.startsWith('[')) throw new Error('只支持公开 HTTPS 网页');
  const { address } = await lookup(url.hostname, { family: 4 });
  if (excluded.check(address)) throw new Error('只支持公开 HTTPS 网页');
  return { url, address };
}

export async function readWebPage(input: string, scope: Scope, store: Store, signal: AbortSignal) {
  if (scope.privacy === 'STRICT_LOCAL') {
    store.audit(scope.turn, 'web', new URL(input).host, scope.privacy, 0, true);
    throw new Error('STRICT_LOCAL 已拦截网页抓取');
  }
  const { url, address } = await publicHttps(input);
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(12_000)]);
  deadline.throwIfAborted();
  const path = url.pathname + url.search;
  store.audit(scope.turn, 'web', url.host, scope.privacy, Buffer.byteLength('GET ' + path + ' ' + url.host), false);
  const body = await new Promise<string>((resolve, reject) => {
    const outgoing = request({
      hostname: address, servername: url.hostname, path, headers: { host: url.host }, signal: deadline,
      agent: false,
    }, response => {
      if (response.statusCode !== 200 || !/^text\/(?:html|plain)\b/i.test(response.headers['content-type'] ?? '')) {
        response.destroy();
        reject(new Error('网页未返回可读取的文本'));
        return;
      }
      const chunks: Buffer[] = [];
      let bytes = 0;
      response.on('data', (chunk: Buffer) => {
        bytes += chunk.length;
        if (bytes > 1024 * 1024) response.destroy(new Error('网页超过 1 MiB'));
        else chunks.push(chunk);
      });
      response.on('error', reject);
      response.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    });
    outgoing.on('error', reject);
    outgoing.end();
  });
  return body.replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, ' ')
    .replace(/<!--[^]*?-->|<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
}
