import { useEffect, useState, type ReactNode } from 'react';
import type { MemoryKind, MemoryPrivacy, SessionSummary } from '../../../packages/shared/protocol.js';
import { Icon, type IconName } from '../icons.js';
import { ApiError } from '../lib/api.js';
import { optionalApi } from '../lib/optional-api.js';
import { DotOrb, type DotOrbState } from './dot-orb.js';

type TodayMemory = {
  id: string;
  content: string;
  privacy_level: MemoryPrivacy;
  importance: number;
  updated_at: number;
};

export type TodayData = {
  now: string;
  timezone: string;
  greeting: string;
  ownerName: string | null;
  personaTagline: string | null;
  todos: TodayMemory[];
  recentMemories: (TodayMemory & { kind: MemoryKind })[];
  mailHighlights: {
    id: string;
    account_id: string;
    from_addr: string;
    subject: string;
    title: string;
    urgency: string;
    category: string;
    received_at: number;
    summary: string[];
    action_items: string[];
    linked_session: string | null;
  }[];
  upcomingJobs: {
    id: string;
    name: string;
    kind: 'cron' | 'once' | 'heartbeat';
    next_run_at: number | null;
    status: string;
  }[];
  recentSessions: Omit<SessionSummary, 'draft_text'>[];
  recentChanges: { id: string; path: string; status: string; turn: string; session: string }[];
  counts: { activeMemories: number; pendingApprovals: number; valuableMail: number; activeJobs: number };
};

const starterPrompts = [
  ['梳理今日待办', '帮我梳理今天的待办，按优先级给出可执行的下一步。'],
  ['回顾最近记忆', '帮我回顾最近的记忆，看看有哪些值得继续跟进的事。'],
  ['整理工作区文档', '帮我看看工作区文档可以怎么整理，先列一个计划。'],
] as const;

function jobTime(at: number, now: string, timezone: string) {
  const date = new Date(at);
  const local = new Intl.DateTimeFormat('zh-CN', {
    timeZone: timezone, month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).format(date);
  const minutes = Math.round((at - Date.parse(now)) / 60_000);
  if (minutes < 0 || minutes >= 1440 || !Number.isFinite(minutes)) return local;
  return `${minutes === 0 ? '即将运行' : new Intl.RelativeTimeFormat('zh-CN').format(
    minutes < 60 ? minutes : Math.round(minutes / 60), minutes < 60 ? 'minute' : 'hour',
  )} · ${local}`;
}

function PulseCard({ icon, title, children }: { icon: IconName; title: string; children: ReactNode }) {
  return <section className="dot-pulse__card">
    <h3><Icon name={icon} />{title}</h3>
    <ul>{children}</ul>
  </section>;
}

export function TodayPulse({ data, orbState, onPrompt, onSelectSession, onFollowMail, onOpenView }: {
  data?: TodayData;
  orbState?: DotOrbState;
  onPrompt: (prompt: string) => void;
  onSelectSession: (id: string) => void;
  onFollowMail?: (id: string) => Promise<void> | void;
  onOpenView?: (view: 'apps') => void;
}) {
  const [loaded, setLoaded] = useState<TodayData>();
  const [status, setStatus] = useState<'loading' | 'ready' | 'error'>('loading');
  const [mailError, setMailError] = useState(false);

  useEffect(() => {
    if (data !== undefined) return;
    const request = new AbortController();
    setStatus('loading');
    void optionalApi<TodayData>('/api/today', 'GET', undefined, request.signal).then(value => {
      if (request.signal.aborted) return;
      setLoaded(value);
      setStatus('ready');
    }).catch(error => {
      if (!request.signal.aborted) setStatus(error instanceof ApiError && error.status === 404 ? 'ready' : 'error');
    });
    return () => request.abort();
  }, [data]);

  async function followMail(id: string) {
    setMailError(false);
    try {
      if (onFollowMail) await onFollowMail(id);
      else onOpenView?.('apps');
    } catch {
      setMailError(true);
    }
  }

  const today = data ?? loaded;
  const greeting = today?.greeting || '你好';
  const counts = today && [
    ['条记忆', today.counts.activeMemories],
    ['项待审批', today.counts.pendingApprovals],
    ['封重要邮件', today.counts.valuableMail],
    ['项日程', today.counts.activeJobs],
  ] as const;
  const hasCards = today && (today.todos.length || today.mailHighlights.length ||
    today.upcomingJobs.length || today.recentSessions.length);
  return <section className="dot-pulse" aria-label="今日一览" data-orb-state={orbState}>
    <header className="dot-pulse__greeting">
      <DotOrb state={orbState} size="lg" />
      <h2>{today?.ownerName && !greeting.endsWith(today.ownerName) ? `${greeting}，${today.ownerName}` : greeting}</h2>
      {today?.personaTagline && <p>{today.personaTagline}</p>}
      {counts && <ul className="dot-pulse__counts" aria-label="今日概况">
        {counts.map(([label, total]) => <li key={label}><strong>{total}</strong> {label}</li>)}
      </ul>}
    </header>
    {hasCards ? <div className="dot-pulse__grid">
      {!!today.todos.length && <PulseCard title="待办与记挂" icon="check">
        {today.todos.map(todo => <li key={todo.id}>
          <button type="button" className="dot-pulse__row" onClick={() => onPrompt(
            todo.privacy_level === 'STRICT_LOCAL' || todo.privacy_level === 'SENSITIVE'
              ? `请在本地查看我的待办（ID：${todo.id}），帮我梳理下一步。`
              : `帮我梳理这条待办的下一步：「${todo.content}」`,
          )}><span>{todo.content}{todo.privacy_level === 'STRICT_LOCAL' && <small>仅本地</small>}
            {todo.privacy_level === 'SENSITIVE' && <small>敏感</small>}</span><Icon name="chevronRight" /></button>
        </li>)}
      </PulseCard>}
      {!!today.mailHighlights.length && <PulseCard title="重要邮件摘要" icon="mail">
        {today.mailHighlights.map(mail => {
          const label = <span>{mail.title || mail.subject}<small>{[mail.from_addr, mail.summary[0]].filter(Boolean).join(' · ')}</small></span>;
          return <li key={mail.id}>{onFollowMail || onOpenView
            ? <button type="button" className="dot-pulse__row" onClick={() => void followMail(mail.id)}>
              {label}<Icon name="chevronRight" />
            </button>
            : <div className="dot-pulse__row">{label}</div>}</li>;
        })}
      </PulseCard>}
      {!!today.upcomingJobs.length && <PulseCard title="接下来安排" icon="clock">
        {today.upcomingJobs.map(job => <li className="dot-pulse__row" key={job.id}>
          <span>{job.name}{job.next_run_at !== null && job.next_run_at > 0 &&
            <small><time dateTime={new Date(job.next_run_at).toISOString()}>{jobTime(job.next_run_at, today.now, today.timezone)}</time></small>}</span>
        </li>)}
      </PulseCard>}
      {!!today.recentSessions.length && <PulseCard title="继续上次聊" icon="chat">
        {today.recentSessions.map(session => <li key={session.id}>
          <button type="button" className="dot-pulse__row" onClick={() => onSelectSession(session.id)}>
            <span>{session.title || '未命名对话'}{session.last_message_preview && <small>{session.last_message_preview}</small>}</span>
            <Icon name="chevronRight" />
          </button>
        </li>)}
      </PulseCard>}
    </div> : <p className="dot-companion-status" role="status">
      {!today && status === 'loading' ? '正在加载今日一览…' : !today && status === 'error' ? '今日一览暂时无法加载。' : '从一件想聊的小事开始吧。'}
    </p>}
    {mailError && <p className="dot-companion-status" role="status">暂时无法跟进这封邮件。</p>}
    <div className="dot-companion-actions dot-pulse__starters" role="group" aria-label="对话建议">
      {starterPrompts.map(([label, prompt]) => <button type="button" className="dot-companion-button" key={label}
        onClick={() => onPrompt(prompt)}>{label}<Icon name="arrow" /></button>)}
    </div>
  </section>;
}
