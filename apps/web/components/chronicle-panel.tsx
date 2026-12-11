import { useEffect, useState } from 'react';
import type { MemoryPrivacy } from '../../../packages/shared/protocol.js';
import { Icon, type IconName } from '../icons.js';
import { ApiError } from '../lib/api.js';
import { optionalApi } from '../lib/optional-api.js';
import '../styles/dot-companion.css';

export type ChronicleItem = {
  id: string;
  kind: 'memory' | 'session' | 'mail' | 'consolidation';
  subkind: string;
  title: string;
  summary: string;
  privacy: MemoryPrivacy;
  at: number;
  sessionId?: string;
  turnCount?: number;
  from?: string;
  urgency?: string;
};

type ChronicleResponse = { days: number; timezone: string; items: ChronicleItem[] };
type ChronicleFilter = 'all' | ChronicleItem['kind'];

const kinds: Record<ChronicleItem['kind'], { label: string; icon: IconName }> = {
  memory: { label: '记忆', icon: 'memory' },
  session: { label: '对话', icon: 'chat' },
  mail: { label: '邮件', icon: 'mail' },
  consolidation: { label: '整理', icon: 'sparkles' },
};

const filters: ChronicleFilter[] = ['all', 'memory', 'session', 'mail', 'consolidation'];
const dayKey = (date: Date) => `${date.getFullYear()}-${date.getMonth() + 1}-${date.getDate()}`;
const timeOfDay = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });

function monthDay(date: Date) {
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${month}月${day}日`;
}

function groupByDate(items: ChronicleItem[]) {
  const today = new Date();
  const yesterday = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 1);
  const groups = new Map<string, { label: string; items: ChronicleItem[] }>();
  for (const item of [...items].sort((first, second) => second.at - first.at)) {
    const date = new Date(item.at);
    const key = dayKey(date);
    let group = groups.get(key);
    if (!group) {
      const label = key === dayKey(today) ? '今天' : key === dayKey(yesterday) ? '昨天' : monthDay(date);
      group = { label, items: [] };
      groups.set(key, group);
    }
    group.items.push(item);
  }
  return groups;
}

export function ChroniclePanel({ onDiscuss, onSelectSession, onFollowMail }: {
  onDiscuss: (prompt: string) => void;
  onSelectSession: (id: string) => void;
  onFollowMail: (id: string) => Promise<void> | void;
}) {
  const [kind, setKind] = useState<ChronicleFilter>('all');
  const [days, setDays] = useState(30);
  const [search, setSearch] = useState('');
  const [query, setQuery] = useState('');
  const [refresh, setRefresh] = useState(0);
  const [status, setStatus] = useState<'loading' | 'ready' | 'unavailable' | 'error'>('loading');
  const [items, setItems] = useState<ChronicleItem[]>([]);
  const [mailError, setMailError] = useState('');

  useEffect(() => {
    const timer = setTimeout(() => setQuery(search.trim()), 200);
    return () => clearTimeout(timer);
  }, [search]);

  useEffect(() => {
    const request = new AbortController();
    const params = new URLSearchParams({ kind, q: query, days: String(days) });
    setStatus('loading');
    setItems([]);
    setMailError('');
    void optionalApi<ChronicleResponse>(`/api/chronicle?${params}`, 'GET', undefined, request.signal).then(result => {
      if (request.signal.aborted) return;
      setItems(result.items);
      setStatus('ready');
    }).catch(error => {
      if (!request.signal.aborted) setStatus(error instanceof ApiError && error.status === 404 ? 'unavailable' : 'error');
    });
    return () => request.abort();
  }, [kind, days, query, refresh]);

  async function followMail(id: string) {
    setMailError('');
    try {
      await onFollowMail(id);
    } catch {
      setMailError(id);
    }
  }

  const message = status === 'unavailable' ? '当前网关尚未提供时间轴。' :
    status === 'error' ? '时间轴暂时无法加载，请刷新重试。' :
    status === 'loading' ? '正在加载时间轴…' : items.length === 0 ? '这段时间没有符合条件的记录。' : '';

  return <section className="dot-chronicle" aria-label="时间轴">
    <header className="dot-chronicle__header">
      <h2>时间轴</h2>
      <div className="dot-chronicle__toolbar">
        <div className="dot-companion-actions" role="group" aria-label="记录类型">
          {filters.map(filter => <button type="button" key={filter} className="dot-companion-button"
            aria-pressed={filter === kind} onClick={() => setKind(filter)}>
            {filter === 'all' ? '全部' : kinds[filter].label}
          </button>)}
        </div>
        <div className="dot-companion-actions dot-chronicle__search">
          <select aria-label="时间范围" value={days} onChange={event => setDays(Number(event.currentTarget.value))}>
            {[7, 30, 90].map(range => <option key={range} value={range}>{range} 天</option>)}
          </select>
          <input type="search" aria-label="搜索时间轴" placeholder="搜索时间轴" value={search} maxLength={200}
            onChange={event => setSearch(event.currentTarget.value)} />
          <button type="button" className="dot-companion-button" onClick={() => {
            setQuery(search.trim());
            setRefresh(value => value + 1);
          }}><Icon name="refresh" />刷新</button>
        </div>
      </div>
    </header>
    {message && <p className="dot-companion-status" role="status">{message}</p>}
    {Array.from(groupByDate(items), ([date, group]) => <section key={date} className="dot-chronicle__day">
      <h3>{group.label}</h3>
      <ol className="dot-chronicle__items">
        {group.items.map(item => <li key={`${item.kind}-${item.id}`} className="dot-chronicle__item">
          <article className="dot-chronicle__card" data-kind={item.kind}>
            <div className="dot-chronicle__meta">
              <span className="dot-companion-badge"><Icon name={kinds[item.kind].icon} />{kinds[item.kind].label}</span>
              {item.privacy === 'STRICT_LOCAL' && <span className="dot-companion-badge" data-privacy="vault">仅本地</span>}
              {item.privacy === 'SENSITIVE' && <span className="dot-companion-badge" data-privacy="sensitive">敏感</span>}
              <time dateTime={new Date(item.at).toISOString()}>{timeOfDay.format(item.at)}</time>
            </div>
            <h4>{item.title}</h4>
            {item.summary && <p>{item.summary}</p>}
            <div className="dot-companion-actions">
              <button type="button" className="dot-companion-button" onClick={() => onDiscuss(
                item.privacy === 'STRICT_LOCAL' || item.privacy === 'SENSITIVE'
                  ? `请在本地查看我的时间轴${kinds[item.kind].label}记录（ID：${item.id}），帮我想想接下来怎么跟进。`
                  : `我想聊聊时间轴里的${kinds[item.kind].label}「${item.title}」。${item.summary ? `摘要：${item.summary}。 ` : ''}你建议接下来怎么跟进？`,
              )}>围绕此项聊聊</button>
              {item.sessionId && <button type="button" className="dot-companion-button"
                onClick={() => item.sessionId && onSelectSession(item.sessionId)}>打开对话</button>}
              {item.kind === 'mail' && !item.sessionId && <button type="button" className="dot-companion-button"
                onClick={() => void followMail(item.id)}>跟进邮件</button>}
            </div>
            {mailError === item.id && <p className="dot-companion-status" role="status">暂时无法跟进这封邮件。</p>}
          </article>
        </li>)}
      </ol>
    </section>)}
  </section>;
}
