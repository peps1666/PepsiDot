import type { Event, Message, Privacy, Slot } from '../shared/protocol.js';
import type { Scope } from '../router/network.js';
import type { PiiVault } from '../router/pii.js';
import type { Store } from './store.js';
import type { DelegateReport } from '../core/subagents.js';

type Attempt = Parameters<NonNullable<Scope['trace']>>[0];
const maxObservation = 2000;

export class TurnTrace {
  private started = Date.now();
  readonly recalled = new Set<string>();
  private prompts: (Attempt & { response?: string })[] = [];
  private steps: (Event | { type:'delegate'; report:DelegateReport })[] = [];

  constructor(private store: Store, private vault: PiiVault, private session: string, private turn: string) {}

  generation = (attempt: Attempt) => {
    this.prompts.push({ ...attempt, messages: this.vault.transform(attempt.messages).map((message: Message) =>
      message.role === 'tool' ? { ...message, text: message.text.slice(0, maxObservation) } : message) });
  };

  event(event: Event) {
    if (event.type === 'tool' || event.type === 'tool_result' || event.type === 'approval' || event.type === 'error' || event.type === 'BROWSER_HANDOFF') {
      this.steps.push(event.type === 'tool_result' ? { ...event, text: event.text.slice(0, maxObservation) } : event);
    }
  }

  reply(text: string) {
    const attempt = this.prompts.at(-1);
    if (attempt) attempt.response = this.vault.mask(text).slice(0, maxObservation);
  }

  delegate(report: DelegateReport) { this.steps.push({ type:'delegate',report }); }

  finish(privacy: Privacy, slot: Slot) {
    const db = this.store.db;
    db.transaction(() => {
      const charge = db.prepare<[string], { usd: number }>(
        "SELECT coalesce(sum(actual_usd),0) AS usd FROM usage_ledger WHERE turn_id=? AND status='settled'",
      ).get(this.turn)!.usd;
      db.prepare(`INSERT INTO turn_traces VALUES (?,?,?,?,?,?,?,?,?,?)`).run(this.turn,this.session,privacy,
        this.prompts.at(-1)?.slot ?? slot,JSON.stringify([...this.recalled]),
        JSON.stringify(this.vault.transform(this.prompts)),JSON.stringify(this.vault.transform(this.steps)),
        charge,Date.now()-this.started,this.started);
      pruneTraces(this.store);
    })();
  }
}

export function pruneTraces(store: Store) {
  store.db.prepare(`DELETE FROM turn_traces WHERE created_at<? OR turn_id IN
    (SELECT turn_id FROM turn_traces ORDER BY created_at DESC, rowid DESC LIMIT -1 OFFSET 500)`)
    .run(Date.now() - 14 * 86_400_000);
}
