import { randomUUID } from 'node:crypto';
import type { Store } from '../memory/store.js';
import { isLocalModel, type Config } from '../shared/config.js';
import type { Priority, Slot } from '../shared/protocol.js';

type Price = Config['pricing'][string];
type Usage = { input: number; output: number; cached: number };
type ModelUsage = { provider: string; model: string; usd: number; requests: number;
  inputTokens: number; outputTokens: number; cachedTokens: number };
type Request = {
  turn?: string; slot: Slot; priority: Priority; provider: string; model: string;
  price?: Price; estimatedInput: number; maxOutput: number; signal?: AbortSignal;
};
const units = (usd: number) => Math.round(usd * 1_000_000_000);
const roundedUp = (usd: number) => Math.ceil(usd * 1_000_000_000 - 0.00001) / 1_000_000_000;
const actualCost = (price: Price, usage: Usage) => {
  if (![usage.input, usage.output, usage.cached].every(value => Number.isFinite(value) && value >= 0)) return;
  const cached = Math.min(usage.input, usage.cached);
  const cost = ((usage.input - cached) * price.input_per_1m + usage.output * price.output_per_1m +
    cached * (price.cached_input_per_1m ?? price.input_per_1m)) / 1_000_000;
  return Number.isFinite(cost) && cost >= 0 ? cost : undefined;
};

export class BudgetError extends Error {}

export class BudgetLedger {
  private pending: { request: Request; accept: (value: ReturnType<BudgetLedger['hold']>) => void; reject: (error: unknown) => void }[] = [];
  private warned = new Set<string>();

  constructor(private store: Store, private config: Config['budget'],
    private warn: (period: string) => void = () => {}, private now = Date.now) {}

  periods() {
    const parts = new Intl.DateTimeFormat('en-CA', { timeZone: this.config.timezone, year: 'numeric', month: '2-digit', day: '2-digit' })
      .formatToParts(this.now());
    const value = (part: Intl.DateTimeFormatPartTypes) => parts.find(item => item.type === part)!.value;
    const month = value('year') + '-' + value('month');
    return { date: month + '-' + value('day'), month };
  }

  private totals(period: 'day' | 'month', key: string) {
    const column = period === 'day' ? 'billing_date' : 'billing_month';
    return this.store.db.prepare<[string], { spent: number; frozen: number }>(`
      SELECT coalesce(sum(CASE WHEN status='settled' THEN actual_usd ELSE 0 END),0) AS spent,
        coalesce(sum(CASE WHEN status='reserved' THEN estimated_max_usd ELSE 0 END),0) AS frozen
      FROM usage_ledger WHERE ${column}=?
    `).get(key)!;
  }

  report() {
    const { date, month } = this.periods();
    const day = this.totals('day', date);
    const monthly = this.totals('month', month);
    return { date, month, timezone: this.config.timezone,
      day: { ...day, cap: this.config.daily_hard_cap_usd },
      monthly: { ...monthly, cap: this.config.monthly_hard_cap_usd },
      models: this.store.db.prepare<[string], ModelUsage>(`
        SELECT provider, model, sum(actual_usd) AS usd, count(*) AS requests,
          coalesce(sum(input_tokens),0) AS inputTokens, coalesce(sum(output_tokens),0) AS outputTokens,
          coalesce(sum(cached_tokens),0) AS cachedTokens FROM usage_ledger
        WHERE billing_month=? AND status='settled' GROUP BY provider,model ORDER BY usd DESC
      `).all(month) };
  }

  reserve(request: Request) {
    return new Promise<ReturnType<BudgetLedger['hold']>>((accept, reject) => {
      if (!this.pending.length) setImmediate(() => this.dispatch());
      this.pending.push({ request, accept, reject });
    });
  }

  private dispatch() {
    const batch = this.pending.splice(0).sort((a,b) => a.request.priority.localeCompare(b.request.priority));
    for (const { request, accept, reject } of batch) {
      try { request.signal?.throwIfAborted(); accept(this.hold(request)); } catch (error) { reject(error); }
    }
  }

  private hold(request: Request) {
    return this.store.transaction(() => this.reserveInTransaction(request));
  }

  private reserveInTransaction(request: Request) {
    const { date, month } = this.periods();
    const periods = [
      ['day', date, this.config.daily_hard_cap_usd],
      ['month', month, this.config.monthly_hard_cap_usd],
    ] as const;
    const local = isLocalModel(request.provider);
    if (!local && !request.price && periods.some(([, , cap]) => cap !== undefined)) throw new BudgetError('云模型未配置单价');
    const estimated = !local && request.price ? roundedUp((
      Math.ceil(request.estimatedInput * 1.25) * Math.max(request.price.input_per_1m, request.price.cached_input_per_1m ?? 0) +
      request.maxOutput * request.price.output_per_1m) / 1_000_000) : 0;
    if (!local) for (const [period, key, cap] of periods) {
      if (cap === undefined) continue;
      const { spent, frozen } = this.totals(period, key);
      if (units(spent + frozen) + units(estimated) > units(cap)) throw new BudgetError('已达预算硬上限');
      if (request.priority >= 'P2' && (units(spent) >= units(cap * this.config.soft_warn_ratio) ||
        units(spent + frozen + estimated) > units(cap * (1 - this.config.interactive_reserve_ratio)))) {
        throw new BudgetError('后台付费请求已暂停');
      }
      if (request.priority !== 'P0' && units(spent + frozen + estimated) > units(cap * (1 - this.config.interactive_reserve_ratio))) {
        throw new BudgetError('交互保留额度仅供主会话使用');
      }
    }
    const id = randomUUID();
    this.store.db.prepare(`INSERT INTO usage_ledger(id,turn_id,slot,priority,provider,model,estimated_max_usd,
      status,billing_date,billing_month,created_at) VALUES (?,?,?,?,?,?,?,'reserved',?,?,?)`)
      .run(id, request.turn ?? null, request.slot, request.priority, request.provider, request.model, estimated, date, month, this.now());
    return { id, local, estimated, date, month };
  }

  settle(hold: ReturnType<BudgetLedger['hold']>, price: Price | undefined, usage?: Usage) {
    const usd = hold.local ? 0 : (usage && price ? actualCost(price, usage) : undefined) ?? hold.estimated;
    const tokens = (count = 0) => Number.isFinite(count) && count >= 0 ? count : 0;
    const { changes } = this.store.db.prepare(`UPDATE usage_ledger SET status='settled',input_tokens=?,output_tokens=?,cached_tokens=?,actual_usd=?
      WHERE id=? AND status='reserved'`).run(tokens(usage?.input), tokens(usage?.output), tokens(usage?.cached), usd, hold.id);
    if (changes !== 1) return 0;
    for (const [period, key, cap] of [
      ['day',hold.date,this.config.daily_hard_cap_usd], ['month',hold.month,this.config.monthly_hard_cap_usd],
    ] as const) {
      if (cap === undefined || cap <= 0 || this.warned.has(key)) continue;
      if (units(this.totals(period, key).spent) >= units(cap * this.config.soft_warn_ratio)) {
        this.warned.add(key);
        this.warn(key);
      }
    }
    return usd;
  }

  release(id: string) {
    this.store.db.prepare("UPDATE usage_ledger SET status='released' WHERE id=? AND status='reserved'").run(id);
  }
}
