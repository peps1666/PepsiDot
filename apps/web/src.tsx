import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { createRoot } from 'react-dom/client';
import type { Conflict, Event, MailNotification, Mutation, Privacy, SessionSummary, Ticket } from '../../packages/shared/protocol.js';
import { ChatView, scrollToTurn } from './components/chat-view.js';
import { ChroniclePanel } from './components/chronicle-panel.js';
import { CommandPalette, type Command } from './components/command-palette.js';
import type { SlashCommand } from './components/composer-slash.js';
import { composerLimit } from './components/composer-workspace.js';
import type { DotOrbState } from './components/dot-orb.js';
import { HistoryRail } from './components/history-rail.js';
import { Modal } from './components/modal.js';
import { NewSessionDialog } from './components/new-session-dialog.js';
import { ProfileView } from './components/profile-view.js';
import { Sidebar, type Theme, type View } from './components/sidebar.js';
import { ShortcutsModal } from './components/shortcuts-modal.js';
import { SystemPanel } from './components/system-panel.js';
import { TodayPulse } from './components/today-pulse.js';
import { WorkspaceDrawer } from './components/workspace-drawer.js';
import { Icon, type IconName } from './icons.js';
import { AppsPanel, MailDetails, type MailDigest } from './apps-panel.js';
import { MemoryPanel } from './memory-panel.js';
import { SkillsPanel } from './components/skills-panel.js';
import { SchedulePanel, TracePanel } from './operations.js';
import { Approval } from './components/approval.js';
import { ErrorBoundary } from './components/error-boundary.js';
import { mergeSnapshot, useGatewayWs, type HistoryPage } from './hooks/use-gateway-ws.js';
import { ApiError, api, errorMessage } from './lib/api.js';
import { optionalApi } from './lib/optional-api.js';
import { storage } from './lib/storage.js';
import './styles.css';

type PendingApproval = { id: string; session: string; pendingCount: number; expiresAt: number };
type GatewayMessage = Parameters<Parameters<typeof useGatewayWs>[1]>[0];
type SyncFrame = Parameters<NonNullable<NonNullable<Parameters<typeof useGatewayWs>[2]>['onSync']>>[0];
const mailSeenKey = 'pepsidot-mail-seen-at';
const focusModeKey = 'pepsidot-focus-mode';
const viewCommands = [
  ['今日脉搏', 'today', 'today pulse'], ['时间轴', 'chronicle', 'chronicle timeline'],
  ['已连接应用', 'apps', 'apps mail'], ['记忆宫殿', 'memory', 'memory'],
  ['定时任务', 'schedule', 'schedule jobs cron'], ['Trace 与费用', 'trace', 'trace cost'],
  ['技能库', 'skills', 'skills'],
  ['系统诊断', 'system', 'system diagnostics logs'],
] as const;

function getInitialTheme(): Theme {
  return storage.get('pepsidot-theme') === 'dark' ? 'dark' : 'light';
}

function App() {
  const [theme, setTheme] = useState<Theme>(getInitialTheme);
  const [focusMode, setFocusMode] = useState(() => storage.get(focusModeKey) === 'true');
  const [menuOpen, setMenuOpen] = useState(false);
  const [view, setView] = useState<View>({ kind: 'chat' });
  const [sessionKey, setSessionKey] = useState(() => {
    const initial = new URLSearchParams(location.search).get('session') ?? storage.get('pepsidot-last-session') ?? 'main';
    return /^[a-z0-9][a-z0-9_:-]{0,82}$/i.test(initial) ? initial : 'main';
  });
  const activeSession = useRef(sessionKey);
  const sessionIsPrivate = useRef(sessionKey.startsWith('private-'));
  const draftEdits = useRef(0);
  const [recentSessions, setRecentSessions] = useState<SessionSummary[]>([]);
  const [sessionInfo, setSessionInfo] = useState<SessionSummary>();
  const [sessionMail, setSessionMail] = useState<MailDigest>();
  const [mailNotice,setMailNotice] = useState<MailNotification>();
  const [mailRevision,setMailRevision] = useState(0);
  const [appsRevision, setAppsRevision] = useState(0);
  const [workspaceRevision, setWorkspaceRevision] = useState(0);
  const [unreadMail, setUnreadMail] = useState(0);
  const previousDigests = useRef<Set<string> | undefined>(undefined);
  const unreadDigests = useRef(new Set<string>());
  const [approvalRevision, setApprovalRevision] = useState(0);
  const [pendingApprovals, setPendingApprovals] = useState<PendingApproval[]>([]);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const [workspaceOpen, setWorkspaceOpen] = useState(false);
  const [traceTurn, setTraceTurn] = useState<string>();
  const [desktop,setDesktop] = useState(() => storage.get('pepsidot-desktop-mail') === 'true');
  const [revision, setRevision] = useState(0);
  const [cursor, setCursor] = useState<number | null>(null);
  const [jump, setJump] = useState<string>();
  const [rail, setRail] = useState(() => {
    const saved = storage.get('pepsidot-history-open');
    return saved === null ? matchMedia('(min-width: 1100px)').matches : saved === 'true';
  });
  const railToggle = useRef<HTMLButtonElement>(null);
  const railWrap = useRef<HTMLDivElement>(null);
  const railOpen = rail && !focusMode;
  const focusToggle = useRef<HTMLButtonElement>(null);
  const scheduledDraft = useRef<{ key: string; text: string; timer: ReturnType<typeof setTimeout> } | undefined>(undefined);
  const pendingDrafts = useRef(new Map<string, Promise<unknown>>());
  const [newSessionMode, setNewSessionMode] = useState<'normal' | 'private'>();
  const [announcement, setAnnouncement] = useState('');

  const session = '/api/sessions/' + sessionKey;
  const privateLane = sessionKey.startsWith('private-') || sessionInfo?.privacy_mode === 'STRICT_LOCAL';

  const [events, setEvents] = useState<Event[]>([]);
  const [mutations, setMutations] = useState<Record<string, Mutation>>({});
  const [tickets, setTickets] = useState<Record<string, Ticket>>({});
  const [workspace, setWorkspace] = useState('');
  const [privacy, setPrivacy] = useState<Privacy>('PUBLIC');
  const [pending, setPending] = useState(false);
  const [strict, setStrict] = useState(false);
  const [draft, setDraft] = useState(() => storage.get('pepsidot-draft:' + sessionKey) ?? '');
  const [notice, setNotice] = useState('');
  const [conflict, setConflict] = useState<{ path: string; views: Conflict }>();
  const [ticketId, setTicketId] = useState<string>();
  const profileDirty = useRef(false);
  const skillsDirty = useRef(false);
  const [leaveProfile, setLeaveProfile] = useState<() => void>();
  const navigate = (change: () => void) => {
    if (profileDirty.current || skillsDirty.current) setLeaveProfile(() => change);
    else change();
  };
  const goTo = (next: View) => navigate(() => { setView(next); setTraceTurn(undefined); setMenuOpen(false); });
  const toggleFocus = useCallback(() => {
    if (document.activeElement?.closest('.sidebar, .history-rail-wrap, .mobile-menu-btn, .history-toggle')) {
      focusToggle.current?.focus();
    }
    setFocusMode(enabled => !enabled);
    setMenuOpen(false);
  }, []);
  const [filter, setFilter] = useState(() => new URLSearchParams(location.search).get('q') ?? '');
  const [searchResult, setSearchResult] = useState<{ query: string; page: HistoryPage }>();
  const [searching, setSearching] = useState(false);
  const [searchError, setSearchError] = useState('');
  const hasOlderHistory = cursor !== null;
  const activeRequest = useRef<string | undefined>(undefined);
  const [optionalApprovalsMissing, setOptionalApprovalsMissing] = useState(false);

  useEffect(() => {
    if (optionalApprovalsMissing) return;
    const controller = new AbortController();
    const { signal } = controller;
    void optionalApi<{ tickets: PendingApproval[] }>('/api/approvals/pending', 'GET', undefined, signal)
      .then(result => { if (!signal.aborted) setPendingApprovals(result.tickets); })
      .catch(error => {
        if (signal.aborted) return;
        if (error instanceof ApiError && error.status === 404) setOptionalApprovalsMissing(true);
      });
    return () => controller.abort();
  }, [approvalRevision, optionalApprovalsMissing]);

  useEffect(() => {
    if (optionalApprovalsMissing) return;
    const refresh = () => { if (!document.hidden) setApprovalRevision(value => value + 1); };
    const timer = setInterval(refresh, 30_000);
    document.addEventListener('visibilitychange', refresh);
    return () => { clearInterval(timer); document.removeEventListener('visibilitychange', refresh); };
  }, [optionalApprovalsMissing]);

  const appsOpen = view.kind === 'apps';
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    if (appsOpen) {
      const seen = Number(storage.get(mailSeenKey)) || 0;
      storage.set(mailSeenKey, String(Math.max(seen, Date.now())));
      unreadDigests.current.clear();
      setUnreadMail(0);
    }
    void api<MailDigest[]>('/api/mail/digests?limit=200&valuableOnly=1', 'GET', undefined, signal)
      .then(rows => {
        if (signal.aborted) return;
        const cutoff = Number(storage.get(mailSeenKey)) || 0;
        const previous = previousDigests.current;
        previousDigests.current = new Set(rows.map(row => row.id));
        if (appsOpen) {
          storage.set(mailSeenKey, String(rows.reduce((at, row) => Math.max(at, row.received_at), cutoff)));
        } else {
          const unread = rows.filter(row => row.received_at > cutoff || unreadDigests.current.has(row.id) ||
            (previous && !previous.has(row.id)));
          unreadDigests.current = new Set(unread.map(row => row.id));
          setUnreadMail(unread.length);
        }
      }).catch(() => {});
    return () => controller.abort();
  }, [appsOpen, mailRevision]);

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    storage.set('pepsidot-theme', theme);
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute('content', theme === 'dark' ? '#0b0f17' : '#f8f9fc');
  }, [theme]);

  useEffect(() => {
    storage.set(focusModeKey, String(focusMode));
  }, [focusMode]);

  useEffect(() => {
    const controller = new AbortController();
    void api<SessionSummary[]>('/api/sessions?kind=user', 'GET', undefined, controller.signal)
      .then(sessions => { if (!controller.signal.aborted) setRecentSessions(sessions); })
      .catch(() => {});
    return () => controller.abort();
  }, [revision]);

  const refreshSessions = () => {
    setRevision(value => value + 1);
    void api(session + '/metadata').then((state: SessionSummary) => {
      if (activeSession.current === sessionKey) {
        sessionIsPrivate.current = sessionKey.startsWith('private-') || state.privacy_mode === 'STRICT_LOCAL';
        setSessionInfo(state);
      }
    }).catch(() => {});
  };
  const toggleRail = (open: boolean) => {
    if (!open && railWrap.current?.contains(document.activeElement)) railToggle.current?.focus();
    setRail(open);
    storage.set('pepsidot-history-open', String(open));
  };
  const closeRailOnNarrowScreen = () => {
    if (!matchMedia('(min-width: 1100px)').matches) toggleRail(false);
  };
  const newSession = () => {
    setNewSessionMode('normal');
    setMenuOpen(false);
  };
  const persistDraft = useCallback((key: string, value: string) => {
    const draftKey = 'pepsidot-draft:' + key;
    const requests = pendingDrafts.current;
    const request = Promise.resolve(requests.get(key)).catch(() => {}).then(async () => {
      await api('/api/sessions/' + key, 'PATCH', { draft_text: value });
      if (storage.get(draftKey) === value) storage.remove(draftKey);
    }).catch(() => {});
    requests.set(key,request);
    void request.finally(() => { if (requests.get(key) === request) requests.delete(key); });
  }, []);
  const updateDraft = useCallback((text: string) => {
    draftEdits.current++;
    setDraft(text);
    storage.set('pepsidot-draft:' + sessionKey, text);
    clearTimeout(scheduledDraft.current?.timer);
    const timer = setTimeout(() => {
      scheduledDraft.current = undefined;
      persistDraft(sessionKey, text);
    }, 500);
    scheduledDraft.current = { key: sessionKey, text, timer };
  }, [sessionKey, persistDraft]);

  useEffect(() => {
    storage.set('pepsidot-last-session', sessionKey);
  }, [sessionKey]);

  const handleSync = (item: SyncFrame) => {
    if (activeSession.current !== sessionKey) return;
    if (item.topic === 'sessions') {
      if (item.action === 'purged' && item.session) {
        storage.remove('pepsidot-draft:' + item.session);
        if (item.session === sessionKey) {
          if (sessionKey === 'main') resetMain();
          else switchSession('main', true);
          setRevision(value => value + 1);
          return;
        }
      }
      if (item.session === sessionKey) refreshSessions();
      else setRevision(value => value + 1);
    }
    if (item.topic === 'approvals' && !optionalApprovalsMissing) setApprovalRevision(value => value + 1);
    if (item.topic === 'apps') setAppsRevision(value => value + 1);
    if (item.topic === 'workspace') setWorkspaceRevision(value => value + 1);
  };
  const receiveGatewayMessage = (item: GatewayMessage, firstSnapshot: boolean) => {
    if (activeSession.current !== sessionKey) return;
    if (item.type === 'notification') {
      if (item.source === 'system') {
        setAnnouncement(item.text);
        return;
      }
      if (item.source !== 'mail') return;
      setMailNotice(item);
      setMailRevision(value => value + 1);
      if ('Notification' in window && Notification.permission === 'granted' && storage.get('pepsidot-desktop-mail') === 'true') {
        new Notification('PepsiDot 有新邮件摘要', { tag: item.digestId });
      }
      return;
    }
    if (item.type === 'snapshot') {
      if (!optionalApprovalsMissing) setApprovalRevision(value => value + 1);
      setMailRevision(value => value + 1);
      if (firstSnapshot) {
        const local = scheduledDraft.current;
        const saved = (local?.key === sessionKey ? local.text : undefined) ?? storage.get('pepsidot-draft:' + sessionKey);
        setDraft(saved ?? item.session?.draft_text ?? '');
        if (saved !== null) persistDraft(sessionKey, saved);
        setCursor(item.nextBeforeSeq);
      }
      setSessionInfo(item.session);
      setSessionMail(item.mail);
      if (!firstSnapshot) setRevision(value => value + 1);
      setWorkspace(item.workspace);
      setEvents(previous => firstSnapshot ? item.events : mergeSnapshot(previous, item.events));
      setMutations(previous => ({ ...previous, ...Object.fromEntries(item.mutations.map(change => [change.id, change])) }));
      setTickets(previous => ({ ...previous, ...Object.fromEntries(item.tickets.map(ticket => [ticket.id, ticket])) }));
      sessionIsPrivate.current = item.session?.privacy_mode === 'STRICT_LOCAL' || sessionKey.startsWith('private-');
      setPrivacy(sessionIsPrivate.current ? 'STRICT_LOCAL' : item.privacy);
      if (activeRequest.current && item.events.some(event => event.type === 'start' && event.requestId === activeRequest.current)) {
        activeRequest.current = undefined;
        setPending(false);
      }
      return;
    }
    if (item.type === 'mutation') {
      setMutations(old => ({ ...old, [item.mutation.id]: item.mutation }));
      setEvents(previous => previous.some(event => event.type === 'mutation' && event.mutation.id === item.mutation.id)
        ? previous : [...previous, item]);
      return;
    }
    setEvents(previous => [...previous, item]);
    if (item.type === 'start' && activeRequest.current && item.requestId === activeRequest.current) {
      activeRequest.current = undefined;
      setPending(false);
    }
    if (item.type === 'privacy') setPrivacy(sessionIsPrivate.current ? 'STRICT_LOCAL' : item.privacy);
    if (item.type === 'error') setAnnouncement(item.text);
    if (item.type === 'done') {
      setPrivacy(sessionIsPrivate.current ? 'STRICT_LOCAL' : 'PUBLIC');
      setAnnouncement(({ finished: '回复已完成', cancelled: '回复已停止', failed: '回复失败', interrupted: '回复已中断' })[item.status]);
      refreshSessions();
    }
    if (item.type === 'approval') {
      setApprovalRevision(value => value + 1);
      setTickets(old => ({ ...old, [item.ticket.id]: item.ticket }));
      if (item.ticket.items.some(entry => entry.status === 'PENDING')) setTicketId(item.ticket.id);
    }
  };
  const connected = useGatewayWs(sessionKey, receiveGatewayMessage, { onSync: handleSync });

  useEffect(() => {
    const query = filter.trim();
    const url = new URL(location.href);
    url.searchParams.set('session', sessionKey);
    if (query) url.searchParams.set('q', query);
    else url.searchParams.delete('q');
    history.replaceState(null, '', url);
    if (!query) {
      setSearchResult(undefined);
      setSearchError('');
      setSearching(false);
      return;
    }
    const controller = new AbortController();
    setSearching(true);
    setSearchError('');
    const timer = setTimeout(() => {
      const { signal } = controller;
      void api<HistoryPage>(session + '?' + new URLSearchParams({ q: query }), 'GET', undefined, signal)
        .then(page => {
          if (!hasOlderHistory || signal.aborted) return page;
          // Older gateways filter individual records. A full turn is needed for matching
          // case-insensitively and across streamed text chunks, and for rendering context.
          const complete = new Set(page.events.filter(event => event.type === 'done').map(event => event.turn));
          if (page.events.length && page.events.every(event => complete.has(event.turn))) return page;
          return api<HistoryPage>(session, 'GET', undefined, signal);
        })
        .then(page => { if (!controller.signal.aborted) setSearchResult({ query, page }); })
        .catch(error => { if (!controller.signal.aborted) setSearchError(errorMessage(error)); })
        .finally(() => { if (!controller.signal.aborted) setSearching(false); });
    }, 250);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [session, sessionKey, filter, revision, hasOlderHistory]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing) return;
      const dialogOpen = document.querySelector('dialog[open]');
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k') {
        if (dialogOpen && !paletteOpen) return;
        event.preventDefault();
        if (!event.repeat) setPaletteOpen(open => !open);
        return;
      }
      if (dialogOpen) return;
      if (event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey && event.key.toLowerCase() === 'f') {
        event.preventDefault();
        if (!event.repeat) toggleFocus();
        return;
      }
      if (event.key === '?' && !event.ctrlKey && !event.metaKey && !event.altKey &&
        !(event.target instanceof Element && event.target.closest('input, textarea, select, [contenteditable]'))) {
        event.preventDefault();
        setShortcutsOpen(true);
        return;
      }
      if (event.key !== 'Escape') return;
      if (menuOpen) {
        setMenuOpen(false);
        document.querySelector<HTMLButtonElement>('.mobile-menu-btn')?.focus();
      } else if (railOpen && view.kind === 'chat' && !matchMedia('(min-width: 1100px)').matches) {
        toggleRail(false);
        railToggle.current?.focus();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [menuOpen, railOpen, view.kind, paletteOpen, toggleFocus]);

  const report = useCallback((error: unknown) => setNotice(errorMessage(error)), []);

  const hasRunningTurn = useMemo(() => {
    const running = new Set<string>();
    for (const event of events) {
      if (event.type === 'start') running.add(event.turn);
      if (event.type === 'done') running.delete(event.turn);
    }
    return running.size > 0;
  }, [events]);

  const busy = pending || hasRunningTurn;
  const openTicket = ticketId ? tickets[ticketId] : undefined;
  const restricted = privateLane || strict || privacy === 'STRICT_LOCAL' || privacy === 'SENSITIVE';
  const orbState: DotOrbState = !connected ? 'offline' : restricted ? 'vault'
    : hasRunningTurn ? 'streaming' : pending ? 'thinking' : 'idle';
  const privacyLabel = privateLane
    ? '私密会话'
    : privacy === 'STRICT_LOCAL'
      ? '当前轮仅本地'
      : privacy === 'SENSITIVE'
        ? '当前轮已脱敏'
        : strict
          ? '仅本地推理'
          : '公开会话';

  const submitMessage = useCallback(async (text: string, action: 'chat' | 'steer', fromComposer: boolean, localOnly = false) => {
    const edit = draftEdits.current;
    if (!text.trim() || !connected || (!fromComposer && (busy || activeRequest.current))) return;
    setNotice('');
    setAnnouncement('');
    const requestId = crypto.randomUUID();
    if (!busy) {
      activeRequest.current = requestId;
      setPending(true);
    }
    try {
      if (fromComposer && /^(?:停|停止|取消|\/stop)$/i.test(text)) {
        await api(session + '/cancel', 'POST');
        if (activeSession.current === sessionKey) {
          activeRequest.current = undefined;
          setPending(false);
        }
      } else {
        await api(`${session}/${action}`, 'POST', { text, strict: strict || localOnly, requestId });
      }
      if (fromComposer && draftEdits.current === edit) {
        if (activeSession.current === sessionKey) updateDraft('');
        else { storage.set('pepsidot-draft:' + sessionKey,''); persistDraft(sessionKey,''); }
      }
    } catch (error) {
      if (activeSession.current === sessionKey) {
        activeRequest.current = undefined;
        setPending(false);
        report(error);
      }
    }
  }, [connected, busy, session, sessionKey, strict, updateDraft, persistDraft, report]);
  const resubmit = useCallback((text: string, localOnly: boolean) => {
    void submitMessage(text, 'chat', false, localOnly);
  }, [submitMessage]);
  const send = (event: FormEvent, action: 'chat' | 'steer' = 'chat') => {
    event.preventDefault();
    return submitMessage(draft.trim(), action, true);
  };

  const switchSession = (key: string, discardDraft = false) => {
    setView({ kind: 'chat' });
    setMenuOpen(false);
    if (key === sessionKey) return;
    setPending(false);
    activeRequest.current = undefined;
    setAnnouncement('');
    setNotice('');
    setSearchResult(undefined);
    setEvents([]);
    setTickets({});
    setMutations({});
    setTicketId(undefined);
    sessionIsPrivate.current = key.startsWith('private-');
    setPrivacy(sessionIsPrivate.current ? 'STRICT_LOCAL' : 'PUBLIC');
    setStrict(false);
    const local = scheduledDraft.current;
    const saved = (local?.key === sessionKey ? local.text : undefined) ?? storage.get('pepsidot-draft:' + sessionKey);
    clearTimeout(local?.timer);
    scheduledDraft.current = undefined;
    if (!discardDraft && saved !== null) {
      persistDraft(sessionKey, saved);
    }
    setDraft(storage.get('pepsidot-draft:' + key) ?? '');
    setSessionInfo(undefined);
    setSessionMail(undefined);
    setCursor(null);
    setJump(undefined);
    setFilter('');
    activeSession.current = key;
    storage.set('pepsidot-last-session',key);
    setSessionKey(key);
    history.replaceState(null, '', '?' + new URLSearchParams({ session: key }));
  };

  const resetMain = () => {
    clearTimeout(scheduledDraft.current?.timer);
    scheduledDraft.current = undefined;
    setDraft('');
    setEvents([]);
    setMutations({});
    setTickets({});
    setTicketId(undefined);
    setCursor(null);
    setJump(undefined);
    setFilter('');
    setSessionMail(undefined);
  };

  const purgeSession = async (key: string) => {
    const draftKey = 'pepsidot-draft:' + key;
    const local = scheduledDraft.current?.key === key ? scheduledDraft.current : undefined;
    if (local) {
      clearTimeout(local.timer);
      scheduledDraft.current = undefined;
    }
    await pendingDrafts.current.get(key);
    try {
      await api('/api/sessions/' + key + '?purge=1','DELETE');
    } catch (error) {
      const saved = local?.text ?? storage.get(draftKey);
      if (saved !== null) persistDraft(key,saved);
      throw error;
    }
    storage.remove(draftKey);
    if (activeSession.current !== key) return;
    if (key !== 'main') switchSession('main');
    else resetMain();
  };
  const followMail = async (id: string, signal?: AbortSignal) => {
    const result = await api('/api/mail/digests/' + id + '/chat', 'POST', undefined, signal);
    if (signal?.aborted) return;
    setMailNotice(undefined);
    navigate(() => switchSession(result.session));
  };
  const toggleDesktop = async () => {
    if (!('Notification' in window)) { report('当前浏览器不支持桌面通知'); return; }
    const enable = !desktop && await Notification.requestPermission() === 'granted';
    setDesktop(enable);
    storage.set('pepsidot-desktop-mail',String(enable));
    if (!enable && !desktop) report('浏览器未授权桌面通知');
  };

  const resolveItem = useCallback((item: string, status: 'DONE' | 'FAILED') => {
    void api('/api/approvals/items/' + item + '/resolve', 'POST', { status }).catch(report);
  }, [report]);

  const undo = useCallback(async (mutation: Mutation) => {
    const key = activeSession.current;
    setNotice('');
    try {
      const result = await api(`/api/mutations/${mutation.id}/undo`, 'POST');
      if (activeSession.current !== key) return;
      if (result.conflict) setConflict({ path: mutation.path, views: result.conflict });
      else setMutations(old => ({ ...old, [mutation.id]: result.mutation }));
    } catch (error) {
      if (activeSession.current === key) report(error);
    }
  }, [report]);
  const retry = useCallback((turn: string) => {
    setNotice('');
    void api(session + '/retry', 'POST', { turn }).catch(report);
  }, [session, report]);

  const loadEarlier = async (before: number) => {
    const page: HistoryPage = await api(session + '/history?beforeSeq=' + before);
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

  const toggleTheme = () => setTheme(current => current === 'dark' ? 'light' : 'dark');
  const selectSession = (key: string) => navigate(() => switchSession(key));
  const discuss = (prompt: string, localOnly = false) => {
    navigate(() => {
      const text = draft ? `${draft}\n\n${prompt}` : prompt;
      if (text.length > composerLimit) {
        report('草稿空间不足，无法插入此内容。');
        return;
      }
      updateDraft(text);
      if (localOnly) setStrict(true);
      setFilter('');
      setMenuOpen(false);
      setView({ kind: 'chat' });
    });
  };
  const forkSession = (turnId?: string): Promise<void> => new Promise<void>(resolve => {
    navigate(() => {
      const source = activeSession.current;
      setNotice('');
      void optionalApi<SessionSummary>(`/api/sessions/${encodeURIComponent(source)}/fork`, 'POST', { fromTurnId: turnId })
        .then(fork => {
          setRevision(value => value + 1);
          if (activeSession.current !== source) return;
          navigate(() => {
            switchSession(fork.id);
            closeRailOnNarrowScreen();
            setAnnouncement('已创建分支会话');
          });
        })
        .catch(error => { if (activeSession.current === source) report(error); })
        .finally(resolve);
    });
  });
  const rememberContent = async (text: string) => {
    const distilled = text.trim().slice(0, 2000).replace(/[\uD800-\uDBFF]$/, '');
    await api('/api/memories', 'POST', {
      content: distilled,
      kind: 'fact',
      importance: 0.6,
      privacy_level: privateLane || strict || privacy === 'STRICT_LOCAL'
        ? 'STRICT_LOCAL'
        : privacy === 'SENSITIVE' ? 'SENSITIVE' : 'STANDARD',
    });
    setAnnouncement('已保存到记忆宫殿');
  };
  const handleSlashCommand = async (command: SlashCommand, argument: string): Promise<boolean> => {
    switch (command) {
      case 'remember':
        if (!argument) return false;
        await rememberContent(argument);
        return true;
      case 'today':
        goTo({ kind: 'today' });
        return true;
      case 'chronicle':
        goTo({ kind: 'chronicle' });
        return true;
      case 'private':
        if (!privateLane) setStrict(value => !value);
        return true;
      case 'focus':
        toggleFocus();
        return true;
      case 'stop':
        if (!busy) return false;
        await api(session + '/cancel', 'POST');
        return true;
      default:
        return false;
    }
  };
  const openWorkspace = () => { setMenuOpen(false); setWorkspaceOpen(true); };
  const referenceFile = (path: string) => {
    const fence = '`'.repeat(Math.max(0, ...Array.from(path.matchAll(/`+/g), match => match[0].length)) + 1);
    const padding = /^[`\s]|[`\s]$/.test(path) ? ' ' : '';
    const text = draft + (draft && !/\s$/.test(draft) ? ' ' : '') + fence + padding + path + padding + fence + '  ';
    if (text.length > composerLimit) {
      setWorkspaceOpen(false);
      setNotice('草稿空间不足，无法插入此路径。');
      return;
    }
    setWorkspaceOpen(false);
    navigate(() => {
      if (activeSession.current !== sessionKey) return;
      updateDraft(text);
      setView({ kind: 'chat' });
    });
  };
  const exportMarkdown = async () => {
    const response = await fetch(session + '/transcript?format=md');
    if (!response.ok) throw new Error(`无法导出会话（HTTP ${response.status}）`);
    if (!response.headers.get('content-type')?.includes('text/markdown')) {
      throw new Error('当前网关尚不支持导出 Markdown');
    }
    const url = URL.createObjectURL(await response.blob());
    const download = document.createElement('a');
    download.href = url;
    download.download = sessionKey.replaceAll(':', '-') + '.md';
    download.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };
  const commands: Command[] = [
    { id: 'main', label: '主会话', detail: '会话', keywords: 'main', run: () => selectSession('main') },
    ...recentSessions.filter(item => item.id !== 'main' && !item.archived).slice(0, 12).map(item => ({
      id: `session:${item.id}`, label: item.title || item.id, detail: '最近会话', keywords: item.id,
      run: () => selectSession(item.id),
    })),
    ...viewCommands.map(([label, kind, keywords]) => ({ id: kind, label, detail: '工作台', keywords, run: () => goTo({ kind }) })),
    ...(['SOUL.md', 'USER.md', 'HEARTBEAT.md'] as const).map(name => ({
      id: name, label: name, detail: '画像', run: () => {
        if (view.kind !== 'profile' || view.name !== name) goTo({ kind: 'profile', name });
      },
    })),
    { id: 'new', label: '新建会话', keywords: 'new session', run: newSession },
    { id: 'private', label: '新建私密会话', keywords: 'private', run: () => { setNewSessionMode('private'); setMenuOpen(false); } },
    { id: 'theme', label: theme === 'dark' ? '切换浅色主题' : '切换深色主题', keywords: 'theme', run: toggleTheme },
    { id: 'focus', label: focusMode ? '退出专注伴侣模式' : '专注伴侣模式', keywords: 'focus alt f', run: toggleFocus },
    { id: 'fork', label: '从当前会话创建分支', keywords: 'fork branch session', run: () => forkSession() },
    { id: 'history', label: '切换对话记录栏', keywords: 'history', run: () => navigate(() => {
      setView({ kind: 'chat' }); setMenuOpen(false); toggleRail(!rail);
    }) },
    { id: 'export', label: '导出当前会话 Markdown', keywords: 'export download', run: () => void exportMarkdown().catch(report) },
    { id: 'workspace', label: '工作区文件', keywords: 'workspace files trash', run: openWorkspace },
    { id: 'shortcuts', label: '键盘快捷键', keywords: 'shortcuts help ?', run: () => setShortcutsOpen(true) },
  ];
  const pendingBySession = new Map<string, number>();
  for (const item of pendingApprovals) {
    if (item.session !== sessionKey && item.expiresAt > Date.now()) {
      pendingBySession.set(item.session, (pendingBySession.get(item.session) ?? 0) + item.pendingCount);
    }
  }

  const headerMeta: { title: string; subtitle: string; icon: IconName; tone?: 'vault' | 'neutral' } =
    view.kind === 'apps' ? { title:'已连接应用', subtitle:'连接状态与邮箱摘要', icon:'folder' } : view.kind === 'memory'
      ? { title: '记忆宫殿', subtitle: '长期事实、偏好与夜间整理回溯', icon: 'memory' }
      : view.kind === 'skills' ? { title: '技能库', subtitle: '查看和管理智能体技能', icon: 'file' }
      : view.kind === 'schedule'
        ? { title: '定时任务', subtitle: '周期任务、补偿策略与本地通知', icon: 'clock' }
        : view.kind === 'system' ? { title: '系统诊断', subtitle: '网关配置、运行状态与日志', icon: 'shield' }
        : view.kind === 'today' ? { title: '今日脉搏', subtitle: '', icon: 'sparkles' }
        : view.kind === 'chronicle' ? { title: '时间轴', subtitle: '', icon: 'clock' }
        : view.kind === 'trace'
          ? { title: 'Trace 与费用', subtitle: '预算额度、模型明细与脱敏回合回放', icon: 'trace' }
          : view.kind === 'profile'
            ? { title: view.name, subtitle: view.name === 'HEARTBEAT.md' ? '心跳巡检指令' : '本地智能体画像配置',
              icon: view.name === 'HEARTBEAT.md' ? 'clock' : view.name === 'USER.md' ? 'person' : 'file' }
            : {
                title: sessionInfo?.title ?? (sessionKey === 'main' ? '主会话' : sessionKey),
                subtitle: privateLane ? '私密隔离通道 · 仅本地模型推理' : '跨端同步会话 · 工作区可读写',
                icon: restricted ? 'lock' : 'chat',
                tone: restricted ? 'vault' : undefined,
              };

  return (
    <div className="shell" data-restricted={restricted} data-menu-open={menuOpen} data-focus-mode={focusMode}>
      <Sidebar
        theme={theme}
        orbState={orbState}
        focusMode={focusMode}
        view={view}
        sessionKey={sessionKey}
        sessionInfo={sessionInfo}
        recentSessions={recentSessions}
        filter={filter}
        workspace={workspace}
        session={session}
        unreadMail={unreadMail}
        onTheme={toggleTheme}
        onCloseMenu={() => setMenuOpen(false)}
        onSession={selectSession}
        onNew={newSession}
        onView={goTo}
        onWorkspace={openWorkspace}
        onExportMarkdown={event => { event.preventDefault(); void exportMarkdown().catch(report); }}
        onFilter={value => navigate(() => { setFilter(value); setView({ kind: 'chat' }); })}
      />

      <main className={view.kind === 'chat' ? 'workspace chat-with-history' : 'workspace'}>
        <header className="topbar">
          <div className="topbar-left">
            <button
              type="button"
              className="icon-button mobile-menu-btn"
              aria-label="打开导航栏"
              aria-controls="workbench-sidebar"
              aria-expanded={menuOpen}
              onClick={() => setMenuOpen(open => !open)}
            >
              <Icon name="menu" />
            </button>
            <span className={`icon-tile${headerMeta.tone ? ` ${headerMeta.tone}` : ''}`}>
              <Icon name={headerMeta.icon} />
            </span>
            <div className="topbar-title-group">
              <h1 title={headerMeta.title}>{headerMeta.title}</h1>
              {headerMeta.subtitle && <span className="topbar-subtitle">{headerMeta.subtitle}</span>}
            </div>
          </div>
          <div className="topbar-right">
            <button type="button" className="icon-button" aria-label="打开命令面板" title="命令面板（Ctrl/Cmd+K）"
              aria-keyshortcuts="Control+k Meta+k" onClick={() => setPaletteOpen(true)}><Icon name="search" /></button>
            <button ref={focusToggle} type="button" className="btn-sm ghost focus-toggle" aria-label="切换专注模式"
              aria-pressed={focusMode} aria-keyshortcuts="Alt+F" onClick={toggleFocus}>
              {focusMode ? '退出专注' : '专注'}
            </button>
            {view.kind === 'chat' && <button ref={railToggle} className="btn-sm ghost history-toggle" type="button" aria-expanded={rail} aria-controls="history-panel" onClick={() => toggleRail(!rail)}>
              <Icon name="panelRight" />
              对话记录
            </button>}
            {view.kind !== 'chat' && (
              <button type="button" className="btn-sm ghost" onClick={() => goTo({ kind: 'chat' })}>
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

        <div className="toast-stack">
        {pendingBySession.size > 0 && <div className="approval-jump" aria-label="其他会话的待审批操作">
          {[...pendingBySession].map(([key, count]) => <button key={key} type="button" className="btn-sm"
            onClick={() => selectSession(key)}>
            <Icon name="shield" />{key === 'main' ? '主会话' : recentSessions.find(item => item.id === key)?.title || key} · {count} 项待审批
          </button>)}
        </div>}
        {notice && <div className="workbench-toast" role="alert">
          <span>{notice}</span>
          <button type="button" aria-label="关闭错误提示" onClick={() => setNotice('')}><Icon name="close" /></button>
        </div>}
        {mailNotice && <div className="mail-toast" role="status">
          <strong>{mailNotice.urgency === 'urgent' ? '紧急邮件 · ' : '新邮件 · '}{mailNotice.title}</strong>
          {mailNotice.summary.slice(0,2).map((line,index) => <span key={index}>{line}</span>)}
          <div className="apps-controls">
            <button type="button" onClick={() => void followMail(mailNotice.digestId).catch(report)}>转入对话跟进</button>
            <button type="button" onClick={() => setMailNotice(undefined)}>关闭提醒</button>
          </div>
        </div>}
        </div>
        <div className="visually-hidden" role="status" aria-live="polite">{announcement}</div>
        <div className="workspace-view" hidden={view.kind !== 'chat'}>
            <div className="chat-main-column">
              {sessionMail && <details className="mail-context" open>
                <summary><Icon name="mail" /><strong>{sessionMail.title || sessionMail.subject}</strong><span className="disclosure"><Icon name="chevron" /></span></summary>
                <div className="mail-context-body"><MailDetails digest={sessionMail} /></div>
              </details>}
              <ChatView
                key={sessionKey}
                events={events}
                searchPage={searchResult?.query === filter.trim() ? searchResult.page : undefined}
                searchStatus={searchError || (searching ? '正在搜索会话…' : '')}
                visible={view.kind === 'chat'}
                highlightedTurn={jump}
                onEarlier={cursor ? () => loadEarlier(cursor).catch(report) : undefined}
                onRetry={retry}
                onResubmit={resubmit}
                onTrace={id => { setTraceTurn(id); setView({ kind: 'trace' }); }}
                onClearHighlight={() => setJump(undefined)}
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
                filter={filter}
                clearFilter={() => setFilter('')}
                onSend={(event, action) => void send(event, action)}
                onRemember={rememberContent}
                onFork={forkSession}
                onSlashCommand={handleSlashCommand}
                onCancel={() => void api(session + '/cancel', 'POST').catch(report)}
                onUndo={undo}
                onReviewTicket={setTicketId}
                onResolveItem={resolveItem}
              />
            </div>
        </div>
        {view.kind !== 'chat' && <div className={`workspace-view${view.kind === 'today' || view.kind === 'chronicle' ? ' companion-view' : ''}`}
          key={view.kind === 'profile' ? view.name : view.kind}>
          {view.kind === 'apps' && <AppsPanel api={api} revision={mailRevision} appsRevision={appsRevision} onFollow={followMail}
            desktop={desktop} onDesktop={() => void toggleDesktop()} />}
          {view.kind === 'system' && <SystemPanel />}
          {view.kind === 'today' && <TodayPulse orbState={orbState} onPrompt={discuss}
            onSelectSession={selectSession} onFollowMail={followMail} onOpenView={kind => goTo({ kind })} />}
          {view.kind === 'chronicle' && <ChroniclePanel onDiscuss={discuss}
            onSelectSession={selectSession} onFollowMail={followMail} />}
          {view.kind === 'memory' && <MemoryPanel api={api} onDiscuss={memory => discuss(
            `围绕这条记忆聊一聊：${memory.content}`,
            memory.privacy_level === 'STRICT_LOCAL' || memory.privacy_level === 'SENSITIVE',
          )} />}
          {view.kind === 'skills' && <SkillsPanel onDirtyChange={dirty => { skillsDirty.current = dirty; }} onUse={name => {
            updateDraft(`请启用技能 ${name} 并协助处理：${draft ? '\n' + draft : ''}`);
            goTo({ kind: 'chat' });
          }} />}
          {view.kind === 'schedule' && <SchedulePanel api={api} onSession={selectSession}
            onHeartbeat={() => goTo({ kind: 'profile', name: 'HEARTBEAT.md' })}
            onTrace={id => { setTraceTurn(id); setView({ kind: 'trace' }); }} />}
          {view.kind === 'trace' && <TracePanel api={api} initialTurn={traceTurn} />}
          {view.kind === 'profile' && (
            <ProfileView name={view.name} onDirty={dirty => { profileDirty.current = dirty; }} />
          )}
        </div>}
        {view.kind === 'chat' && <>
          <button className="history-backdrop" data-open={railOpen} inert={!railOpen} type="button" aria-label="关闭历史抽屉" onClick={() => {
            toggleRail(false);
            railToggle.current?.focus();
          }} />
          <div className="history-rail-wrap" id="history-panel" data-open={railOpen} inert={!railOpen} ref={railWrap}>
            <HistoryRail api={api} open={railOpen} active={sessionKey} revision={revision} onSelect={key => {
              switchSession(key);
              closeRailOnNarrowScreen();
            }} onNew={newSession} onClose={() => toggleRail(false)} onJump={jumpTo} onChange={refreshSessions} onPurge={purgeSession} />
          </div>
        </>}
      </main>

      {paletteOpen && <CommandPalette commands={commands} close={() => setPaletteOpen(false)} />}
      {shortcutsOpen && <ShortcutsModal close={() => setShortcutsOpen(false)} />}
      {workspaceOpen && <WorkspaceDrawer revision={workspaceRevision} close={() => setWorkspaceOpen(false)} onReference={referenceFile} />}

      {newSessionMode && <NewSessionDialog
        initialPrivate={newSessionMode === 'private'}
        onClose={() => setNewSessionMode(undefined)}
        onCreated={created => {
          setRevision(value => value + 1);
          setNewSessionMode(undefined);
          navigate(() => {
            switchSession(created.id);
            closeRailOnNarrowScreen();
          });
        }}
      />}

      {openTicket?.items.some(item => item.status === 'PENDING') && (
        <Approval
          key={openTicket.id}
          ticket={openTicket}
          close={() => setTicketId(undefined)}
          commit={async selected => {
            const ticket = (await api(`/api/approvals/${openTicket.id}`, 'POST', { selected })) as Ticket;
            setApprovalRevision(value => value + 1);
            setTickets(old =>
              old[ticket.id]?.items.every(item => item.status !== 'PENDING' && item.status !== 'DISPATCHING')
                ? old
                : { ...old, [ticket.id]: ticket },
            );
          }}
        />
      )}

      {leaveProfile && (
        <Modal title="放弃未保存的修改？" icon="alert" tone="amber" close={() => setLeaveProfile(undefined)}>
          <p>离开画像编辑器会丢失本次未保存的修改。</p>
          <footer className="dialog-actions">
            <button type="button" onClick={() => setLeaveProfile(undefined)}>继续编辑</button>
            <button type="button" className="danger" onClick={() => {
              profileDirty.current = false;
              skillsDirty.current = false;
              setLeaveProfile(undefined);
              leaveProfile();
            }}>放弃修改</button>
          </footer>
        </Modal>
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

createRoot(document.getElementById('root')!).render(<ErrorBoundary><App /></ErrorBoundary>);
