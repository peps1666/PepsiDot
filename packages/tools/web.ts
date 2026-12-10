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
  const { body, html } = await new Promise<{ body: string; html: boolean }>((resolve, reject) => {
    const outgoing = request({
      hostname: address, servername: url.hostname, path, headers: { host: url.host }, signal: deadline,
      agent: false,
    }, response => {
      const contentType = response.headers['content-type'] ?? '';
      if (response.statusCode !== 200 || !/^text\/(?:html|plain)\b/i.test(contentType)) {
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
      response.on('end', () => {
        const bytes = Buffer.concat(chunks);
        const charset = /charset\s*=\s*["']?([\w.-]+)/i.exec(contentType)?.[1];
        let decoder: TextDecoder;
        try { decoder = new TextDecoder(charset ?? 'utf-8'); }
        catch { decoder = new TextDecoder(); }
        resolve({ body: decoder.decode(bytes), html: /^text\/html\b/i.test(contentType) });
      });
    });
    outgoing.on('error', reject);
    outgoing.end();
  });
  const entities: Record<string, string> = { nbsp: ' ', amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
  const text = (html ? body.replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, ' ')
    .replace(/<!--[\s\S]*?-->|<[^>]+>/g, ' ')
    .replace(/&(#x[0-9a-f]+|#\d+|nbsp|amp|lt|gt|quot|apos);/gi, (entity, name: string) => {
      if (!name.startsWith('#')) return entities[name.toLowerCase()];
      const hex = name[1].toLowerCase() === 'x';
      const point = parseInt(name.slice(hex ? 2 : 1), hex ? 16 : 10);
      return point > 0 && point <= 0x10ffff && !(point >= 0xd800 && point <= 0xdfff)
        ? String.fromCodePoint(point) : entity;
    }) : body).replace(/\s+/g, ' ').trim();
  const bytes = Buffer.from(text);
  return bytes.length <= 65_536 ? text : new TextDecoder().decode(bytes.subarray(0, 65_536), { stream: true });
}
