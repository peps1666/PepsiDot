import { useEffect, useId, useLayoutEffect, useRef, useState, type FormEvent } from 'react';
import { Icon } from './icons.js';

import { CopyButton } from './components/copy-button.js';
import { Modal } from './components/modal.js';
import { useLifetime } from './hooks/use-lifetime.js';
import { ApiError, errorMessage, type Api } from './lib/api.js';
import { optionalApi } from './lib/optional-api.js';

type Job = {
  id: string;
  name: string;
  kind: 'cron' | 'once' | 'heartbeat';
  prompt: string;
  cron_expr?: string;
  next_run_at: number;
  last_run_at?: number | null;
  session_key?: string;
  status: string;
  timezone: string;
  target_channel: string;
  allow_l2_approval: number;
  requires_network: number;
  urgency: string;
  permission_ceiling: string;
  misfire_policy: string;
  catchup_window_sec: number;
};

type JobRun = {
  id: string; turn_id?: string | null; outcome: string; started_at: number; finished_at: number | null;
  is_catchup: number; missed_runs: number; notified: number;
};

const runOutcomes: Record<string, [label: string, tone: string]> = {
  running: ['运行中', 'amber'], succeeded: ['成功', 'green'], silent_ok: ['完成，无需通知', 'green'],
  failed: ['失败', 'red'], skipped_budget: ['预算跳过', 'amber'], skipped_expired: ['超出补偿窗口', 'neutral'],
};

const jobPath = (job: Job) => '/api/schedule/' + encodeURIComponent(job.id);

function RunHistory({ api, job, close, onTrace, onSession }: {
  api: Api; job: Job; close: () => void; onTrace: (id: string) => void; onSession: (id: string) => void;
}) {
  const [runs, setRuns] = useState<JobRun[]>();
  const [failure, setFailure] = useState('');
  const sessionKey = job.session_key;
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    void api<JobRun[]>(jobPath(job) + '/runs?limit=30', 'GET', undefined, signal)
      .then(rows => { if (!signal.aborted) setRuns(rows); })
      .catch(error => { if (!signal.aborted) setFailure(errorMessage(error)); });
    return () => controller.abort();
  }, [api, job]);

  return <Modal title={`执行记录 · ${job.name}`} icon="clock" wide close={close}>
    {failure ? <p className="error" role="alert">{failure}</p>
      : !runs ? <p role="status">正在加载执行记录…</p>
      : !runs.length ? <p className="panel-empty">暂无执行记录</p>
      : <div className="table-frame"><table>
        <thead><tr>{['结果', '开始时间', '结束时间', '耗时', '补跑', '通知', '回放'].map(label =>
          <th key={label} scope="col">{label}</th>)}</tr></thead>
        <tbody>{runs.map(run => {
          const [label, tone] = runOutcomes[run.outcome] ?? [run.outcome, 'neutral'];
          const turnId = run.turn_id;
          const timestamp = (at: number) => <time dateTime={new Date(at).toISOString()}>{new Date(at).toLocaleString('zh-CN')}</time>;
          return <tr key={run.id}>
            <td><span className={`pill ${tone}`}>{label}</span></td>
            <td>{timestamp(run.started_at)}</td>
            <td>{run.finished_at == null ? '—' : timestamp(run.finished_at)}</td>
            <td>{run.finished_at == null ? '—' : `${((run.finished_at - run.started_at) / 1000).toFixed(1)} 秒`}</td>
            <td>{run.is_catchup ? `补跑 · 错过 ${run.missed_runs} 次` : '常规'}</td>
            <td>{run.notified ? '已通知' : '未通知'}</td>
            <td>{turnId ? <button type="button" className="btn-sm" onClick={() => onTrace(turnId)}>查看 Trace</button> : '—'}</td>
          </tr>;
        })}</tbody>
      </table></div>}
    {sessionKey && <footer className="dialog-actions">
      <button type="button" onClick={() => onSession(sessionKey)}>打开任务会话</button>
    </footer>}
  </Modal>;
}

type Trace = {
  turn_id: string;
  session: string;
  privacy: string;
  slot: string;
  created_at: number;
  total_usd: number;
  duration_ms: number;
};

type Report = {
  timezone: string;
  date: string;
  month: string;
  day: { spent: number; frozen: number; cap?: number };
  monthly: Report['day'];
  models: {
    provider: string; model: string; usd: number; requests: number;
    inputTokens?: number; outputTokens?: number; cachedTokens?: number;
  }[];
};

const field = (form: FormData, name: string) => String(form.get(name) ?? '');

const jobStates: Record<string, { label: string; tone: string }> = {
  active: { label: '已启用', tone: 'green' },
  paused: { label: '已暂停', tone: 'neutral' },
  waiting_network: { label: '等待联网', tone: 'amber' },
  completed: { label: '已完成', tone: 'green' },
};

function localDateTime(timestamp: number) {
  const date = new Date(timestamp);
  return new Date(timestamp - date.getTimezoneOffset() * 60_000).toISOString().slice(0, 19);
}

function offsetDateTime(value: string) {
  const date = new Date(value);
  if (!Number.isFinite(+date) || !localDateTime(+date).startsWith(value)) {
    throw new Error('请选择有效的本地时间');
  }
  const offset = -date.getTimezoneOffset();
  const pad = (number: number) => String(number).padStart(2, '0');
  return localDateTime(+date) + (offset < 0 ? '-' : '+') + pad(Math.floor(Math.abs(offset) / 60)) + ':' + pad(Math.abs(offset) % 60);
}

const money = (usd: number) => '$' + usd.toFixed(4);

function LocalNotice({ text, createdAt }: { text: string; createdAt: number }) {
  const [firstLine, ...lines] = text.trim().split(/\r?\n/);
  const title = firstLine.replace(/^#{1,6}\s+|\*\*|__/g, '');
  const body = title.length > 90 ? text.trim() : lines.join('\n').trim();
  const date = new Date(createdAt);
  const bodyId = useId();
  const bodyRef = useRef<HTMLDivElement>(null);
  const paragraph = useRef<HTMLParagraphElement>(null);
  const [expanded, setExpanded] = useState(false);
  const [fullHeight, setFullHeight] = useState(0);
  const [hasPreview, setHasPreview] = useState(false);

  useLayoutEffect(() => {
    const element = paragraph.current;
    if (!element) return;
    const measure = () => {
      const height = element.getBoundingClientRect().height;
      const lineHeight = parseFloat(getComputedStyle(element).lineHeight);
      setFullHeight(height);
      setHasPreview(height > lineHeight * 4 + 1);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [body]);

  return <li className="local-notice">
    <header>
      <strong>{title.length > 90 ? title.slice(0, 56) + '…' : title}</strong>
      <time dateTime={date.toISOString()}>{date.toLocaleString('zh-CN')}</time>
    </header>
    {body && <div className="local-notice-content" data-preview={hasPreview} data-expanded={expanded}>
      <div id={bodyId} ref={bodyRef} className="local-notice-body" role="region" aria-label="通知正文"
        tabIndex={expanded ? 0 : undefined} style={expanded ? { maxHeight: `min(${fullHeight}px, 22rem, 50dvh)` } : undefined}>
        <p ref={paragraph}>{body}</p>
      </div>
    </div>}
    {body && hasPreview && <button className="btn-sm ghost local-notice-toggle" type="button" aria-controls={bodyId}
      aria-expanded={expanded} onClick={() => {
        if (expanded && bodyRef.current) bodyRef.current.scrollTop = 0;
        setExpanded(!expanded);
      }}>
      {expanded ? '收起' : '展开全部'} <Icon name="chevron" />
    </button>}
  </li>;
}

export function SchedulePanel({ api, onHeartbeat, onTrace, onSession }: {
  api: Api; onHeartbeat: () => void; onTrace: (id: string) => void; onSession: (id: string) => void;
}) {
  const [jobs, setJobs] = useState<Job[]>([]);
  const [notice, setNotice] = useState('');
  const [edit, setEdit] = useState<Job>();
  const [showForm, setShowForm] = useState(false);
  const [historyJob, setHistoryJob] = useState<Job>();
  const [kind, setKind] = useState<'cron' | 'once'>('cron');
  const [notifications, setNotifications] = useState<{ id: string; createdAt: number; text: string }[]>([]);

  const [failure, setFailure] = useState('');
  const [confirmation, setConfirmation] = useState<{ text: string; run: () => Promise<void> }>();
  const [working, setWorking] = useState(false);
  const lock = useRef(false);
  const lifetime = useLifetime();

  const refresh = async (signal: AbortSignal) => {
    const [nextJobs, nextNotifications] = await Promise.all([
      api('/api/schedule', 'GET', undefined, signal),
      api('/api/notifications', 'GET', undefined, signal),
    ]);
    if (signal.aborted) return;
    setJobs(nextJobs);
    setNotifications(nextNotifications);
    setFailure('');
  };

  const run = async (operation: (signal: AbortSignal) => Promise<void>) => {
    if (lock.current) return;
    const { signal } = lifetime.current;
    lock.current = true;
    setWorking(true);
    setFailure('');
    setNotice('');
    setConfirmation(undefined);
    try {
      await operation(signal);
      if (!signal.aborted) await refresh(signal);
    } catch (error) {
      if (!signal.aborted) setFailure(errorMessage(error));
    } finally {
      lock.current = false;
      if (!signal.aborted) setWorking(false);
    }
  };

  useEffect(() => {
    const { signal } = lifetime.current;
    void refresh(signal).catch(error => { if (!signal.aborted) setFailure(errorMessage(error)); });
  }, [api]);

  const save = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const l2 = form.has('allowL2');
    const submit = () => run(async signal => {
      await api('/api/schedule', 'POST', {
        confirmL2: l2,
        job: {
          id: edit?.id,
          kind,
          name: field(form, 'name'),
          prompt: field(form, 'prompt'),
          timezone: field(form, 'timezone'),
          ...(kind === 'cron'
            ? { cron_expr: field(form, 'when') }
            : { next_run_at: offsetDateTime(field(form, 'when')) }),
          target_channel: field(form, 'channel'),
          requires_network: form.has('network'),
          allow_l2_approval: l2,
          urgency: field(form, 'urgency'),
          permission_ceiling: field(form, 'ceiling'),
          misfire_policy: field(form, 'misfire'),
          catchup_window_sec: Number(field(form, 'window')) * 60,
        },
      }, signal);
      if (signal.aborted) return;
      setEdit(undefined);
      setShowForm(false);
      setNotice('已保存任务');
    });
    if (l2) setConfirmation({ text: '允许此后台任务发起手机 L2 审批？', run: submit });
    else void submit();
  };

  const action = (job: Job, mode: 'pause' | 'resume' | 'delete') => run(async signal => {
    const path = jobPath(job);
    if (mode === 'resume') {
      const result = await api(path + '/resume', 'POST', undefined, signal);
      if (result?.resumed === false) throw new Error('未找到可恢复的任务');
    } else {
      const result = mode === 'pause'
        ? await api(path + '/pause', 'POST', undefined, signal)
        : await api(path, 'DELETE', undefined, signal);
      if (!result.paused && !result.removed) throw new Error('未找到可操作的任务');
    }
    if (!signal.aborted) setNotice({ pause: '已暂停', resume: '已恢复', delete: '已删除' }[mode]);
  });

  const runNow = (job: Job) => run(async signal => {
    try {
      await optionalApi(jobPath(job) + '/run', 'POST', undefined, signal);
      if (!signal.aborted) setNotice(`已提交运行 · ${job.name}`);
    } catch (error) {
      if (error instanceof ApiError && error.status === 404 && error.message !== '任务不存在') {
        throw new Error('当前网关尚不支持立即运行');
      }
      throw error;
    }
  });

  return (
    <div className="page-scroll">
      <div className="page-inner">
        <div className="page-banner">
          <p>配置 Cron 周期任务、一次性日程与后台巡检通知，支持断网补偿与权限上限控制。</p>
          <div className="row-actions">
            <button type="button" onClick={onHeartbeat}><Icon name="file" />编辑 HEARTBEAT.md</button>
            <button type="button" disabled={working} onClick={() => void run(async () => {})}>
              <Icon name="refresh" />
              刷新
            </button>
            <button
              type="button"
              className="primary"
              onClick={() => {
                setEdit(undefined);
                setKind('cron');
                setShowForm(true);
              }}
            >
              <Icon name="plus" />
              新建定时任务
            </button>
          </div>
        </div>

        {failure && <p className="error" role="alert">{failure}</p>}
        {notice && (
          <p className="turn-banner neutral" role="status">
            <Icon name="bell" />
            <span>{notice}</span>
          </p>
        )}

        {showForm && (
          <form
            className="operations-form form-card"
            key={edit?.id ?? 'new'}
            onSubmit={event => void save(event)}
          >
            <h3>{edit ? `编辑任务 · ${edit.name}` : '任务设置'}</h3>
            <fieldset>
              <legend>基本信息</legend>
              <label className="field">
                任务名
                <input name="name" autoFocus required defaultValue={edit?.name} placeholder="例如 晨间工作区巡检" />
              </label>
              <label className="field schedule-prompt">
                任务指令
                <textarea
                  name="prompt"
                  required
                  defaultValue={edit?.prompt}
                  placeholder="描述希望 PepsiDot 在触发时执行的检查或任务…"
                />
              </label>
            </fieldset>
            <fieldset>
              <legend>运行时间</legend>
              <label className="field">
                任务类型
                <select value={kind} onChange={event => setKind(event.target.value as typeof kind)}>
                  <option value="cron">Cron 周期</option>
                  <option value="once">一次性</option>
                </select>
              </label>
              <label className="field">
                {kind === 'cron' ? 'Cron 表达式' : '运行时间（浏览器时区）'}
                <input
                  name="when"
                  type={kind === 'once' ? 'datetime-local' : 'text'}
                  step={kind === 'once' ? 1 : undefined}
                  required
                  key={kind}
                  defaultValue={
                    kind === 'cron'
                      ? (edit?.cron_expr ?? '30 8 * * *')
                      : edit
                        ? localDateTime(edit.next_run_at)
                        : ''
                  }
                />
              </label>
              <label className="field">
                时区
                <input name="timezone" required defaultValue={edit?.timezone ?? 'Asia/Shanghai'} />
              </label>
            </fieldset>
            <fieldset>
              <legend>通知与权限</legend>
              <label className="field">
                通知渠道
                <select name="channel" defaultValue={edit?.target_channel ?? 'all_im'}>
                  <option value="all_im">全部手机端</option>
                  <option value="web">本地工作台</option>
                  <option value="feishu">飞书</option>
                  <option value="telegram">Telegram</option>
                </select>
              </label>
              <label className="field">
                通知级别
                <select name="urgency" defaultValue={edit?.urgency ?? 'normal'}>
                  <option value="normal">普通</option>
                  <option value="urgent">紧急</option>
                </select>
              </label>
              <label className="field">
                权限上限
                <select name="ceiling" defaultValue={edit?.permission_ceiling ?? 'L1'}>
                  <option value="L1">L0 与工作区 L1</option>
                  <option value="L0">L0 只读</option>
                </select>
              </label>
              <label className="check-field">
                <input type="checkbox" name="network" defaultChecked={Boolean(edit?.requires_network ?? 1)} />
                需要联网
              </label>
              <label className="check-field">
                <input type="checkbox" name="allowL2" defaultChecked={Boolean(edit?.allow_l2_approval)} />
                允许发起 L2 审批
              </label>
            </fieldset>
            <fieldset>
              <legend>错过运行时</legend>
              <label className="field">
                补偿策略
                <select name="misfire" defaultValue={edit?.misfire_policy ?? 'catchup_within_window'}>
                  <option value="catchup_within_window">窗口内补跑</option>
                  <option value="catchup_once">合并补跑一次</option>
                  <option value="skip">跳过</option>
                </select>
              </label>
              <label className="field">
                补偿窗口（分钟）
                <input
                  type="number"
                  name="window"
                  min={1}
                  required
                  defaultValue={(edit?.catchup_window_sec ?? 14400) / 60}
                />
              </label>
            </fieldset>
            <div className="dialog-actions">
              <button
                type="button"
                onClick={() => {
                  setEdit(undefined);
                  setShowForm(false);
                }}
              >
                {edit ? '退出编辑' : '取消'}
              </button>
              <button type="submit" className="primary" disabled={working}>
                {edit ? '保存任务' : '创建任务'}
              </button>
            </div>
          </form>
        )}

        <div className="schedule-grid">
          <section className="schedule-col">
            <h3 className="section-heading">
              <Icon name="clock" />
              任务列表
              <span className="pill neutral">{jobs.length}</span>
            </h3>
            {jobs.length > 0 ? (
              <ul className="memory-list">
                {jobs.map(job => (
                  <li key={job.id}>
                    <div className="item-heading job-heading">
                      <strong>{job.name}</strong>
                      <span className={`pill ${jobStates[job.status]?.tone ?? 'neutral'}`}>
                        {jobStates[job.status]?.label ?? job.status}
                      </span>
                    </div>
                    {job.prompt && <p className="muted">{job.prompt}</p>}
                    <div className="memory-actions">
                      <small className="job-schedule">
                        <span>
                          <Icon name="clock" />
                          <time>{new Date(job.next_run_at).toLocaleString('zh-CN', { timeZone: job.timezone })}</time>
                        </span>
                        <span className="job-timezone">{job.timezone}</span>
                        <span>
                          {job.kind === 'cron' ? (
                            <code>{job.cron_expr}</code>
                          ) : job.kind === 'once' ? (
                            '一次性'
                          ) : (
                            '心跳任务'
                          )}
                        </span>
                      </small>
                      <div className="row-actions">
                        <button type="button" onClick={() => setHistoryJob(job)}>执行记录</button>
                        <button type="button" disabled={working} onClick={() => void runNow(job)}>立即运行</button>
                        {job.kind !== 'heartbeat' && job.id !== 'consolidation' && <>
                          <button
                            type="button"
                            onClick={() => {
                              setEdit(job);
                              setKind(job.kind === 'once' ? 'once' : 'cron');
                              setShowForm(true);
                            }}
                          >
                            <Icon name="edit" />
                            编辑
                          </button>
                          {['active', 'waiting_network'].includes(job.status) && (
                            <button type="button" disabled={working} onClick={() => void action(job, 'pause')}>
                              <Icon name="pause" /> 暂停
                            </button>
                          )}
                          {job.status === 'paused' && (
                            <button type="button" disabled={working} onClick={() => void action(job, 'resume')}>启用/恢复</button>
                          )}
                          <button type="button" className="danger" disabled={working} onClick={() => setConfirmation({
                            text: `删除定时任务「${job.name}」？`,
                            run: () => action(job, 'delete'),
                          })}>
                            <Icon name="trash" />
                            删除
                          </button>
                        </>}
                      </div>
                    </div>
                    <small className="memory-meta">上次执行 {job.last_run_at == null ? '尚未执行' : <time dateTime={new Date(job.last_run_at).toISOString()}>
                      {new Date(job.last_run_at).toLocaleString('zh-CN', { timeZone: job.timezone })}
                    </time>}</small>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="panel-empty">暂无定时任务</p>
            )}
          </section>

          <section className="schedule-col">
            <h3 className="section-heading">
              <Icon name="bell" />
              本地通知
              <span className="pill neutral">{notifications.length}</span>
            </h3>
            {notifications.length > 0 ? (
              <ul className="memory-list">
                {notifications.map(item => (
                  <LocalNotice key={item.id} text={item.text} createdAt={item.createdAt} />
                ))}
              </ul>
            ) : (
              <p className="panel-empty">暂无通知</p>
            )}
          </section>
        </div>
        {historyJob && <RunHistory api={api} job={historyJob} close={() => setHistoryJob(undefined)}
          onTrace={onTrace} onSession={onSession} />}
        {confirmation && <Modal title="确认操作" icon="alert" tone="amber" close={() => setConfirmation(undefined)}>
          <p>{confirmation.text}</p>
          <footer className="dialog-actions">
            <button type="button" autoFocus onClick={() => setConfirmation(undefined)}>取消</button>
            <button type="button" className="primary" onClick={() => void confirmation.run()}>确认</button>
          </footer>
        </Modal>}
      </div>
    </div>
  );
}

function BudgetCard({ title, date, period }: { title: string; date: string; period: Report['day'] }) {
  const committed = period.spent + period.frozen;
  return (
    <article className="budget-card">
      <div className="item-heading">
        <h4>{title}</h4>
        <time>{date}</time>
      </div>
      <strong>{money(period.spent)}</strong>
      <div className="budget-meta">
        <span>冻结 {money(period.frozen)}</span>
        {period.cap !== undefined && <span>上限 ${period.cap.toFixed(2)}</span>}
      </div>
      {period.cap !== undefined && (
        <progress
          aria-label={title + '预算使用及冻结比例'}
          max={1}
          value={period.cap > 0 ? Math.min(committed / period.cap, 1) : Number(committed > 0)}
        />
      )}
    </article>
  );
}

export function TracePanel({ api, initialTurn }: { api: Api; initialTurn?: string }) {
  const [traces, setTraces] = useState<Trace[]>([]);
  const [budget, setBudget] = useState<Report>();
  const [detail, setDetail] = useState<Trace & { prompts: unknown[]; steps: unknown[]; memories: string[] }>();
  const [failure, setFailure] = useState('');
  const [selection, setSelection] = useState(initialTurn);
  const [refresh, setRefresh] = useState(0);
  const [query, setQuery] = useState('');
  const [loadingDetail, setLoadingDetail] = useState(false);
  const [detailError, setDetailError] = useState('');

  useEffect(() => {
    if (initialTurn) setSelection(initialTurn);
  }, [initialTurn]);

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    void Promise.all([
      api<Trace[]>('/api/traces', 'GET', undefined, signal),
      api<Report>('/api/budget', 'GET', undefined, signal),
    ]).then(([nextTraces, nextBudget]) => {
      if (signal.aborted) return;
      setTraces(nextTraces);
      setBudget(nextBudget);
      setFailure('');
      setSelection(current => current && (current === initialTurn || nextTraces.some(trace => trace.turn_id === current))
        ? current : nextTraces[0]?.turn_id);
    }).catch(error => { if (!signal.aborted) setFailure(errorMessage(error)); });
    return () => controller.abort();
  }, [api, refresh, initialTurn]);

  useEffect(() => {
    if (!selection) return;
    const controller = new AbortController();
    const { signal } = controller;
    setLoadingDetail(true);
    setDetailError('');
    void api('/api/traces/' + selection, 'GET', undefined, signal)
      .then(result => { if (!signal.aborted) setDetail(result); })
      .catch(error => { if (!signal.aborted) setDetailError(errorMessage(error)); })
      .finally(() => { if (!signal.aborted) setLoadingDetail(false); });
    return () => controller.abort();
  }, [api, selection, refresh]);

  const term = query.trim().toLowerCase();
  const filtered = traces.filter(trace =>
    [trace.session, trace.privacy, trace.slot, trace.session === 'main' ? '主会话' : '']
      .some(value => value.toLowerCase().includes(term)));
  const modelUsage = budget?.models.some(model =>
    model.inputTokens !== undefined || model.outputTokens !== undefined || model.cachedTokens !== undefined);

  return (
    <div className="page-scroll">
      <div className="page-inner">
        <div className="page-banner">
          <p>实时追踪模型路由成本、预算冻结状态与脱敏后的回合执行链路。</p>
          <button type="button" onClick={() => setRefresh(value => value + 1)}>
            <Icon name="refresh" />
            刷新数据
          </button>
        </div>

        {failure && (
          <p role="alert" className="error">
            {failure}
          </p>
        )}

        {budget && (
          <>
            <div className="item-heading">
              <h3 className="section-heading">
                <Icon name="cpu" />
                费用概览
              </h3>
              <span className="pill neutral">{budget.timezone}</span>
            </div>
            <div className="budget-grid">
              <BudgetCard title="今日支出" date={budget.date} period={budget.day} />
              <BudgetCard title="本月支出" date={budget.month} period={budget.monthly} />
            </div>

            <h3 className="section-heading">模型费用明细</h3>
            {budget.models.length > 0 ? (
              <div className="table-frame">
                <table>
                  <thead>
                    <tr>
                      <th scope="col">提供方 / 模型</th>
                      <th scope="col">请求数</th>
                      <th scope="col">费用</th>
                      {modelUsage && <th scope="col">Token 用量</th>}
                    </tr>
                  </thead>
                  <tbody>
                    {budget.models.map(model => (
                      <tr key={model.provider + '/' + model.model}>
                        <td>
                          <strong>{model.model}</strong>
                          <small>{model.provider}</small>
                        </td>
                        <td>{model.requests}</td>
                        <td>{money(model.usd)}</td>
                        {modelUsage && <td>
                          {model.inputTokens !== undefined && <small>输入 {model.inputTokens.toLocaleString()}</small>}
                          {model.outputTokens !== undefined && <small>输出 {model.outputTokens.toLocaleString()}</small>}
                          {model.cachedTokens !== undefined && <small>
                            缓存命中 {model.cachedTokens.toLocaleString()}
                            {!!model.inputTokens && ` (${(100 * model.cachedTokens / model.inputTokens).toFixed(1)}%)`}
                          </small>}
                        </td>}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : (
              <p className="panel-empty">暂无模型费用</p>
            )}
          </>
        )}

        <h3 className="section-heading">
          <Icon name="trace" />
          回合记录与回放
          <span className="pill neutral">{traces.length}</span>
        </h3>

        <div className="search-field trace-search"><Icon name="search" />
          <input aria-label="搜索 Trace" placeholder="按会话、隐私等级或模型槽搜索…" value={query} onChange={event => setQuery(event.target.value)} />
        </div>
        {filtered.length > 0 || (!term && selection) ? (
          <div className="trace-workspace">
            <ul className="trace-list">
              {filtered.map(trace => (
                <li key={trace.turn_id}>
                  <button
                    type="button"
                    aria-pressed={selection === trace.turn_id}
                    onClick={() => {
                      setFailure('');
                      setSelection(trace.turn_id);
                    }}
                  >
                    <span className="trace-row-top">
                      <span className={`icon-tile ${trace.privacy === 'PUBLIC' ? 'neutral' : 'vault'}`}>
                        <Icon name={trace.privacy === 'PUBLIC' ? 'trace' : 'lock'} />
                      </span>
                      <strong title={trace.session === 'main' ? '主会话' : trace.session}>{trace.session === 'main' ? '主会话' : trace.session}</strong>
                      <span className={`pill ${trace.privacy === 'PUBLIC' ? 'neutral' : 'vault'}`}>{trace.privacy}</span>
                    </span>
                    <span className="trace-row-meta">
                      <small>
                        {trace.slot} · {new Date(trace.created_at).toLocaleString('zh-CN')}
                      </small>
                      <span className="trace-badges">
                        <span className="pill green">{money(trace.total_usd)}</span>
                        <span className="pill neutral">{trace.duration_ms} ms</span>
                      </span>
                    </span>
                  </button>
                </li>
              ))}
            </ul>

            {loadingDetail ? <p role="status">正在加载回合记录…</p>
              : detailError ? <p className="error" role="alert">{detailError}</p>
                : detail && detail.turn_id === selection ? (
              <section className="trace-detail">
                <CopyButton label="复制 Trace" text={JSON.stringify(detail, null, 2)} />
                <section>
                  <h4>
                    <Icon name="memory" />
                    命中记忆
                  </h4>
                  <pre>{detail.memories.join('\n') || '无'}</pre>
                </section>
                <section>
                  <h4>
                    <Icon name="terminal" />
                    模型与上下文
                  </h4>
                  <pre>{JSON.stringify(detail.prompts, null, 2)}</pre>
                </section>
                <section>
                  <h4>
                    <Icon name="shield" />
                    工具与审批
                  </h4>
                  <pre>{JSON.stringify(detail.steps, null, 2)}</pre>
                </section>
              </section>
            ) : (
              <p className="panel-empty">从左侧选择一条回合记录以查看脱敏回放</p>
            )}
          </div>
        ) : (
          <p className="panel-empty">{term ? '暂无匹配的回合记录' : '暂无回合记录'}</p>
        )}
      </div>
    </div>
  );
}
