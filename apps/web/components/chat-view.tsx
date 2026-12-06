import { isValidElement, useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import Markdown from 'react-markdown';
import remarkBreaks from 'remark-breaks';
import remarkGfm from 'remark-gfm';
import type { Event, Mutation, Privacy, Ticket } from '../../../packages/shared/protocol.js';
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

type TurnView = { start: Extract<Event, { type: 'start' }>; records: Event[]; status?: string };

function groupTurns(events: Event[]) {
  const turns = new Map<string, TurnView>();
  for (const event of events) {
    if (event.type === 'start') turns.set(event.turn, { start: event, records: [] });
    const turn = turns.get(event.turn);
    if (event.type === 'done' && turn) turn.status = event.status;
    if (turn && event.type !== 'start') turn.records.push(event);
  }
  return [...turns.values()];
}

function extractText(node: ReactNode): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(extractText).join('');
  if (isValidElement<{ children?: ReactNode }>(node)) return extractText(node.props.children);
  return '';
}

function CodeBlock({ children }: { children?: ReactNode }) {
  const [copied, setCopied] = useState(false);
  const codeEl = isValidElement<{ className?: string; children?: ReactNode }>(children) ? children : undefined;
  const langMatch = codeEl?.props.className?.match(/language-([\w-]+)/);
  const lang = langMatch?.[1] ?? 'code';
  const raw = extractText(codeEl?.props.children ?? children).replace(/\n$/, '');

  const copy = () => {
    void navigator.clipboard?.writeText(raw).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1600);
    });
  };

  return (
    <div className="code-block">
      <div className="code-block-header">
        <span>{lang}</span>
        <button type="button" className="code-copy-btn" onClick={copy}>
          <Icon name={copied ? 'check' : 'copy'} />
          {copied ? '已复制' : '复制'}
        </button>
      </div>
      <pre>{children}</pre>
    </div>
  );
}

function DiffCard({ mutation, undo }: { mutation: Mutation; undo: () => void }) {
  return (
    <details className="tool-card">
      <summary>
        <span className="icon-tile green">
          <Icon name="diff" />
        </span>
        <code>{mutation.path}</code>
        <small className={`pill ${mutation.status === 'undone' ? 'neutral' : 'green'}`}>
          {mutation.status === 'undone' ? '已撤销' : '文件差异'}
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
          <button type="button" className="btn-sm" onClick={undo}>
            <Icon name="undo" />
            撤销改动
          </button>
        ) : (
          <small>{mutation.status === 'undone' ? '已恢复' : '待核实'}</small>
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

export function ChatView({
  events,
  highlightedTurn,
  onEarlier,
  onRetry,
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
  notice,
  filter,
  clearFilter,
  onSend,
  onCancel,
  onUndo,
  onReviewTicket,
  onResolveItem,
}: {
  events: Event[];
  highlightedTurn?: string;
  onEarlier?: () => Promise<unknown>;
  onRetry: (turn: string) => void;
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
  notice: string;
  filter: string;
  clearFilter: () => void;
  onSend: (event: FormEvent, action?: 'chat' | 'steer') => void;
  onCancel: () => void;
  onUndo: (mutation: Mutation) => void;
  onReviewTicket: (ticketId: string) => void;
  onResolveItem: (item: string, status: 'DONE' | 'FAILED') => void;
}) {
  const content = useRef<HTMLElement>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const follow = useRef(true);
  const [loadingEarlier, setLoadingEarlier] = useState(false);
  const turns = groupTurns(events);
  const last = turns.at(-1);
  const filteredTurns = turns.filter(
    turn => !filter || JSON.stringify(turn).toLowerCase().includes(filter.toLowerCase()),
  );

  useEffect(() => {
    if (follow.current && content.current) {
      content.current.scrollTop = content.current.scrollHeight;
    }
  }, [events]);

  useEffect(() => {
    if (!highlightedTurn) return;
    follow.current = false;
    scrollToTurn(highlightedTurn);
  }, [highlightedTurn]);

  return (
    <div className="chat-layout">
      <section
        className="stream"
        ref={content}
        onScroll={() => {
          const node = content.current!;
          follow.current = node.scrollHeight - node.scrollTop - node.clientHeight < 120;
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
              <BrandMark />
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
          </div>
        ) : (
          <div className="turns-container">
            {onEarlier && <button className="load-earlier" type="button" disabled={loadingEarlier} onClick={() => {
              follow.current = false;
              setLoadingEarlier(true);
              void onEarlier().finally(() => setLoadingEarlier(false));
            }}>加载更早消息</button>}
            {filter && (
              <div className="filter-banner">
                <span>
                  正在按关键词「<strong>{filter}</strong>」筛选，命中 {filteredTurns.length} / {turns.length} 轮对话
                </span>
                <button type="button" className="btn-sm ghost" onClick={clearFilter}>
                  清除筛选
                </button>
              </div>
            )}
            {filteredTurns.map(turn => {
              const output: ReactNode[] = [];
              let buffer = '';
              const flush = () => {
                if (!buffer) return;
                output.push(
                  <div className="reply" key={output.length}>
                    <Markdown
                      remarkPlugins={[remarkGfm, remarkBreaks]}
                      components={{
                        img: ({ alt }) => <>{alt}</>,
                        pre: ({ children }) => <CodeBlock>{children}</CodeBlock>,
                      }}
                    >
                      {buffer}
                    </Markdown>
                  </div>,
                );
                buffer = '';
              };
              const emitted = new Set<string>();
              for (const record of turn.records) {
                if (record.type === 'delta') {
                  buffer += record.text;
                  continue;
                }
                if (record.type === 'tool') {
                  flush();
                  const result = turn.records.findLast(
                    item => item.type === 'tool_result' && item.call.id === record.call.id,
                  );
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
                  const mutation = mutations[record.mutation.id] ?? record.mutation;
                  output.push(<DiffCard key={mutation.id} mutation={mutation} undo={() => onUndo(mutation)} />);
                }
                if (record.type === 'approval' && !emitted.has(record.ticket.id)) {
                  flush();
                  emitted.add(record.ticket.id);
                  const ticket = tickets[record.ticket.id] ?? record.ticket;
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
                    <p className="turn-banner amber" role="status" key={output.length}>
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
                      key={output.length}
                    >
                      <Icon name={record.type === 'error' ? 'alert' : 'plus'} />
                      <span>{record.text}</span>
                    </p>,
                  );
                }
              }
              flush();
              return (
                <article className="turn" id={'turn-' + turn.start.turn} data-highlighted={highlightedTurn === turn.start.turn} key={turn.start.turn}>
                  <div className="user-row">
                    <p className="bubble">{turn.start.text}</p>
                  </div>
                  <div className="assistant">
                    <div className="assistant-header">
                      <span className="avatar">
                        <BrandMark />
                      </span>
                      <span className="assistant-name">PepsiDot</span>
                    </div>
                    {output}
                    {Object.values(tickets)
                      .filter(ticket => ticket.turn === turn.start.turn && !emitted.has(ticket.id))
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
                        <span className="thinking-dots" aria-hidden="true"><i /><i /><i /></span>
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
                        {turn === last && <button type="button" className="btn-sm" disabled={busy || !connected} onClick={() => onRetry(turn.start.turn)}>继续对话</button>}
                      </p>
                    )}
                    {turn === last &&
                      Object.values(mutations)
                        .filter(
                          change =>
                            !events.some(event => event.type === 'mutation' && event.mutation.id === change.id),
                        )
                        .map(change => (
                          <DiffCard key={change.id} mutation={change} undo={() => onUndo(change)} />
                        ))}
                  </div>
                </article>
              );
            })}
            {filter && filteredTurns.length === 0 && <p className="panel-empty">没有匹配「{filter}」的对话轮次</p>}
          </div>
        )}
      </section>

      <footer className="compose-area">
        <div className="compose-container">
          {notice && (
            <p role="alert" className="error">
              {notice}
            </p>
          )}
          <form
            className="composer"
            onSubmit={event => {
              follow.current = true;
              onSend(event, 'chat');
            }}
          >
            <textarea
              ref={input}
              value={draft}
              onChange={event => setDraft(event.target.value)}
              aria-label="消息"
              placeholder={busy ? '当前任务运行中，新消息将自动排队…' : '向 PepsiDot 发送指令，询问工作区或下达任务…'}
              maxLength={24_000}
              rows={2}
              onKeyDown={event => {
                if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
                  event.preventDefault();
                  event.currentTarget.form?.requestSubmit();
                }
              }}
            />
            <div className="composer-actions">
              <div className="composer-left">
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
              </div>
              <div className="send-actions">
                {busy && (
                  <button
                    type="button"
                    disabled={!draft.trim()}
                    onClick={event => onSend(event, 'steer')}
                  >
                    <Icon name="plus" />
                    追加补充
                  </button>
                )}
                {busy && (
                  <button type="button" className="danger" onClick={onCancel}>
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
    </div>
  );
}
