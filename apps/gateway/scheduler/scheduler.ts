import { randomUUID } from 'node:crypto';
import { networkInterfaces } from 'node:os';
import { Cron } from 'croner';
import { z } from 'zod';
import type { Store } from '../../../packages/memory/store.js';
import type { Config } from '../../../packages/shared/config.js';
import type { BackgroundTurn, Privacy, TargetChannel } from '../../../packages/shared/protocol.js';

export const minute = 60_000;
export const hour = 60 * minute;
const consolidation = 'consolidation';
const retry = [minute, 5 * minute, 15 * minute, hour];
export const channel = z.enum(['web', 'all_im', 'feishu', 'telegram']);
const common = {
  id: z.string().min(1).optional(), name: z.string().trim().min(1), prompt: z.string().trim().min(1),
  timezone: z.string().default('Asia/Shanghai'), target_channel: channel.default('all_im'),
  permission_ceiling: z.enum(['L0', 'L1']).default('L1'), allow_l2_approval: z.boolean().default(false),
  urgency: z.enum(['normal', 'urgent']).default('normal'),
  misfire_policy: z.enum(['skip', 'catchup_once', 'catchup_within_window']).default('catchup_within_window'),
  catchup_window_sec: z.number().int().positive().default(14_400), requires_network: z.boolean().default(true),
};
export const jobInput = z.discriminatedUnion('kind', [
  z.object({ ...common, kind: z.literal('cron'), cron_expr: z.string().describe('五字段 Cron 表达式（分 时 日 月 周）') }),
  z.object({ ...common, kind: z.literal('once'), next_run_at: z.union([z.number().int(), z.iso.datetime({ offset: true })])
    .describe('带时区的 ISO 8601 时间或 Unix 毫秒') }),
]);
type Job = Omit<z.infer<typeof jobInput>, 'id' | 'kind' | 'allow_l2_approval' | 'requires_network'> & {
  id: string; kind: 'cron' | 'once' | 'heartbeat'; cron_expr: string | null; session_key: string;
  next_run_at: number; last_run_at: number | null; next_retry_at: number | null; retry_count: number;
  requires_network: number; allow_l2_approval: number; status: 'active' | 'paused' | 'waiting_network' | 'completed';
};
type JobResult = { turn?: string; privacy: Privacy; text: string; status: string; budgetSkipped?: boolean };
export type Notice = { turn?: string; privacy: Privacy; text: string; urgency: 'normal' | 'urgent'; alertKey?: string; mail?: import('../../../packages/shared/protocol.js').MailNotification };
type Notification = { id: string; target_channel: Exclude<TargetChannel, 'all_im'>; defer_reason: 'dnd' | 'offline';
  payload_json: string; created_at: number; expires_at: number; urgency: Notice['urgency']; };
type Options = {
  now?: () => number;
  online: () => Promise<boolean>;
  targets: (target: TargetChannel) => Exclude<TargetChannel, 'all_im'>[];
  send: (target: Exclude<TargetChannel, 'all_im'>, message: Notice) => Promise<void>;
  run: (session: string, prompt: string, policy: BackgroundTurn) => Promise<JobResult>;
  heartbeatText: () => string;
  consolidate?: () => Promise<void>;
};
const heartbeatResult = z.object({ notify: z.boolean(), urgency: z.enum(['normal','urgent']),
  alert_key: z.string().optional(), summary: z.string() });
const localClock = (now: number, timezone: string) => new Intl.DateTimeFormat('en-GB', {
  timeZone: timezone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
}).format(now);

export class Scheduler {
  private timer?: ReturnType<typeof setInterval>;
  private networkTimer?: ReturnType<typeof setInterval>;
  private ticking?: Promise<void>;
  private running = new Set<Promise<unknown>>();
  private sending = new Set<string>();
  private stopped = false;
  private lastOnline?: boolean;
  private now: () => number;

  constructor(private store: Store, private config: Config, private options: Options) {
    this.now = options.now ?? Date.now;
  }

  list() {
    return this.store.db.prepare<[], Job>("SELECT * FROM scheduled_jobs ORDER BY next_run_at").all();
  }

  upsert(raw: unknown, confirmL2 = false) {
    const input = jobInput.parse(raw);
    localClock(this.now(), input.timezone);
    if (input.allow_l2_approval && !confirmL2) throw new Error('开启 L2 手机审批需要用户确认');
    const id = input.id ?? randomUUID();
    if (id === consolidation) throw new Error('夜间记忆整理为内置任务');
    return this.store.db.transaction(() => {
      const existing = this.store.db.prepare<[string], Job>('SELECT * FROM scheduled_jobs WHERE id=?').get(id);
      if (existing?.kind === 'heartbeat') throw new Error('心跳通过 config.yaml 配置');
      if (existing?.last_run_at && this.store.db.prepare("SELECT 1 FROM job_runs WHERE job_id=? AND outcome='running'").get(id)) {
        throw new Error('任务正在执行');
      }
      if (!existing && this.list().length >= 50) throw new Error('任务上限为 50');
      let next: number;
      if (input.kind === 'cron') {
        if (input.cron_expr.trim().split(/\s+/).length !== 5) throw new Error('请输入五字段 Cron 表达式');
        const cron = new Cron(input.cron_expr, { timezone: input.timezone });
        const times = cron.nextRuns(512, new Date(this.now()));
        if (!times.length || times.some((time, i) => i && +time - +times[i - 1] < 5 * minute)) {
          throw new Error('Cron 间隔至少 5 分钟');
        }
        next = +times[0];
      } else {
        next = typeof input.next_run_at === 'string' ? Date.parse(input.next_run_at) : input.next_run_at;
        if (next <= this.now()) throw new Error('一次性任务需指定未来时间');
      }
      this.store.db.prepare(`
        INSERT INTO scheduled_jobs(id,name,kind,cron_expr,timezone,prompt,session_key,target_channel,permission_ceiling,
          allow_l2_approval,urgency,misfire_policy,catchup_window_sec,requires_network,next_run_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET
          name=excluded.name,kind=excluded.kind,cron_expr=excluded.cron_expr,timezone=excluded.timezone,prompt=excluded.prompt,
          target_channel=excluded.target_channel,permission_ceiling=excluded.permission_ceiling,
          allow_l2_approval=excluded.allow_l2_approval,urgency=excluded.urgency,misfire_policy=excluded.misfire_policy,
          catchup_window_sec=excluded.catchup_window_sec,requires_network=excluded.requires_network,
          next_run_at=excluded.next_run_at,status='active',retry_count=0,next_retry_at=NULL
      `).run(id,input.name,input.kind,input.kind === 'cron' ? input.cron_expr : null,input.timezone,input.prompt,'cron:' + id,
        input.target_channel,input.permission_ceiling,Number(input.allow_l2_approval),input.urgency,input.misfire_policy,
        input.catchup_window_sec,Number(input.requires_network),next);
      return this.store.db.prepare<[string], Job>('SELECT * FROM scheduled_jobs WHERE id=?').get(id)!;
    })();
  }

  pause(id: string) {
    if (id === consolidation) return false;
    return this.store.db.prepare("UPDATE scheduled_jobs SET status='paused' WHERE id=? AND kind<>'heartbeat' AND status<>'completed'").run(id).changes > 0;
  }

  delete(id: string) {
    if (id === consolidation) return false;
    return this.store.db.transaction(() => {
      if (this.store.db.prepare("SELECT 1 FROM job_runs WHERE job_id=? AND outcome='running'").get(id)) throw new Error('任务正在执行');
      this.store.db.prepare("DELETE FROM job_runs WHERE job_id IN (SELECT id FROM scheduled_jobs WHERE id=? AND kind<>'heartbeat')").run(id);
      return this.store.db.prepare("DELETE FROM scheduled_jobs WHERE id=? AND kind<>'heartbeat'").run(id).changes > 0;
    })();
  }

  start() {
    this.stopped = false;
    const heartbeat = this.config.heartbeat;
    if (heartbeat) {
      this.store.db.prepare(`
        INSERT INTO scheduled_jobs(id,name,kind,prompt,session_key,target_channel,permission_ceiling,misfire_policy,requires_network,next_run_at)
        VALUES ('heartbeat','心跳巡检','heartbeat','','heartbeat',?,'L0','catchup_once',0,?)
        ON CONFLICT(id) DO UPDATE SET status='active',target_channel=excluded.target_channel
      `).run(heartbeat.target_channel, this.now() + heartbeat.interval_minutes * minute);
    } else {
      this.store.db.prepare("UPDATE scheduled_jobs SET status='paused' WHERE id='heartbeat'").run();
    }
    if (this.options.consolidate) {
      const timezone = this.config.budget.timezone;
      const cron = new Cron('30 3 * * *',{ timezone });
      this.store.db.prepare(`
        INSERT OR IGNORE INTO scheduled_jobs(id,name,kind,cron_expr,timezone,prompt,session_key,target_channel,
          permission_ceiling,misfire_policy,requires_network,next_run_at)
        VALUES (?,'夜间记忆整理','cron','30 3 * * *',?,'','consolidation','web','L0','skip',0,?)
      `).run(consolidation,timezone,+cron.nextRun(new Date(this.now()))!);
    }
    void this.tick();
    this.timer = setInterval(() => void this.tick(), minute);
    this.timer.unref();
    if (!this.options.now) {
      const addresses = () => Object.values(networkInterfaces()).flatMap(entries =>
        (entries ?? []).filter(entry => !entry.internal).map(entry => entry.address)).sort().join(',');
      let lastAddresses = addresses();
      this.networkTimer = setInterval(() => {
        const next = addresses();
        if (next === lastAddresses) return;
        lastAddresses = next;
        void this.tick();
      }, 5000);
      this.networkTimer.unref();
    }
  }

  stop() { this.stopped = true; clearInterval(this.timer); clearInterval(this.networkTimer); }

  async close() {
    this.stop();
    await this.ticking;
    await Promise.allSettled(this.running);
  }

  tick() {
    if (this.stopped) return Promise.resolve();
    this.ticking ??= this.reconcile().finally(() => { this.ticking = undefined; });
    return this.ticking;
  }

  private async reconcile() {
    const now = this.now();
    const due = this.store.db.prepare<[number], Job>(`SELECT * FROM scheduled_jobs WHERE status IN ('active','waiting_network')
       AND next_run_at<=? AND id NOT IN (SELECT job_id FROM job_runs WHERE outcome='running') ORDER BY next_run_at`).all(now);
    const pending = this.store.db.prepare<[number], Notification>(
      "SELECT * FROM outbound_outbox WHERE status='pending' AND expires_at>? ORDER BY created_at",
    ).all(now);
    const needsNetwork = due.some(job => job.requires_network) || pending.some(row => row.target_channel !== 'web' &&
      (row.defer_reason === 'offline' || row.urgency === 'urgent' || !this.inDnd(now)));
    const online = needsNetwork ? await this.options.online() : this.lastOnline ?? true;
    if (this.stopped) return;
    const recovered = needsNetwork && online && this.lastOnline === false;
    if (needsNetwork) this.lastOnline = online;
    for (const job of due) this.advance(job, now, online, recovered);
    await this.flush(now, online);
  }

  private advance(job: Job, now: number, online: boolean, recovered: boolean) {
    const db = this.store.db;
    let scheduled = job.next_run_at;
    let next = scheduled;
    let missed = 0;
    const interval = (this.config.heartbeat?.interval_minutes ?? 5) * minute;
    const cron = job.cron_expr ? new Cron(job.cron_expr, { timezone: job.timezone }) : undefined;
    if (job.kind === 'heartbeat') {
      missed = Math.floor((now - scheduled) / interval);
      scheduled += missed * interval;
      next = scheduled + interval;
    } else if (cron) {
      let cursor = cron.nextRun(new Date(scheduled));
      while (cursor && +cursor <= now) {
        scheduled = +cursor;
        missed++;
        cursor = cron.nextRun(cursor);
      }
      next = cursor ? +cursor : scheduled;
    }
    const catchup = now - scheduled >= minute || missed > 0 || job.status === 'waiting_network';
    const expired = job.kind !== 'heartbeat' && catchup &&
      (job.misfire_policy === 'skip' || job.misfire_policy === 'catchup_within_window' && now - scheduled > job.catchup_window_sec * 1000);
    if (!expired && job.requires_network && !online) {
      if (job.next_retry_at !== null && job.next_retry_at > now) return;
      db.prepare("UPDATE scheduled_jobs SET status='waiting_network',next_retry_at=?,retry_count=retry_count+1 WHERE id=?")
        .run(now + retry[Math.min(job.retry_count, retry.length - 1)], job.id);
      return;
    }
    if (!expired && job.status === 'waiting_network' && !recovered && job.next_retry_at !== null && job.next_retry_at > now) return;
    const id = randomUUID();
    db.transaction(() => {
      db.prepare(`UPDATE scheduled_jobs SET next_run_at=?,last_run_at=?,status=?,next_retry_at=NULL,retry_count=0 WHERE id=?`)
        .run(next, now, job.kind === 'once' || next === scheduled ? 'completed' : 'active', job.id);
      db.prepare(`INSERT INTO job_runs(id,job_id,scheduled_at,started_at,finished_at,is_catchup,missed_runs,outcome)
        VALUES (?,?,?,?,?,?,?,?)`).run(id,job.id,scheduled,now,expired ? now : null,Number(catchup),missed + Number(catchup),'running');
      if (expired) db.prepare("UPDATE job_runs SET outcome='skipped_expired' WHERE id=?").run(id);
    })();
    if (expired) return;
    this.track(this.runJob(job, id, scheduled, catchup, missed + Number(catchup), now));
  }

  private track(promise: Promise<unknown>) {
    const task = promise.catch(() => console.error('PepsiDot 调度执行失败')).finally(() => this.running.delete(task));
    this.running.add(task);
  }

  private async runJob(job: Job, id: string, scheduled: number, catchup: boolean, missed: number, now: number) {
    const db = this.store.db;
    const heartbeat = job.kind === 'heartbeat';
    const prompt = heartbeat ? this.options.heartbeatText().trim() : job.prompt;
    let outcome = 'silent_ok';
    let turn: string | undefined;
    let notified = false;
    try {
      if (job.id === consolidation && this.options.consolidate) {
        await this.options.consolidate();
        return;
      }
      if (!prompt) return;
      const timing = catchup ? `\n补发元数据：${JSON.stringify({ isCatchUp: true, scheduledAt: new Date(scheduled).toISOString(), missedRuns: missed,
        sinceTimestamp: job.next_run_at })}` : '';
      const protocol = heartbeat ? '\n只输出 JSON {notify, urgency, alert_key, summary}。检查无异常时 notify=false。' : '';
      const result = await this.options.run(job.session_key, prompt + timing + protocol, {
        kind: heartbeat ? 'heartbeat' : 'cron', ceiling: job.permission_ceiling, allowL2: Boolean(job.allow_l2_approval),
        localOnly: !heartbeat && !job.requires_network,
      });
      turn = result.turn;
      if (result.status !== 'finished') { outcome = result.budgetSkipped ? 'skipped_budget' : 'failed'; return; }
      const selection = heartbeat ? heartbeatResult.parse(JSON.parse(result.text.trim().replace(/^\x60{3}(?:json)?\s*|\s*\x60{3}$/gi, ''))) :
        { notify: true, urgency: job.urgency, summary: result.text, alert_key: undefined };
      if (!selection.notify || !selection.summary.trim()) return;
      if (selection.alert_key && db.prepare(`SELECT 1 FROM outbound_outbox WHERE created_at>? AND status<>'expired'
        AND json_extract(payload_json,'$.alertKey')=? LIMIT 1`).get(now - 6 * hour, selection.alert_key)) return;
      const heading = catchup ? `[延迟补发 · 原定 ${localClock(scheduled, job.timezone)}]\n` : '';
      await this.notify(job.target_channel, { turn, privacy: result.privacy, text: heading + selection.summary,
        urgency: selection.urgency, alertKey: selection.alert_key }, this.isMorning(job));
      notified = true;
      outcome = 'succeeded';
    } catch { outcome = 'failed'; }
    finally {
      db.prepare('UPDATE job_runs SET turn_id=?,finished_at=?,notified=?,outcome=? WHERE id=?')
        .run(turn ?? null, this.now(), Number(notified), outcome, id);
    }
  }

  webhook(id: string, input: string, target: TargetChannel) {
    this.track(this.options.run(`webhook:${id}`, input, { kind: 'webhook', ceiling: 'L0' }).then(result => {
      if (result.status === 'finished' && result.text) return this.notify(target, {
        turn: result.turn, privacy: result.privacy, text: result.text, urgency: 'normal',
      });
    }));
  }

  private inDnd(now: number) {
    const dnd = this.config.dnd;
    if (!dnd) return false;
    const clock = localClock(now, dnd.timezone);
    return dnd.start < dnd.end ? clock >= dnd.start && clock < dnd.end :
      dnd.start !== dnd.end && (clock >= dnd.start || clock < dnd.end);
  }

  private isMorning(job: Job) {
    return job.kind === 'cron' && /晨报|早报|morning-briefing/i.test(job.name + '\n' + job.prompt);
  }

  private morningPending(target: Notification['target_channel'], now: number) {
    return this.list().some(job => {
      if (!this.isMorning(job) || job.status === 'paused' || !this.options.targets(job.target_channel).includes(target)) return false;
      const morning = new Intl.DateTimeFormat('en-CA', { timeZone: job.timezone });
      return Boolean(this.store.db.prepare("SELECT 1 FROM job_runs WHERE job_id=? AND outcome='running'").get(job.id)) ||
        ['active','waiting_network'].includes(job.status) && morning.format(job.next_run_at) === morning.format(now) &&
        localClock(job.next_run_at, job.timezone) < '12:00';
    });
  }

  async notify(target: TargetChannel, notice: Notice, morning = false, commit?: () => void) {
    const now = this.now();
    const destinations = [...new Set([...this.options.targets(target), ...(notice.mail ? ['web' as const] : [])])];
    const dnd = this.inDnd(now) && notice.urgency !== 'urgent';
    const insert = this.store.db.prepare(`INSERT INTO outbound_outbox(id,target_channel,defer_reason,urgency,
      payload_json,created_at,expires_at,status) VALUES (?,?,?,?,?,?,?,'pending')`);
    const rows = this.store.db.transaction(() => {
      const queued = destinations.map(destination => {
        const id = randomUUID();
        insert.run(id,destination,dnd ? 'dnd' : 'offline',notice.urgency,JSON.stringify(notice),now,now + 4 * 24 * hour);
        return { id,destination };
      });
      commit?.();
      return queued;
    })();
    if (dnd) return;
    const online = destinations.some(destination => destination !== 'web') ? this.options.online().catch(() => false) : Promise.resolve(true);
    await Promise.all(rows.map(async ({ id,destination }) => {
      if (destination !== 'web' && !await online) return;
      const previous = morning && !this.inDnd(now) ? this.store.db.prepare<[string, number, Privacy], Notification>(`
        SELECT * FROM outbound_outbox WHERE status='pending' AND defer_reason='dnd' AND target_channel=?
        AND expires_at>? AND json_extract(payload_json,'$.privacy')=? ORDER BY created_at
      `).all(destination, now, notice.privacy) : [];
      const message = previous.length ? { ...notice, text: notice.text + '\n\n免打扰期间的通知\n' +
        previous.map(row => '- ' + (JSON.parse(row.payload_json) as Notice).text).join('\n') } : notice;
      await this.sendRows(destination, [id], message, 'delivered', previous.map(row => row.id));
    }));
  }

  private async sendRows(destination: Notification['target_channel'], ids: string[], notice: Notice, status: 'delivered' | 'merged',
    extra: string[] = []) {
    const all = [...ids, ...extra];
    const pending = this.store.db.prepare("SELECT 1 FROM outbound_outbox WHERE id=? AND status='pending'");
    if (all.some(id => this.sending.has(id) || !pending.get(id))) return;
    all.forEach(id => this.sending.add(id));
    try {
      await this.options.send(destination, notice);
      const db = this.store.db;
      db.transaction(() => {
        const update = db.prepare('UPDATE outbound_outbox SET status=? WHERE id=?');
        for (const id of ids) update.run(status, id);
        for (const id of extra) update.run('merged', id);
        if (destination === 'web') {
          if (status === 'merged') {
            const now = this.now();
            db.prepare(`INSERT INTO outbound_outbox(id,target_channel,defer_reason,urgency,payload_json,created_at,expires_at,status)
              VALUES (?,'web','dnd',?,?,?,?,'delivered')`)
              .run(randomUUID(),notice.urgency,JSON.stringify(notice),now,now + 4 * 24 * hour);
          } else {
            db.prepare('UPDATE outbound_outbox SET payload_json=? WHERE id=?').run(JSON.stringify(notice),ids[0]);
          }
        }
      })();
    } catch {
      const update = this.store.db.prepare('UPDATE outbound_outbox SET retry_count=retry_count+1 WHERE id=?');
      for (const id of ids) update.run(id);
    } finally {
      all.forEach(id => this.sending.delete(id));
    }
  }

  private async flush(now: number, online: boolean) {
    const db = this.store.db;
    db.prepare("UPDATE outbound_outbox SET status='expired' WHERE status='pending' AND expires_at<=?").run(now);
    const rows = db.prepare<[], Notification>("SELECT * FROM outbound_outbox WHERE status='pending' ORDER BY created_at").all();
    const grouped = new Map<string, Notification[]>();
    for (const row of rows) {
      if (!online && row.target_channel !== 'web') continue;
      if (row.defer_reason !== 'dnd' || row.urgency === 'urgent') {
        await this.sendRows(row.target_channel, [row.id], JSON.parse(row.payload_json), 'delivered');
      } else if (!this.inDnd(now) && !this.morningPending(row.target_channel, now)) {
        const key = row.target_channel + ':' + (JSON.parse(row.payload_json) as Notice).privacy;
        const prior = grouped.get(key) ?? [];
        prior.push(row);
        grouped.set(key, prior);
      }
    }
    for (const group of grouped.values()) {
      const notices = group.map(row => JSON.parse(row.payload_json) as Notice);
      await this.sendRows(group[0].target_channel, group.map(row => row.id),
        { privacy: notices[0].privacy, urgency: 'normal', text: '免打扰期间的通知\n' + notices.map(item => '- ' + item.text).join('\n'),
          mail: notices.findLast(notice => notice.mail)?.mail }, 'merged');
    }
  }

  notices() {
    return this.store.db.prepare<[], Notification>(`SELECT * FROM outbound_outbox WHERE target_channel='web'
      AND status='delivered' ORDER BY created_at DESC LIMIT 100`).all()
      .map(row => ({ id: row.id, createdAt: row.created_at, ...(JSON.parse(row.payload_json) as Notice) }));
  }

  async drain() { await Promise.allSettled(this.running); }
}
