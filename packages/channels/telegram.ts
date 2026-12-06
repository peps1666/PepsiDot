import { Bot, InlineKeyboard } from 'grammy';
import type { Ticket } from '../shared/protocol.js';
import { itemLabel, type ChannelAdapter } from './types.js';

export function telegramKeyboard(ticket: Ticket, selected: Set<string>) {
  const keyboard = new InlineKeyboard();
  ticket.items.forEach((item, index) => keyboard.text(
    (selected.has(item.id) ? '☑ ' : '☐ ') + itemLabel(item).slice(0, 58), `toggle:${ticket.id}:${index}`,
  ).row());
  return keyboard.text('确认提交', `submit:${ticket.id}`);
}

export function telegramAdapter(owner: string, token: string): ChannelAdapter {
  const bot = new Bot(token);
  let status: ReturnType<NonNullable<ChannelAdapter['status']>> = 'configured';
  const cards = new Map<string, { ticket: Ticket; selected: Set<string> }>();
  return {
    channel: 'telegram', owner,
    status: () => status,
    test: async () => {
      const response = await fetch('https://api.telegram.org/bot' + token + '/getMe', {
        redirect:'error', signal:AbortSignal.timeout(6000),
      });
      return response.ok && (await response.json() as { ok?: boolean }).ok === true;
    },
    start(handlers) {
      bot.on('message', ctx => {
        if (ctx.chat.type !== 'private' || String(ctx.from.id) !== owner) return;
        const file = ctx.msg.document ?? ctx.msg.photo?.at(-1);
        const input = {
          id: String(ctx.msg.message_id), user: String(ctx.from.id), privateChat: true,
          text: ctx.msg.text ?? ctx.msg.caption ?? '',
          attachment: file && {
            name: ctx.msg.document?.file_name ?? (ctx.msg.photo ? 'photo.jpg' : 'attachment'),
            size: file.file_size,
            async read() {
              const remote = await bot.api.getFile(file.file_id);
              if (!remote.file_path) throw new Error('Telegram 未返回文件路径');
              const response = await fetch(`https://api.telegram.org/file/bot${token}/${remote.file_path}`,
                { redirect: 'error', signal: AbortSignal.timeout(15000) });
              if (!response.ok || !response.body) throw new Error('Telegram 附件下载失败');
              return response.body as unknown as AsyncIterable<Uint8Array>;
            },
          },
        };
        void handlers.receive(input).catch(() => console.error('PepsiDot Telegram 入站处理失败'));
      });
      bot.callbackQuery(/^(toggle|submit):([a-f0-9-]+)(?::(\d+))?$/, async ctx => {
        if (String(ctx.from.id) !== owner || ctx.chat?.type !== 'private') return;
        const [, action, id, index] = ctx.match;
        const card = cards.get(id);
        if (!card) { await ctx.answerCallbackQuery({ text: '审批已处理或超时' }); return; }
        if (action === 'toggle') {
          const item = card.ticket.items[Number(index)];
          if (!item) return;
          if (!card.selected.delete(item.id)) card.selected.add(item.id);
          await ctx.answerCallbackQuery();
          await ctx.editMessageReplyMarkup({ reply_markup: telegramKeyboard(card.ticket, card.selected) });
        } else {
          const selected = Object.fromEntries(card.ticket.items.filter(item => card.selected.has(item.id)).map(item => [item.id, item.hash]));
          const result = handlers.decide(owner, card.ticket.id, selected);
          cards.delete(id);
          await ctx.answerCallbackQuery({ text: result });
          await ctx.editMessageReplyMarkup({ reply_markup: new InlineKeyboard() });
        }
      });
      bot.catch(() => console.error('PepsiDot Telegram 消息处理失败'));
      status = 'connecting';
      void bot.start({ allowed_updates: ['message', 'callback_query'], onStart: () => { status = 'connected'; } })
        .catch(() => { status = 'error'; console.error('PepsiDot Telegram 长轮询失败'); });
      return async () => { if (bot.isRunning()) await bot.stop(); status = 'configured'; };
    },
    async send(payload) {
      if ('text' in payload) {
        const chars = Array.from(payload.text);
        for (let i = 0; i < chars.length; i += 1800) await bot.api.sendMessage(owner, chars.slice(i, i + 1800).join(''));
        return;
      }
      const ticket = payload.ticket;
      const selected = new Set(ticket.items.filter(item => item.status === 'PENDING').map(item => item.id));
      cards.set(ticket.id, { ticket, selected });
      setTimeout(() => cards.delete(ticket.id), Math.max(0, ticket.expiresAt - Date.now())).unref();
      const details = ticket.items.map((item, i) => `${i + 1}. ${itemLabel(item).slice(0, 500)}`).join('\n');
      await bot.api.sendMessage(owner, ('逐项选择后确认提交。审批有效期 15 分钟。\n' + details).slice(0, 3800),
        { reply_markup: telegramKeyboard(ticket, selected) });
    },
  };
}
