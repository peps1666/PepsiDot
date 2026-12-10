import { createHash, randomUUID } from 'node:crypto';
import type { Store } from '../memory/store.js';
import type { Ticket, ToolCall } from '../shared/protocol.js';

export const APPROVAL_WINDOW_MS = 15 * 60 * 1000;

function canonical(value: unknown): string {
  if (Array.isArray(value)) return '[' + Array.from(value, canonical).join(',') + ']';
  if (value !== null && typeof value === 'object') {
    return '{' + Object.entries(value).filter(([, item]) => item !== undefined).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
      .map(([key, item]) => JSON.stringify(key) + ':' + canonical(item)).join(',') + '}';
  }
  return JSON.stringify(value) ?? 'null';
}

export function payloadHash(name: string, value: unknown) {
  return createHash('sha256').update(canonical([name, value])).digest('hex');
}

export class ApprovalHub {
  private waiting = new Map<string, () => void>();

  constructor(private store: Store, private windowMs = APPROVAL_WINDOW_MS) {}

  create(turn: string, calls: ToolCall[]): Ticket {
    const id = randomUUID();
    this.store.transaction(() => {
      this.store.db.prepare('INSERT INTO approval_tickets(id,turn,expires_at) VALUES (?, ?, ?)').run(id, turn, Date.now() + this.windowMs);
      const insert = this.store.db.prepare(`INSERT INTO approval_items(id,ticket,name,input,hash,status,idempotency_key)
        VALUES (?, ?, ?, ?, ?, 'PENDING', ?)`);
      for (const call of calls) {
        insert.run(randomUUID(), id, call.name, JSON.stringify(call.input), payloadHash(call.name, call.input), randomUUID());
      }
    });
    return this.store.ticket(id)!;
  }

  wait(id: string, signal: AbortSignal): Promise<void> {
    if (!this.store.db.open) return Promise.resolve();
    const ticket = this.store.ticket(id);
    if (!ticket?.items.some(item => item.status === 'PENDING')) return Promise.resolve();
    if (ticket.expiresAt <= Date.now()) {
      this.expire(id);
      return Promise.resolve();
    }
    return new Promise(resolve => {
      const complete = () => {
        clearTimeout(timer);
        signal.removeEventListener('abort', cancel);
        this.waiting.delete(id);
        resolve();
      };
      const cancel = () => {
        try {
          if (this.store.db.open) this.store.db.prepare(
            "UPDATE approval_items SET status = 'DENIED' WHERE ticket = ? AND status = 'PENDING'",
          ).run(id);
        } finally { complete(); }
      };
      const timer = setTimeout(() => {
        try { if (this.store.db.open) this.expire(id); }
        finally { complete(); }
      }, Math.max(0, ticket.expiresAt - Date.now())).unref();
      this.waiting.set(id, complete);
      if (signal.aborted) cancel();
      else signal.addEventListener('abort', cancel, { once: true });
    });
  }

  private expire(id: string) {
    this.store.db.prepare("UPDATE approval_items SET status = 'EXPIRED' WHERE ticket = ? AND status = 'PENDING'").run(id);
  }

  pending(session: string) {
    return this.store.db.prepare<[string, number], { id: string; expires_at: number }>(`
      SELECT a.id,a.expires_at FROM approval_tickets a JOIN turns t ON t.id=a.turn JOIN approval_items i ON i.ticket=a.id
      WHERE t.session=? AND i.status='PENDING' AND a.expires_at > ? LIMIT 1
    `).get(session, Date.now());
  }

  decide(id: string, selected: Record<string, string>, channel = 'web') {
    const ticket = this.store.transaction(() => {
      const ticket = this.store.ticket(id);
      if (!ticket) throw new Error('审批单不存在');
      if (ticket.items.every(item => item.status !== 'PENDING')) return ticket;
      if (ticket.expiresAt <= Date.now()) {
        this.expire(id);
        return this.store.ticket(id)!;
      }
      for (const [itemId, hash] of Object.entries(selected)) {
        const item = ticket.items.find(item => item.id === itemId);
        if (!item || item.hash !== hash || payloadHash(item.name, item.input) !== hash) {
          throw new Error('审批参数已变化，请重新发起审批');
        }
      }
      const update = this.store.db.prepare(`UPDATE approval_items SET status = ?,decided_by_channel=?,decided_at=?
        WHERE id = ? AND status = 'PENDING'`);
      for (const item of ticket.items) update.run(Object.hasOwn(selected, item.id) ? 'APPROVED' : 'DENIED', channel, Date.now(), item.id);
      return this.store.ticket(id)!;
    });
    this.waiting.get(id)?.();
    return ticket;
  }

  dispatch(itemId: string) {
    return this.store.db.prepare("UPDATE approval_items SET status='DISPATCHING' WHERE id=? AND status='APPROVED'")
      .run(itemId).changes === 1;
  }

  changed(itemId: string) {
    this.store.db.prepare("UPDATE approval_items SET status='FAILED',result_summary='审批基线已变化，请重新审批' WHERE id=? AND status='APPROVED'")
      .run(itemId);
  }

  cancelApproved(itemId: string) {
    this.store.db.prepare("UPDATE approval_items SET status='DENIED' WHERE id=? AND status='APPROVED'").run(itemId);
  }

  complete(itemId: string, status: 'DONE' | 'FAILED' | 'PENDING_VERIFICATION', summary?: string) {
    this.store.db.prepare("UPDATE approval_items SET status = ?,result_summary=? WHERE id = ? AND status = 'DISPATCHING'")
      .run(status, summary ?? null, itemId);
  }

  resolve(itemId: string, status: 'DONE' | 'FAILED', channel = 'web') {
    const row = this.store.db.prepare<[string], { ticket: string }>('SELECT ticket FROM approval_items WHERE id = ?').get(itemId);
    if (!row) throw new Error('审批项不存在');
    this.store.db.prepare(`UPDATE approval_items SET status=?,decided_by_channel=?,decided_at=?
      WHERE id=? AND status='PENDING_VERIFICATION'`).run(status, channel, Date.now(), itemId);
    return this.store.ticket(row.ticket)!;
  }
}
