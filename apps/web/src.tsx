import { useEffect, useRef, useState, type FormEvent } from 'react';
import { createRoot } from 'react-dom/client';
import type { Conflict, Event, MailNotification, Mutation, Privacy, SessionSummary, Ticket } from '../../packages/shared/protocol.js';
import { approvalStatuses, approvalStatusTone, ChatView, scrollToTurn } from './components/chat-view.js';
import { HistoryRail } from './components/history-rail.js';
import { Modal } from './components/modal.js';
import { ProfileView, type ProfileName } from './components/profile-view.js';
import { BrandMark, Icon, type IconName } from './icons.js';
import { AppsPanel, MailDetails, type MailDigest } from './apps-panel.js';
import { MemoryPanel } from './memory-panel.js';
import { SchedulePanel, TracePanel } from './operations.js';
import './styles.css';

type Snapshot = {
  type: 'snapshot';
  events: Event[];
  mutations: Mutation[];
  tickets: Ticket[];
  workspace: string;
  privacy: Privacy;
  nextBeforeSeq: number | null;
  session?: SessionSummary;
  mail?: MailDigest;
};

type View =
  | { kind: 'chat' }
  | { kind: 'memory' }
  | { kind: 'apps' }
  | { kind: 'schedule' }
  | { kind: 'trace' }
  | { kind: 'profile'; name: ProfileName };

type Theme = 'light' | 'dark';

async function api(path: string, method = 'GET', body?: object) {
  const response = await fetch(path, {
    method,
    headers: { 'x-pepsidot': '1', 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const result = await response.json();
  if (!response.ok && !result.conflict) throw new Error(result.error ?? '请求失败');
  return result;
}

function getInitialTheme(): Theme {
  try {
    const saved = localStorage.getItem('pepsidot-theme');
    if (saved === 'dark' || saved === 'light') return saved;
  } catch {
    // ignore storage errors
  }
  return 'light';
}

function SkillReview({ input }: { input: { name?: string; warning?: string; diff?: string } }) {
  return (
    <>
      <p>{input.name}</p>
      {input.warning && <p className="error">{input.warning}</p>}
      <pre className="diff" aria-label="技能 Diff">
        {input.diff?.split('\n').map((line, index) => (
          <span
            key={index}
            className={line.startsWith('+') ? 'diff-add' : line.startsWith('-') ? 'diff-remove' : ''}
          >
            {line}
            {'\n'}
          </span>
        ))}
      </pre>
    </>
  );
}

function Approval({
  ticket,
  close,
  commit,
}: {
  ticket: Ticket;
  close: () => void;
  commit: (selected: Record<string, string>) => Promise<void>;
}) {
  const [selected, setSelected] = useState(
    new Set(ticket.items.filter(item => item.status === 'PENDING').map(item => item.id)),
  );
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  const save = async () => {
    setSaving(true);
    setError('');
    try {
      await commit(
        Object.fromEntries(
          ticket.items.filter(item => selected.has(item.id)).map(item => [item.id, item.hash]),
        ),
      );
      close();
    } catch (err) {
      setError(String(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal title="审批外部操作" icon="shield" tone="amber" close={close}>
      <p className="panel-intro">勾选允许执行的项目。提交后，其余项目将被拒绝。</p>
      <div className="approval-list">
        {ticket.items.map(item => (
          <div className="approval-item" key={item.id}>
            <label className="item-heading">
              <input
                type="checkbox"
                checked={selected.has(item.id)}
                disabled={item.status !== 'PENDING' || saving}
                onChange={event => {
                  const next = new Set(selected);
                  if (event.target.checked) next.add(item.id);
                  else next.delete(item.id);
                  setSelected(next);
                }}
              />
              <strong>{item.name}</strong>
              <span className={`pill ${approvalStatusTone[item.status]}`}>
                {approvalStatuses[item.status]}
              </span>
            </label>
            <div className="approval-payload">
              {item.name === 'skill_save' ? (
                <SkillReview input={item.input as { name?: string; warning?: string; diff?: string }} />
              ) : (
                <pre>{JSON.stringify(item.input, null, 2)}</pre>
              )}
            </div>
          </div>
        ))}
      </div>
      {error && (
        <p role="alert" className="error">
          {error}
        </p>
      )}
      <footer className="dialog-actions">
        <button type="button" onClick={close} disabled={saving}>
          暂不处理
        </button>
        <button
          type="button"
          className={selected.size ? 'primary' : 'danger'}
          disabled={saving}
          onClick={() => void save()}
        >
          {selected.size ? `批准 ${selected.size} 项` : '拒绝全部'}
        </button>
      </footer>
    </Modal>
  );
}

function App() {
  const initial = new URLSearchParams(location.search).get('session') ?? localStorage.getItem('pepsidot-last-session') ?? 'main';
  const [theme, setTheme] = useState<Theme>(getInitialTheme);
  const [menuOpen, setMenuOpen] = useState(false);
  const [view, setView] = useState<View>({ kind: 'chat' });
  const [sessionKey, setSessionKey] = useState(
    /^[a-z0-9][a-z0-9_:-]{0,82}$/i.test(initial) ? initial : 'main',
  );
  const activeSession = useRef(sessionKey);
  const draftEdits = useRef(0);
  const [sessionInfo, setSessionInfo] = useState<SessionSummary>();
  const [sessionMail, setSessionMail] = useState<MailDigest>();
  const [mailNotice,setMailNotice] = useState<MailNotification>();
  const [mailRevision,setMailRevision] = useState(0);
  const [desktop,setDesktop] = useState(() => localStorage.getItem('pepsidot-desktop-mail') === 'true');
  const [revision, setRevision] = useState(0);
  const [cursor, setCursor] = useState<number | null>(null);
  const [jump, setJump] = useState<string>();
  const [rail, setRail] = useState(() => {
    const saved = localStorage.getItem('pepsidot-history-open');
    return saved === null ? matchMedia('(min-width: 1100px)').matches : saved === 'true';
  });
  const railToggle = useRef<HTMLButtonElement>(null);
  const railWrap = useRef<HTMLDivElement>(null);
  const draftTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const pendingDrafts = useRef(new Map<string, Promise<unknown>>());
  const [sessionDraft, setSessionDraft] = useState<string>();
  const [privateDraft, setPrivateDraft] = useState(false);

  const session = '/api/sessions/' + sessionKey;
  const privateLane = sessionKey.startsWith('private-') || sessionInfo?.privacy_mode === 'STRICT_LOCAL';

  const [events, setEvents] = useState<Event[]>([]);
  const [mutations, setMutations] = useState<Record<string, Mutation>>({});
  const [tickets, setTickets] = useState<Record<string, Ticket>>({});
  const [workspace, setWorkspace] = useState('');
  const [privacy, setPrivacy] = useState<Privacy>('PUBLIC');
  const [connected, setConnected] = useState(false);
  const [pending, setPending] = useState(false);
  const [strict, setStrict] = useState(false);
  const [draft, setDraft] = useState(() => localStorage.getItem('pepsidot-draft:' + sessionKey) ?? '');
  const [notice, setNotice] = useState('');
  const [conflict, setConflict] = useState<{ path: string; views: Conflict }>();
  const [ticketId, setTicketId] = useState<string>();
  const [profiles, setProfiles] = useState<Record<ProfileName, string>>({ 'SOUL.md': '', 'USER.md': '' });
  const [filter, setFilter] = useState('');
  const activeRequest = useRef<string | undefined>(undefined);

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    try {
      localStorage.setItem('pepsidot-theme', theme);
    } catch {
      // ignore storage errors
    }
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute('content', theme === 'dark' ? '#0b0f17' : '#f8f9fc');
  }, [theme]);

  const refreshSessions = () => {
    setRevision(value => value + 1);
    void api(session + '/metadata').then((state: SessionSummary) => {
      if (activeSession.current === sessionKey) setSessionInfo(state);
    }).catch(() => {});
  };
  const toggleRail = (open: boolean) => {
    if (!open && railWrap.current?.contains(document.activeElement)) railToggle.current?.focus();
    setRail(open);
    localStorage.setItem('pepsidot-history-open', String(open));
  };
  const closeRailOnNarrowScreen = () => {
    if (!matchMedia('(min-width: 1100px)').matches) toggleRail(false);
  };
  const newSession = () => {
    setSessionDraft('');
    setPrivateDraft(false);
    setMenuOpen(false);
  };
  const persistDraft = (key: string, value: string) => {
    const storage = 'pepsidot-draft:' + key;
    const requests = pendingDrafts.current;
    const request = Promise.resolve(requests.get(key)).catch(() => {}).then(async () => {
      await api('/api/sessions/' + key, 'PATCH', { draft_text: value });
      if (localStorage.getItem(storage) === value) localStorage.removeItem(storage);
    }).catch(() => {});
    requests.set(key,request);
    void request.finally(() => { if (requests.get(key) === request) requests.delete(key); });
  };
  const updateDraft = (text: string) => {
    draftEdits.current++;
    setDraft(text);
    localStorage.setItem('pepsidot-draft:' + sessionKey, text);
    clearTimeout(draftTimer.current);
    draftTimer.current = setTimeout(() => persistDraft(sessionKey,text),500);
  };

  useEffect(() => {
    localStorage.setItem('pepsidot-last-session', sessionKey);
    let hydrated = false;
    let stopped = false;
    let socket: WebSocket;
    let reconnect: ReturnType<typeof setTimeout>;
    const connect = () => {
      socket = new WebSocket(`ws://${location.host}/ws?session=${sessionKey}`);
      socket.onmessage = ({ data }) => {
        if (stopped) return;
        const item = JSON.parse(data) as Event | Snapshot | MailNotification;
        if (item.type === 'notification') {
          setMailNotice(item);
          setMailRevision(value => value+1);
          if ('Notification' in window && Notification.permission === 'granted' && localStorage.getItem('pepsidot-desktop-mail') === 'true') {
            new Notification('PepsiDot 有新邮件摘要', { tag:item.digestId });
          }
          return;
        }
        if (item.type === 'snapshot') {
          const saved = localStorage.getItem('pepsidot-draft:' + sessionKey);
          if (!hydrated) {
            hydrated = true;
            setDraft(saved ?? item.session?.draft_text ?? '');
          }
          if (saved !== null) persistDraft(sessionKey,saved);
          setSessionInfo(item.session);
          setSessionMail(item.mail);
          setRevision(value => value + 1);
          setCursor(item.nextBeforeSeq);
          setJump(undefined);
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
        if (item.type === 'done') {
          setPrivacy('PUBLIC');
          refreshSessions();
        }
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
    return () => {
      stopped = true;
      clearTimeout(reconnect);
      socket.close();
    };
  }, [sessionKey]);

  const report = (error: unknown) => setNotice(error instanceof Error ? error.message : String(error));

  const hasRunningTurn = (() => {
    const running = new Set<string>();
    for (const event of events) {
      if (event.type === 'start') running.add(event.turn);
      if (event.type === 'done') running.delete(event.turn);
    }
    return running.size > 0;
  })();

  const busy = pending || hasRunningTurn;
  const openTicket = ticketId ? tickets[ticketId] : undefined;
  const restricted = privateLane || strict || privacy === 'STRICT_LOCAL' || privacy === 'SENSITIVE';
  const privacyLabel = privateLane
    ? '私密会话'
    : privacy === 'STRICT_LOCAL'
      ? '当前轮仅本地'
      : privacy === 'SENSITIVE'
        ? '当前轮已脱敏'
        : strict
          ? '仅本地推理'
          : '公开会话';

  const send = async (event: FormEvent, action: 'chat' | 'steer' = 'chat') => {
    event.preventDefault();
    const text = draft.trim();
    const edit = draftEdits.current;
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
        await api(`${session}/${action}`, 'POST', { text, strict, requestId });
      }
      if (draftEdits.current === edit) {
        if (activeSession.current === sessionKey) updateDraft('');
        else { localStorage.setItem('pepsidot-draft:' + sessionKey,''); persistDraft(sessionKey,''); }
      }
    } catch (error) {
      setPending(false);
      report(error);
    }
  };

  const switchSession = (key: string) => {
    setView({ kind: 'chat' });
    setMenuOpen(false);
    if (key === sessionKey) return;
    setConnected(false);
    setEvents([]);
    setTickets({});
    setMutations({});
    setTicketId(undefined);
    setPrivacy('PUBLIC');
    setStrict(false);
    const saved = localStorage.getItem('pepsidot-draft:' + sessionKey);
    if (saved !== null) {
      clearTimeout(draftTimer.current);
      persistDraft(sessionKey,saved);
    }
    setDraft(localStorage.getItem('pepsidot-draft:' + key) ?? '');
    setSessionInfo(undefined);
    setSessionMail(undefined);
    setCursor(null);
    setJump(undefined);
    setFilter('');
    activeSession.current = key;
    localStorage.setItem('pepsidot-last-session',key);
    setSessionKey(key);
    history.replaceState(null, '', '?session=' + key);
  };

  const purgeSession = async (key: string) => {
    const storage = 'pepsidot-draft:' + key;
    if (activeSession.current === key) clearTimeout(draftTimer.current);
    await pendingDrafts.current.get(key);
    try {
      await api('/api/sessions/' + key + '?purge=1','DELETE');
    } catch (error) {
      const saved = localStorage.getItem(storage);
      if (saved !== null) persistDraft(key,saved);
      throw error;
    }
    localStorage.removeItem(storage);
    if (activeSession.current !== key) return;
    if (key !== 'main') switchSession('main');
    else {
      setDraft('');
      setEvents([]);
      setMutations({});
      setTickets({});
      setTicketId(undefined);
      setCursor(null);
      setJump(undefined);
      setFilter('');
      setSessionMail(undefined);
    }
  };
  const followMail = async (id: string) => {
    const result = await api('/api/mail/digests/' + id + '/chat','POST');
    setMailNotice(undefined);
    switchSession(result.session);
  };
  const toggleDesktop = async () => {
    if (!('Notification' in window)) { report('当前浏览器不支持桌面通知'); return; }
    const enable = !desktop && await Notification.requestPermission() === 'granted';
    setDesktop(enable);
    localStorage.setItem('pepsidot-desktop-mail',String(enable));
    if (!enable && !desktop) report('浏览器未授权桌面通知');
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
    } catch (error) {
      report(error);
    }
  };

  const openProfile = async (name: ProfileName) => {
    setMenuOpen(false);
    setView({ kind: 'profile', name });
    try {
      const result = await api('/api/profiles');
      setProfiles({ 'SOUL.md': result['SOUL.md'] ?? '', 'USER.md': result['USER.md'] ?? '' });
    } catch (error) {
      report(error);
    }
  };

  const saveProfile = async (name: ProfileName, text: string) => {
    await api('/api/profiles/' + name, 'PUT', { text });
    setProfiles(prev => ({ ...prev, [name]: text }));
  };

  const loadEarlier = async (before: number) => {
    const page: Snapshot = await api(session + '/history?beforeSeq=' + before);
    if (activeSession.current === sessionKey) {
      setEvents(previous => {
        const visible = new Set(previous.map(event => event.turn));
        return [...page.events.filter(event => !visible.has(event.turn)), ...previous];
      });
      setMutations(previous => ({ ...Object.fromEntries(page.mutations.map(change => [change.id,change])), ...previous }));
      setTickets(previous => ({ ...Object.fromEntries(page.tickets.map(ticket => [ticket.id,ticket])), ...previous }));
      setCursor(current => current && (page.nextBeforeSeq === null ? null : Math.min(current,page.nextBeforeSeq)));
    }
    return page;
  };
  const jumpTo = async (id: string) => {
    setFilter('');
    let before = cursor;
    while (!events.some(event => event.turn === id) && before) {
      const page = await loadEarlier(before);
      if (page.events.some(event => event.turn === id)) break;
      before = page.nextBeforeSeq;
    }
    if (activeSession.current !== sessionKey) return;
    setJump(id);
    closeRailOnNarrowScreen();
    if (jump === id) scrollToTurn(id);
  };

  const headerMeta: { title: string; subtitle: string; icon: IconName; tone?: 'vault' | 'neutral' } =
    view.kind === 'apps' ? { title:'已连接应用', subtitle:'连接状态与邮箱摘要', icon:'folder' } : view.kind === 'memory'
      ? { title: '记忆宫殿', subtitle: '长期事实、偏好与夜间整理回溯', icon: 'memory' }
      : view.kind === 'schedule'
        ? { title: '定时任务', subtitle: '周期任务、补偿策略与本地通知', icon: 'clock' }
        : view.kind === 'trace'
          ? { title: 'Trace 与费用', subtitle: '预算额度、模型明细与脱敏回合回放', icon: 'trace' }
          : view.kind === 'profile'
            ? { title: view.name, subtitle: '本地智能体画像配置', icon: view.name === 'SOUL.md' ? 'file' : 'person' }
            : {
                title: sessionInfo?.title ?? (sessionKey === 'main' ? '主会话' : sessionKey),
                subtitle: privateLane ? '私密隔离通道 · 仅本地模型推理' : '跨端同步会话 · 工作区可读写',
                icon: restricted ? 'lock' : 'chat',
                tone: restricted ? 'vault' : undefined,
              };

  return (
    <div className="shell" data-restricted={restricted} data-menu-open={menuOpen}>
      <div className="sidebar-backdrop" onClick={() => setMenuOpen(false)} aria-hidden="true" />
      <aside className="sidebar">
        <div className="sidebar-header">
          <div className="brand">
            <span className="logo">
              <BrandMark />
            </span>
            <span className="brand-text">
              <span className="brand-name">PepsiDot</span>
              <span className="brand-sub">本地工作台</span>
            </span>
          </div>
          <div className="sidebar-controls">
            <button
              type="button"
              className="icon-button"
              aria-label={theme === 'dark' ? '切换浅色主题' : '切换深色主题'}
              title={theme === 'dark' ? '切换浅色主题' : '切换深色主题'}
              onClick={() => setTheme(current => (current === 'dark' ? 'light' : 'dark'))}
            >
              <Icon name={theme === 'dark' ? 'sun' : 'moon'} />
            </button>
          </div>
        </div>

        <div className="sidebar-body">
          <section className="nav-section" aria-label="会话列表">
            <div className="nav-section-header">
              <span className="nav-label">会话</span>
            </div>
            <div className="session-list">
              {Array.of('main').map(key => {
                const isPrivate = key.startsWith('private-');
                const isActive = view.kind === 'chat' && sessionKey === key;
                return (
                  <button
                    key={key}
                    type="button"
                    className={`nav-item${isPrivate ? ' session-private' : ''}${isActive ? ' nav-active' : ''}`}
                    onClick={() => switchSession(key)}
                    title={key}
                  >
                    <Icon name={isPrivate ? 'lock' : 'chat'} />
                    <span className="nav-item-label">{key === 'main' ? '主会话' : key}</span>
                  </button>
                );
              })}
            </div>
            <button
              type="button"
              className="new-session-btn"
              onClick={newSession}
            >
              <Icon name="plus" />
              新建会话
            </button>
          </section>

          <nav className="nav-section" aria-label="工作台工具">
            <div className="nav-section-header">
              <span className="nav-label">工作台</span>
            </div>
            <button type="button" className={`nav-item${view.kind === 'apps' ? ' nav-active' : ''}`}
              onClick={() => { setView({kind:'apps'}); setMenuOpen(false); }}>
              <Icon name="folder" /><span className="nav-item-label">已连接应用</span>
            </button>
            <button
              type="button"
              className={`nav-item${view.kind === 'memory' ? ' nav-active' : ''}`}
              onClick={() => {
                setView({ kind: 'memory' });
                setMenuOpen(false);
              }}
            >
              <Icon name="memory" />
              <span className="nav-item-label">记忆宫殿</span>
            </button>
            <button
              type="button"
              className={`nav-item${view.kind === 'schedule' ? ' nav-active' : ''}`}
              onClick={() => {
                setView({ kind: 'schedule' });
                setMenuOpen(false);
              }}
            >
              <Icon name="clock" />
              <span className="nav-item-label">定时任务</span>
            </button>
            <button
              type="button"
              className={`nav-item${view.kind === 'trace' ? ' nav-active' : ''}`}
              onClick={() => {
                setView({ kind: 'trace' });
                setMenuOpen(false);
              }}
            >
              <Icon name="trace" />
              <span className="nav-item-label">Trace 与费用</span>
            </button>
          </nav>

          <nav className="nav-section" aria-label="智能体画像">
            <div className="nav-section-header">
              <span className="nav-label">画像</span>
            </div>
            {(['SOUL.md', 'USER.md'] as const).map(name => (
              <button
                key={name}
                type="button"
                className={`nav-item${view.kind === 'profile' && view.name === name ? ' nav-active' : ''}`}
                onClick={() => void openProfile(name)}
              >
                <Icon name={name === 'SOUL.md' ? 'file' : 'person'} />
                <span className="nav-item-label">{name}</span>
              </button>
            ))}
          </nav>

          <div className="side-bottom">
            <div className="search-field">
              <Icon name="search" />
              <input
                id="history"
                aria-label="查找会话记录"
                value={filter}
                onChange={event => {
                  setFilter(event.target.value);
                  if (view.kind !== 'chat') setView({ kind: 'chat' });
                }}
                placeholder="筛选当前会话…"
              />
              {filter && (
                <button
                  type="button"
                  className="icon-button"
                  aria-label="清除搜索"
                  onClick={() => setFilter('')}
                >
                  <Icon name="close" />
                </button>
              )}
            </div>
            <div className="side-footer-links">
              <a className="btn-link transcript-link" href={session + '/transcript'} download>
                <Icon name="download" />
                导出会话记录
              </a>
            </div>
            <div className="workspace-path" title={workspace || '等待连接'}>
              <Icon name="folder" />
              <code>{workspace || '等待连接'}</code>
            </div>
          </div>
        </div>
      </aside>

      <main className={view.kind === 'chat' ? 'workspace chat-with-history' : 'workspace'}>
        <header className="topbar">
          <div className="topbar-left">
            <button
              type="button"
              className="icon-button mobile-menu-btn"
              aria-label="打开导航栏"
              onClick={() => setMenuOpen(open => !open)}
            >
              <Icon name="menu" />
            </button>
            <span className={`icon-tile${headerMeta.tone ? ` ${headerMeta.tone}` : ''}`}>
              <Icon name={headerMeta.icon} />
            </span>
            <div className="topbar-title-group">
              <h1 title={headerMeta.title}>{headerMeta.title}</h1>
              <span className="topbar-subtitle">{headerMeta.subtitle}</span>
            </div>
          </div>
          <div className="topbar-right">
            {view.kind === 'chat' && <button ref={railToggle} className="btn-sm ghost history-toggle" type="button" aria-expanded={rail} aria-controls="history-panel" onClick={() => toggleRail(!rail)}>
              <Icon name="panelRight" />
              对话记录
            </button>}
            {view.kind !== 'chat' && (
              <button type="button" className="btn-sm ghost" onClick={() => setView({ kind: 'chat' })}>
                <Icon name="chat" />
                返回对话
              </button>
            )}
            <span className={`pill ${restricted ? 'vault' : 'neutral'}`}>
              <Icon name={restricted ? 'lock' : 'shield'} />
              {privacyLabel}
            </span>
            <span className={`pill ${connected ? 'green' : 'amber'}`} role="status">
              <span className={`status-dot${connected ? '' : ' pulsing'}`} />
              {connected ? '网关已连接' : '正在连接网关'}
            </span>
          </div>
        </header>

        {mailNotice && <div className="mail-toast" role="status">
          <strong>{mailNotice.urgency === 'urgent' ? '紧急邮件 · ' : '新邮件 · '}{mailNotice.title}</strong>
          {mailNotice.summary.slice(0,2).map((line,index) => <span key={index}>{line}</span>)}
          <div className="apps-controls">
            <button type="button" onClick={() => void followMail(mailNotice.digestId).catch(report)}>转入对话跟进</button>
            <button type="button" onClick={() => setMailNotice(undefined)}>关闭提醒</button>
          </div>
        </div>}
        <div className="workspace-view" key={view.kind === 'profile' ? view.name : view.kind}>
          {view.kind === 'chat' && (
            <div className="chat-main-column">
              {sessionMail && <details className="mail-context" open>
                <summary><Icon name="mail" /><strong>{sessionMail.title || sessionMail.subject}</strong><span className="disclosure"><Icon name="chevron" /></span></summary>
                <div className="mail-context-body"><MailDetails digest={sessionMail} /></div>
              </details>}
              <ChatView
                key={sessionKey}
                events={events}
                highlightedTurn={jump}
                onEarlier={cursor ? () => loadEarlier(cursor).catch(report) : undefined}
                onRetry={turn => void api(session + '/retry','POST',{ turn }).catch(report)}
                mutations={mutations}
                tickets={tickets}
                privacy={privacy}
                privateLane={privateLane}
                restricted={restricted}
                connected={connected}
                busy={busy}
                strict={strict}
                setStrict={setStrict}
                draft={draft}
                setDraft={updateDraft}
                notice={notice}
                filter={filter}
                clearFilter={() => setFilter('')}
                onSend={(event, action) => void send(event, action)}
                onCancel={() => void api(session + '/cancel', 'POST').catch(report)}
                onUndo={mutation => void undo(mutation)}
                onReviewTicket={id => setTicketId(id)}
                onResolveItem={resolveItem}
              />
            </div>
          )}
          {view.kind === 'apps' && <AppsPanel api={api} revision={mailRevision} onFollow={followMail}
            desktop={desktop} onDesktop={() => void toggleDesktop()} />}
          {view.kind === 'memory' && <MemoryPanel api={api} />}
          {view.kind === 'schedule' && <SchedulePanel api={api} />}
          {view.kind === 'trace' && <TracePanel api={api} />}
          {view.kind === 'profile' && (
            <ProfileView name={view.name} initialText={profiles[view.name]} onSave={saveProfile} />
          )}
        </div>
        {view.kind !== 'chat' && notice && <p className="mail-toast" role="alert">{notice}</p>}
        {view.kind === 'chat' && <>
          <button className="history-backdrop" data-open={rail} inert={!rail} type="button" aria-label="关闭历史抽屉" onClick={() => {
            toggleRail(false);
            railToggle.current?.focus();
          }} />
          <div className="history-rail-wrap" id="history-panel" data-open={rail} inert={!rail} ref={railWrap}>
            <HistoryRail api={api} open={rail} active={sessionKey} revision={revision} onSelect={key => {
              switchSession(key);
              closeRailOnNarrowScreen();
            }} onNew={newSession} onClose={() => toggleRail(false)} onJump={jumpTo} onChange={refreshSessions} onPurge={purgeSession} />
          </div>
        </>}
      </main>

      {sessionDraft !== undefined && (
        <Modal title="新建会话" icon="chat" close={() => setSessionDraft(undefined)}>
          <form
            className="session-form"
            onSubmit={event => {
              event.preventDefault();
              void api('/api/sessions','POST',{
                title: sessionDraft.trim() || undefined, privacy_mode: privateDraft ? 'STRICT_LOCAL' : 'PUBLIC',
              }).then((created: SessionSummary) => {
                switchSession(created.id);
                setRevision(value => value + 1);
                setSessionDraft(undefined);
                closeRailOnNarrowScreen();
              }).catch(report);
            }}
          >
            <label className="field">
              会话名称
              <input
                autoFocus
                maxLength={100}
                value={sessionDraft}
                onChange={event => setSessionDraft(event.target.value)}
                placeholder="留空时根据首条消息生成"
              />
            </label>
            <div className="session-private-box">
              <label className="check-field">
                <input
                  type="checkbox"
                  checked={privateDraft}
                  onChange={event => setPrivateDraft(event.target.checked)}
                />
                <Icon name="lock" />
                <strong>私密会话</strong>
              </label>
              <small>全程使用本地模型，屏蔽外部联网工具。</small>
            </div>
            <footer className="dialog-actions">
              <button type="button" onClick={() => setSessionDraft(undefined)}>
                取消
              </button>
              <button className="primary" type="submit">
                打开会话
                <Icon name="arrow" />
              </button>
            </footer>
          </form>
        </Modal>
      )}

      {openTicket?.items.some(item => item.status === 'PENDING') && (
        <Approval
          key={openTicket.id}
          ticket={openTicket}
          close={() => setTicketId(undefined)}
          commit={async selected => {
            const ticket = (await api(`/api/approvals/${openTicket.id}`, 'POST', { selected })) as Ticket;
            setTickets(old =>
              old[ticket.id]?.items.every(item => item.status !== 'PENDING' && item.status !== 'DISPATCHING')
                ? old
                : { ...old, [ticket.id]: ticket },
            );
          }}
        />
      )}

      {conflict && (
        <Modal title="撤销冲突" icon="diff" tone="amber" wide close={() => setConflict(undefined)}>
          <p className="panel-intro">
            <code>{conflict.path}</code> 已在修改后发生变化。为避免覆盖你的手动编辑，磁盘上的当前内容已保留。
          </p>
          <div className="three-way">
            {(
              [
                ['修改前', conflict.views.before],
                ['PepsiDot 修改后', conflict.views.after],
                ['当前磁盘内容', conflict.views.current],
              ] as const
            ).map(([title, text]) => (
              <section key={title}>
                <h3>{title}</h3>
                <pre>{text ?? '文件不存在'}</pre>
              </section>
            ))}
          </div>
          <footer className="dialog-actions">
            <button type="button" className="primary" onClick={() => setConflict(undefined)}>
              返回对话
            </button>
          </footer>
        </Modal>
      )}
    </div>
  );
}

createRoot(document.getElementById('root')!).render(<App />);
