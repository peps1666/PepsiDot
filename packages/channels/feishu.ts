import { randomUUID } from 'node:crypto';
import { Client, EventDispatcher, LoggerLevel, WSClient } from '@larksuiteoapi/node-sdk';
import { z } from 'zod';
import type { Ticket } from '../shared/protocol.js';
import { sendChannelText, itemLabel, retryChannelSend, type ChannelAdapter } from './types.js';

const plain = (content: string) => ({ tag: 'plain_text', content });
const button = (label: string, value: object, form = false) => ({
  tag: 'button', text: plain(label), type: 'primary', ...(form && { name: 'submit', form_action_type: 'submit' }),
  behaviors: [{ type: 'callback', value }],
});

export function feishuCard(ticket: Ticket, verification = false) {
  const pending = ticket.items.filter(item => item.status === (verification ? 'PENDING_VERIFICATION' : 'PENDING'));
  const elements = verification ? pending.flatMap(item => [
    { tag: 'div', text: plain(itemLabel(item).slice(0, 1000)) },
    button('确认已生效', { item: item.id, state: 'DONE' }),
    button('确认未生效', { item: item.id, state: 'FAILED' }),
  ]) : [{
    tag: 'form', name: 'approvals', elements: [
      ...pending.map(item => ({ tag: 'checker', name: 'item_' + item.id.replaceAll('-', '_'), checked: true,
        text: plain(itemLabel(item).slice(0, 500)), checked_style: { show_strikethrough: false, opacity: 1 } })),
      button('确认提交', { ticket: ticket.id, hashes: Object.fromEntries(pending.map(item => [item.id, item.hash])) }, true),
    ],
  }];
  return { schema: '2.0', header: { title: plain(verification ? '审批待核实' : '逐项审批 · 15 分钟有效') }, body: { elements } };
}

const messageContent = z.object({
  text: z.string().optional(), file_key: z.string().optional(),
  file_name: z.string().optional(), image_key: z.string().optional(),
});

const actionSchema = z.object({
  operator: z.object({ open_id: z.string() }),
  action: z.object({
    form_value: z.record(z.string(), z.unknown()).optional(),
    value: z.union([
      z.object({ ticket: z.uuid(), hashes: z.record(z.uuid(), z.string()) }),
      z.object({ item: z.uuid(), state: z.enum(['DONE', 'FAILED']) }),
    ]),
  }),
});

export function handleFeishuCard(data: unknown, handlers: Parameters<ChannelAdapter['start']>[0]) {
  const parsed = actionSchema.safeParse(data);
  if (!parsed.success) return { toast: { type: 'error', content: '审批卡片参数无效' } };
  const { operator, action } = parsed.data;
  const value = action.value;
  const result = 'item' in value ? handlers.resolve(operator.open_id, value.item, value.state) :
    handlers.decide(operator.open_id, value.ticket, Object.fromEntries(Object.entries(value.hashes)
      .filter(([id]) => action.form_value?.['item_' + id.replaceAll('-', '_')] === true)));
  return { toast: { type: 'info', content: result } };
}

export function feishuAdapter(owner: string, appId: string, appSecret: string): ChannelAdapter {
  const options = { appId, appSecret, loggerLevel: LoggerLevel.error };
  const client = new Client(options);
  const connection = new WSClient(options);
  return {
    channel: 'feishu', owner,
    status: () => ({
      idle:'configured',connecting:'connecting',connected:'connected',reconnecting:'backoff',failed:'error',
    } as const)[connection.getConnectionStatus().state],
    test: async () => {
      const response = await fetch('https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal', {
        method:'POST', headers:{ 'content-type':'application/json' },
        body:JSON.stringify({ app_id:appId, app_secret:appSecret }), redirect:'error', signal:AbortSignal.timeout(6000),
      });
      if (!response.ok) { await response.body?.cancel(); return false; }
      return (await response.json() as { code?: number }).code === 0;
    },
    start(handlers) {
      const dispatcher = new EventDispatcher({ loggerLevel: LoggerLevel.error }).register({
        'im.message.receive_v1': ({ sender, message }) => {
          if (sender?.sender_id?.open_id !== owner || message?.chat_type !== 'p2p') return;
          let raw: unknown;
          try { raw = JSON.parse(message.content); } catch { return; }
          const parsed = messageContent.safeParse(raw);
          if (!parsed.success) return;
          const content = parsed.data;
          const key = content.file_key ?? content.image_key;
          void handlers.receive({
            id: message.message_id, user: owner, privateChat: true, text: content.text ?? '',
            attachment: key ? {
              name: content.file_name ?? (content.image_key ? 'image.jpg' : 'attachment'),
              async read() {
                const resource = await client.im.messageResource.get({
                  path: { message_id: message.message_id, file_key: key }, params: { type: content.image_key ? 'image' : 'file' },
                });
                return resource.getReadableStream();
              },
            } : undefined,
          }).catch(() => console.error('PepsiDot 飞书入站处理失败'));
        },
        'card.action.trigger': (data: unknown) => handleFeishuCard(data, handlers),
      });
      void connection.start({ eventDispatcher: dispatcher }).catch(() => console.error('PepsiDot 飞书长连接失败'));
      return () => connection.close({ force: true });
    },
    async send(payload, signal) {
      const send = async (msg_type: 'text' | 'interactive', content: object) => {
        const uuid = randomUUID();
        try {
          await retryChannelSend(async () => {
            const response = await client.im.message.create({
              params: { receive_id_type: 'open_id' },
              data: { receive_id: owner, msg_type, content: JSON.stringify(content), uuid },
            });
            if (response.code) throw Object.assign(new Error('飞书拒绝了消息'), {
              status: response.code === 99991400 ? 429 : response.code,
            });
          }, signal);
        } catch (error) { throw new Error('飞书消息发送失败', { cause: error }); }
      };
      if ('text' in payload) {
        await sendChannelText(payload.text, text => send('text', { text }));
      } else await send('interactive', feishuCard(payload.ticket, payload.verification));
    },
  };
}
