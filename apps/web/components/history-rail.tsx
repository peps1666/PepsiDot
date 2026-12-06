import { useEffect, useState } from 'react';
import type { SessionSummary } from '../../../packages/shared/protocol.js';
import { Modal } from './modal.js';

export type OutlineEntry = { turn: string; at: string; text: string };
type Api = (path: string, method?: string, body?: object) => Promise<any>;

function group(session: SessionSummary) {
  if (session.pinned) return 0;
  const today = new Date();
  today.setHours(0,0,0,0);
  for (const [index, offset] of [0,1,6].entries()) {
    const boundary = new Date(today);
    boundary.setDate(boundary.getDate()-offset);
    if (session.updated_at >= +boundary) return index+1;
  }
  return 4;
}

export function HistoryRail({ api, active, revision, onSelect, onNew, onClose, onJump, onChange, onPurge }: {
  api: Api; active: string; revision: number; onSelect: (id: string) => void; onNew: () => void;
  onClose: () => void; onJump: (id: string) => Promise<void>; onChange: () => void; onPurge: (id: string) => Promise<void>;
}) {
  const [items,setItems] = useState<SessionSummary[]>([]);
  const [outline,setOutline] = useState<OutlineEntry[]>([]);
  const [tab,setTab] = useState<'history' | 'outline'>('history');
  const [query,setQuery] = useState('');
  const [kind,setKind] = useState('user');
  const [archived,setArchived] = useState(false);
  const [error,setError] = useState('');
  const [purgeTarget,setPurgeTarget] = useState<SessionSummary>();
  const [purging,setPurging] = useState(false);
  const [purgeError,setPurgeError] = useState('');
  const [rename,setRename] = useState<{ id: string; title: string }>();
  useEffect(() => {
    let current = true;
    const timer = setTimeout(() => void api('/api/sessions?' + new URLSearchParams({
      kind, q: query, archived: archived ? '1' : '0',
    })).then(result => { if (current) setItems(result); }).catch(error => { if (current) setError(error.message); }), 150);
    return () => { current = false; clearTimeout(timer); };
  },[api,query,kind,archived,revision]);
  useEffect(() => {
    if (tab !== 'outline') return;
    let current = true;
    setOutline([]);
    void api('/api/sessions/' + active + '/outline')
      .then(result => { if (current) setOutline(result); }).catch(error => { if (current) setError(error.message); });
    return () => { current = false; };
  },[api,active,tab,revision]);
  const change = async (id: string, method: string, body?: object) => {
    setError('');
    try { await api('/api/sessions/' + id, method, body); onChange(); setRename(undefined); }
    catch (error) { setError(String(error)); }
  };
  const confirmPurge = async () => {
    if (!purgeTarget || purging) return;
    setPurging(true);
    setPurgeError('');
    try {
      await onPurge(purgeTarget.id);
      setItems(items => items.filter(item => item.id !== purgeTarget.id));
      setPurgeTarget(undefined);
      onChange();
    } catch (error) { setPurgeError(error instanceof Error ? error.message : String(error)); }
    finally { setPurging(false); }
  };
  const closePurge = () => {
    if (purging) return;
    setPurgeTarget(undefined);
    setPurgeError('');
  };
  return <aside className="history-rail" aria-label="对话记录栏">
    <header><strong>对话记录</strong><button type="button" aria-label="收起对话记录" onClick={onClose}>收起</button></header>
    <div className="rail-controls">
      <button type="button" aria-pressed={tab === 'history'} onClick={() => setTab('history')}>历史会话</button>
      <button type="button" aria-pressed={tab === 'outline'} onClick={() => setTab('outline')}>当前大纲</button>
    </div>
    {error && <p role="alert">{error}</p>}
    {tab === 'history' ? <>
      <div className="rail-controls">
        <input aria-label="跨会话搜索" placeholder="搜索所有对话" maxLength={200} value={query} onChange={e => setQuery(e.target.value)} />
        <button type="button" onClick={onNew}>新建对话</button>
      </div>
      <div className="rail-controls">
        <select aria-label="会话类型" value={kind} onChange={e => setKind(e.target.value)}>
          <option value="user">用户对话</option><option value="system">后台任务记录</option><option value="all">全部会话</option>
        </select>
        <label><input type="checkbox" checked={archived} onChange={e => setArchived(e.target.checked)} /> 已归档</label>
      </div>
      <div className="rail-scroll">
        {!items.length && <p>暂无会话</p>}
        {['置顶','今天','昨天','近 7 天','更早'].map((name,index) => {
          const entries = items.filter(item => group(item) === index);
          return entries.length > 0 && <section key={name}><h3>{name}</h3>{entries.map(item => <article className="rail-item" key={item.id} data-active={active === item.id}>
            <button className="rail-link" type="button" onClick={() => onSelect(item.id)} aria-current={active === item.id ? 'page' : undefined}>
              <strong>{item.title}</strong>
              {item.last_message_preview && <span>{item.last_message_preview}</span>}
              <small>{new Date(item.updated_at).toLocaleString('zh-CN',{ month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit' })} · {item.turn_count} 轮
                {item.privacy_mode === 'STRICT_LOCAL' ? ' · 私密' : ''}{item.kind === 'system' ? ' · 后台' : ''}</small>
            </button>
            {rename?.id === item.id ? <form className="rail-controls" onSubmit={e => { e.preventDefault(); void change(item.id,'PATCH',{ title: rename.title }); }}>
              <input aria-label="新会话标题" required maxLength={100} autoFocus value={rename.title} onChange={e => setRename({ id:item.id,title:e.target.value })} />
              <button>保存</button><button type="button" onClick={() => setRename(undefined)}>取消</button>
            </form> : <div className="rail-actions">
              <button type="button" onClick={() => setRename({ id:item.id,title:item.title })}>重命名</button>
              <button type="button" onClick={() => void change(item.id,'PATCH',{ pinned: !item.pinned })}>{item.pinned ? '取消置顶' : '置顶'}</button>
              <button type="button" onClick={() => void change(item.id,'PATCH',{ archived: !item.archived })}>{item.archived ? '恢复' : '归档'}</button>
              {item.archived === 1 && <button type="button" onClick={() => setPurgeTarget(item)}>彻底删除</button>}
            </div>}
          </article>)}</section>;
        })}
      </div>
    </> : <div className="rail-scroll">
      {!outline.length && <p>暂无对话轮次</p>}
      {outline.map(entry => <button className="rail-link" key={entry.turn} type="button" onClick={() => void onJump(entry.turn).catch(error => setError(error.message))}>
        <span>{entry.text.slice(0,100)}</span><small>{new Date(entry.at).toLocaleString('zh-CN')}</small>
      </button>)}
    </div>}
    {purgeTarget && <Modal title="彻底删除会话" icon="alert" tone="amber" close={closePurge}>
      <p>彻底删除「{purgeTarget.title}」的对话记录、摘要和草稿？此操作无法撤销。</p>
      {purgeError && <p role="alert">{purgeError}</p>}
      <footer className="dialog-actions">
        <button type="button" autoFocus disabled={purging} onClick={closePurge}>取消</button>
        <button type="button" className="danger" disabled={purging} onClick={() => void confirmPurge()}>确认彻底删除</button>
      </footer>
    </Modal>}
  </aside>;
}
