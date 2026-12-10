import { createHmac, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import type { Config } from '../../../packages/shared/config.js';
import { externalContent } from '../../../packages/shared/content.js';
import type { Store } from '../../../packages/memory/store.js';
import type { Scheduler } from './scheduler.js';

const eventSchema = z.object({ event_id: z.string().min(1).max(200) });

export function receiveWebhook(store: Store, scheduler: Scheduler, config: Config, id: string,
  timestamp: string, signature: string, body: Buffer, now = Date.now()) {
  const hook = Object.hasOwn(config.webhooks, id) ? config.webhooks[id] : undefined;
  if (!hook) return { status: 404 as const, accepted: false };
  const secret = process.env[hook.secret_env];
  const received = Number(timestamp) * (timestamp.length <= 10 ? 1000 : 1);
  const signed = signature.replace(/^sha256=/i, '');
  if (!secret || !/^\d{10,13}$/.test(timestamp) || Math.abs(now - received) > 300_000 || !/^[a-fA-F0-9]{64}$/.test(signed)) {
    return { status: 401 as const, accepted: false };
  }
  const expected = createHmac('sha256', secret).update(timestamp + '.').update(body).digest();
  if (!timingSafeEqual(expected, Buffer.from(signed, 'hex'))) return { status: 401 as const, accepted: false };
  let event: string;
  try { event = eventSchema.parse(JSON.parse(body.toString('utf8'))).event_id; }
  catch { return { status: 400 as const, accepted: false }; }
  const inserted = store.db.prepare('INSERT OR IGNORE INTO webhook_events VALUES (?,?,?)').run(id,event,now).changes;
  if (inserted) {
    try {
      scheduler.webhook(id, hook.prompt + '\n' + externalContent(body.toString('utf8')), hook.target_channel);
    } catch (error) {
      store.db.prepare('DELETE FROM webhook_events WHERE hook_id=? AND event_id=?').run(id, event);
      throw error;
    }
  }
  return { status: 202 as const, accepted: true, duplicate: !inserted };
}
