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
  send(payload: ChannelPayload): Promise<void>;
}

export function itemLabel(item: Ticket['items'][number]) {
  const input = item.input as Record<string, unknown>;
  return item.name === 'delete_file' ? '移入回收目录 · ' + String(input.path) :
    item.name + ' · ' + JSON.stringify(input);
}
