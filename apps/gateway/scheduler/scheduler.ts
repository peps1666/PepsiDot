import { randomUUID } from 'node:crypto';
import { networkInterfaces } from 'node:os';
import { Cron } from 'croner';
import { z } from 'zod';
import type { Store } from '../../../packages/memory/store.js';
import type { Config } from '../../../packages/shared/config.js';
import type { BackgroundTurn, Privacy, TargetChannel } from '../../../packages/shared/protocol.js';
import { targetChannels } from '../../../packages/shared/protocol.js';
import { HttpError } from '../http-error.js';

export const minute = 60_000;
export const hour = 60 * minute;
const consolidation = 'consolidation';
const builtinIds = ['heartbeat', consolidation];
const retry = [minute, 5 * minute, 15 * minute, hour];
const retention = 4 * 24 * hour;
const maxDeliveryAttempts = 8;
const cronCatchupLimit = 1024;
export const channel = z.enum(targetChannels);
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
type JobRun = {
  id: string; job_id: string; turn_id: string | null; scheduled_at: number; started_at: number;
  finished_at: number | null; is_catchup: number; missed_runs: number; notified: number; outcome: string;
};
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
  changed?: (action: 'upsert' | 'pause' | 'resume' | 'run' | 'delete') => void;
};
const heartbeatResult = z.object({ notify: z.boolean(), urgency: z.enum(['normal','urgent']),
  alert_key: z.string().optional(), summary: z.string() });
function parseHeartbeat(text: string) {
  const starts: number[] = [];
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (quoted) {
      if (char === '\\') i++;
      else if (char === '"') quoted = false;
      continue;
    }
    if (char === '{') starts.push(i);
    else if (char === '"' && starts.length) quoted = true;
    else if (char === '}' && starts.length) {
      const start = starts.pop()!;
      if (i - start > 32_768) continue;
      try {
        const result = heartbeatResult.safeParse(JSON.parse(text.slice(start, i + 1)));
        if (result.success) return result.data;
      } catch { /* Allow incidental braces in prose. */ }
    }
  }
  throw new Error('心跳响应缺少有效 JSON');
}
const localClock = (now: number, timezone: string) => new Intl.DateTimeFormat('en-GB', {
  timeZone: timezone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
}).format(now);

export class Scheduler {
  private timer?: ReturnType<typeof setInterval>;
  private networkTimer?: ReturnType<typeof setInterval>;
  private ticking?: Promise<void>;
  private tickingAt = 0;
  private running = new Set<Promise<unknown>>();
  private sending = new Set<string>();
  private stopped = false;
  private lastOnline?: boolean;
  private now: () => number;

  constructor(private store: Store, private config: Config, private options: Options) {
    this.now = options.now ?? Date.now;
    store.transaction(() => {
      if (!store.db.prepare<[], { name: string }>('PRAGMA table_info(outbound_outbox)').all()
        .some(column => column.name === 'next_attempt_at')) {
        store.db.exec('ALTER TABLE outbound_outbox ADD COLUMN next_attempt_at INTEGER NOT NULL DEFAULT 0');
      }
    });
  }

  list() {
    return this.store.db.prepare<[], Job>("SELECT * FROM scheduled_jobs ORDER BY next_run_at").all();
  }

  upsert(raw: unknown, confirmL2 = false) {
    const input = jobInput.parse(raw);
    try { localClock(this.now(), input.timezone); }
    catch { throw new HttpError(400, '时区无效'); }
    if (input.allow_l2_approval && !confirmL2) throw new HttpError(400, '开启 L2 手机审批需要用户确认');
    const id = input.id ?? randomUUID();
    if (id === consolidation) throw new HttpError(409, '夜间记忆整理为内置任务');
    const job = this.store.transaction(() => {
      const existing = this.store.db.prepare<[string], Job>('SELECT * FROM scheduled_jobs WHERE id=?').get(id);
      if (existing?.kind === 'heartbeat') throw new HttpError(409, '心跳通过 config.yaml 配置');
      if (existing && this.store.db.prepare("SELECT 1 FROM job_runs WHERE job_id=? AND outcome='running'").get(id)) {
        throw new HttpError(409, '任务正在执行');
      }
      if (!existing && this.list().filter(job => !builtinIds.includes(job.id)).length >= 50) {
        throw new HttpError(429, '任务上限为 50');
      }
      let next: number;
      if (input.kind === 'cron') {
        if (input.cron_expr.trim().split(/\s+/).length !== 5) throw new HttpError(400, '请输入五字段 Cron 表达式');
        let times: Date[];
        try { times = new Cron(input.cron_expr, { timezone: input.timezone }).nextRuns(512, new Date(this.now())); }
        catch { throw new HttpError(400, 'Cron 表达式无效'); }
        if (!times.length || times.some((time, i) => i && +time - +times[i - 1] < 5 * minute)) {
          throw new HttpError(400, 'Cron 间隔至少 5 分钟');
        }
        next = +times[0];
      } else {
        next = typeof input.next_run_at === 'string' ? Date.parse(input.next_run_at) : input.next_run_at;
        if (next <= this.now()) throw new HttpError(400, '一次性任务需指定未来时间');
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
    });
    this.options.changed?.('upsert');
    return job;
  }

  pause(id: string) {
    if (id === consolidation) return false;
    const paused = this.store.db.prepare("UPDATE scheduled_jobs SET status='paused' WHERE id=? AND kind<>'heartbeat' AND status<>'completed'").run(id).changes > 0;
    if (paused) this.options.changed?.('pause');
    return paused;
  }

  resume(id: string) {
    const job = this.store.db.prepare<[string], Job>(
      "SELECT * FROM scheduled_jobs WHERE id=? AND status='paused' AND kind IN ('cron','once')",
    ).get(id);
    if (!job || id === consolidation) return false;
    const now = this.now();
    const next = job.cron_expr ? new Cron(job.cron_expr, { timezone: job.timezone }).nextRun(new Date(now))
      : Math.max(now, job.next_run_at);
    if (next === null) return false;
    this.store.db.prepare("UPDATE scheduled_jobs SET status='active',next_run_at=?,next_retry_at=NULL,retry_count=0 WHERE id=?")
      .run(+next, id);
    this.options.changed?.('resume');
    return true;
  }

  runs(jobId: string, limit = 50) {
    return this.store.db.prepare<[string, number], JobRun>('SELECT * FROM job_runs WHERE job_id=? ORDER BY started_at DESC, rowid DESC LIMIT ?')
      .all(jobId, Math.min(200, Math.max(1, Math.trunc(limit) || 50)));
  }

  async runNow(id: string) {
    const db = this.store.db;
    const available = () => {
      if (this.stopped) throw new HttpError(503, '调度器正在关闭');
      const job = db.prepare<[string], Job>('SELECT * FROM scheduled_jobs WHERE id=?').get(id);
      if (!job) throw new HttpError(404, '任务不存在');
      if (db.prepare("SELECT 1 FROM job_runs WHERE job_id=? AND outcome='running'").get(id)) {
        throw new HttpError(409, '任务正在执行');
      }
      return job;
    };
    let job = available();
    if (job.requires_network) {
      const online = await Promise.resolve().then(() => this.options.online()).catch(() => false);
      // The regular scheduler or another request may have started while checking connectivity.
      job = available();
      if (job.requires_network && !online) throw new HttpError(503, '任务需要网络，当前离线');
    }
    const runId = randomUUID();
    const now = this.now();
    this.store.transaction(() => {
      job = available();
      db.prepare("INSERT INTO job_runs(id,job_id,scheduled_at,started_at,is_catchup,outcome) VALUES (?,?,?,?,0,'running')")
        .run(runId, id, now, now);
      db.prepare('UPDATE scheduled_jobs SET last_run_at=? WHERE id=?').run(now, id);
    });
    this.options.changed?.('run');
    this.track(this.runJob(job, runId, now, false, 0, now));
    return runId;
  }

  delete(id: string) {
    if (id === consolidation) return false;
    const removed = this.store.transaction(() => {
      if (this.store.db.prepare("SELECT 1 FROM job_runs WHERE job_id=? AND outcome='running'").get(id)) throw new HttpError(409, '任务正在执行');
      this.store.db.prepare("DELETE FROM job_runs WHERE job_id IN (SELECT id FROM scheduled_jobs WHERE id=? AND kind<>'heartbeat')").run(id);
      return this.store.db.prepare("DELETE FROM scheduled_jobs WHERE id=? AND kind<>'heartbeat'").run(id).changes > 0;
    });
    if (removed) this.options.changed?.('delete');
    return removed;
  }

  start() {
    clearInterval(this.timer);
    clearInterval(this.networkTimer);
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
        INSERT INTO scheduled_jobs(id,name,kind,cron_expr,timezone,prompt,session_key,target_channel,
          permission_ceiling,misfire_policy,requires_network,next_run_at)
        VALUES (?,'夜间记忆整理','cron','30 3 * * *',?,'','consolidation','web','L0','skip',0,?)
        ON CONFLICT(id) DO UPDATE SET timezone=excluded.timezone,next_run_at=excluded.next_run_at
          WHERE scheduled_jobs.timezone<>excluded.timezone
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

  tick(): Promise<void> {
    if (this.stopped) return Promise.resolve();
    const now = this.now();
    if (this.ticking) return now > this.tickingAt ? this.ticking.then(() => this.tick()) : this.ticking;
    this.tickingAt = now;
    this.ticking = (async () => {
      try { await this.reconcile(now); }
      catch (error) { console.error('PepsiDot 调度检查失败', error); }
      finally { this.ticking = undefined; }
    })();
    return this.ticking;
  }

  private async reconcile(now: number) {
    this.store.db.prepare('DELETE FROM webhook_events WHERE received_at<?').run(now - retention);
    const expired = this.store.db.prepare<[number], { id: string }>(
      'SELECT id FROM outbound_outbox WHERE expires_at<=?',
    ).all(now);
    const prune = this.store.db.prepare('DELETE FROM outbound_outbox WHERE id=?');
    this.store.transaction(() => {
      for (const row of expired) if (!this.sending.has(row.id)) prune.run(row.id);
    });
    const findDue = this.store.db.prepare<[number], Job>(`SELECT * FROM scheduled_jobs WHERE status IN ('active','waiting_network')
       AND next_run_at<=? AND id NOT IN (SELECT job_id FROM job_runs WHERE outcome='running') ORDER BY next_run_at`);
    const due = findDue.all(now);
    const pending = this.store.db.prepare<[number, number], Notification>(
      "SELECT * FROM outbound_outbox WHERE status='pending' AND expires_at>? AND next_attempt_at<=? ORDER BY created_at",
    ).all(now, now);
    const needsNetwork = due.some(job => job.requires_network) || pending.some(row => row.target_channel !== 'web' &&
      (row.defer_reason === 'offline' || row.urgency === 'urgent' || !this.inDnd(now)));
    const online = needsNetwork ? await this.options.online() : this.lastOnline ?? true;
    if (this.stopped) return;
    const recovered = needsNetwork && online && this.lastOnline === false;
    if (needsNetwork) this.lastOnline = online;
    for (const job of needsNetwork ? findDue.all(now) : due) this.advance(job, now, online, recovered);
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
      while (cursor && +cursor <= now && missed < cronCatchupLimit) {
        scheduled = +cursor;
        missed++;
        cursor = cron.nextRun(cursor);
      }
      if (cursor && +cursor <= now) {
        // Find the latest due time without visiting every missed occurrence.
        let low = +cursor;
        scheduled = low;
        let high = now + 1;
        while (low + 1 < high) {
          const middle = Math.floor((low + high) / 2);
          const candidate = cron.nextRun(new Date(middle - 1));
          if (candidate && +candidate <= now) {
            low = middle;
            scheduled = Math.max(scheduled, +candidate);
          } else high = middle;
        }
        missed++;
        cursor = cron.nextRun(new Date(now));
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
    this.store.transaction(() => {
      db.prepare(`UPDATE scheduled_jobs SET next_run_at=?,last_run_at=?,status=?,next_retry_at=NULL,retry_count=0 WHERE id=?`)
        .run(next, now, job.kind === 'once' || next === scheduled ? 'completed' : 'active', job.id);
      db.prepare(`INSERT INTO job_runs(id,job_id,scheduled_at,started_at,finished_at,is_catchup,missed_runs,outcome)
        VALUES (?,?,?,?,?,?,?,?)`).run(id,job.id,scheduled,now,expired ? now : null,Number(catchup),missed + Number(catchup),'running');
      if (expired) db.prepare("UPDATE job_runs SET outcome='skipped_expired' WHERE id=?").run(id);
    });
    this.options.changed?.('run');
    if (expired) return;
    this.track(this.runJob(job, id, scheduled, catchup, missed + Number(catchup), now));
  }

  private track(promise: Promise<unknown>) {
    const task = promise.catch(error => console.error('PepsiDot 调度执行失败', error)).finally(() => this.running.delete(task));
    this.running.add(task);
  }

  private async runJob(job: Job, id: string, scheduled: number, catchup: boolean, missed: number, now: number) {
    const db = this.store.db;
    const heartbeat = job.kind === 'heartbeat';
    let outcome = 'silent_ok';
    let turn: string | undefined;
    let notified = false;
    try {
      const prompt = heartbeat ? this.options.heartbeatText().trim() : job.prompt;
      if (job.id === consolidation && this.options.consolidate) {
        await this.options.consolidate();
        outcome = 'succeeded';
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
      const selection = heartbeat ? parseHeartbeat(result.text) :
        { notify: true, urgency: job.urgency, summary: result.text, alert_key: undefined };
      if (!selection.notify || !selection.summary.trim()) return;
      if (selection.alert_key && db.prepare(`SELECT 1 FROM outbound_outbox WHERE created_at>? AND status<>'expired'
        AND json_extract(payload_json,'$.alertKey')=? LIMIT 1`).get(now - 6 * hour, selection.alert_key)) return;
      const heading = catchup ? `[延迟补发 · 原定 ${localClock(scheduled, job.timezone)}]\n` : '';
      await this.notify(job.target_channel, { turn, privacy: result.privacy, text: heading + selection.summary,
        urgency: selection.urgency, alertKey: selection.alert_key }, this.isMorning(job));
      notified = true;
      outcome = 'succeeded';
    } catch (error) {
      outcome = 'failed';
      console.error('PepsiDot 定时任务失败', job.id, error);
    }
    finally {
      db.prepare('UPDATE job_runs SET turn_id=?,finished_at=?,notified=?,outcome=? WHERE id=?')
        .run(turn ?? null, this.now(), Number(notified), outcome, id);
      this.options.changed?.('run');
    }
  }

  webhook(id: string, input: string, target: TargetChannel) {
    if (this.stopped) throw new HttpError(503, '调度器正在关闭');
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

  notify(target: TargetChannel, notice: Notice, morning = false, commit?: () => void) {
    const delivery = this.queueNotice(target, notice, morning, commit);
    this.track(delivery);
    return delivery;
  }

  private async queueNotice(target: TargetChannel, notice: Notice, morning: boolean, commit?: () => void) {
    const now = this.now();
    const destinations = [...new Set([...this.options.targets(target), ...(notice.mail ? ['web' as const] : [])])];
    const dnd = this.inDnd(now) && notice.urgency !== 'urgent';
    const insert = this.store.db.prepare(`INSERT INTO outbound_outbox(id,target_channel,defer_reason,urgency,
      payload_json,created_at,expires_at,status) VALUES (?,?,?,?,?,?,?,'pending')`);
    const rows = this.store.transaction(() => {
      const queued = destinations.map(destination => {
        const id = randomUUID();
        insert.run(id,destination,dnd ? 'dnd' : 'offline',notice.urgency,JSON.stringify(notice),now,now + retention);
        return { id,destination };
      });
      commit?.();
      return queued;
    });
    if (dnd) return;
    for (const { id } of rows) this.sending.add(id);
    const online = destinations.some(destination => destination !== 'web')
      ? Promise.resolve().then(() => this.options.online()).catch(() => false) : Promise.resolve(true);
    await Promise.all(rows.map(async ({ id,destination }) => {
      try {
        if (destination !== 'web' && !await online) return;
        const previous = morning && !this.inDnd(now) ? this.store.db.prepare<[string, number, number, Privacy], Notification>(`
          SELECT * FROM outbound_outbox WHERE status='pending' AND defer_reason='dnd' AND target_channel=?
          AND expires_at>? AND next_attempt_at<=? AND json_extract(payload_json,'$.privacy')=? ORDER BY created_at
        `).all(destination, now, now, notice.privacy) : [];
        this.sending.delete(id);
        await this.sendRows(destination, [id], notice, 'delivered', previous);
      } finally { this.sending.delete(id); }
    }));
  }

  private async sendRows(destination: Notification['target_channel'], ids: string[], notice: Notice, status: 'delivered' | 'merged',
    extra: Notification[] = []) {
    const pending = this.store.db.prepare(
      "SELECT 1 FROM outbound_outbox WHERE id=? AND status='pending' AND expires_at>? AND next_attempt_at<=?",
    );
    const now = this.now();
    const claimable = (id: string) => !this.sending.has(id) && Boolean(pending.get(id, now, now));
    if (!ids.every(claimable)) return;
    const merged = extra.filter(row => claimable(row.id));
    const all = [...ids, ...merged.map(row => row.id)];
    all.forEach(id => this.sending.add(id));
    try {
      if (merged.length) notice = { ...notice, text: notice.text + '\n\n免打扰期间的通知\n' +
        merged.map(row => '- ' + (JSON.parse(row.payload_json) as Notice).text).join('\n') };
      await this.options.send(destination, notice);
      const db = this.store.db;
      this.store.transaction(() => {
        const update = db.prepare('UPDATE outbound_outbox SET status=? WHERE id=?');
        for (const id of ids) update.run(status, id);
        for (const row of merged) update.run('merged', row.id);
        if (destination === 'web') {
          if (status === 'merged') {
            const now = this.now();
            db.prepare(`INSERT INTO outbound_outbox(id,target_channel,defer_reason,urgency,payload_json,created_at,expires_at,status)
              VALUES (?,'web','dnd',?,?,?,?,'delivered')`)
              .run(randomUUID(),notice.urgency,JSON.stringify(notice),now,now + retention);
          } else {
            db.prepare('UPDATE outbound_outbox SET payload_json=? WHERE id=?').run(JSON.stringify(notice),ids[0]);
          }
        }
      });
    } catch (error) {
      console.error('PepsiDot 通知发送失败', destination, error);
      const update = this.store.db.prepare(`UPDATE outbound_outbox SET retry_count=retry_count+1,
        next_attempt_at=?+MIN(?, ?*(1 << MIN(retry_count, 10))),
        status=CASE WHEN retry_count+1>=? THEN 'expired' ELSE status END WHERE id=?`);
      for (const id of all) update.run(this.now(), hour, minute, maxDeliveryAttempts, id);
    } finally {
      all.forEach(id => this.sending.delete(id));
    }
  }

  private async flush(now: number, online: boolean) {
    const db = this.store.db;
    const rows = db.prepare<[number, number], Notification>(
      "SELECT * FROM outbound_outbox WHERE status='pending' AND expires_at>? AND next_attempt_at<=? ORDER BY created_at",
    ).all(now, now);
    const grouped = new Map<string, Notification[]>();
    for (const row of rows) {
      if (this.sending.has(row.id) || !online && row.target_channel !== 'web') continue;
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
