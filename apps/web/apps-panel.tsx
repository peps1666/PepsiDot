import { useEffect, useState } from 'react';

type Api = (path: string, method?: string, body?: object) => Promise<any>;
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

export function MailDetails({ digest }: { digest: MailDigest }) {
  return <>
    <p className="mail-meta">{digest.from_addr || '未知发件人'} · {new Date(digest.received_at).toLocaleString('zh-CN')}
      {digest.privacy_level === 'STRICT_LOCAL' ? ' · 私密' : ''}</p>
    {digest.summary.length > 0 && <ul>{digest.summary.map((text,index) => <li key={index}>{text}</li>)}</ul>}
    {digest.action_items.length > 0 && <><strong>待办</strong><ul>{digest.action_items.map((text,index) => <li key={index}>{text}</li>)}</ul></>}
  </>;
}

export function AppsPanel({ api, revision, onFollow, desktop, onDesktop }: {
  api:Api; revision:number; onFollow:(id:string) => Promise<void>; desktop:boolean; onDesktop:() => void;
}) {
  const [apps,setApps] = useState<Partial<Record<Kind,AppItem[]>>>({});
  const [digests,setDigests] = useState<MailDigest[]>([]);
  const [checks,setChecks] = useState<Record<string,Check>>({});
  const [working,setWorking] = useState<Record<string,boolean>>({});
  const [error,setError] = useState('');
  const [tab,setTab] = useState<'apps'|'mail'>('apps');
  const [account,setAccount] = useState('');
  const [urgency,setUrgency] = useState('');
  const [category,setCategory] = useState('');
  const refresh = async () => {
    const [data,mail] = await Promise.all([api('/api/apps'),api('/api/mail/digests?limit=200')]);
    setApps(data); setDigests(mail);
  };
  useEffect(() => {
    const update = () => void refresh().catch(error => setError(error.message));
    update();
    const timer = setInterval(update,5000);
    return () => clearInterval(timer);
  },[api,revision]);
  const check = async (kind: Kind, id: string, action: 'test'|'sync') => {
    const key = kind + ':' + id;
    setWorking(previous => ({ ...previous,[key]:true }));
    setError('');
    try {
      const response = await api('/api/apps/' + kind + '/' + encodeURIComponent(id) + '/' + action,'POST');
      setChecks(previous => ({ ...previous,[key]:response }));
      await refresh();
    } catch (error) { setError(String(error)); }
    finally { setWorking(previous => ({ ...previous,[key]:false })); }
  };
  const filtered = digests.filter(item =>
    (!account || item.account_id===account) && (!urgency || item.urgency===urgency) && (!category || item.category===category));
  return <section className="apps-panel" aria-label="已连接应用">
    <header className="apps-controls">
      <button type="button" aria-pressed={tab === 'apps'} onClick={() => setTab('apps')}>应用连接全景</button>
      <button type="button" aria-pressed={tab === 'mail'} onClick={() => setTab('mail')}>邮箱有效摘要</button>
      <button type="button" onClick={onDesktop}>{desktop ? '关闭桌面提醒' : '开启桌面提醒'}</button>
    </header>
    {error && <p role="alert">{error}</p>}
    {tab === 'apps' ? <>
      {categories.map(([kind,title]) => <section key={kind}>
        <h2>{title}</h2>
        <div className="apps-grid">
          {(apps[kind] ?? []).map(item => {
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
              <div className="apps-controls">
                {kind !== 'browser' && <button type="button" disabled={working[key] || item.status === 'unconfigured'} onClick={() => void check(kind,item.id,'test')}>测试连接</button>}
                {kind === 'mail' && <button type="button" disabled={working[key]} onClick={() => void check(kind,item.id,'sync')}>立即同步</button>}
              </div>
              {result && <small role="status">{result.detail ?? (result.status ? labels[result.status] : result.folders?.map(folder =>
                folder.folder + ' · ' + (labels[folder.status] ?? folder.status)).join('、'))}</small>}
            </article>;
          })}
          {!apps[kind]?.length && <p className="app-card">未配置</p>}
        </div>
        {kind === 'mail' && <p>在 config.yaml 的 <code>mail.accounts</code> 中填写主机和用户名。使用 <code>password_env</code> 读取应用密码，或使用 <code>access_token_env</code> 读取 OAuth2 令牌。保存后重启网关。</p>}
      </section>)}
    </> : <>
      <div className="apps-controls">
        <select aria-label="按邮箱筛选" value={account} onChange={e => setAccount(e.target.value)}>
          <option value="">全部邮箱</option>{apps.mail?.map(item => <option key={item.id} value={item.id}>{item.label}</option>)}
        </select>
        <select aria-label="按紧急度筛选" value={urgency} onChange={e => setUrgency(e.target.value)}>
          <option value="">全部紧急度</option><option value="urgent">紧急</option><option value="normal">普通</option><option value="low">低</option>
        </select>
        <select aria-label="按分类筛选" value={category} onChange={e => setCategory(e.target.value)}>
          <option value="">全部分类</option>{[...new Set(digests.map(item => item.category))].map(name => <option key={name}>{name}</option>)}
        </select>
      </div>
      {filtered.map(item => <article className="app-card" key={item.id}>
        <header><strong>{item.title || item.subject}</strong><small>{item.urgency === 'urgent' ? '紧急 · ' : ''}{item.category}</small></header>
        <MailDetails digest={item} /><button type="button" onClick={() => void onFollow(item.id).catch(error => setError(error.message))}>转入对话跟进</button>
      </article>)}
      {!filtered.length && <p>暂无符合条件的邮件摘要</p>}
    </>}
  </section>;
}
