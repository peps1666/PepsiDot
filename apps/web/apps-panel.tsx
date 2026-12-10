import { useCallback, useEffect, useRef, useState } from 'react';
import { Icon } from './icons.js';

import { useLifetime } from './hooks/use-lifetime.js';
import { ApiError, errorMessage, type Api } from './lib/api.js';
import { optionalApi } from './lib/optional-api.js';
export type MailDigest = {
  id:string; account_id:string; from_addr:string; subject:string; received_at:number; privacy_level:string;
  urgency:'low'|'normal'|'urgent'; category:string; title:string; summary:string[]; action_items:string[];
};
type AppItem = { id:string; label:string; status:string; permission:string; detail?:string; privacy?:string;
  host?:string; path?:string; provider?:string; transport?:string; tools?:number; files?:number; chunks?:number;
  notified?:number; lastReceivedAt?:number; folderStatus?: { folder:string; status:string; lastSyncAt?:number; error?:string }[];
};
const labels: Record<string,string> = {
  connected:'可连接', configured:'已配置', unconfigured:'未配置', idle:'监听中',
  connecting:'连接中', syncing:'同步中', backoff:'等待重连', error:'故障', stopped:'已停止',
};
const categories = [
  ['channels','交互与提醒渠道'],['mail','邮箱监听'],['mcp','MCP 服务'],['vaults','本地知识库'],
  ['webhooks','Webhook'],['models','模型后端'],['browser','受控浏览器'],
] as const;
type Kind = typeof categories[number][0];
type Check = { status?:string; detail?:string; folders?:AppItem['folderStatus'] };
const urgencyLabels: Record<MailDigest['urgency'], string> = { urgent:'紧急', normal:'普通', low:'低' };

export function MailDetails({ digest }: { digest: MailDigest }) {
  return <>
    <p className="mail-meta">{digest.from_addr || '未知发件人'} · {new Date(digest.received_at).toLocaleString('zh-CN')}
      {digest.privacy_level === 'STRICT_LOCAL' ? ' · 私密' : ''}</p>
    {digest.summary.length > 0 && <div className="mail-section">
      <strong>摘要</strong><ul>{digest.summary.map((text,index) => <li key={index}>{text}</li>)}</ul>
    </div>}
    {digest.action_items.length > 0 && <div className="mail-section">
      <strong>待办</strong><ul>{digest.action_items.map((text,index) => <li key={index}>{text}</li>)}</ul>
    </div>}
  </>;
}

export function AppsPanel({ api, revision, appsRevision, onFollow, desktop, onDesktop }: {
  api:Api; revision:number; appsRevision:number; onFollow:(id:string, signal?: AbortSignal) => Promise<void>; desktop:boolean; onDesktop:() => void;
}) {
  const [apps,setApps] = useState<Partial<Record<Kind,AppItem[]>>>({});
  const [digests,setDigests] = useState<MailDigest[]>([]);
  const [checks,setChecks] = useState<Record<string,Check>>({});
  const [working,setWorking] = useState<Record<string,boolean>>({});
  const vaultSync = useRef(false);
  const [syncingVaults, setSyncingVaults] = useState(false);
  const [error,setError] = useState('');
  const [tab,setTab] = useState<'apps'|'mail'>('apps');
  const [account,setAccount] = useState('');
  const [urgency,setUrgency] = useState('');
  const [category,setCategory] = useState('');
  const [valuableOnly, setValuableOnly] = useState(true);
  const [keyword, setKeyword] = useState('');
  const lifetime = useLifetime();
  const inFlight = useRef<{ mail?: boolean; request: Promise<void>; controller: AbortController } | undefined>(undefined);
  const refresh = useCallback((includeMail = false) => {
    if (document.hidden || lifetime.current.signal.aborted) return Promise.resolve();
    if (inFlight.current && (!includeMail || inFlight.current.mail === valuableOnly)) return inFlight.current.request;
    inFlight.current?.controller.abort();
    const controller = new AbortController();
    const { signal } = controller;
    const request = Promise.all([
      api('/api/apps', 'GET', undefined, signal),
      includeMail ? api<MailDigest[]>('/api/mail/digests?limit=200&valuableOnly=' + Number(valuableOnly), 'GET', undefined, signal) : undefined,
    ]).then(([data, mail]) => {
      if (signal.aborted) return;
      setApps(data);
      if (mail) setDigests(mail);
      setError('');
    }).catch(err => {
      if (!signal.aborted) setError(errorMessage(err));
    }).finally(() => {
      if (inFlight.current?.controller === controller) inFlight.current = undefined;
    });
    inFlight.current = { mail: includeMail ? valuableOnly : undefined, request, controller };
    return request;
  }, [api, lifetime, valuableOnly]);

  const lastMailRevision = useRef(revision);
  useEffect(() => {
    const update = () => {
      if (document.hidden) return;
      const mailChanged = lastMailRevision.current !== revision;
      lastMailRevision.current = revision;
      void refresh(tab === 'mail' || mailChanged);
    };
    update();
    const timer = setInterval(update, 5000);
    document.addEventListener('visibilitychange', update);
    return () => {
      clearInterval(timer);
      document.removeEventListener('visibilitychange', update);
    };
  }, [refresh, revision, appsRevision, tab]);
  useEffect(() => () => inFlight.current?.controller.abort(), []);

  const check = async (kind: Kind, id: string, action: 'test'|'sync') => {
    const key = kind + ':' + id;
    const { signal } = lifetime.current;
    setWorking(previous => ({ ...previous, [key]: true }));
    setError('');
    try {
      const response = await api('/api/apps/' + kind + '/' + encodeURIComponent(id) + '/' + action, 'POST', undefined, signal);
      if (signal.aborted) return;
      setChecks(previous => ({ ...previous, [key]: response }));
      await inFlight.current?.request;
      await refresh();
    } catch (err) {
      if (!signal.aborted) setError(errorMessage(err));
    } finally {
      if (!signal.aborted) setWorking(previous => ({ ...previous, [key]: false }));
    }
  };
  const syncVaults = async (id: string) => {
    if (vaultSync.current) return;
    const { signal } = lifetime.current;
    vaultSync.current = true;
    setSyncingVaults(true);
    setError('');
    const key = 'vaults:' + id;
    setChecks(previous => ({ ...previous, [key]: { detail: '正在同步本地知识库…' } }));
    try {
      await optionalApi('/api/apps/vaults/sync', 'POST', undefined, signal);
      if (signal.aborted) return;
      setChecks(previous => ({ ...previous, [key]: { detail: '本地知识库已同步' } }));
      await inFlight.current?.request;
      await refresh();
    } catch (err) {
      if (!signal.aborted) setChecks(previous => ({ ...previous, [key]: {
        detail: err instanceof ApiError && err.status === 404 ? '当前网关尚不支持同步本地知识库' : errorMessage(err),
      } }));
    } finally {
      vaultSync.current = false;
      if (!signal.aborted) setSyncingVaults(false);
    }
  };
  const follow = async (id: string) => {
    const { signal } = lifetime.current;
    setError('');
    try { await onFollow(id, signal); }
    catch (err) { if (!signal.aborted) setError(errorMessage(err)); }
  };
  const query = keyword.trim().toLowerCase();
  const filtered = digests.filter(item =>
    (!account || item.account_id === account) && (!urgency || item.urgency === urgency) && (!category || item.category === category) &&
    (!query || [item.subject, item.title, item.from_addr, ...item.summary, ...item.action_items].some(text => text.toLowerCase().includes(query))));
  return <section className="apps-panel page-scroll" aria-label="已连接应用">
    <div className="page-inner">
      <header className="page-banner">
        <div className="segmented-control" data-index={tab === 'apps' ? 0 : 1}>
          <button type="button" aria-pressed={tab === 'apps'} onClick={() => setTab('apps')}>应用连接全景</button>
          <button type="button" aria-pressed={tab === 'mail'} onClick={() => setTab('mail')}>邮箱有效摘要</button>
        </div>
        <button type="button" onClick={onDesktop}><Icon name="bell" /> {desktop ? '关闭桌面提醒' : '开启桌面提醒'}</button>
      </header>
      {error && <p role="alert">{error}</p>}
      <div className="apps-content panel-enter" key={tab}>
        {tab === 'apps' ? <>
          {categories.map(([kind,title]) => <section className="apps-section" key={kind}>
            <h2>{title}</h2>
            {apps[kind]?.length ?
            <div className="apps-grid" data-kind={kind}>
              {apps[kind].map(item => {
                const key = kind + ':' + item.id;
                const result = checks[key];
                return <article className="app-card" key={item.id}>
                  <header><strong>{item.label}</strong><span className={'pill ' + (['connected','idle'].includes(item.status) ? 'green' : item.status === 'error' ? 'amber' : 'neutral')}>
                    <span className="status-dot" />{labels[item.status] ?? item.status}</span></header>
                  <small>{item.permission}{item.privacy ? ' · '+item.privacy : ''}</small>
                  {(item.host || item.path || item.provider || item.transport) && <p>{item.host || item.path || item.provider || item.transport}</p>}
                  {item.tools !== undefined && <p>{item.tools} 个工具</p>}
                  {item.files !== undefined && <p>{item.files} 个文件 · {item.chunks} 个切片</p>}
                  {item.lastReceivedAt && <p>最近触发 {new Date(item.lastReceivedAt).toLocaleString('zh-CN')}</p>}
                  {item.notified !== undefined && <p>累计 {item.notified} 封已入提醒队列</p>}
                  {item.folderStatus?.map(folder => <p key={folder.folder}>{folder.folder} · {labels[folder.status] ?? folder.status}
                    {folder.lastSyncAt ? ' · '+new Date(folder.lastSyncAt).toLocaleString('zh-CN') : ''}{folder.error ? ' · '+folder.error : ''}</p>)}
                  {item.detail && <p>{item.detail}</p>}
                  {result && <small className="app-check-result" role="status">{result.detail ?? (result.status ? labels[result.status] : result.folders?.map(folder =>
                    folder.folder + ' · ' + (labels[folder.status] ?? folder.status)).join('、'))}</small>}
                  {kind !== 'browser' && <footer className="apps-controls app-card-actions">
                    <button type="button" disabled={working[key] || item.status === 'unconfigured'} onClick={() => void check(kind,item.id,'test')}>测试连接</button>
                    {kind === 'mail' && <button type="button" disabled={working[key]} onClick={() => void check(kind,item.id,'sync')}>立即同步</button>}
                    {kind === 'vaults' && <button type="button" disabled={syncingVaults || working[key]}
                      onClick={() => void syncVaults(item.id)}>立即同步</button>}
                  </footer>}
                </article>;
              })}
            </div> : <p className="panel-empty">{title}未配置</p>}
            {kind === 'mail' && <div className="info-callout"><Icon name="alert" /><p>在 config.yaml 的 <code>mail.accounts</code> 中填写主机和用户名。使用 <code>password_env</code> 读取应用密码，或使用 <code>access_token_env</code> 读取 OAuth2 令牌。保存后重启网关。</p></div>}
          </section>)}
        </> : <>
          <div className="panel-toolbar apps-filter-bar">
            <label className="check-field">
              <input type="checkbox" checked={valuableOnly} onChange={event => {
                setValuableOnly(event.target.checked);
                setCategory('');
              }} />
              仅有效摘要
            </label>
            <div className="search-field"><Icon name="search" />
              <input aria-label="搜索邮件摘要" placeholder="搜索邮件摘要…" value={keyword} onChange={event => setKeyword(event.target.value)} />
            </div>
            <select className="ui-select" aria-label="按邮箱筛选" value={account} onChange={e => setAccount(e.target.value)}>
              <option value="">全部邮箱</option>{apps.mail?.map(item => <option key={item.id} value={item.id}>{item.label}</option>)}
            </select>
            <select className="ui-select" aria-label="按紧急度筛选" value={urgency} onChange={e => setUrgency(e.target.value)}>
              <option value="">全部紧急度</option><option value="urgent">紧急</option><option value="normal">普通</option><option value="low">低</option>
            </select>
            <select className="ui-select" aria-label="按分类筛选" value={category} onChange={e => setCategory(e.target.value)}>
              <option value="">全部分类</option>{[...new Set(digests.map(item => item.category))].map(name => <option key={name}>{name}</option>)}
            </select>
          </div>
          {filtered.map(item => <article className="app-card mail-digest-card" key={item.id}>
            <header><strong>{item.title || item.subject}</strong><div className="digest-badges">
              <span className={'pill ' + (item.urgency === 'urgent' ? 'amber' : 'neutral')}>{urgencyLabels[item.urgency]}</span>
              <span className="pill neutral">{item.category}</span>
            </div></header>
            <MailDetails digest={item} />
            <footer className="apps-controls app-card-actions">
              <button type="button" onClick={() => void follow(item.id)}><Icon name="arrow" /> 转入对话跟进</button>
            </footer>
          </article>)}
          {!filtered.length && <p className="panel-empty">暂无符合条件的邮件摘要</p>}
        </>}
      </div>
    </div>
  </section>;
}
