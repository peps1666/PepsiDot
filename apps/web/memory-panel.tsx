import { useEffect, useRef, useState, type FormEvent } from 'react';
import type { MemoryDraft, MemoryKind, MemoryRecord } from '../../packages/shared/protocol.js';
import { Icon } from './icons.js';
import { useLifetime } from './hooks/use-lifetime.js';
import { ApiError, errorMessage, type Api } from './lib/api.js';
import { optionalApi } from './lib/optional-api.js';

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
type MemoryStats = {
  active: number;
  archived: number;
  superseded: number;
  vectorized: number;
  pendingVector: number;
  embeddingModel: string | null;
};
const privacy = { PUBLIC: '公开', STANDARD: '标准', SENSITIVE: '敏感', STRICT_LOCAL: '仅本地' };
type KindFilter = 'all' | MemoryKind;
type PrivacyFilter = 'all' | MemoryDraft['privacy_level'];
const kindLenses = Object.entries({ all: '全部', ...kinds }) as [KindFilter, string][];
const privacyLenses = Object.entries({ all: '全部隐私', ...privacy }) as [PrivacyFilter, string][];
const updatedAtFormat = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'short' });

export function MemoryPanel({ api, onDiscuss }: { api: Api; onDiscuss?: (memory: MemoryRecord) => void }) {
  const [runs, setRuns] = useState<Run[]>([]);
  const [entries, setEntries] = useState<MemoryRecord[]>([]);
  const [matches, setMatches] = useState<MemoryRecord[]>([]);
  const [stats, setStats] = useState<MemoryStats>();
  const [showSuperseded, setShowSuperseded] = useState(false);
  const [query, setQuery] = useState('');
  const [searching, setSearching] = useState(false);
  const [kindFilter, setKindFilter] = useState<KindFilter>('all');
  const [privacyFilter, setPrivacyFilter] = useState<PrivacyFilter>('all');
  const [draft, setDraft] = useState<MemoryDraft & { id?: string }>();
  const [error, setError] = useState('');
  const route = '/api/memories';
  const runRoute = '/api/consolidation';
  const lifetime = useLifetime();
  const [revision, setRevision] = useState(0);
  const [runError, setRunError] = useState('');
  const [listError, setListError] = useState('');
  const [saving, setSaving] = useState(false);
  const saveLock = useRef(false);
  const [consolidating, setConsolidating] = useState(false);
  const [consolidationStatus, setConsolidationStatus] = useState('');
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    void api<MemoryRecord[]>(route, 'GET', undefined, signal).then(rows => {
      if (signal.aborted) return;
      setEntries(rows);
      setListError('');
    }).catch(err => { if (!signal.aborted) setListError(errorMessage(err)); });
    void optionalApi<MemoryStats>(route + '/stats', 'GET', undefined, signal)
      .then(result => { if (!signal.aborted) setStats(result); })
      .catch(() => { if (!signal.aborted) setStats(undefined); });
    return () => controller.abort();
  }, [api, revision]);

  useEffect(() => {
    if (!query.trim()) {
      setSearching(false);
      return;
    }
    setSearching(true);
    const controller = new AbortController();
    const timer = setTimeout(() => {
      void api<MemoryRecord[]>(route + '?' + new URLSearchParams({ q: query }), 'GET', undefined, controller.signal)
        .then(rows => {
          if (controller.signal.aborted) return;
          setMatches(rows);
          setListError('');
        })
        .catch(err => { if (!controller.signal.aborted) setListError(errorMessage(err)); })
        .finally(() => { if (!controller.signal.aborted) setSearching(false); });
    }, 250);
    return () => { controller.abort(); clearTimeout(timer); };
  }, [api, query, revision]);

  useEffect(() => {
    const controller = new AbortController();
    void api<Run[]>(runRoute, 'GET', undefined, controller.signal)
      .then(rows => {
        if (controller.signal.aborted) return;
        setRuns(rows);
        setRunError('');
      })
      .catch(err => { if (!controller.signal.aborted) setRunError(errorMessage(err)); });
    return () => controller.abort();
  }, [api, revision]);

  const change = async (path: string, method: string, body?: object) => {
    const { signal } = lifetime.current;
    try {
      await api(path, method, body, signal);
      if (signal.aborted) return false;
      setError('');
      setRevision(value => value + 1);
      return true;
    } catch (err) {
      if (!signal.aborted) setError(errorMessage(err));
      return false;
    }
  };

  const restore = (id: string) => change(runRoute + '/' + id + '/restore', 'POST');

  const consolidate = async () => {
    if (consolidating) return;
    const { signal } = lifetime.current;
    setConsolidating(true);
    setConsolidationStatus('');
    try {
      const { runs: completed } = await optionalApi<{ runs: Run[] }>(runRoute + '/run', 'POST', undefined, signal);
      if (signal.aborted) return;
      setRevision(value => value + 1);
      setConsolidationStatus(completed.length ? '整理已结束，请查看整理记录。' : '整理已结束，暂无新的整理记录。');
    } catch (err) {
      if (signal.aborted) return;
      const status = err instanceof ApiError ? err.status : undefined;
      setConsolidationStatus(status === 409 ? '记忆正在整理，请稍后再试。'
        : status === 404 ? '当前网关尚未提供手动整理功能。' : `整理失败：${errorMessage(err)}`);
    } finally {
      if (!signal.aborted) setConsolidating(false);
    }
  };

  const save = async (event: FormEvent) => {
    event.preventDefault();
    if (!draft || saveLock.current) return;
    const { id, ...fields } = draft;
    saveLock.current = true;
    setSaving(true);
    try {
      if (await change(id ? route + '/' + id : route, id ? 'PUT' : 'POST', fields)) {
        setDraft(current => current === draft ? undefined : current);
      }
    } finally {
      saveLock.current = false;
      if (!lifetime.current.signal.aborted) setSaving(false);
    }
  };

  const remove = async (id: string) => {
    if (await change(route + '/' + id, 'DELETE')) {
      setDraft(current => current?.id === id ? undefined : current);
    }
  };

  const term = query.trim().toLowerCase();
  const activeEntries = entries.filter(entry => entry.status === 'active');
  const kindCounts: Partial<Record<MemoryKind, number>> = {};
  for (const entry of activeEntries) {
    kindCounts[entry.kind] = (kindCounts[entry.kind] ?? 0) + 1;
  }
  const activeMatches = term ? matches.filter(entry => entry.status === 'active') : activeEntries;
  const superseded = entries.filter(entry => entry.status === 'superseded');
  const displayed = showSuperseded
    ? [...activeMatches, ...superseded.filter(entry => !term || entry.content.toLowerCase().includes(term))]
    : activeMatches;
  const visibleEntries = displayed.filter(entry =>
    (kindFilter === 'all' || entry.kind === kindFilter) &&
    (privacyFilter === 'all' || entry.privacy_level === privacyFilter),
  );

  return (
    <div className="page-scroll">
      <section className="page-inner memory-panel">
        <div className="page-banner">
          <p>检索、编辑和管理长期记忆，支持按隐私等级隔离存储与夜间整理回溯。</p>
          <button type="button" disabled={consolidating} onClick={() => void consolidate()}>
            <Icon name="clock" />{consolidating ? '整理中…' : '立即整理记忆'}
          </button>
        </div>
        {consolidationStatus && <p className="muted" role="status">{consolidationStatus}</p>}

        <div className="memory-stats" aria-label="记忆统计">
          <span>共 {stats?.active ?? activeEntries.length} 条活跃记忆</span>
          <span>已替代 {stats?.superseded ?? superseded.length}</span>
          <span>已归档 {stats?.archived ?? entries.filter(entry => entry.status === 'archived').length}</span>
          {stats && <>
            <span>已向量化 {stats.vectorized} / {stats.active}</span>
            <span>待向量化 {stats.pendingVector}</span>
            <span>{stats.embeddingModel ?? '仅词法检索'}</span>
          </>}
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

        {searching && <p className="muted memory-search-status" role="status">正在更新搜索结果…</p>}
        <div className="memory-filters">
          <div className="filter-chips memory-lenses" role="group" aria-label="按类型筛选">
            {kindLenses.map(([key, label]) => (
              <button
                key={key}
                type="button"
                className={`chip${kindFilter === key ? ' chip-active' : ''}`}
                aria-pressed={kindFilter === key}
                onClick={() => setKindFilter(key)}
              >
                {label}
                <span className="memory-lens-count" aria-hidden="true">
                  {key === 'all' ? activeEntries.length : (kindCounts[key] ?? 0)}
                </span>
              </button>
            ))}
          </div>
          <div className="filter-chips" role="group" aria-label="按隐私筛选">
            {privacyLenses.map(([key, label]) => (
              <button
                key={key}
                type="button"
                className={`chip${privacyFilter === key ? ' chip-active' : ''}`}
                aria-pressed={privacyFilter === key}
                onClick={() => setPrivacyFilter(key)}
              >
                {label}
              </button>
            ))}
          </div>
          <div className="filter-chips">
            <button type="button" className={`chip${showSuperseded ? ' chip-active' : ''}`} aria-pressed={showSuperseded}
              onClick={() => setShowSuperseded(show => !show)}>显示已替代</button>
          </div>
        </div>

        {(error || listError || runError) && (
          <p className="error" role="alert">
            {error || listError || runError}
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
              <button type="submit" className="primary" disabled={saving}>
                保存记忆
              </button>
            </div>
          </form>
        )}

        <ul className="memory-list">
          {visibleEntries.map(entry => {
            const isPrivate = entry.privacy_level === 'STRICT_LOCAL' || entry.privacy_level === 'SENSITIVE';
            const updatedAt = new Date(entry.updated_at);
            return (
              <li key={entry.id} data-memory-kind={entry.kind}>
                <p>{entry.content}</p>
                <div className="memory-actions">
                  <div className="memory-meta">
                    <small className={`pill ${isPrivate ? 'vault' : 'neutral'}`}>
                      {isPrivate && <Icon name="lock" />}
                      {kinds[entry.kind]} · {privacy[entry.privacy_level]}
                      {entry.status === 'superseded' ? ' · 已被替代' : ''}
                    </small>
                    <small className="memory-importance">重要度 {Math.round(entry.importance * 100)}%</small>
                    <small>更新于 <time dateTime={updatedAt.toISOString()}>{updatedAtFormat.format(updatedAt)}</time></small>
                  </div>
                  <div className="row-actions">
                    {onDiscuss && entry.status === 'active' && (
                      <button type="button" className="memory-discuss" aria-label="围绕此记忆聊聊" onClick={() => onDiscuss(entry)}>
                        聊聊
                      </button>
                    )}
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
            <span className="pill neutral" aria-hidden="true">{runs.length}</span>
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
