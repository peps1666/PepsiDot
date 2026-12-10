import { useEffect, useRef, useState } from 'react';
import type { SessionSummary } from '../../../packages/shared/protocol.js';
import { Icon } from '../icons.js';
import { Modal } from './modal.js';

export type OutlineEntry = { turn: string; at: string; text: string };
import { useLifetime } from '../hooks/use-lifetime.js';
import { errorMessage, type Api } from '../lib/api.js';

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

function previewText(text: string) {
  return text
    .replace(/^[ \t]*(?:>[ \t]*)?(?:#{1,6}|[-+*]|\d+[.)])[ \t]+/gm, '')
    .replace(/\*\*|__|`+/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

export function HistoryRail({ api, open, active, revision, onSelect, onNew, onClose, onJump, onChange, onPurge }: {
  api: Api; open: boolean; active: string; revision: number; onSelect: (id: string) => void; onNew: () => void;
  onClose: () => void; onJump: (id: string) => Promise<void>; onChange: () => void; onPurge: (id: string) => Promise<void>;
}) {
  const [items,setItems] = useState<SessionSummary[]>([]);
  const [outlineResult,setOutline] = useState<{ session: string; entries: OutlineEntry[] }>();
  const outline = outlineResult?.session === active ? outlineResult.entries : [];
  const lifetime = useLifetime();
  const [tab,setTab] = useState<'history' | 'outline'>('history');
  const [query,setQuery] = useState('');
  const [kind,setKind] = useState('user');
  const [archived,setArchived] = useState(false);
  const [error,setError] = useState('');
  const [purgeTarget,setPurgeTarget] = useState<SessionSummary>();
  const [purging,setPurging] = useState(false);
  const [purgeError,setPurgeError] = useState('');
  const [rename,setRename] = useState<{ id: string; title: string }>();
  const search = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    const timer = setTimeout(() => void api<SessionSummary[]>('/api/sessions?' + new URLSearchParams({
      kind, q: query, archived: archived ? '1' : '0',
    }), 'GET', undefined, controller.signal).then(result => {
      if (controller.signal.aborted) return;
      setItems(result);
      setError('');
    }).catch(error => { if (!controller.signal.aborted) setError(errorMessage(error)); }), 150);
    return () => { controller.abort(); clearTimeout(timer); };
  },[api,open,query,kind,archived,revision]);
  useEffect(() => {
    if (!open || tab !== 'outline') return;
    const controller = new AbortController();
    void api<OutlineEntry[]>('/api/sessions/' + active + '/outline', 'GET', undefined, controller.signal)
      .then(entries => {
        if (controller.signal.aborted) return;
        setOutline({ session: active, entries });
        setError('');
      }).catch(error => { if (!controller.signal.aborted) setError(errorMessage(error)); });
    return () => controller.abort();
  },[api,open,active,tab,revision]);
  const change = async (id: string, method: string, body?: object) => {
    const { signal } = lifetime.current;
    setError('');
    try {
      await api('/api/sessions/' + id, method, body, signal);
      if (signal.aborted) return;
      onChange();
      setRename(undefined);
    } catch (error) {
      if (!signal.aborted) setError(errorMessage(error));
    }
  };
  const confirmPurge = async () => {
    if (!purgeTarget || purging) return;
    const { signal } = lifetime.current;
    setPurging(true);
    setPurgeError('');
    try {
      await onPurge(purgeTarget.id);
      if (signal.aborted) return;
      setItems(items => items.filter(item => item.id !== purgeTarget.id));
      setPurgeTarget(undefined);
      onChange();
    } catch (error) { if (!signal.aborted) setPurgeError(errorMessage(error)); }
    finally { if (!signal.aborted) setPurging(false); }
  };
  const closePurge = () => {
    if (purging) return;
    setPurgeTarget(undefined);
    setPurgeError('');
  };
  return <aside className="history-rail" aria-label="对话记录栏">
    <header className="history-rail-header">
      <strong><Icon name="panelRight" /> 对话记录</strong>
      <button className="icon-button" type="button" aria-label="收起对话记录" title="收起对话记录" onClick={onClose}><Icon name="chevronRight" /></button>
    </header>
    <div className="segmented-control" data-index={tab === 'history' ? 0 : 1}>
      <button type="button" aria-pressed={tab === 'history'} onClick={() => setTab('history')}>历史会话</button>
      <button type="button" aria-pressed={tab === 'outline'} onClick={() => setTab('outline')}>当前大纲</button>
    </div>
    {error && <p className="rail-alert error" role="alert">{error}</p>}
    <div className="rail-panel panel-enter" key={tab}>
      {tab === 'history' ? <>
        <div className="rail-controls">
          <div className="search-field">
            <Icon name="search" />
            <input ref={search} aria-label="跨会话搜索" placeholder="搜索所有对话" maxLength={200} value={query} onChange={e => setQuery(e.target.value)} />
            {query && <button className="icon-button" type="button" aria-label="清除跨会话搜索" onClick={() => {
              setQuery('');
              search.current?.focus();
            }}><Icon name="close" /></button>}
          </div>
          <button className="rail-new" type="button" onClick={onNew}><Icon name="plus" /> 新建对话</button>
        </div>
        <div className="rail-controls">
          <select className="ui-select" aria-label="会话类型" value={kind} onChange={e => setKind(e.target.value)}>
            <option value="user">用户对话</option><option value="system">后台任务记录</option><option value="all">全部会话</option>
          </select>
          <label className="rail-archived"><input type="checkbox" checked={archived} onChange={e => setArchived(e.target.checked)} /> 已归档</label>
        </div>
        <div className="rail-scroll">
          {!items.length && <p className="panel-empty">暂无会话</p>}
          {['置顶','今天','昨天','近 7 天','更早'].map((name,index) => {
            const entries = items.filter(item => group(item) === index);
            return entries.length > 0 && <section key={name}><h3>{name}</h3>{entries.map(item => <article className="rail-item" key={item.id} data-active={active === item.id}>
              <button className="rail-link" type="button" onClick={() => onSelect(item.id)} aria-current={active === item.id ? 'page' : undefined}>
                <strong>{item.title}</strong>
                {item.id !== active && item.last_message_preview && <span>{previewText(item.last_message_preview)}</span>}
                <small>{new Date(item.updated_at).toLocaleString('zh-CN',{ month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit' })} · {item.turn_count} 轮
                  {item.privacy_mode === 'STRICT_LOCAL' ? ' · 私密' : ''}{item.kind === 'system' ? ' · 后台' : ''}</small>
              </button>
              {rename?.id === item.id ? <form className="rail-controls rail-rename" onSubmit={e => { e.preventDefault(); const title = rename.title.trim();
                if (!title) { setError('会话标题不能为空'); return; }
                void change(item.id,'PATCH',{ title }); }}>
                <input aria-label="新会话标题" required maxLength={100} autoFocus onKeyDown={event => {
                  if (event.key === 'Escape') { event.preventDefault(); setRename(undefined); setError(''); }
                }} value={rename.title} onChange={e => setRename({ id:item.id,title:e.target.value })} />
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
      </> : <div className="rail-scroll outline-list">
        {!outline.length && <p className="panel-empty">暂无对话轮次</p>}
        {outline.map((entry, index) => <button className="outline-link" key={entry.turn} type="button" onClick={() => {
          const { signal } = lifetime.current;
          void onJump(entry.turn).then(() => { if (!signal.aborted) setError(''); })
            .catch(error => { if (!signal.aborted) setError(errorMessage(error)); });
        }}>
          <span className="outline-index" aria-hidden="true">{index + 1}</span>
          <span className="outline-text">{previewText(entry.text)}</span>
          <small>{new Date(entry.at).toLocaleString('zh-CN')}</small>
        </button>)}
      </div>}
    </div>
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
