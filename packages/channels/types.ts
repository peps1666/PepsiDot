import { setTimeout as delay } from 'node:timers/promises';
import type { Ticket } from '../shared/protocol.js';

export type Channel = 'feishu' | 'telegram';
export type Attachment = { name: string; size?: number; read: () => Promise<AsyncIterable<Uint8Array>> };
export type Incoming = {
  user: string;
  privateChat: boolean;
  id: string;
  text: string;
  attachment?: Attachment;
};
export type ChannelPayload =
  | { text: string }
  | { ticket: Ticket; verification?: boolean };
export type ChannelHandlers = {
  receive: (message: Incoming) => Promise<void>;
  decide: (user: string, ticket: string, selected: Record<string, string>) => string;
  resolve: (user: string, item: string, state: 'DONE' | 'FAILED') => string;
};
export interface ChannelAdapter {
  channel: Channel;
  test?: () => Promise<boolean>;
  status?: () => 'connected' | 'configured' | 'connecting' | 'backoff' | 'error';
  owner: string;
  start(handlers: ChannelHandlers): () => void | Promise<void>;
  send(payload: ChannelPayload, signal?: AbortSignal): Promise<void>;
}

export function itemLabel(item: Ticket['items'][number]) {
  const input = item.input as Record<string, unknown>;
  return item.name === 'delete_file' ? '移入回收目录 · ' + String(input.path) :
    item.name + ' · ' + JSON.stringify(input);
}

function* channelTextChunks(text: string) {
  const size = 1800;
  const chars = Array.from(text);
  for (let start = 0; start < chars.length;) {
    let end = Math.min(start + size, chars.length);
    if (end < chars.length) {
      const newline = chars.lastIndexOf('\n', end - 1);
      if (newline >= start + size / 2) end = newline + 1;
    }
    yield chars.slice(start, end).join('');
    start = end;
  }
}

export class PartialChannelDelivery extends Error {
  constructor(readonly deliveredBytes: number, cause: unknown) {
    super('部分消息已送达', { cause });
  }
}

export async function sendChannelText(text: string, send: (chunk: string) => Promise<void>) {
  let bytes = 0;
  try {
    for (const chunk of channelTextChunks(text)) {
      await send(chunk);
      bytes += Buffer.byteLength(chunk);
    }
  } catch (error) {
    if (!bytes) throw error;
    throw new PartialChannelDelivery(bytes, error);
  }
}

export async function withChannelAbort<T>(signal: AbortSignal | undefined, run: () => Promise<T>): Promise<T> {
  if (!signal) return run();
  signal.throwIfAborted();
  let abort!: () => void;
  const stopped = new Promise<never>((_, reject) => {
    abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
  });
  try { return await Promise.race([run(), stopped]); }
  finally { signal.removeEventListener('abort', abort); }
}

export async function retryChannelSend(run: () => Promise<void>, signal?: AbortSignal) {
  for (let attempt = 0; ; attempt++) {
    try { return await withChannelAbort(signal, run); }
    catch (error) {
      signal?.throwIfAborted();
      const failure = error as { error_code?: number; status?: number; statusCode?: number; response?: { status?: number } } | undefined;
      const status = failure?.error_code ?? failure?.status ?? failure?.statusCode ?? failure?.response?.status;
      if (attempt >= 2 || (status !== 429 && !(status && status >= 500 && status < 600))) throw error;
      await delay(200 * (attempt + 1), undefined, { signal });
    }
  }
}
