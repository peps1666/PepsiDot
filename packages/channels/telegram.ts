import { Bot, InlineKeyboard } from 'grammy';
import { setTimeout as delay } from 'node:timers/promises';
import type { Ticket } from '../shared/protocol.js';
import { sendChannelText, itemLabel, retryChannelSend, type ChannelAdapter } from './types.js';

const clip = (text: string, limit: number) => Array.from(text).slice(0, limit).join('');

async function editKeyboard(edit: () => Promise<unknown>) {
  try { await edit(); }
  catch (error) {
    const detail = (error as { description?: string } | undefined)?.description;
    if (!detail?.includes('message is not modified')) throw error;
  }
}

export function telegramKeyboard(ticket: Ticket, selected: Set<string>) {
  const keyboard = new InlineKeyboard();
  ticket.items.forEach((item, index) => {
    if (item.status !== 'PENDING') return;
    keyboard.text(
      (selected.has(item.id) ? '☑ ' : '☐ ') + clip(itemLabel(item), 58), `toggle:${ticket.id}:${index}`,
    ).row();
  });
  return keyboard.text('确认提交', `submit:${ticket.id}`);
}

export function telegramAdapter(owner: string, token: string): ChannelAdapter {
  const bot = new Bot(token);
  let status: ReturnType<NonNullable<ChannelAdapter['status']>> = 'configured';
  const cards = new Map<string, { ticket: Ticket; selected: Set<string> }>();
  const verificationCards = new Map<string, Ticket>();
  const remember = <T>(cache: Map<string,T>, id: string, card: T) => {
    cache.set(id, card);
    if (cache.size > 256) cache.delete(cache.keys().next().value!);
  };
  const sendMessage = async (text: string, keyboard?: InlineKeyboard, signal?: AbortSignal) => {
    try {
      await retryChannelSend(async () => {
        // grammY's Node types use an older AbortSignal polyfill with the same abort listener API.
        await bot.api.sendMessage(owner, text, keyboard && { reply_markup: keyboard },
          signal as Parameters<typeof bot.api.sendMessage>[3]);
      }, signal);
    } catch (error) { throw new Error('Telegram 消息发送失败', { cause: error }); }
  };
  return {
    channel: 'telegram', owner,
    status: () => status,
    test: async () => {
      const response = await fetch('https://api.telegram.org/bot' + token + '/getMe', {
        redirect:'error', signal:AbortSignal.timeout(6000),
      });
      if (!response.ok) { await response.body?.cancel(); return false; }
      return (await response.json() as { ok?: boolean }).ok === true;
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
        if (!card || card.ticket.expiresAt <= Date.now()) {
          cards.delete(id);
          await ctx.answerCallbackQuery({ text: '审批已处理或超时' });
          return;
        }
        if (action === 'toggle') {
          const item = card.ticket.items[Number(index)];
          if (!item || item.status !== 'PENDING') { await ctx.answerCallbackQuery(); return; }
          if (!card.selected.delete(item.id)) card.selected.add(item.id);
          await ctx.answerCallbackQuery();
          await editKeyboard(() => ctx.editMessageReplyMarkup({ reply_markup: telegramKeyboard(card.ticket, card.selected) }));
        } else {
          if (index !== undefined) { await ctx.answerCallbackQuery(); return; }
          const selected = Object.fromEntries(card.ticket.items.filter(item => card.selected.has(item.id)).map(item => [item.id, item.hash]));
          const result = handlers.decide(owner, card.ticket.id, selected);
          cards.delete(id);
          await ctx.answerCallbackQuery({ text: result });
          await editKeyboard(() => ctx.editMessageReplyMarkup({ reply_markup: new InlineKeyboard() }));
        }
      });
      bot.callbackQuery(/^verify:([a-f0-9-]+):(\d+):([DF])$/, async ctx => {
        if (String(ctx.from.id) !== owner || ctx.chat?.type !== 'private') return;
        const [, id, index, state] = ctx.match;
        const ticket = verificationCards.get(id);
        const item = ticket?.items[Number(index)];
        if (!item || item.status !== 'PENDING_VERIFICATION') {
          await ctx.answerCallbackQuery({ text: '此项已核实或不可用' });
          return;
        }
        const result = handlers.resolve(owner, item.id, state === 'D' ? 'DONE' : 'FAILED');
        await ctx.answerCallbackQuery({ text: result });
      });
      bot.catch(() => console.error('PepsiDot Telegram 消息处理失败'));
      const stop = new AbortController();
      const poll = async () => {
        let wait = 1_000;
        while (!stop.signal.aborted) {
          const attempt = Date.now();
          status = 'connecting';
          try {
            await bot.init?.(stop.signal as Parameters<typeof bot.init>[0]);
            if (stop.signal.aborted) break;
            await bot.start({ allowed_updates: ['message', 'callback_query'],
              onStart: () => { if (!stop.signal.aborted) status = 'connected'; } });
          } catch {
            if (!stop.signal.aborted) console.error('PepsiDot Telegram 长轮询失败');
          } finally {
            if (bot.isRunning()) await bot.stop().catch(() => {});
          }
          if (stop.signal.aborted) break;
          if (Date.now() - attempt >= 60_000) wait = 1_000;
          status = 'backoff';
          await delay(wait, undefined, { signal: stop.signal, ref: false }).catch(() => {});
          wait = Math.min(60_000, wait * 2);
        }
      };
      const polling = poll();
      return async () => {
        stop.abort();
        cards.clear();
        verificationCards.clear();
        try { if (bot.isRunning()) await bot.stop(); }
        finally {
          await polling;
          status = 'configured';
        }
      };
    },
    async send(payload, signal) {
      if ('text' in payload) {
        await sendChannelText(payload.text, text => sendMessage(text, undefined, signal));
        return;
      }
      const ticket = payload.ticket;
      if (payload.verification) {
        const keyboard = new InlineKeyboard();
        const details = ['审批待核实'];
        ticket.items.forEach((item, index) => {
          if (item.status !== 'PENDING_VERIFICATION') return;
          const label = String(index + 1);
          details.push(label + '. ' + clip(itemLabel(item), 500));
          const callback = 'verify:' + ticket.id + ':' + index + ':';
          keyboard.text(label + ' 已生效', callback + 'D').text(label + ' 未生效', callback + 'F').row();
        });
        await sendMessage(clip(details.join('\n'), 1800), keyboard, signal);
        signal?.throwIfAborted();
        remember(verificationCards, ticket.id, ticket);
        return;
      }
      const selected = new Set(ticket.items.filter(item => item.status === 'PENDING').map(item => item.id));
      const details = ticket.items.flatMap((item, index) => item.status === 'PENDING' ?
        [String(index + 1) + '. ' + clip(itemLabel(item), 500)] : []);
      await sendMessage(clip(['逐项选择后确认提交。审批有效期 15 分钟。', ...details].join('\n'), 1800),
        telegramKeyboard(ticket, selected), signal);
      signal?.throwIfAborted();
      remember(cards, ticket.id, { ticket, selected });
    },
  };
}
