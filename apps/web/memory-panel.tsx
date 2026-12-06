import { useEffect, useState, type FormEvent } from 'react';
import type { MemoryDraft, MemoryKind, MemoryRecord } from '../../packages/shared/protocol.js';
import { Icon } from './icons.js';

const empty: MemoryDraft = { content: '', kind: 'fact', importance: 0.5, privacy_level: 'STANDARD' };
const kinds: Record<MemoryKind, string> = {
  fact: '事实',
  preference: '偏好',
  person: '人脉',
  episode: '事件',
  todo_context: '待办背景',
};
const runStatus = {
  succeeded: '成功',
  skipped_budget: '预算跳过',
  skipped_offline: '本地 Ollama 离线',
  failed: '失败',
  reverted: '已恢复',
};
type Run = {
  id: string;
  started_at: number;
  privacy_bucket: string;
  status: keyof typeof runStatus;
  archived: number;
  created: number;
};
const privacy = { PUBLIC: '公开', STANDARD: '标准', SENSITIVE: '敏感', STRICT_LOCAL: '仅本地' };

export function MemoryPanel({ api }: { api: (path: string, method?: string, payload?: object) => Promise<any> }) {
  const [runs, setRuns] = useState<Run[]>([]);
  const [entries, setEntries] = useState<MemoryRecord[]>([]);
  const [query, setQuery] = useState('');
  const [kindFilter, setKindFilter] = useState<'all' | MemoryKind>('all');
  const [draft, setDraft] = useState<MemoryDraft & { id?: string }>();
  const [error, setError] = useState('');
  const route = '/api/memories';
  const search = (value: string) => api(route + '?q=' + encodeURIComponent(value));

  useEffect(() => {
    let alive = true;
    void search(query)
      .then((rows: MemoryRecord[]) => {
        if (alive) setEntries(rows);
      })
      .catch((err: Error) => {
        if (alive) setError(err.message);
      });
    return () => {
      alive = false;
    };
  }, [query]);

  const runRoute = '/api/consolidation';
  useEffect(() => {
    void api(runRoute)
      .then(setRuns)
      .catch((err: Error) => setError(err.message));
  }, []);

  const restore = async (id: string) => {
    try {
      await api(runRoute + '/' + id + '/restore', 'POST', {});
      setRuns(await api(runRoute));
      setEntries(await search(query));
    } catch (err) {
      setError(String(err));
    }
  };

  const save = async (event: FormEvent) => {
    event.preventDefault();
    if (!draft) return;
    const { id, ...fields } = draft;
    try {
      await api(id ? route + '/' + id : route, id ? 'PUT' : 'POST', fields);
      setEntries(await search(query));
      setDraft(undefined);
    } catch (err) {
      setError(String(err));
    }
  };

  const remove = async (id: string) => {
    try {
      await api(route + '/' + id, 'DELETE');
      if (draft?.id === id) setDraft(undefined);
      setEntries(await search(query));
    } catch (err) {
      setError(String(err));
    }
  };

  const activeEntries = entries.filter(entry => entry.status !== 'archived');
  const visibleEntries =
    kindFilter === 'all' ? activeEntries : activeEntries.filter(entry => entry.kind === kindFilter);

  return (
    <div className="page-scroll">
      <section className="page-inner memory-panel">
        <div className="page-banner">
          <p>检索、编辑和管理长期记忆，支持按隐私等级隔离存储与夜间整理回溯。</p>
          <span className="pill neutral">共 {activeEntries.length} 条活跃记忆</span>
        </div>

        <div className="panel-toolbar">
          <div className="search-field">
            <Icon name="search" />
            <input
              aria-label="搜索记忆"
              placeholder="搜索记忆内容或关键词…"
              value={query}
              onChange={event => setQuery(event.target.value)}
            />
            {query && (
              <button
                type="button"
                className="icon-button"
                aria-label="清除记忆搜索"
                onClick={() => setQuery('')}
              >
                <Icon name="close" />
              </button>
            )}
          </div>
          <button type="button" className="primary" onClick={() => setDraft(empty)}>
            <Icon name="plus" />
            新增记忆
          </button>
        </div>

        <div className="filter-chips" role="group" aria-label="按类型筛选">
          <button
            type="button"
            className={`chip${kindFilter === 'all' ? ' chip-active' : ''}`}
            onClick={() => setKindFilter('all')}
          >
            全部 ({activeEntries.length})
          </button>
          {(Object.entries(kinds) as [MemoryKind, string][]).map(([key, label]) => {
            const count = activeEntries.filter(item => item.kind === key).length;
            return (
              <button
                key={key}
                type="button"
                className={`chip${kindFilter === key ? ' chip-active' : ''}`}
                onClick={() => setKindFilter(key)}
              >
                {label}
                {count > 0 ? ` (${count})` : ''}
              </button>
            );
          })}
        </div>

        {error && (
          <p className="error" role="alert">
            {error}
          </p>
        )}

        {draft && (
          <form className="memory-form form-card" onSubmit={event => void save(event)}>
            <h3 className="full-field">{draft.id ? '编辑记忆' : '新记忆'}</h3>
            <label className="field full-field">
              内容
              <textarea
                autoFocus
                value={draft.content}
                required
                maxLength={2000}
                placeholder="写下希望 PepsiDot 长期记住的事实、偏好或待办背景…"
                onChange={event => setDraft({ ...draft, content: event.target.value })}
              />
            </label>
            <label className="field">
              类型
              <select
                value={draft.kind}
                onChange={event => setDraft({ ...draft, kind: event.target.value as MemoryDraft['kind'] })}
              >
                {Object.entries(kinds).map(([value, name]) => (
                  <option key={value} value={value}>
                    {name}
                  </option>
                ))}
              </select>
            </label>
            <label className="field">
              隐私等级
              <select
                value={draft.privacy_level}
                onChange={event =>
                  setDraft({ ...draft, privacy_level: event.target.value as MemoryDraft['privacy_level'] })
                }
              >
                {Object.entries(privacy).map(([value, name]) => (
                  <option key={value} value={value}>
                    {name}
                  </option>
                ))}
              </select>
            </label>
            <label className="field">
              重要度
              <input
                type="number"
                min="0"
                max="1"
                step="0.1"
                value={draft.importance}
                onChange={event => setDraft({ ...draft, importance: Number(event.target.value) })}
              />
            </label>
            <div className="dialog-actions full-field">
              <button type="button" onClick={() => setDraft(undefined)}>
                取消
              </button>
              <button type="submit" className="primary">
                保存记忆
              </button>
            </div>
          </form>
        )}

        <ul className="memory-list">
          {visibleEntries.map(entry => {
            const isPrivate = entry.privacy_level === 'STRICT_LOCAL' || entry.privacy_level === 'SENSITIVE';
            return (
              <li key={entry.id}>
                <p>{entry.content}</p>
                <div className="memory-actions">
                  <small className={`pill ${isPrivate ? 'vault' : 'neutral'}`}>
                    {isPrivate && <Icon name="lock" />}
                    {kinds[entry.kind]} · {privacy[entry.privacy_level]}
                    {entry.status === 'superseded' ? ' · 已被替代' : ''}
                  </small>
                  <div className="row-actions">
                    <button
                      type="button"
                      onClick={() =>
                        setDraft({
                          id: entry.id,
                          kind: entry.kind,
                          content: entry.content,
                          importance: entry.importance,
                          privacy_level: entry.privacy_level,
                        })
                      }
                    >
                      <Icon name="edit" />
                      编辑
                    </button>
                    <button type="button" className="danger" onClick={() => void remove(entry.id)}>
                      <Icon name="trash" />
                      删除
                    </button>
                  </div>
                </div>
              </li>
            );
          })}
        </ul>

        {visibleEntries.length === 0 && <p className="panel-empty">暂无匹配记忆</p>}

        <details className="panel-disclosure">
          <summary>
            <Icon name="clock" />
            <span>夜间整理记录</span>
            <span className="pill neutral">{runs.length}</span>
            <span className="disclosure">
              <Icon name="chevron" />
            </span>
          </summary>
          <div className="disclosure-body">
            {runs.length ? (
              <ul className="memory-list">
                {runs.map(run => (
                  <li key={run.id}>
                    <p>
                      {new Date(run.started_at).toLocaleString()} · {run.privacy_bucket} · {runStatus[run.status]}
                    </p>
                    <div className="memory-actions">
                      <small>
                        归档 {run.archived} 条 · 汇总 {run.created} 条
                      </small>
                      {run.status === 'succeeded' && run.archived > 0 && (
                        <button type="button" onClick={() => void restore(run.id)}>
                          <Icon name="undo" />
                          恢复原记忆
                        </button>
                      )}
                    </div>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="muted">暂无整理记录</p>
            )}
          </div>
        </details>
      </section>
    </div>
  );
}
