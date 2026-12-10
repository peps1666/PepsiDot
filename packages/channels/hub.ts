import { createHash } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { markedPrivate, atomicWrite, type Workspace } from '../tools/workspace.js';
import type { Store } from '../memory/store.js';
import type { Event, Mutation, Privacy, Ticket } from '../shared/protocol.js';
import type { ApprovalHub } from '../tools/approval.js';
import type { ChannelAdapter, Incoming } from './types.js';
import { ChannelEgressGate } from './egress.js';

const maxCards = 1024;
const dedupRetention = 7 * 24 * 60 * 60_000;
const maxAttachment = 10 * 1024 * 1024;
export const privateSession = (name: string) => name.startsWith('private-');

type Sessions = {
  busy: (session: string) => boolean;
  enqueue: (session: string, text: string, strict: boolean, events: (event: Event) => void) => void;
  steer: (session: string, text: string) => void;
  cancel: (session: string) => void;
  approval: (ticket: Ticket) => void;
};

export class ChannelHub {
  private stops: (() => void | Promise<void>)[] = [];
  private deliveries = new Set<Promise<void>>();
  private selected = new Map<ChannelAdapter, string>();
  private bursts = new Map<ChannelAdapter, { timer: ReturnType<typeof setTimeout>; texts: string[]; session: string }>();
  private cards = new Set<string>();
  private sendingCards = new Set<string>();
  private stop = new AbortController();
  private nextPrune = 0;

  constructor(private adapters: ChannelAdapter[], private store: Store, private workspace: Workspace,
    private gate: ChannelEgressGate, private approvals: ApprovalHub, private sessions: Sessions) {}

  private deliver(adapter: ChannelAdapter, scope: { turn?: string; privacy: Privacy },
    payload: Parameters<ChannelEgressGate['send']>[2], summarySource?: string, card?: string) {
    const signal = this.stop.signal;
    if (signal.aborted) return;
    if (card) this.sendingCards.add(card);
    const pending = this.gate.send(adapter, scope, payload, summarySource, signal).then(() => {
      if (!card || signal.aborted) return;
      this.cards.add(card);
      if (this.cards.size > maxCards) this.cards.delete(this.cards.values().next().value!);
    }).catch(() => {
      if (!signal.aborted) console.error(`PepsiDot ${adapter.channel} 消息发送失败`);
    }).finally(() => {
      this.deliveries.delete(pending);
      if (card) this.sendingCards.delete(card);
    });
    this.deliveries.add(pending);
  }

  start() {
    for (const adapter of this.adapters) {
      this.stops.push(adapter.start({
        receive: message => this.receive(adapter, message),
        decide: (user, id, selected) => {
          if (user !== adapter.owner || !this.publicTicket(this.store.ticket(id))) return '审批不可用';
          try {
            const ticket = this.approvals.decide(id, selected, adapter.channel);
            this.sessions.approval(ticket);
            return ticket.items.every(item => item.status === 'EXPIRED') ? '审批已超时' : '审批选择已处理';
          } catch { return '参数已变化，请刷新后审批'; }
        },
        resolve: (user, item, state) => {
          const linked = this.store.db.prepare<[string], { ticket: string }>(
            "SELECT ticket FROM approval_items WHERE id=? AND status='PENDING_VERIFICATION'",
          ).get(item);
          if (user !== adapter.owner || !linked || !this.publicTicket(this.store.ticket(linked.ticket))) return '审批不可用';
          try {
            this.sessions.approval(this.approvals.resolve(item, state, adapter.channel));
            return '核实状态已更新';
          } catch { return '参数已变化，请刷新后核实'; }
        },
      }));
    }
    for (const { ticket } of this.store.db.prepare<[], { ticket: string }>(
      "SELECT DISTINCT ticket FROM approval_items WHERE status='PENDING_VERIFICATION'",
    ).all()) this.approval(this.store.ticket(ticket)!);
  }

  async close() {
    this.stop.abort();
    for (const burst of this.bursts.values()) clearTimeout(burst.timer);
    this.bursts.clear();
    await Promise.allSettled(this.stops.map(stop => stop()));
    await Promise.allSettled(this.deliveries);
  }

  private privacy(turn: string): Privacy {
    return this.store.db.prepare<[string], { privacy: Privacy }>('SELECT privacy FROM turns WHERE id=?').get(turn)?.privacy ?? 'PUBLIC';
  }

  private publicTicket(ticket?: Ticket) {
    return ticket && this.privacy(ticket.turn) !== 'STRICT_LOCAL';
  }

  targets(target: import('../shared/protocol.js').TargetChannel) {
    if (target === 'web') return ['web'] as const;
    const configured = this.adapters.filter(adapter => target === 'all_im' || target === adapter.channel).map(adapter => adapter.channel);
    return configured.length ? configured : ['web'] as const;
  }

  async notify(target: 'web' | 'feishu' | 'telegram', scope: { turn?: string; privacy: Privacy }, text: string) {
    const adapter = this.adapters.find(adapter => adapter.channel === target);
    if (adapter) await this.gate.send(adapter, scope, { text }, undefined, this.stop.signal);
  }

  approval(ticket: Ticket) {
    const pending = ticket.items.some(item => item.status === 'PENDING');
    const verification = ticket.items.some(item => item.status === 'PENDING_VERIFICATION');
    const expired = ticket.items.some(item => item.status === 'EXPIRED');
    if (!pending && !verification && !expired) return;
    const mode = pending ? 'approval' : verification ? 'verify' : 'expired';
    for (const adapter of this.adapters) {
      const key = `${adapter.channel}:${ticket.id}:${mode}`;
      if (this.cards.has(key) || this.sendingCards.has(key)) continue;
      const scope = { turn: ticket.turn, privacy: this.privacy(ticket.turn) };
      this.deliver(adapter, scope, mode === 'expired' ? { text: '审批已超时，当前会话已释放。' } : { ticket, verification: mode === 'verify' }, undefined, key);
    }
  }

  private async receive(adapter: ChannelAdapter, message: Incoming) {
    if (this.stop.signal.aborted || !message.privateChat || message.user !== adapter.owner) return;
    const now = Date.now();
    if (now >= this.nextPrune) {
      this.store.db.prepare('DELETE FROM channel_dedup WHERE received_at < ?').run(now - dedupRetention);
      this.nextPrune = now + 60 * 60_000;
    }
    if (!this.store.db.prepare('INSERT OR IGNORE INTO channel_dedup VALUES (?,?,?)')
      .run(adapter.channel, message.id, now).changes) return;
    const text = message.text.trim();
    let session = this.selected.get(adapter) ?? 'main';
    const notify = (text: string) => this.deliver(adapter, { privacy: 'PUBLIC' }, { text });
    if (/^\/(stop|cancel)$/i.test(text)) {
      const burst = this.bursts.get(adapter);
      if (burst) clearTimeout(burst.timer);
      this.bursts.delete(adapter);
      this.sessions.cancel(session);
      notify('已发送停止指令。');
      return;
    }
    if (/^\/steer\s+\S/i.test(text)) {
      try { this.sessions.steer(session, text.replace(/^\/steer\s+/i, '')); }
      catch { notify('当前会话没有可补充的任务。'); }
      return;
    }
    const command = text.match(/^\/(session|private)(?:\s+([a-z0-9][a-z0-9_-]{0,30}))?$/i);
    if (command) {
      this.flush(adapter);
      session = command[1].toLowerCase() === 'private' ? 'private-' + (command[2] ?? 'notes') : command[2] ?? 'main';
      this.selected.set(adapter, session);
      notify('已切换会话：' + session);
      return;
    }
    let input = text;
    if (message.attachment) {
      this.flush(adapter);
      try {
        const attachment = await this.archive(message);
        if (!attachment.readable) {
          this.deliver(adapter, { privacy: attachment.private || privateSession(session) ? 'STRICT_LOCAL' : 'PUBLIC' },
            { text: '附件已归档：' + attachment.path });
          if (input) this.enqueue(adapter, session, input);
          return;
        }
        input += '\n附件路径：`' + attachment.path + '`';
      } catch { notify('附件未归档。请确认文件可下载且不超过 10 MiB。'); return; }
    }
    if (!input.trim()) return;
    const waiting = this.approvals.pending(session);
    if (waiting) notify(`新消息已排队。当前审批约剩 ${Math.ceil((waiting.expires_at - Date.now()) / 60_000)} 分钟，可用 /cancel 取消。`);
    if (message.attachment || this.sessions.busy(session)) {
      this.enqueue(adapter, session, input.trim());
      return;
    }
    const previous = this.bursts.get(adapter);
    if (previous) clearTimeout(previous.timer);
    this.bursts.set(adapter, { session, texts: [...(previous?.texts ?? []), input], timer: setTimeout(() => this.flush(adapter), 800) });
  }

  private flush(adapter: ChannelAdapter) {
    const burst = this.bursts.get(adapter);
    if (!burst) return;
    clearTimeout(burst.timer);
    this.bursts.delete(adapter);
    this.enqueue(adapter, burst.session, burst.texts.join('\n'));
  }

  private enqueue(adapter: ChannelAdapter, session: string, text: string) {
    let reply = '';
    let error = '';
    const files: Mutation[] = [];
    try {
      this.sessions.enqueue(session, text, privateSession(session), event => {
        if (event.type === 'delta') reply += event.text;
        if (event.type === 'error') error = event.text;
        if (event.type === 'BROWSER_HANDOFF') reply += '请在隔离浏览器中处理'+event.reason+' '+event.url;
        if (event.type === 'mutation') files.push(event.mutation);
        if (event.type !== 'done') return;
        const scope = { turn: event.turn, privacy: this.privacy(event.turn) };
        const changes = files.map(file => {
          const lines = file.diff.split('\n');
          const added = lines.filter(line => line.startsWith('+') && !line.startsWith('+++')).length;
          const removed = lines.filter(line => line.startsWith('-') && !line.startsWith('---')).length;
          return `${file.path}（+${added} / -${removed} 行）`;
        });
        const output = changes.length ? [reply, error, ...changes, '请在 Web 控制台查看差异或撤销。'].filter(Boolean).join('\n') :
          event.status === 'finished' ? reply || '已处理。' : error || '任务已停止。';
        this.deliver(adapter, scope, { text: output }, event.status === 'finished' ? text + '\n' + reply : undefined);
      });
    } catch {
      this.deliver(adapter, { privacy: 'PUBLIC' }, { text: '会话队列已满。' });
    }
  }

  private async archive(message: Incoming) {
    const attachment = message.attachment!;
    if ((attachment.size ?? 0) > maxAttachment) throw new Error('附件过大');
    const day = new Date().toLocaleDateString('sv-SE').replaceAll('-', '');
    const filename = attachment.name.replace(/[ .]+$/, '').replace(/[^\p{L}\p{N}_.-]/gu, '_');
    const name = Array.from(filename).slice(0, 47).join('').replace(/\.+$/, '') || 'attachment';
    const sensitive = /\.(?:pem|key|pfx|p12)$/i;
    if (sensitive.test(filename) || sensitive.test(name)) throw new Error('附件扩展名已被工作区拦截');
    mkdirSync(this.workspace.resolve('inbox', true), { recursive: true });
    mkdirSync(this.workspace.resolve('inbox/' + day, true), { recursive: true });
    const id = /^[a-z0-9_-]{1,30}$/i.test(message.id) ? message.id :
      createHash('sha256').update(message.id).digest('hex').slice(0, 24);
    const path = `inbox/${day}/${id}-${name}`;
    const chunks: Uint8Array[] = [];
    let size = 0;
    for await (const chunk of await attachment.read()) {
      size += chunk.byteLength;
      if (size > maxAttachment) throw new Error('附件过大');
      chunks.push(chunk);
    }
    const data = Buffer.concat(chunks);
    atomicWrite(this.workspace.resolve(path, true), data);
    let decoded: string | undefined;
    try { decoded = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(data); } catch {}
    return { path, private: this.workspace.isPrivate(path) || markedPrivate(decoded ?? ''),
      readable: size <= 512 * 1024 && decoded !== undefined && !decoded.includes('\0') };
  }
}
