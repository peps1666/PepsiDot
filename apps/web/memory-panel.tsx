import { useEffect, useState, type FormEvent } from 'react';
import type { MemoryDraft, MemoryRecord } from '../../packages/shared/protocol.js';

const empty: MemoryDraft = { content: '', kind: 'fact', importance: 0.5, privacy_level: 'STANDARD' };
const kinds = { fact: '事实', preference: '偏好', person: '人脉', episode: '事件', todo_context: '待办背景' };
const runStatus = { succeeded:'成功', skipped_budget:'预算跳过', skipped_offline:'本地 Ollama 离线',
  failed:'失败', reverted:'已恢复' };
type Run = { id:string; started_at:number; privacy_bucket:string; status:keyof typeof runStatus; archived:number; created:number };
const privacy = { PUBLIC: '公开', STANDARD: '标准', SENSITIVE: '敏感', STRICT_LOCAL: '仅本地' };

export function MemoryPanel({ api }: { api: (path: string, method?: string, payload?: object) => Promise<any> }) {
  const [runs,setRuns] = useState<Run[]>([]);
  const [entries, setEntries] = useState<MemoryRecord[]>([]);
  const [query, setQuery] = useState('');
  const [draft, setDraft] = useState<(MemoryDraft & { id?: string })>();
  const [error, setError] = useState('');
  const route = '/api/memories';
  const search = (value: string) => api(route + '?q=' + encodeURIComponent(value));
  useEffect(() => {
    let alive = true;
    void search(query).then((rows: MemoryRecord[]) => { if (alive) setEntries(rows); })
      .catch((error: Error) => { if (alive) setError(error.message); });
    return () => { alive = false; };
  }, [query]);
  const runRoute = '/api/consolidation';
  useEffect(() => { void api(runRoute).then(setRuns).catch((error:Error)=>setError(error.message)); },[]);
  const restore = async (id:string) => {
    try {
      await api(runRoute+'/'+id+'/restore','POST',{});
      setRuns(await api(runRoute));
      setEntries(await search(query));
    } catch (error) { setError(String(error)); }
  };
  const save = async (event: FormEvent) => {
    event.preventDefault();
    if (!draft) return;
    const { id, ...fields } = draft;
    try {
      await api(id ? route + '/' + id : route, id ? 'PUT' : 'POST', fields);
      setEntries(await search(query));
      setDraft(undefined);
    } catch (error) { setError(String(error)); }
  };
  const remove = async (id: string) => {
    try {
      await api(route + '/' + id, 'DELETE');
      if (draft?.id === id) setDraft(undefined);
      setEntries(await search(query));
    } catch (error) { setError(String(error)); }
  };
  return <section className="memory-panel">
    <div className="memory-actions">
      <input aria-label="搜索记忆" placeholder="搜索记忆" value={query} onChange={event => setQuery(event.target.value)} />
      <button onClick={() => setDraft(empty)}>新增记忆</button>
    </div>
    {error && <p className="error" role="alert">{error}</p>}
    {draft && <form className="memory-form" onSubmit={event => void save(event)}>
      <label>内容<textarea value={draft.content} required maxLength={2000}
        onChange={event => setDraft({ ...draft, content: event.target.value })} /></label>
      <label>类型<select value={draft.kind} onChange={event => setDraft({ ...draft, kind: event.target.value as MemoryDraft['kind'] })}>
        {Object.entries(kinds).map(([value, name]) => <option key={value} value={value}>{name}</option>)}
      </select></label>
      <label>隐私等级<select value={draft.privacy_level}
        onChange={event => setDraft({ ...draft, privacy_level: event.target.value as MemoryDraft['privacy_level'] })}>
        {Object.entries(privacy).map(([value, name]) => <option key={value} value={value}>{name}</option>)}
      </select></label>
      <label>重要度<input type="number" min="0" max="1" step="0.1" value={draft.importance}
        onChange={event => setDraft({ ...draft, importance: Number(event.target.value) })} /></label>
      <div className="dialog-actions"><button type="button" onClick={() => setDraft(undefined)}>取消</button>
        <button type="submit" className="primary">保存记忆</button></div>
    </form>}
    <ul className="memory-list">{entries.filter(entry => entry.status !== 'archived').map(entry => <li key={entry.id}>
      <p>{entry.content}</p>
      <div className="memory-actions">
        <small>{kinds[entry.kind]} · {privacy[entry.privacy_level]}{entry.status === 'superseded' ? ' · 已被替代' : ''}</small>
        <button onClick={() => setDraft({ id: entry.id, kind: entry.kind, content: entry.content,
          importance: entry.importance, privacy_level: entry.privacy_level })}>编辑</button>
        <button onClick={() => void remove(entry.id)}>删除</button>
      </div>
    </li>)}</ul>
    {!entries.some(entry => entry.status !== 'archived') && <p className="muted">暂无匹配记忆</p>}
    <details>
      <summary>夜间整理记录</summary>
      {runs.length ? <ul className="memory-list">{runs.map(run=><li key={run.id}>
        <p>{new Date(run.started_at).toLocaleString()} · {run.privacy_bucket} · {runStatus[run.status]}</p>
        <div className="memory-actions"><small>归档 {run.archived} 条 · 汇总 {run.created} 条</small>
          {run.status === 'succeeded' && run.archived > 0 &&
            <button onClick={()=>void restore(run.id)}>恢复原记忆</button>}</div>
      </li>)}</ul> : <p className="muted">暂无整理记录</p>}
    </details>
  </section>;
}
