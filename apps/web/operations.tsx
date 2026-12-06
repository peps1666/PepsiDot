import { useEffect, useId, useLayoutEffect, useRef, useState, type FormEvent } from 'react';
import { Icon } from './icons.js';

export type Api = (path: string, method?: string, payload?: object) => Promise<any>;

type Job = {
  id: string;
  name: string;
  kind: 'cron' | 'once' | 'heartbeat';
  prompt: string;
  cron_expr?: string;
  next_run_at: number;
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
  models: { provider: string; model: string; usd: number; requests: number }[];
};

const field = (form: FormData, name: string) => String(form.get(name) ?? '');

const jobStates: Record<string, { label: string; tone: string }> = {
  active: { label: '已启用', tone: 'green' },
  paused: { label: '已暂停', tone: 'neutral' },
  waiting_network: { label: '等待联网', tone: 'amber' },
  completed: { label: '已完成', tone: 'green' },
};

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

export function SchedulePanel({ api }: { api: Api }) {
  const [jobs, setJobs] = useState<Job[]>([]);
  const [notice, setNotice] = useState('');
  const [edit, setEdit] = useState<Job>();
  const [showForm, setShowForm] = useState(false);
  const [kind, setKind] = useState<'cron' | 'once'>('cron');
  const [notifications, setNotifications] = useState<{ id: string; createdAt: number; text: string }[]>([]);

  const refresh = async () => {
    const [nextJobs, nextNotifications] = await Promise.all([api('/api/schedule'), api('/api/notifications')]);
    setJobs(nextJobs);
    setNotifications(nextNotifications);
  };

  const report = (error: unknown) => setNotice(error instanceof Error ? error.message : String(error));

  useEffect(() => {
    void refresh().catch(report);
  }, []);

  const save = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const l2 = form.has('allowL2');
    if (l2 && !window.confirm('确认此后台任务可以发起手机 L2 审批？')) return;
    try {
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
            : { next_run_at: Date.parse(field(form, 'when')) }),
          target_channel: field(form, 'channel'),
          requires_network: form.has('network'),
          allow_l2_approval: l2,
          urgency: field(form, 'urgency'),
          permission_ceiling: field(form, 'ceiling'),
          misfire_policy: field(form, 'misfire'),
          catchup_window_sec: Number(field(form, 'window')) * 60,
        },
      });
      setEdit(undefined);
      setShowForm(false);
      setNotice('已保存任务');
      await refresh();
    } catch (error) {
      report(error);
    }
  };

  const action = async (id: string, mode: 'pause' | 'delete') => {
    try {
      const result = await api(
        '/api/schedule/' + id + (mode === 'pause' ? '/pause' : ''),
        mode === 'pause' ? 'POST' : 'DELETE',
      );
      setNotice(
        result.paused || result.removed ? (mode === 'pause' ? '已暂停' : '已删除') : '未找到可操作的任务',
      );
      await refresh();
    } catch (error) {
      report(error);
    }
  };

  return (
    <div className="page-scroll">
      <div className="page-inner">
        <div className="page-banner">
          <p>配置 Cron 周期任务、一次性日程与后台巡检通知，支持断网补偿与权限上限控制。</p>
          <div className="row-actions">
            <button type="button" onClick={() => void refresh().catch(report)}>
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
                {kind === 'cron' ? 'Cron 表达式' : '时间（含时区）'}
                <input
                  name="when"
                  required
                  key={kind}
                  defaultValue={
                    kind === 'cron'
                      ? (edit?.cron_expr ?? '30 8 * * *')
                      : edit
                        ? new Date(edit.next_run_at).toISOString()
                        : ''
                  }
                  placeholder="2026-12-06T08:30:00+08:00"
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
              <button type="submit" className="primary">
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
                      {job.kind !== 'heartbeat' && job.id !== 'consolidation' && (
                        <div className="row-actions">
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
                          <button type="button" onClick={() => void action(job.id, 'pause')}>
                            <Icon name="pause" />
                            暂停
                          </button>
                          <button type="button" className="danger" onClick={() => void action(job.id, 'delete')}>
                            <Icon name="trash" />
                            删除
                          </button>
                        </div>
                      )}
                    </div>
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

export function TracePanel({ api }: { api: Api }) {
  const [traces, setTraces] = useState<Trace[]>([]);
  const [budget, setBudget] = useState<Report>();
  const [detail, setDetail] = useState<Trace & { prompts: unknown[]; steps: unknown[]; memories: string[] }>();
  const [failure, setFailure] = useState('');
  const [selection, setSelection] = useState<{ turnId: string }>();

  const load = () => {
    setFailure('');
    void Promise.all([api('/api/traces'), api('/api/budget')])
      .then(([nextTraces, nextBudget]: [Trace[], Report]) => {
        setTraces(nextTraces);
        setBudget(nextBudget);
        if (nextTraces.length > 0 && !selection) {
          setSelection({ turnId: nextTraces[0].turn_id });
        }
      })
      .catch(error => setFailure(error.message));
  };

  useEffect(() => {
    load();
  }, []);

  useEffect(() => {
    if (!selection) return;
    let active = true;
    void api('/api/traces/' + selection.turnId)
      .then(result => {
        if (active) setDetail(result);
      })
      .catch(error => {
        if (active) setFailure(error.message);
      });
    return () => {
      active = false;
    };
  }, [api, selection]);

  return (
    <div className="page-scroll">
      <div className="page-inner">
        <div className="page-banner">
          <p>实时追踪模型路由成本、预算冻结状态与脱敏后的回合执行链路。</p>
          <button type="button" onClick={load}>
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

        {traces.length > 0 ? (
          <div className="trace-workspace">
            <ul className="trace-list">
              {traces.map(trace => (
                <li key={trace.turn_id}>
                  <button
                    type="button"
                    aria-pressed={selection?.turnId === trace.turn_id}
                    onClick={() => {
                      setFailure('');
                      setSelection({ turnId: trace.turn_id });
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

            {detail && detail.turn_id === selection?.turnId ? (
              <section className="trace-detail">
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
          <p className="panel-empty">暂无回合记录</p>
        )}
      </div>
    </div>
  );
}
