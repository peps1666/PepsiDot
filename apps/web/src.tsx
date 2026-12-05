import { useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import type { Conflict, Event, Mutation, Privacy, Ticket } from '../../packages/shared/protocol.js';
import { MemoryPanel } from './memory-panel.js';
import { SchedulePanel, TracePanel } from './operations.js';
import './styles.css';

type Snapshot = { type: 'snapshot'; events: Event[]; mutations: Mutation[]; tickets: Ticket[]; workspace: string; privacy: Privacy };
type Profile = 'SOUL.md' | 'USER.md';
const examples = [
  { title: '浏览工作区', text: '列出工作区根目录，简要说明有哪些文件。' },
  { title: '整理一份文档', text: '查看工作区里的接口文档，补全缺失的说明。' },
];
const statuses = { PENDING: '待审批', APPROVED: '已批准', DISPATCHING: '执行中', DONE: '已执行',
  DENIED: '未批准', EXPIRED: '已超时', FAILED: '未生效', PENDING_VERIFICATION: '待核实' };

async function api(path: string, method = 'GET', body?: object) {
  const response = await fetch(path, {
    method, headers: { 'x-pepsidot': '1', 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const result = await response.json();
  if (!response.ok && !result.conflict) throw new Error(result.error ?? '请求失败');
  return result;
}

function Modal({ title, close, children, wide = false }: { title: string; close: () => void; children: ReactNode; wide?: boolean }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  useEffect(() => { dialog.current?.showModal(); }, []);
  return <dialog ref={dialog} aria-labelledby={titleId} className={wide ? 'wide' : ''} onCancel={event => { event.preventDefault(); close(); }}>
    <header className="dialog-header"><h2 id={titleId}>{title}</h2><button className="quiet" onClick={close} aria-label="关闭">×</button></header>
    {children}
  </dialog>;
}

function Approval({ ticket, close, commit }: { ticket: Ticket; close: () => void; commit: (selected: Record<string, string>) => Promise<void> }) {
  const [selected, setSelected] = useState(new Set(ticket.items.filter(item => item.status === 'PENDING').map(item => item.id)));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const save = async () => {
    setSaving(true);
    setError('');
    try {
      await commit(Object.fromEntries(ticket.items.filter(item => selected.has(item.id)).map(item => [item.id, item.hash])));
      close();
    } catch (error) {
      setError(String(error));
    } finally { setSaving(false); }
  };
  return <Modal title="审批外部操作" close={close}>
    <p className="muted">勾选允许执行的项目。提交后，其余项目将被拒绝。</p>
    <div className="approval-list">{ticket.items.map(item => <label className="approval-item" key={item.id}>
      <input type="checkbox" checked={selected.has(item.id)} disabled={item.status !== 'PENDING' || saving}
        onChange={event => {
          const next = new Set(selected);
          if (event.target.checked) next.add(item.id);
          else next.delete(item.id);
          setSelected(next);
        }} />
      <span><strong>{item.name}</strong>{item.name === 'skill_save' ?
        <SkillReview input={item.input as { name?: string; warning?: string; diff?: string }} /> :
        <pre>{JSON.stringify(item.input, null, 2)}</pre>}</span>
    </label>)}</div>
    {error && <p role="alert" className="error">{error}</p>}
    <footer className="dialog-actions"><button className="primary" disabled={saving} onClick={() => void save()}>
      {selected.size ? `批准 ${selected.size} 项` : '拒绝全部'}
    </button></footer>
  </Modal>;
}

function SkillReview({ input }: { input: { name?: string; warning?: string; diff?: string } }) {
  return <>
    <p>{input.name}</p>
    {input.warning && <p className="error">{input.warning}</p>}
    <pre className="diff" aria-label="技能 Diff">{input.diff?.split('\n').map((line, index) =>
      <span key={index} className={line.startsWith('+') ? 'diff-add' : line.startsWith('-') ? 'diff-remove' : ''}>{line}{'\n'}</span>)}</pre>
  </>;
}

function DiffCard({ mutation, undo }: { mutation: Mutation; undo: () => void }) {
  return <details className="tool-card">
    <summary><span className="diff-icon">±</span><span>{mutation.path}</span><small>{mutation.status === 'undone' ? '已撤销' : '文件差异'}</small></summary>
    <pre className="diff" aria-label="Unified Diff">{mutation.diff.split('\n').map((line, index) => <span key={index}
      className={line.startsWith('+++') || line.startsWith('---') || line.startsWith('@@') ? 'diff-meta' :
        line.startsWith('+') ? 'diff-add' : line.startsWith('-') ? 'diff-remove' : ''}>{line}{'\n'}</span>)}</pre>
    <div className="tool-actions">{mutation.status === 'applied' ? <button onClick={undo}>撤销改动</button> :
      <small>{mutation.status === 'undone' ? '已恢复' : '等待核实磁盘状态'}</small>}</div>
  </details>;
}

function TicketCard({ ticket, review, onResolve }: {
  ticket: Ticket; review: () => void; onResolve: (item: string, status: 'DONE' | 'FAILED') => void;
}) {
  const waiting = ticket.items.some(item => item.status === 'PENDING');
  return <div className="approval-card"><strong>操作审批</strong>
    <ul>{ticket.items.map(item => <li key={item.id}>{item.name} <span>{statuses[item.status]}</span>
      {item.status === 'PENDING_VERIFICATION' && <><pre>{JSON.stringify(item.input, null, 2)}</pre>
        <button onClick={() => onResolve(item.id, 'DONE')}>确认已生效</button>
        <button onClick={() => onResolve(item.id, 'FAILED')}>确认未生效</button></>}
    </li>)}</ul>
    {waiting && <button onClick={review}>审查 {ticket.items.length} 项</button>}
  </div>;
}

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

function App() {
  const initial = new URLSearchParams(location.search).get('session') ?? 'main';
  const [sessionKey, setSessionKey] = useState(/^[a-z0-9][a-z0-9_:-]{0,82}$/i.test(initial) ? initial : 'main');
  const [sessions, setSessions] = useState(['main']);
  const [sessionDraft, setSessionDraft] = useState<string>();
  const [privateDraft, setPrivateDraft] = useState(false);
  const [showMemory, setShowMemory] = useState(false);
  const [operations, setOperations] = useState<'schedule' | 'trace'>();
  const session = '/api/sessions/' + sessionKey;
  const privateLane = sessionKey.startsWith('private-');
  const [events, setEvents] = useState<Event[]>([]);
  const [mutations, setMutations] = useState<Record<string, Mutation>>({});
  const [tickets, setTickets] = useState<Record<string, Ticket>>({});
  const [workspace, setWorkspace] = useState('');
  const [privacy, setPrivacy] = useState<Privacy>('PUBLIC');
  const [connected, setConnected] = useState(false);
  const [pending, setPending] = useState(false);
  const [strict, setStrict] = useState(false);
  const [draft, setDraft] = useState('');
  const [notice, setNotice] = useState('');
  const [conflict, setConflict] = useState<{ path: string; views: Conflict }>();
  const [ticketId, setTicketId] = useState<string>();
  const [profile, setProfile] = useState<{ name: Profile; text: string }>();
  const [filter, setFilter] = useState('');
  const content = useRef<HTMLElement>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const activeRequest = useRef<string | undefined>(undefined);
  const follow = useRef(true);
  const turns = groupTurns(events);
  const busy = pending || turns.some(turn => !turn.status);
  const last = turns.at(-1);
  const openTicket = ticketId ? tickets[ticketId] : undefined;

  useEffect(() => {
    let stopped = false;
    let socket: WebSocket;
    let reconnect: ReturnType<typeof setTimeout>;
    const connect = () => {
      socket = new WebSocket(`ws://${location.host}/ws?session=${sessionKey}`);
      socket.onmessage = ({ data }) => {
        const item = JSON.parse(data) as Event | Snapshot;
        if (item.type === 'snapshot') {
          setWorkspace(item.workspace);
          setEvents(item.events);
          setMutations(Object.fromEntries(item.mutations.map(change => [change.id, change])));
          setTickets(Object.fromEntries(item.tickets.map(ticket => [ticket.id, ticket])));
          setPrivacy(item.privacy);
          setConnected(true);
          setPending(false);
          return;
        }
        setEvents(previous => [...previous, item]);
        if (item.type === 'start' && item.requestId === activeRequest.current) setPending(false);
        if (item.type === 'privacy') setPrivacy(item.privacy);
        if (item.type === 'done') setPrivacy('PUBLIC');
        if (item.type === 'mutation') setMutations(old => ({ ...old, [item.mutation.id]: item.mutation }));
        if (item.type === 'approval') {
          setTickets(old => ({ ...old, [item.ticket.id]: item.ticket }));
          if (item.ticket.items.some(entry => entry.status === 'PENDING')) setTicketId(item.ticket.id);
        }
      };
      socket.onclose = () => {
        if (!stopped) setConnected(false);
        if (!stopped) reconnect = setTimeout(connect, 1200);
      };
    };
    connect();
    return () => { stopped = true; clearTimeout(reconnect); socket.close(); };
  }, [sessionKey]);

  useEffect(() => {
    if (follow.current && content.current) content.current.scrollTop = content.current.scrollHeight;
  }, [events]);

  const report = (error: unknown) => setNotice(error instanceof Error ? error.message : String(error));
  const send = async (event: FormEvent, action: 'chat' | 'steer' = 'chat') => {
    event.preventDefault();
    const text = draft.trim();
    if (!text || !connected) return;
    setNotice('');
    const requestId = crypto.randomUUID();
    if (!busy) {
      activeRequest.current = requestId;
      setPending(true);
    }
    try {
      if (/^(?:停|停止|取消|\/stop)$/i.test(text)) {
        await api(session + '/cancel', 'POST');
        setPending(false);
      } else {
        follow.current = true;
        await api(`${session}/${action}`, 'POST', { text, strict, requestId });
      }
      setDraft('');
    } catch (error) {
      setPending(false);
      report(error);
    }
  };
  const switchSession = (key: string) => {
    if (key === sessionKey) return;
    setConnected(false);
    setEvents([]);
    setTickets({});
    setMutations({});
    setTicketId(undefined);
    setPrivacy('PUBLIC');
    setStrict(false);
    setSessionKey(key);
    history.replaceState(null, '', '?session=' + key);
  };
  const resolveItem = (item: string, status: 'DONE' | 'FAILED') => {
    void api('/api/approvals/items/' + item + '/resolve', 'POST', { status }).catch(report);
  };
  const undo = async (mutation: Mutation) => {
    setNotice('');
    try {
      const result = await api(`/api/mutations/${mutation.id}/undo`, 'POST');
      if (result.conflict) setConflict({ path: mutation.path, views: result.conflict });
      else setMutations(old => ({ ...old, [mutation.id]: result.mutation }));
    } catch (error) { report(error); }
  };
  const editProfile = async (name: Profile) => {
    try {
      const result = await api('/api/profiles');
      setProfile({ name, text: result[name] });
    } catch (error) { report(error); }
  };
  const saveProfile = async (event: FormEvent) => {
    event.preventDefault();
    if (!profile) return;
    try {
      await api('/api/profiles/' + profile.name, 'PUT', { text: profile.text });
      setProfile(undefined);
    } catch (error) { report(error); }
  };

  return <div className="shell">
    <aside className="sidebar">
      <div className="brand"><span className="logo" aria-hidden="true">P</span><span>PepsiDot</span></div>
      <div className="nav session-nav"><label className="nav-label" htmlFor="session-select">会话</label>
        <select id="session-select" value={sessionKey}
          onFocus={() => void api('/api/sessions').then((keys: string[]) => setSessions(['main', ...keys])).catch(report)}
          onChange={event => switchSession(event.target.value)}>
          {[...new Set([...sessions, sessionKey])].map(key => <option key={key} value={key}>{key === 'main' ? '主会话' : key}</option>)}
        </select>
        <button onClick={() => { setSessionDraft(''); setPrivateDraft(false); }}>新建会话</button>
      </div>
      <div className="nav"><span className="nav-label">画像</span>
        {(['SOUL.md', 'USER.md'] as const).map(name => <button key={name} onClick={() => void editProfile(name)}>{name}</button>)}
      </div>
      <div className="nav"><button onClick={() => setShowMemory(true)}>记忆宫殿</button></div>
      <div className="nav"><button onClick={() => setOperations('schedule')}>定时任务</button>
        <button onClick={() => setOperations('trace')}>Trace 与费用</button></div>
      <div className="side-bottom">
        <label className="nav-label" htmlFor="history">查找会话记录</label>
        <input id="history" value={filter} onChange={event => setFilter(event.target.value)} placeholder="输入关键词" />
        <a className="transcript-link" href={session + '/transcript'} download>导出会话记录</a>
        <span className="nav-label">工作区</span><code title={workspace}>{workspace || '等待连接'}</code>
      </div>
    </aside>
    <main className="workspace">
      <header className="top"><div><h1>{sessionKey === 'main' ? '主会话' : sessionKey}</h1><span>本地工作台</span></div>
        <span className="connection"><i className={connected ? 'online' : ''} />{connected ? '网关已连接' : '正在连接网关'}</span>
      </header>
      <section className="stream" ref={content} onScroll={() => {
        const node = content.current!;
        follow.current = node.scrollHeight - node.scrollTop - node.clientHeight < 110;
      }} aria-label="对话记录">
        {turns.length === 0 && <div className="empty">
          <span className="empty-mark" aria-hidden="true">✳</span>
          <h2>今天要处理什么？</h2>
          <p>可以询问工作区里的文件，也可以让我修改文档。每次修改都能查看差异和撤销。</p>
          <div className="examples">{examples.map(example => <button key={example.title}
            onClick={() => { setDraft(example.text); input.current?.focus(); }}>
            <span>{example.title}</span><span aria-hidden="true">↗</span>
          </button>)}</div>
        </div>}
        <div className="turns">{turns.filter(turn => !filter || JSON.stringify(turn).toLowerCase().includes(filter.toLowerCase()))
          .map(turn => {
            const output: ReactNode[] = [];
            let buffer = '';
            const flush = () => {
              if (!buffer) return;
              output.push(<p className="reply" key={output.length}>{buffer}</p>);
              buffer = '';
            };
            const emitted = new Set<string>();
            for (const record of turn.records) {
              if (record.type === 'delta') { buffer += record.text; continue; }
              if (record.type === 'tool') {
                flush();
                const result = turn.records.findLast(item => item.type === 'tool_result' && item.call.id === record.call.id);
                output.push(<details className="tool-card" key={`tool-${record.call.id}`}>
                  <summary><span className="diff-icon">›</span><span>{record.call.name}</span><small>{result ? '已返回' : '运行中'}</small></summary>
                  <pre>{JSON.stringify(record.call.input, null, 2)}</pre>
                  {result?.type === 'tool_result' && <pre>{result.text}</pre>}
                </details>);
              }
              if (record.type === 'mutation') {
                flush();
                const mutation = mutations[record.mutation.id] ?? record.mutation;
                output.push(<DiffCard key={mutation.id} mutation={mutation} undo={() => void undo(mutation)} />);
              }
              if (record.type === 'approval' && !emitted.has(record.ticket.id)) {
                flush();
                emitted.add(record.ticket.id);
                const ticket = tickets[record.ticket.id] ?? record.ticket;
                output.push(<TicketCard ticket={ticket} key={ticket.id} review={() => setTicketId(ticket.id)} onResolve={resolveItem} />);
              }
              if (record.type === 'BROWSER_HANDOFF') {
                flush();
                output.push(<p className="bubble" role="status" key={output.length}>请在隔离浏览器中处理{record.reason} · {record.url}</p>);
              }
              if (record.type === 'steer' || record.type === 'error') {
                flush();
                output.push(<p className={record.type === 'error' ? 'error' : 'bubble'} key={output.length}>{record.text}</p>);
              }
            }
            flush();
            return <article className="turn" key={turn.start.turn}>
              <p className="bubble">{turn.start.text}</p>
              <div className="assistant"><span className="assistant-label">PepsiDot</span>{output}
                {Object.values(tickets).filter(ticket => ticket.turn === turn.start.turn && !emitted.has(ticket.id))
                  .map(ticket => <TicketCard ticket={ticket} key={ticket.id} review={() => setTicketId(ticket.id)} onResolve={resolveItem} />)}
                {turn.status === undefined && <p className="muted">处理中…</p>}
                {turn.status === 'cancelled' && <p className="muted">已停止</p>}
                {turn.status === 'interrupted' && <p className="muted">网关重启，任务已中断</p>}
                {turn === last && Object.values(mutations).filter(change => !events.some(event =>
                  event.type === 'mutation' && event.mutation.id === change.id)).map(change =>
                  <DiffCard key={change.id} mutation={change} undo={() => void undo(change)} />)}
              </div>
            </article>;
          })}</div>
      </section>
      <footer className="compose-area">
        {notice && <p role="alert" className="error">{notice}</p>}
        <form className="composer" onSubmit={event => void send(event)}>
          <textarea ref={input} value={draft} onChange={event => setDraft(event.target.value)} aria-label="消息"
            placeholder={busy ? '新消息将排队…' : '输入消息…'} maxLength={24_000} rows={2}
            onKeyDown={event => {
              if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
                event.preventDefault();
                event.currentTarget.form?.requestSubmit();
              }
            }} />
          <div className="composer-actions">
            <label className="privacy"><input type="checkbox" checked={strict || privateLane}
              disabled={privateLane} onChange={event => setStrict(event.target.checked)} />{privacy === 'STRICT_LOCAL' ? '当前轮仅本地' :
                privacy === 'SENSITIVE' ? '当前轮已脱敏' : '仅本地推理'}</label>
            <div className="send-actions">
              {busy && <button type="button" disabled={!draft.trim()} onClick={event => void send(event, 'steer')}>追加补充</button>}
              {busy && <button type="button" onClick={() => void api(session + '/cancel', 'POST').catch(report)}>停止</button>}
              <button type="submit" className="primary" disabled={!connected || !draft.trim()}>发送 <span aria-hidden="true">↑</span></button>
            </div>
          </div>
        </form>
      </footer>
    </main>
    {showMemory && <Modal title="记忆宫殿" wide close={() => setShowMemory(false)}><MemoryPanel api={api} /></Modal>}
    {operations && <Modal title={operations === 'schedule' ? '定时任务' : 'Trace 与费用'} wide close={() => setOperations(undefined)}>
      {operations === 'schedule' ? <SchedulePanel api={api} /> : <TracePanel api={api} />}
    </Modal>}
    {sessionDraft !== undefined && <Modal title="新建会话" close={() => setSessionDraft(undefined)}>
      <form className="memory-form" onSubmit={event => {
        event.preventDefault();
        switchSession((privateDraft ? 'private-' : '') + sessionDraft);
        setSessionDraft(undefined);
      }}>
        <label>会话名称<input required pattern="[A-Za-z0-9][A-Za-z0-9_\-]{0,30}" maxLength={31} value={sessionDraft}
          onChange={event => setSessionDraft(event.target.value)} placeholder="例如 research" /></label>
        <label><input type="checkbox" checked={privateDraft} onChange={event => setPrivateDraft(event.target.checked)} /> 私密会话</label>
        <button className="primary" type="submit">打开会话</button>
      </form>
    </Modal>}
    {openTicket?.items.some(item => item.status === 'PENDING') && <Approval key={openTicket.id}
      ticket={openTicket} close={() => setTicketId(undefined)} commit={async selected => {
        const ticket = await api(`/api/approvals/${openTicket.id}`, 'POST', { selected }) as Ticket;
        setTickets(old => old[ticket.id]?.items.every(item => item.status !== 'PENDING' && item.status !== 'DISPATCHING')
          ? old : { ...old, [ticket.id]: ticket });
      }} />}
    {conflict && <Modal title="撤销冲突" wide close={() => setConflict(undefined)}>
      <p className="muted">{conflict.path} 已在修改后发生变化。磁盘上的内容已保留。</p>
      <div className="three-way">{([
        ['修改前', conflict.views.before], ['PepsiDot 修改后', conflict.views.after], ['当前磁盘内容', conflict.views.current],
      ] as const).map(([title, text]) => <section key={title}><h3>{title}</h3><pre>{text ?? '文件不存在'}</pre></section>)}</div>
      <footer className="dialog-actions"><button className="primary" onClick={() => setConflict(undefined)}>返回对话</button></footer>
    </Modal>}
    {profile && <Modal title={profile.name} close={() => setProfile(undefined)}><form onSubmit={event => void saveProfile(event)}>
      <textarea className="profile-editor" aria-label={profile.name + ' 内容'} value={profile.text}
        onChange={event => setProfile({ ...profile, text: event.target.value })} maxLength={24_000} />
      <footer className="dialog-actions"><button type="submit" className="primary">保存</button></footer>
    </form></Modal>}
  </div>;
}

createRoot(document.getElementById('root')!).render(<App />);
