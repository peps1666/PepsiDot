import type { Event, Message, Privacy, Slot, ToolCall } from '../shared/protocol.js';
import type { Scope } from '../router/network.js';
import type { PiiVault } from '../router/pii.js';
import type { Store } from './store.js';
import type { DelegateReport } from '../core/subagents.js';

type Attempt = Parameters<NonNullable<Scope['trace']>>[0];
const maxObservation = 2000;
const maxDetail = 4000;
const maxArrayBytes = 128 * 1024;

function boundedArray(items: readonly unknown[]) {
  const entries: string[] = [];
  let bytes = 2;
  for (let i = items.length - 1; i >= 0; i--) {
    const json = JSON.stringify(items[i]);
    const size = Buffer.byteLength(json) + Number(entries.length > 0);
    if (bytes + size > maxArrayBytes) continue;
    entries.push(json);
    bytes += size;
  }
  return '[' + entries.reverse().join(',') + ']';
}

export class TurnTrace {
  private started = Date.now();
  readonly recalled = new Set<string>();
  private prompts: (Attempt & { response?: string })[] = [];
  private steps: (Event | { type:'delegate'; report:DelegateReport })[] = [];

  constructor(private store: Store, private vault: PiiVault, private session: string, private turn: string) {}

  private boundCall(call: ToolCall): ToolCall {
    const input = JSON.stringify(call.input);
    return input && input.length > maxDetail ? { ...call, input: input.slice(0, maxDetail - 1) + '…' } : call;
  }

  generation = (attempt: Attempt) => {
    const safe = this.vault.transform(attempt);
    this.prompts.push({ ...safe, messages: safe.messages.map((message): Message => {
      if (message.role === 'tool') return { ...message, call: this.boundCall(message.call), text: message.text.slice(0, maxObservation) };
      if (message.role === 'assistant' && message.calls) return { ...message, calls: message.calls.map(call => this.boundCall(call)) };
      return message;
    }) });
  };

  event(event: Event) {
    if (event.type === 'tool' || event.type === 'tool_result' || event.type === 'approval' || event.type === 'error' || event.type === 'BROWSER_HANDOFF') {
      const safe = this.vault.transform(event);
      if (safe.type === 'tool_result') this.steps.push({ ...safe, call: this.boundCall(safe.call), text: safe.text.slice(0, maxObservation) });
      else if (safe.type === 'tool') this.steps.push({ ...safe, call: this.boundCall(safe.call) });
      else if (safe.type === 'error') this.steps.push({ ...safe, text: safe.text.slice(0, maxDetail) });
      else this.steps.push(safe);
    }
  }

  reply(text: string) {
    const attempt = this.prompts.at(-1);
    if (attempt) attempt.response = this.vault.mask(text).slice(0, maxObservation);
  }

  delegate(report: DelegateReport) {
    this.steps.push({ type:'delegate', report: { ...report, text: this.vault.mask(report.text).slice(0, maxDetail) } });
  }

  finish(privacy: Privacy, slot: Slot) {
    const db = this.store.db;
    return this.store.transaction(() => {
      const charge = db.prepare<[string], { usd: number }>(
        "SELECT coalesce(sum(actual_usd),0) AS usd FROM usage_ledger WHERE turn_id=? AND status='settled'",
      ).get(this.turn)!.usd;
      const durationMs = Date.now() - this.started;
      db.prepare(`INSERT INTO turn_traces VALUES (?,?,?,?,?,?,?,?,?,?)`).run(this.turn,this.session,privacy,
        this.prompts.at(-1)?.slot ?? slot,boundedArray([...this.recalled]),
        boundedArray(this.prompts),boundedArray(this.steps),
        charge,durationMs,this.started);
      pruneTraces(this.store);
      return { totalUsd: charge, durationMs };
    });
  }
}

export function pruneTraces(store: Store) {
  store.db.prepare(`DELETE FROM turn_traces WHERE created_at<? OR turn_id IN
    (SELECT turn_id FROM turn_traces ORDER BY created_at DESC, rowid DESC LIMIT -1 OFFSET 500)`)
    .run(Date.now() - 14 * 86_400_000);
}
