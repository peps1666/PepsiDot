import { useEffect, useState, type ReactNode } from 'react';
import { Icon } from '../icons.js';
import { ApiError, errorMessage } from '../lib/api.js';
import { optionalApi } from '../lib/optional-api.js';

type Health = {
  service: string; pid: number; version: string; workspace: string;
  startedAt?: string | number; uptimeSec?: number; nodeVersion?: string;
};
type Backend = { provider?: string; model?: string; configured?: boolean;
  envConfigured?: boolean; apiKeyEnv?: string; apiKeyConfigured?: boolean };
type Connection = { id?: string; name?: string; label?: string };
type ConfigSummary = {
  localLlm: Backend;
  localEmbedding: Backend;
  cloud?: Backend;
  slots: Record<string, { primary?: Backend; fallback?: Backend[] }>;
  budget: { dailyHardCapUsd?: number; monthlyHardCapUsd?: number; timezone?: string };
  privacy: { strictRules?: string[]; sensitiveRules?: string[]; strictLocalChannelEgress?: string };
  vaults: (Connection & { path?: string; privacy?: string })[];
  channels: Connection[] | Record<string, { configured?: boolean }>;
  webhooks: Connection[] | Record<string, unknown>;
  mcp: Connection[] | Record<string, unknown>;
};
const levels = { '': '全部', error: '错误', warn: '警告', info: '信息' } as const;
type Level = keyof typeof levels;
type Log = { at: string | number; level: Exclude<Level, ''>; message: string; details?: unknown };
type Load<T> = { data?: T; error?: string; unavailable?: boolean };

function unsupported(error: unknown) {
  return error instanceof ApiError && error.status === 404;
}

function useDiagnostic<T>(path: string) {
  const [result, setResult] = useState<Load<T>>({});
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    void optionalApi<T>(path, 'GET', undefined, signal)
      .then(data => { if (!signal.aborted) setResult({ data }); })
      .catch(error => {
        if (!signal.aborted) setResult(unsupported(error) ? { unavailable: true } : { error: errorMessage(error) });
      });
    return () => controller.abort();
  }, [path]);
  return result;
}

function Card({ title, children }: { title: string; children: ReactNode }) {
  return <section className="form-card diagnostic-card"><h3>{title}</h3>{children}</section>;
}

function Field({ label, children }: { label: string; children: ReactNode }) {
  return <div><dt>{label}</dt><dd>{children ?? '—'}</dd></div>;
}

function backendName(backend: Backend) {
  return [backend.provider, backend.model].filter(Boolean).join(' · ') || '默认';
}

function BackendStatus({ backend }: { backend?: Backend }) {
  if (!backend) return <span className="muted">未配置</span>;
  if (backend.provider === 'none') return <span className="muted">已禁用</span>;
  const missing = backend.configured === false || backend.envConfigured === false ||
    (Boolean(backend.apiKeyEnv) && backend.apiKeyConfigured === false);
  return <>{backendName(backend)}{' '}<span className={`pill ${missing ? 'amber' : 'green'}`}>
    {missing ? '缺少环境变量' : '已配置'}
  </span></>;
}

function connectionNames(items: Connection[] | Record<string, unknown>) {
  const names = Array.isArray(items) ? items.map(item => item.label || item.name || item.id).filter(Boolean) : Object.keys(items);
  return names.join('、') || '无';
}

function uptime(seconds: number) {
  const total = Math.max(0, Math.floor(seconds));
  const parts = [[Math.floor(total / 86400), '天'], [Math.floor(total / 3600) % 24, '小时'], [Math.floor(total / 60) % 60, '分'], [total % 60, '秒']] as const;
  return parts.filter(([value, unit]) => value > 0 || unit === '秒').map(([value, unit]) => `${value} ${unit}`).join(' ');
}

function Status() {
  const health = useDiagnostic<Health>('/api/health');
  const config = useDiagnostic<ConfigSummary>('/api/config/summary');
  const info = health.data;
  const summary = config.data;
  return <div className="diagnostic-grid">
    <Card title="网关状态">
      {info ? <dl className="diagnostic-fields">
        <Field label="服务">{info.service}</Field>
        <Field label="版本">{info.version}</Field>
        <Field label="进程 PID">{info.pid}</Field>
        <Field label="运行时间">{info.uptimeSec === undefined ? undefined : uptime(info.uptimeSec)}</Field>
        {info.startedAt && <Field label="启动时间">{new Date(info.startedAt).toLocaleString()}</Field>}
        <Field label="Node.js">{info.nodeVersion}</Field>
        <Field label="工作区"><code>{info.workspace}</code></Field>
      </dl> : <p role={health.error ? 'alert' : 'status'}>
        {health.error ?? (health.unavailable ? '当前网关尚未提供运行状态。' : '正在读取网关状态…')}
      </p>}
    </Card>
    {summary ? <>
      <Card title="模型槽位">
        <dl className="diagnostic-fields">
          <Field label="本地模型"><BackendStatus backend={summary.localLlm} /></Field>
          <Field label="本地嵌入"><BackendStatus backend={summary.localEmbedding} /></Field>
          <Field label="云端模型"><BackendStatus backend={summary.cloud} /></Field>
          {Object.entries(summary.slots).map(([name, slot]) => <Field key={name} label={name}>
            {[slot.primary, ...(slot.fallback ?? [])].filter((model): model is Backend => Boolean(model)).map(backendName).join(' → ') || '默认'}
          </Field>)}
        </dl>
      </Card>
      <Card title="预算与时区">
        <dl className="diagnostic-fields">
          <Field label="每日上限">{formatCap(summary.budget.dailyHardCapUsd)}</Field>
          <Field label="每月上限">{formatCap(summary.budget.monthlyHardCapUsd)}</Field>
          <Field label="时区">{summary.budget.timezone}</Field>
        </dl>
      </Card>
      <Card title="隐私规则">
        <dl className="diagnostic-fields">
          <Field label="STRICT_LOCAL">{summary.privacy.strictRules?.join('、') || '无规则'}</Field>
          <Field label="SENSITIVE">{summary.privacy.sensitiveRules?.join('、') || '无规则'}</Field>
          <Field label="IM 出站策略">{summary.privacy.strictLocalChannelEgress}</Field>
        </dl>
      </Card>
      <Card title="挂载的知识库">
        {summary.vaults.length ? <dl className="diagnostic-fields">
          {summary.vaults.map((vault, index) => <Field key={vault.id ?? index} label={vault.label ?? vault.name ?? vault.id ?? '知识库'}>
            <code>{vault.path}</code>{vault.privacy && <> · {vault.privacy}</>}
          </Field>)}
        </dl> : <p className="muted">暂无挂载的知识库</p>}
      </Card>
      <Card title="连接与集成">
        <dl className="diagnostic-fields">
          <Field label="渠道">{connectionNames(Array.isArray(summary.channels) ? summary.channels
            : Object.entries(summary.channels).filter(([, channel]) => channel.configured !== false).map(([id]) => ({ id })))}</Field>
          <Field label="Webhook">{connectionNames(summary.webhooks)}</Field>
          <Field label="MCP">{connectionNames(summary.mcp)}</Field>
        </dl>
      </Card>
    </> : <Card title="配置摘要">
      <p role={config.error ? 'alert' : 'status'}>
        {config.error ?? (config.unavailable ? '当前网关尚未提供配置摘要。' : '正在读取配置摘要…')}
      </p>
    </Card>}
  </div>;
}

function formatCap(value?: number) {
  return value === undefined ? '未设置' : `USD ${value}`;
}

function Logs() {
  const [level, setLevel] = useState<Level>('');
  const [query, setQuery] = useState('');
  const [revision, setRevision] = useState(0);
  const [auto, setAuto] = useState(false);
  const [loading, setLoading] = useState(true);
  const [copyStatus, setCopyStatus] = useState('');
  const [logs, setLogs] = useState<Load<Log[]>>({});
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    setLoading(true);
    const timer = setTimeout(() => {
      const search = new URLSearchParams({ limit: '200' });
      if (level) search.set('level', level);
      search.set('q', query.trim());
      void optionalApi<Log[]>('/api/logs?' + search, 'GET', undefined, signal)
        .then(data => { if (!signal.aborted) setLogs({ data }); })
        .catch(error => {
          if (!signal.aborted) setLogs(unsupported(error) ? { unavailable: true } : { error: errorMessage(error) });
        })
        .finally(() => { if (!signal.aborted) setLoading(false); });
    }, 250);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [level, query, revision]);

  useEffect(() => {
    if (!auto || logs.unavailable || loading) return;
    const refresh = () => { if (!document.hidden) setRevision(value => value + 1); };
    const timer = setInterval(refresh, 5000);
    document.addEventListener('visibilitychange', refresh);
    return () => { clearInterval(timer); document.removeEventListener('visibilitychange', refresh); };
  }, [auto, loading, logs.unavailable]);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText((logs.data ?? []).map(log => JSON.stringify(log)).join('\n'));
      setCopyStatus('已复制当前日志');
    } catch {
      setCopyStatus('复制失败');
    }
  };
  return <>
    <div className="panel-toolbar">
      <div className="filter-chips" role="group" aria-label="日志级别">
        {(Object.keys(levels) as Level[]).map(key => <button type="button" key={key}
          aria-pressed={level === key} className={`chip${level === key ? ' chip-active' : ''}`}
          onClick={() => setLevel(key)}>{levels[key]}</button>)}
      </div>
      <label className="search-field">
        <Icon name="search" />
        <input aria-label="搜索日志" placeholder="搜索日志…" maxLength={200} value={query} onChange={event => setQuery(event.target.value)} />
      </label>
      <button type="button" className="btn-sm" disabled={loading} onClick={() => setRevision(value => value + 1)}>刷新日志</button>
      <label className="logs-auto"><input type="checkbox" checked={auto} disabled={logs.unavailable}
        onChange={event => setAuto(event.target.checked)} />自动刷新</label>
      <button type="button" className="btn-sm" disabled={loading || !logs.data?.length} onClick={() => void copy()}>复制日志</button>
    </div>
    {loading && <p className="muted" role="status">正在读取日志…</p>}
    {copyStatus && <p className="muted" role="status">{copyStatus}</p>}
    {logs.unavailable && <p className="panel-empty" role="status">当前网关尚未提供运行日志。</p>}
    {logs.error && <p role="alert">{logs.error}</p>}
    {!loading && logs.data?.length === 0 && <p className="panel-empty">没有匹配的日志。</p>}
    {Boolean(logs.data?.length) && <ul className="diagnostic-logs" aria-label="运行日志列表">
      {logs.data?.map((log, index) => {
        const date = new Date(log.at);
        return <li key={`${log.at}:${index}`}>
          <div className="log-summary">
            <time dateTime={date.toISOString()}>{date.toLocaleString()}</time>
            <span className={`pill ${log.level === 'info' ? 'neutral' : 'amber'}`}>{levels[log.level]}</span>
            <span>{log.message}</span>
          </div>
          {log.details !== undefined && <details><summary>详情</summary><pre>{JSON.stringify(log.details, null, 2)}</pre></details>}
        </li>;
      })}
    </ul>}
  </>;
}

export function SystemPanel() {
  const [tab, setTab] = useState<'status' | 'logs'>('status');
  return <div className="page-scroll">
    <section className="page-inner" aria-label="系统诊断">
      <div className="studio-segments" role="group" aria-label="系统诊断视图">
        <button type="button" aria-pressed={tab === 'status'} onClick={() => setTab('status')}>配置与状态</button>
        <button type="button" aria-pressed={tab === 'logs'} onClick={() => setTab('logs')}>运行日志</button>
      </div>
      {tab === 'status' ? <Status /> : <Logs />}
    </section>
  </div>;
}
