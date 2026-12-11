import { isValidElement, memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from 'react';
import Markdown, { type Components } from 'react-markdown';
import remarkBreaks from 'remark-breaks';
import remarkGfm from 'remark-gfm';
import type { Event, Mutation, Privacy, Ticket } from '../../../packages/shared/protocol.js';
import { CopyButton } from './copy-button.js';
import { ArtifactCanvas, extractArtifacts, type ArtifactItem } from './artifact-canvas.js';
import { DotOrb, type DotOrbState } from './dot-orb.js';
import { ReadAloudButton, VoiceInputButton } from './voice-controls.js';
import { parseSlashCommand, useSlashMenu, type SlashCommand } from './composer-slash.js';
import { api, errorMessage } from '../lib/api.js';
import { composerLimit, useComposerWorkspace } from './composer-workspace.js';
import { highlight } from '../lib/highlight.js';
import type { HistoryPage } from '../hooks/use-gateway-ws.js';
import { BrandMark, Icon, type IconName } from '../icons.js';

export function scrollToTurn(id: string) {
  document.getElementById('turn-' + id)?.scrollIntoView({
    behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth',
    block: 'start',
  });
}

export const approvalStatuses = {
  PENDING: '待审批',
  APPROVED: '已批准',
  DISPATCHING: '执行中',
  DONE: '已执行',
  DENIED: '未批准',
  EXPIRED: '已超时',
  FAILED: '未生效',
  PENDING_VERIFICATION: '待核实',
} as const;

export const approvalStatusTone = {
  PENDING: 'amber',
  APPROVED: 'green',
  DISPATCHING: 'blue',
  DONE: 'green',
  DENIED: 'red',
  EXPIRED: 'neutral',
  FAILED: 'red',
  PENDING_VERIFICATION: 'amber',
} as const;

const examples: { title: string; desc: string; icon: IconName; text: string }[] = [
  {
    title: '浏览工作区',
    desc: '列出当前工作区目录并概括已有文件',
    icon: 'folder',
    text: '列出工作区根目录，简要说明有哪些文件。',
  },
  {
    title: '整理一份文档',
    desc: '审阅文档结构、补全说明并生成可撤销 Diff',
    icon: 'file',
    text: '查看工作区里的接口文档，补全缺失的说明。',
  },
  {
    title: '检索长期记忆',
    desc: '快速召回已记录的项目背景、事实与个人偏好',
    icon: 'memory',
    text: '检索我的长期记忆，总结近期关注的项目与偏好。',
  },
  {
    title: '查看日程安排',
    desc: '检查已配置的周期计划与下一次触发时间',
    icon: 'clock',
    text: '列出当前的定时任务，告诉我下一次触发时间。',
  },
];

type TurnMeta = {
  slot?: string;
  provider?: string;
  model?: string;
  totalUsd?: number;
  durationMs?: number;
  contextTokens?: number;
  maxContextTokens?: number;
};
type Done = Extract<Event, { type: 'done' }> & { meta?: TurnMeta };
type TurnView = { start: Extract<Event, { type: 'start' }>; records: Event[]; status?: Done['status']; meta?: TurnMeta };

function groupTurns(events: Event[], previous: Map<string, TurnView>) {
  const turns = new Map<string, TurnView>();
  for (const event of events) {
    if (event.type === 'start') turns.set(event.turn, { start: event, records: [] });
    const turn = turns.get(event.turn);
    if (event.type === 'done' && turn) {
      turn.status = event.status;
      turn.meta = (event as Done).meta;
    }
    if (turn && event.type !== 'start') turn.records.push(event);
  }
  for (const [id, turn] of turns) {
    const old = previous.get(id);
    if (old?.start === turn.start && old.records.length === turn.records.length &&
      old.records.every((event, index) => event === turn.records[index])) {
      turns.set(id, old);
    }
  }
  return turns;
}

function extractText(node: ReactNode): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(extractText).join('');
  if (isValidElement<{ children?: ReactNode }>(node)) return extractText(node.props.children);
  return '';
}

function CodeBlock({ children }: { children?: ReactNode }) {
  const codeEl = isValidElement<{ className?: string; children?: ReactNode }>(children) ? children : undefined;
  const lang = codeEl?.props.className?.match(/language-([\w-]+)/)?.[1] ?? 'code';
  const raw = extractText(codeEl?.props.children ?? children).replace(/\n$/, '');
  const tokens = useMemo(() => highlight(raw, lang), [raw, lang]);

  return (
    <div className="code-block">
      <div className="code-block-header">
        <span>{lang}</span>
        <CopyButton text={raw} />
      </div>
      <pre><code>{tokens.map((token, index) => token.kind
        ? <span key={index} className={'syntax-' + token.kind}>{token.text}</span>
        : token.text)}</code></pre>
    </div>
  );
}

const diffStatuses = {
  applied: ['文件差异', 'green'],
  undone: ['已撤销', 'neutral'],
  writing: ['正在写入', 'amber'],
  undoing: ['正在撤销', 'amber'],
  failed: ['修改失败', 'red'],
  uncertain: ['状态待核实', 'amber'],
} as const;

function DiffCard({ mutation, undo }: { mutation: Mutation; undo: () => Promise<void> }) {
  const lock = useRef(false);
  const [undoing, setUndoing] = useState(false);
  const [label, tone] = diffStatuses[mutation.status];
  const requestUndo = async () => {
    if (lock.current) return;
    lock.current = true;
    setUndoing(true);
    try { await undo(); }
    finally { lock.current = false; setUndoing(false); }
  };
  return (
    <details className="tool-card">
      <summary>
        <span className="icon-tile green">
          <Icon name="diff" />
        </span>
        <code>{mutation.path}</code>
        <small className={`pill ${undoing ? 'amber' : tone}`}>
          {undoing ? '正在撤销' : label}
        </small>
        <span className="disclosure">
          <Icon name="chevron" />
        </span>
      </summary>
      <pre className="diff" aria-label="Unified Diff">
        {mutation.diff
          .split('\n')
          .filter(line => !/^={10,}$/.test(line))
          .map((line, index) => (
            <span
              key={index}
              className={
                line.startsWith('+++') || line.startsWith('---') || line.startsWith('@@')
                  ? 'diff-meta'
                  : line.startsWith('+')
                    ? 'diff-add'
                    : line.startsWith('-')
                      ? 'diff-remove'
                      : ''
              }
            >
              {line}
              {'\n'}
            </span>
          ))}
      </pre>
      <div className="tool-actions">
        <span>{mutation.status === 'applied' ? '修改已写入工作区并保存快照' : mutation.status === 'undone' ? '已按快照恢复原文件' : '等待核实磁盘状态'}</span>
        {mutation.status === 'applied' ? (
          <button type="button" className="btn-sm" disabled={undoing} onClick={() => void requestUndo()}>
            <Icon name="undo" />
            撤销改动
          </button>
        ) : (
          <small>{mutation.status === 'undone' ? '已恢复' : label}</small>
        )}
      </div>
    </details>
  );
}

function TicketCard({
  ticket,
  review,
  onResolve,
}: {
  ticket: Ticket;
  review: () => void;
  onResolve: (item: string, status: 'DONE' | 'FAILED') => void;
}) {
  const waiting = ticket.items.some(item => item.status === 'PENDING');
  return (
    <div className="approval-card">
      <header className="item-heading">
        <span className="icon-tile amber">
          <Icon name="shield" />
        </span>
        <strong>操作审批</strong>
      </header>
      <ul>
        {ticket.items.map(item => (
          <li key={item.id}>
            <div className="item-heading">
              <code>{item.name}</code>
              <span className={`pill ${approvalStatusTone[item.status]}`}>{approvalStatuses[item.status]}</span>
            </div>
            {item.status === 'PENDING_VERIFICATION' && (
              <>
                <pre>{JSON.stringify(item.input, null, 2)}</pre>
                <div className="verify-actions">
                  <button type="button" className="btn-sm" onClick={() => onResolve(item.id, 'DONE')}>
                    确认已生效
                  </button>
                  <button type="button" className="btn-sm danger" onClick={() => onResolve(item.id, 'FAILED')}>
                    确认未生效
                  </button>
                </div>
              </>
            )}
          </li>
        ))}
      </ul>
      {waiting && (
        <button type="button" className="approval-review" onClick={review}>
          审查 {ticket.items.length} 项
          <Icon name="arrow" />
        </button>
      )}
    </div>
  );
}

const markdownComponents: Components = {
  img: ({ alt }) => <>{alt}</>,
  a: ({ href, children, title }) => <a href={href} title={title} target="_blank" rel="noopener noreferrer">{children}</a>,
  pre: ({ children }) => <CodeBlock>{children}</CodeBlock>,
};

function AssistantMarkdown({ text }: { text: string }) {
  return useMemo(() => <Markdown remarkPlugins={[remarkGfm, remarkBreaks]} components={markdownComponents}>{text}</Markdown>, [text]);
}

type RememberTurn = (reply: string, turn: string) => void | Promise<void>;
type ForkTurn = (turn: string) => void | Promise<void>;
type HandleSlashCommand = (command: SlashCommand, argument: string) => boolean | Promise<boolean>;
type ArtifactSelection = { turn: string; items: ArtifactItem[]; index: number };

function TurnCompanionActions({
  reply, turn, privacy, privateLane, strict, busy, connected, onRemember, onFork, onPreview,
}: {
  reply: string;
  turn: TurnView;
  privacy: Privacy;
  privateLane: boolean;
  strict: boolean;
  busy: boolean;
  connected: boolean;
  onRemember?: RememberTurn;
  onFork?: ForkTurn;
  onPreview: (selection: ArtifactSelection) => void;
}) {
  const artifacts = useMemo(() => extractArtifacts(reply), [reply]);
  const remembering = useRef(false);
  const forking = useRef(false);
  const [memoryState, setMemoryState] = useState<'idle' | 'saving' | 'saved'>('idle');
  const [forkingTurn, setForkingTurn] = useState(false);
  const [failure, setFailure] = useState('');

  const remember = async () => {
    if (remembering.current) return;
    remembering.current = true;
    setMemoryState('saving');
    setFailure('');
    try {
      if (onRemember) await onRemember(reply, turn.start.turn);
      else {
        const recorded = turn.records.filter(record => record.type === 'privacy').map(record => record.privacy);
        const privacyLevel = privateLane || strict || recorded.includes('STRICT_LOCAL') || privacy === 'STRICT_LOCAL'
          ? 'STRICT_LOCAL' : recorded.includes('SENSITIVE') || privacy === 'SENSITIVE' ? 'SENSITIVE' : 'STANDARD';
        const distilled = reply.trim().slice(0, 2000).replace(/[\uD800-\uDBFF]$/, '');
        await api('/api/memories', 'POST', { kind: 'fact', content: distilled, privacy_level: privacyLevel, importance: 0.6 });
      }
      setMemoryState('saved');
    } catch (error) {
      remembering.current = false;
      setMemoryState('idle');
      setFailure('保存记忆失败：' + errorMessage(error));
    }
  };

  const fork = async () => {
    if (!onFork || forking.current) return;
    forking.current = true;
    setForkingTurn(true);
    setFailure('');
    try {
      await onFork(turn.start.turn);
    } catch (error) {
      setFailure('创建分支失败：' + errorMessage(error));
    } finally {
      forking.current = false;
      setForkingTurn(false);
    }
  };

  return <>
    <button type="button" className="btn-sm ghost" disabled={!connected || memoryState !== 'idle'} onClick={() => void remember()}>
      {memoryState === 'saved' ? '已记住' : memoryState === 'saving' ? '正在记住…' : '记住这条'}
    </button>
    {onFork && <button type="button" className="btn-sm ghost" disabled={!connected || busy || forkingTurn}
      onClick={() => void fork()}>分支对话</button>}
    {artifacts.length > 0 && <button type="button" className="btn-sm ghost"
      onClick={() => onPreview({ turn: turn.start.turn, items: artifacts, index: 0 })}>画布预览</button>}
    <ReadAloudButton text={reply} />
    {failure && <span className="companion-action-error" role="status">{failure}</span>}
  </>;
}

type TurnProps = {
  turn: TurnView;
  highlighted: boolean;
  isLast: boolean;
  busy: boolean;
  connected: boolean;
  mutations: ReadonlyMap<string, Mutation>;
  tickets: ReadonlyMap<string, Ticket>;
  unattached: Mutation[];
  orbState?: DotOrbState;
  privacy: Privacy;
  privateLane: boolean;
  strict: boolean;
  onRemember?: RememberTurn;
  onFork?: ForkTurn;
  onPreview: (selection: ArtifactSelection) => void;
  onUndo: (mutation: Mutation) => Promise<void>;
  onReviewTicket: (id: string) => void;
  onResolveItem: (id: string, status: 'DONE' | 'FAILED') => void;
  onRetry: (turn: string) => void;
  onResubmit: (text: string, localOnly: boolean) => void;
  onTrace?: (turn: string) => void;
};

const eventTime = (event: Event) => (event as Event & { at?: string }).at;

function MessageTime({ at }: { at?: string }) {
  if (!at) return null;
  const date = new Date(at);
  if (!Number.isFinite(+date)) return null;
  return <time className="message-time" dateTime={at} title={date.toLocaleString('zh-CN')}>
    {date.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })}
  </time>;
}

const TurnItem = memo(function TurnItem({
  turn, highlighted, isLast, busy, connected, mutations, tickets, unattached, orbState, privacy, privateLane, strict,
  onRemember, onFork, onPreview, onUndo, onReviewTicket, onResolveItem, onRetry, onResubmit, onTrace,
}: TurnProps) {
  const [edit, setEdit] = useState<string>();
  const output: ReactNode[] = [];
  let buffer = '';
  let bufferIndex = 0;
  let assistantText = '';
  const flush = () => {
    if (!buffer) return;
    output.push(
      <div className="reply" key={'reply-' + bufferIndex}>
        <AssistantMarkdown text={buffer} />
      </div>,
    );
    buffer = '';
  };
  const emitted = new Set<string>();
  const toolResults = new Map(turn.records.flatMap(record => record.type === 'tool_result' ? [[record.call.id, record] as const] : []));
  for (const [index, record] of turn.records.entries()) {
    if (record.type === 'delta') {
      if (!buffer) bufferIndex = index;
      buffer += record.text;
      assistantText += record.text;
      continue;
    }
    if (record.type === 'tool') {
      flush();
      const result = toolResults.get(record.call.id);
      output.push(
        <details className="tool-card" key={`tool-${record.call.id}`}>
          <summary>
            <span className="icon-tile neutral">
              <Icon name="terminal" />
            </span>
            <code>{record.call.name}</code>
            <small className={`pill ${result ? 'green' : 'amber'}`}>
              {result ? '已返回' : '运行中'}
            </small>
            <span className="disclosure">
              <Icon name="chevron" />
            </span>
          </summary>
          <div className="tool-card-body">
            <div className="tool-section-label">调用参数</div>
            <pre>{JSON.stringify(record.call.input, null, 2)}</pre>
            {result?.type === 'tool_result' && (
              <>
                <div className="tool-section-label">返回输出</div>
                <pre>{result.text}</pre>
              </>
            )}
          </div>
        </details>,
      );
    }
    if (record.type === 'mutation') {
      flush();
      const mutation = mutations.get(record.mutation.id) ?? record.mutation;
      output.push(<DiffCard key={mutation.id} mutation={mutation} undo={() => onUndo(mutation)} />);
    }
    if (record.type === 'approval' && !emitted.has(record.ticket.id)) {
      flush();
      emitted.add(record.ticket.id);
      const ticket = tickets.get(record.ticket.id) ?? record.ticket;
      output.push(
        <TicketCard
          ticket={ticket}
          key={ticket.id}
          review={() => onReviewTicket(ticket.id)}
          onResolve={onResolveItem}
        />,
      );
    }
    if (record.type === 'BROWSER_HANDOFF') {
      flush();
      output.push(
        <p className="turn-banner amber" role="status" key={index}>
          <Icon name="browser" />
          <span>
            请在隔离浏览器中处理{record.reason} · {record.url}
          </span>
        </p>,
      );
    }
    if (record.type === 'steer' || record.type === 'error') {
      flush();
      output.push(
        <p
          className={`turn-banner ${record.type === 'error' ? 'red' : 'blue'}`}
          key={index}
        >
          <Icon name={record.type === 'error' ? 'alert' : 'plus'} />
          <span>{record.text}</span>
        </p>,
      );
    }
  }
  flush();
  const response = turn.records.find(record => record.type === 'delta' && eventTime(record));
  const datedRecord = response ?? turn.records.find(record => record.type !== 'steer' && eventTime(record));
  const assistantAt = datedRecord ? eventTime(datedRecord) : eventTime(turn.start);
  const resubmit = (text: string) => onResubmit(text, turn.records.some(record => record.type === 'privacy' && record.privacy === 'STRICT_LOCAL'));
  const disabled = busy || !connected;
  const { meta } = turn;
  const metadata = meta && [
    meta.model,
    meta.durationMs !== undefined && (meta.durationMs < 1000 ? `${meta.durationMs} ms` : `${(meta.durationMs / 1000).toFixed(1)} s`),
    meta.totalUsd !== undefined && `$${meta.totalUsd.toFixed(4)}`,
  ].filter(Boolean).join(' · ');
  const metadataTitle = [meta?.provider, meta?.slot].filter(Boolean).join(' · ');
  return (
    <article className="turn" id={'turn-' + turn.start.turn} data-highlighted={highlighted} key={turn.start.turn}>
      <div className="user-row">
        <div className="user-actions">
          <CopyButton text={turn.start.text} className="btn-sm ghost" />
          <button type="button" className="btn-sm ghost" onClick={() => setEdit(turn.start.text)} disabled={edit !== undefined}>
            编辑重发
          </button>
        </div>
        <p className="bubble"><span>{turn.start.text}</span><MessageTime at={eventTime(turn.start)} /></p>
        {edit !== undefined && <form className="resend-form" onSubmit={event => {
          event.preventDefault();
          if (disabled || !edit.trim()) return;
          resubmit(edit.trim());
          setEdit(undefined);
        }}>
          <textarea autoFocus aria-label="编辑消息" value={edit} rows={3}
            maxLength={composerLimit} onChange={event => setEdit(event.target.value)} />
          <div className="user-edit-actions">
            <button type="button" className="btn-sm ghost" onClick={() => setEdit(undefined)}>取消</button>
            <button type="submit" className="btn-sm primary" disabled={disabled || !edit.trim()}>重发消息</button>
          </div>
        </form>}
      </div>
      <div className="assistant">
        <div className="assistant-header">
          <span className="avatar">
            <BrandMark />
          </span>
          <span className="assistant-name">PepsiDot</span>
          <MessageTime at={assistantAt} />
          {metadata && (onTrace
            ? <button type="button" className="pill neutral turn-meta" title={metadataTitle}
                onClick={() => onTrace(turn.start.turn)}>{metadata}</button>
            : <span className="pill neutral turn-meta" title={metadataTitle}>{metadata}</span>)}
          {(assistantText || turn.status === 'finished' || turn.status === 'cancelled') && <div className="reply-actions">
            {assistantText && <CopyButton text={assistantText} label="复制回复" className="reply-copy" />}
            {(turn.status === 'finished' || turn.status === 'cancelled') && <button type="button" className="btn-sm ghost"
              disabled={disabled} onClick={() => resubmit(turn.start.text)}>重新生成</button>}
            {turn.status === 'finished' && assistantText.trim() && <TurnCompanionActions
              reply={assistantText} turn={turn} privacy={privacy} privateLane={privateLane} strict={strict}
              busy={busy} connected={connected} onRemember={onRemember} onFork={onFork} onPreview={onPreview}
            />}
          </div>}
        </div>
        {output}
        {[...tickets.values()]
          .filter(ticket => !emitted.has(ticket.id))
          .map(ticket => (
            <TicketCard
              ticket={ticket}
              key={ticket.id}
              review={() => onReviewTicket(ticket.id)}
              onResolve={onResolveItem}
            />
          ))}
        {turn.status === undefined && (
          <p className="turn-status">
            {orbState
              ? <DotOrb state={orbState} size="sm" />
              : <span className="thinking-dots" aria-hidden="true"><i /><i /><i /></span>}
            处理中…
          </p>
        )}
        {turn.status === 'cancelled' && (
          <p className="turn-status">
            <Icon name="stop" />
            已停止
          </p>
        )}
        {turn.status === 'interrupted' && (
          <p className="turn-status">
            <Icon name="alert" />
            网关重启，任务已中断
            {isLast && <button type="button" className="btn-sm" disabled={busy || !connected} onClick={() => onRetry(turn.start.turn)}>继续对话</button>}
          </p>
        )}
        {turn.status === 'failed' && <div className="turn-banner red">
          <Icon name="alert" /><span>回复失败</span>
          <button type="button" className="btn-sm" disabled={disabled} onClick={() => resubmit(turn.start.text)}>重试</button>
        </div>}
        {isLast &&
          unattached.map(change => (
              <DiffCard key={change.id} mutation={change} undo={() => onUndo(change)} />
            ))}
      </div>
    </article>
  );
});

function matchesTurn(turn: TurnView, query: string) {
  const pieces = [turn.start.text];
  let response = '';
  for (const record of turn.records) {
    if (record.type === 'delta') response += record.text;
    if (record.type === 'steer' || record.type === 'error' || record.type === 'tool_result') pieces.push(record.text);
    if (record.type === 'mutation') pieces.push(record.mutation.path, record.mutation.diff);
    if (record.type === 'tool') pieces.push(record.call.name);
    if (record.type === 'BROWSER_HANDOFF') pieces.push(record.reason, record.url);
  }
  return [...pieces, response].some(text => text.toLowerCase().includes(query));
}

const noMutations: Mutation[] = [];
const noChanges: ReadonlyMap<string, never> = new Map<string, never>();

function groupByTurn<T extends { id: string }>(
  entries: Iterable<readonly [string, T]>,
  previous: Map<string, Map<string, T>>,
) {
  const grouped = new Map<string, Map<string, T>>();
  for (const [turn, entry] of entries) {
    let slice = grouped.get(turn);
    if (!slice) grouped.set(turn, slice = new Map());
    slice.set(entry.id, entry);
  }
  for (const [turn, slice] of grouped) {
    const old = previous.get(turn);
    if (old?.size === slice.size && [...slice].every(([id, entry]) => old.get(id) === entry)) grouped.set(turn, old);
  }
  return grouped;
}

export function ChatView({
  events,
  highlightedTurn,
  onEarlier,
  onRetry,
  onResubmit,
  onTrace,
  onClearHighlight,
  mutations,
  tickets,
  privacy,
  privateLane,
  restricted,
  connected,
  busy,
  strict,
  setStrict,
  draft,
  setDraft,
  searchPage,
  searchStatus,
  visible,
  filter,
  clearFilter,
  onSend,
  onRemember,
  onFork,
  onSlashCommand,
  todaySlot,
  onCancel,
  onUndo,
  onReviewTicket,
  onResolveItem,
}: {
  events: Event[];
  highlightedTurn?: string;
  onEarlier?: () => Promise<unknown>;
  onRetry: (turn: string) => void;
  onResubmit: (text: string, localOnly: boolean) => void;
  onTrace?: (turn: string) => void;
  onClearHighlight?: () => void;
  mutations: Record<string, Mutation>;
  tickets: Record<string, Ticket>;
  privacy: Privacy;
  privateLane: boolean;
  restricted: boolean;
  connected: boolean;
  busy: boolean;
  strict: boolean;
  setStrict: (value: boolean) => void;
  draft: string;
  setDraft: (value: string) => void;
  searchPage?: HistoryPage;
  searchStatus: string;
  visible: boolean;
  filter: string;
  clearFilter: () => void;
  onSend: (event: FormEvent, action?: 'chat' | 'steer') => void;
  onRemember?: RememberTurn;
  onFork?: ForkTurn;
  onSlashCommand?: HandleSlashCommand;
  todaySlot?: ReactNode;
  onCancel: () => void;
  onUndo: (mutation: Mutation) => Promise<void>;
  onReviewTicket: (ticketId: string) => void;
  onResolveItem: (item: string, status: 'DONE' | 'FAILED') => void;
}) {
  const content = useRef<HTMLElement>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const follow = useRef(true);
  const workspace = useComposerWorkspace(input, draft, setDraft, visible);
  const [activeArtifact, setActiveArtifact] = useState<ArtifactSelection>();
  const previewTrigger = useRef<HTMLElement | null>(null);
  const previewPanel = useRef<HTMLDivElement>(null);
  const [slashError, setSlashError] = useState('');
  const slashPending = useRef(false);
  const latestDraft = useRef(draft);
  useLayoutEffect(() => { latestDraft.current = draft; }, [draft]);

  const runSlashCommand = async (command: SlashCommand, argument: string, unhandled: () => void) => {
    if (slashPending.current) return;
    slashPending.current = true;
    setSlashError('');
    try {
      let handled = await onSlashCommand?.(command, argument);
      if (!handled && !onSlashCommand && command === 'private') {
        if (!privateLane) setStrict(!strict);
        handled = true;
      }
      if (!handled && !onSlashCommand && command === 'stop' && busy) {
        onCancel();
        handled = true;
      }
      if (latestDraft.current === draft) {
        if (handled) setDraft('');
        else unhandled();
      }
    } catch (error) {
      setSlashError('快捷指令执行失败：' + errorMessage(error));
    } finally {
      slashPending.current = false;
    }
  };

  const slash = useSlashMenu(draft, command => {
    if (command === 'remember') setDraft('/remember ');
    else if (!connected) setDraft('/' + command);
    else void runSlashCommand(command, '', () => setDraft('/' + command));
  });

  const submit = (event: FormEvent, action: 'chat' | 'steer') => {
    event.preventDefault();
    if (!connected || !draft.trim() || slashPending.current) return;
    follow.current = true;
    const command = parseSlashCommand(draft);
    if (command) void runSlashCommand(command.name, command.args, () => onSend(event, action));
    else onSend(event, action);
  };
  const [away, setAway] = useState(false);
  const [loadingEarlier, setLoadingEarlier] = useState(false);
  const anchor = useRef<{ events: Event[]; turn: HTMLElement; offset: number } | undefined>(undefined);
  const previous = useRef(new Map<string, TurnView>());
  const previousMutations = useRef(new Map<string, Map<string, Mutation>>());
  const previousTickets = useRef(new Map<string, Map<string, Ticket>>());
  const previousUnattached = useRef(noMutations);
  const source = useMemo(() => {
    if (!searchPage) return events;
    const localTurns = new Set(events.map(event => event.turn));
    return [...searchPage.events.filter(event => !localTurns.has(event.turn)), ...events];
  }, [events, searchPage]);
  const grouped = useMemo(() => groupTurns(source, previous.current), [source]);
  useLayoutEffect(() => { previous.current = grouped; }, [grouped]);
  const turns = [...grouped.values()];
  const last = turns.at(-1);
  const local = privateLane || strict || privacy === 'STRICT_LOCAL';
  const streaming = last?.status === undefined && last?.records.some(record => record.type === 'delta' && !!record.text);
  const orbState: DotOrbState = !connected ? 'offline' : local ? 'vault' : streaming ? 'streaming' : busy ? 'thinking' : 'idle';
  const artifact = activeArtifact && grouped.has(activeArtifact.turn) ? activeArtifact : undefined;
  const openArtifact = useCallback((selection: ArtifactSelection) => {
    previewTrigger.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setActiveArtifact(selection);
  }, []);
  const artifactTurn = artifact?.turn;
  useLayoutEffect(() => {
    if (artifactTurn) previewPanel.current?.focus();
  }, [artifactTurn]);
  const closeArtifact = () => {
    setActiveArtifact(undefined);
    previewTrigger.current?.focus();
  };
  const context = turns.findLast(turn => turn.meta?.contextTokens != null && !!turn.meta.maxContextTokens)?.meta;
  const query = filter.trim().toLowerCase();
  const filteredTurns = query ? turns.filter(turn => matchesTurn(turn, query)) : turns;
  const visibleMutations = useMemo(() => searchPage
    ? { ...Object.fromEntries(searchPage.mutations.map(mutation => [mutation.id, mutation])), ...mutations }
    : mutations, [searchPage, mutations]);
  const visibleTickets = useMemo(() => searchPage
    ? { ...Object.fromEntries(searchPage.tickets.map(ticket => [ticket.id, ticket])), ...tickets }
    : tickets, [searchPage, tickets]);
  const { mutationsByTurn, unattached } = useMemo(() => {
    const attached = new Set<string>();
    const entries = source.flatMap(event => {
      if (event.type !== 'mutation') return [];
      attached.add(event.mutation.id);
      return [[event.turn, visibleMutations[event.mutation.id] ?? event.mutation] as const];
    });
    const extras = Object.values(visibleMutations).filter(change => !attached.has(change.id));
    const old = previousUnattached.current;
    return {
      mutationsByTurn: groupByTurn(entries, previousMutations.current),
      unattached: extras.length === old.length && extras.every((change, index) => change === old[index]) ? old : extras,
    };
  }, [source, visibleMutations]);
  const ticketsByTurn = useMemo(() => groupByTurn(
    Object.values(visibleTickets).map(ticket => [ticket.turn, ticket] as const), previousTickets.current,
  ), [visibleTickets]);
  useLayoutEffect(() => {
    previousMutations.current = mutationsByTurn;
    previousTickets.current = ticketsByTurn;
    previousUnattached.current = unattached;
  }, [mutationsByTurn, ticketsByTurn, unattached]);

  useLayoutEffect(() => {
    const node = content.current;
    if (!visible || !node) return;
    if (!loadingEarlier && anchor.current && anchor.current.events !== events) {
      const { turn, offset } = anchor.current;
      if (node.contains(turn)) {
        node.scrollTop += turn.getBoundingClientRect().top - node.getBoundingClientRect().top - offset;
      }
      anchor.current = undefined;
    } else if (follow.current) node.scrollTop = node.scrollHeight;
  }, [events, visible, loadingEarlier]);

  useLayoutEffect(() => {
    const node = input.current;
    if (!node || !visible || CSS.supports('field-sizing', 'content')) return;
    node.style.height = 'auto';
    node.style.height = node.scrollHeight + 'px';
  }, [draft, visible]);

  const loadEarlier = async () => {
    const node = content.current;
    if (!onEarlier || !node || loadingEarlier) return;
    follow.current = false;
    const first = node.querySelector<HTMLElement>('article.turn');
    anchor.current = first ? {
      events, turn: first, offset: first.getBoundingClientRect().top - node.getBoundingClientRect().top,
    } : undefined;
    setLoadingEarlier(true);
    try { await onEarlier(); }
    finally { setLoadingEarlier(false); }
  };

  useEffect(() => {
    if (!highlightedTurn) return;
    follow.current = false;
    setAway(true);
    scrollToTurn(highlightedTurn);
  }, [highlightedTurn]);

  return (
    <div className="chat-layout" data-artifact-open={!!artifact}>
      <section
        className="stream"
        ref={content}
        onScroll={() => {
          const node = content.current!;
          if (!visible) return;
          follow.current = node.scrollHeight - node.scrollTop - node.clientHeight < 120;
          setAway(!follow.current);
        }}
        aria-label="对话记录"
      >
        {turns.length === 0 ? (
          <div className="empty-hero">
            <span className="empty-badge">
              <Icon name={restricted ? 'lock' : 'sparkles'} />
              {restricted ? '本地隐私保护已开启 · 数据不离机' : '本地优先 · 可审计差异与长期记忆'}
            </span>
            <div className="empty-mark">
              <DotOrb state={orbState} size="lg" />
            </div>
            <h2>今天想推进什么任务？</h2>
            <p>
              我可以检索工作区文件、修改代码与文档、记录长期偏好或管理定时任务。每次文件改动都会保留快照并支持一键撤销。
            </p>
            <div className="examples-grid">
              {examples.map(example => (
                <button
                  type="button"
                  className="example-card"
                  key={example.title}
                  onClick={() => {
                    setDraft(example.text);
                    input.current?.focus();
                  }}
                >
                  <span className="icon-tile">
                    <Icon name={example.icon} />
                  </span>
                  <span className="example-card-body">
                    <span className="example-card-title">{example.title}</span>
                    <span className="example-card-desc">{example.desc}</span>
                  </span>
                  <span className="example-card-arrow">
                    <Icon name="arrow" />
                  </span>
                </button>
              ))}
            </div>
            {todaySlot && <div className="empty-today">{todaySlot}</div>}
          </div>
        ) : (
          <div className="turns-container">
            {onEarlier && <button className="load-earlier" type="button" disabled={loadingEarlier} onClick={() => void loadEarlier()}>加载更早消息</button>}
            {query && (
              <div className="filter-banner">
                <span>
                  正在按关键词「<strong>{filter}</strong>」筛选，命中 {filteredTurns.length} / {turns.length} 轮对话
                </span>
                <button type="button" className="btn-sm ghost" onClick={clearFilter}>
                  清除筛选
                </button>
              </div>
            )}
            {filteredTurns.map(turn => <TurnItem
              key={turn.start.turn}
              turn={turn}
              highlighted={highlightedTurn === turn.start.turn}
              isLast={turn === last}
              busy={busy}
              connected={connected}
              mutations={mutationsByTurn.get(turn.start.turn) ?? noChanges}
              tickets={ticketsByTurn.get(turn.start.turn) ?? noChanges}
              unattached={turn === last ? unattached : noMutations}
              orbState={turn === last ? orbState : undefined}
              privacy={privacy}
              privateLane={privateLane}
              strict={strict}
              onRemember={onRemember}
              onFork={onFork}
              onPreview={openArtifact}
              onUndo={onUndo}
              onReviewTicket={onReviewTicket}
              onResolveItem={onResolveItem}
              onRetry={onRetry}
              onResubmit={onResubmit}
              onTrace={onTrace}
            />)}
            {searchStatus && <p className="muted" role="status">{searchStatus}</p>}
            {query && filteredTurns.length === 0 && <p className="panel-empty">没有匹配「{filter}」的对话轮次</p>}
          </div>
        )}
      </section>
      {away && <button type="button" className="back-to-bottom" onClick={() => {
        follow.current = true;
        setAway(false);
        onClearHighlight?.();
        if (content.current) content.current.scrollTop = content.current.scrollHeight;
      }}>回到底部</button>}

      <footer className="compose-area">
        <div className="compose-container">
          <form
            className="composer"
            {...workspace.formProps}
            onSubmit={event => submit(event, 'chat')}
          >
            {workspace.picker}
            {slash.popover}
            <textarea
              ref={input}
              {...workspace.textareaProps}
              value={draft}
              aria-controls={slash.controls ?? workspace.textareaProps['aria-controls']}
              aria-activedescendant={slash.activeDescendant ?? workspace.textareaProps['aria-activedescendant']}
              onFocus={() => { workspace.textareaProps.onFocus(); slash.onFocus(); }}
              onBlur={() => { workspace.textareaProps.onBlur(); slash.onBlur(); }}
              onChange={event => {
                slash.onChange();
                setSlashError('');
                setDraft(event.target.value);
                workspace.textareaProps.onChange();
              }}
              aria-label="消息"
              placeholder={busy ? '当前任务运行中，新消息将自动排队…' : '向 PepsiDot 发送指令，询问工作区或下达任务…'}
              maxLength={composerLimit}
              rows={2}
              onKeyDown={event => {
                if (workspace.handleKey(event) || event.defaultPrevented || workspace.composing || slash.handleKey(event)) return;
                if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
                  event.preventDefault();
                  event.currentTarget.form?.requestSubmit();
                }
              }}
            />
            {workspace.feedback}
            {slashError && <p className="companion-action-error" role="status">{slashError}</p>}
            <div className="composer-actions">
              <div className="composer-left">
                {workspace.attachment}
                <VoiceInputButton disabled={!connected || busy} onTranscript={text => {
                  const prefix = latestDraft.current;
                  setDraft((prefix + (prefix && !/\s$/.test(prefix) ? ' ' : '') + text).slice(0, composerLimit));
                }} />
                <label className="privacy-toggle">
                  <input
                    type="checkbox"
                    checked={strict || privateLane}
                    disabled={privateLane}
                    onChange={event => setStrict(event.target.checked)}
                  />
                  <Icon name="lock" />
                  {privacy === 'STRICT_LOCAL'
                    ? '当前轮仅本地'
                    : privacy === 'SENSITIVE'
                      ? '当前轮已脱敏'
                      : '仅本地推理'}
                </label>
                <span className="composer-hint">Enter 发送 · Shift+Enter 换行</span>
                {context && <span className="pill neutral context-usage" aria-label="上下文窗口用量">
                  上下文 {context.contextTokens} / {context.maxContextTokens}
                </span>}
              </div>
              <div className="send-actions">
                {busy && (
                  <button
                    type="button"
                    disabled={!connected || !draft.trim()}
                    onClick={event => submit(event, 'steer')}
                  >
                    <Icon name="plus" />
                    追加补充
                  </button>
                )}
                {busy && (
                  <button type="button" className="danger" disabled={!connected} onClick={onCancel}>
                    <Icon name="stop" />
                    停止
                  </button>
                )}
                <button
                  type="submit"
                  className="primary send-btn"
                  disabled={!connected || !draft.trim()}
                >
                  发送
                  <Icon name="send" />
                </button>
              </div>
            </div>
          </form>
        </div>
      </footer>
      {artifact && <div className="chat-artifact" ref={previewPanel} tabIndex={-1} onKeyDown={event => {
        if (event.key === 'Escape') closeArtifact();
      }}>
        {artifact.items.length > 1 && <label className="chat-artifact-picker">
          选择作品
          <select value={artifact.index} onChange={event => setActiveArtifact({ ...artifact, index: Number(event.target.value) })}>
            {artifact.items.map((item, index) => <option key={item.id} value={index}>{index + 1}. {item.title}</option>)}
          </select>
        </label>}
        <ArtifactCanvas key={artifact.turn} artifact={artifact.items[artifact.index]} close={closeArtifact} />
      </div>}
    </div>
  );
}
