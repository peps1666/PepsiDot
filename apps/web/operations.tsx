import { useEffect, useState, type FormEvent } from 'react';

export type Api = (path: string, method?: string, payload?: object) => Promise<any>;
type Job = { id: string; name: string; kind: 'cron' | 'once' | 'heartbeat'; prompt: string; cron_expr?: string;
  next_run_at: number; status: string; timezone: string; target_channel: string; allow_l2_approval: number;
  requires_network: number; urgency: string; permission_ceiling: string; misfire_policy: string; catchup_window_sec: number; };
type Trace = { turn_id: string; session: string; privacy: string; slot: string; created_at: number; total_usd: number; duration_ms: number };
type Report = { timezone: string; date: string; month: string; day: { spent: number; frozen: number; cap?: number };
  monthly: Report['day']; models: { provider: string; model: string; usd: number; requests: number }[] };
const field = (form: FormData, name: string) => String(form.get(name) ?? '');

export function SchedulePanel({ api }: { api: Api }) {
  const [jobs, setJobs] = useState<Job[]>([]);
  const [notice, setNotice] = useState('');
  const [edit, setEdit] = useState<Job>();
  const [kind, setKind] = useState<'cron' | 'once'>('cron');
  const [notifications, setNotifications] = useState<{ id: string; createdAt: number; text: string }[]>([]);
  const refresh = async () => {
    const [jobs, notifications] = await Promise.all([api('/api/schedule'),api('/api/notifications')]);
    setJobs(jobs); setNotifications(notifications);
  };
  const report = (error: unknown) => setNotice(error instanceof Error ? error.message : String(error));
  useEffect(() => { void refresh().catch(report); }, []);
  const save = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const l2 = form.has('allowL2');
    if (l2 && !window.confirm('确认此后台任务可以发起手机 L2 审批？')) return;
    try {
      await api('/api/schedule', 'POST', { confirmL2: l2, job: {
        id: edit?.id, kind, name: field(form,'name'), prompt: field(form,'prompt'), timezone: field(form,'timezone'),
        ...(kind === 'cron' ? { cron_expr: field(form,'when') } : { next_run_at: Date.parse(field(form,'when')) }),
        target_channel: field(form,'channel'), requires_network: form.has('network'), allow_l2_approval: l2,
        urgency: field(form,'urgency'), permission_ceiling: field(form,'ceiling'), misfire_policy: field(form,'misfire'),
        catchup_window_sec: Number(field(form,'window')) * 60,
      } });
      setEdit(undefined); setNotice('已保存任务');
      await refresh();
    } catch (error) { report(error); }
  };
  const action = async (id: string, mode: 'pause' | 'delete') => {
    try {
      const result = await api('/api/schedule/' + id + (mode === 'pause' ? '/pause' : ''), mode === 'pause' ? 'POST' : 'DELETE');
      setNotice(result.paused || result.removed ? (mode === 'pause' ? '已暂停' : '已删除') : '未找到可操作的任务');
      await refresh();
    } catch (error) { report(error); }
  };
  return <>
    {notice && <p role="status">{notice}</p>}
    <form className="memory-form operations-form" key={edit?.id ?? 'new'} onSubmit={event => void save(event)}>
      <label>任务名<input name="name" required defaultValue={edit?.name} /></label>
      <label>任务类型<select value={kind} onChange={event => setKind(event.target.value as typeof kind)}>
        <option value="cron">Cron 周期</option><option value="once">一次性</option>
      </select></label>
      <label>{kind === 'cron' ? 'Cron 表达式' : '时间（含时区）'}
        <input name="when" required key={kind} defaultValue={kind === 'cron' ? edit?.cron_expr ?? '30 8 * * *' :
          edit ? new Date(edit.next_run_at).toISOString() : ''} placeholder="2026-12-06T08:30:00+08:00" />
      </label>
      <label>时区<input name="timezone" required defaultValue={edit?.timezone ?? 'Asia/Shanghai'} /></label>
      <label>通知渠道<select name="channel" defaultValue={edit?.target_channel ?? 'all_im'}>
        <option value="all_im">全部手机端</option><option value="web">本地工作台</option>
        <option value="feishu">飞书</option><option value="telegram">Telegram</option>
      </select></label>
      <label>通知级别<select name="urgency" defaultValue={edit?.urgency ?? 'normal'}>
        <option value="normal">普通</option><option value="urgent">紧急</option>
      </select></label>
      <label>权限上限<select name="ceiling" defaultValue={edit?.permission_ceiling ?? 'L1'}>
        <option value="L1">L0 与工作区 L1</option><option value="L0">L0 只读</option>
      </select></label>
      <label>补偿策略<select name="misfire" defaultValue={edit?.misfire_policy ?? 'catchup_within_window'}>
        <option value="catchup_within_window">窗口内补跑</option><option value="catchup_once">合并补跑一次</option>
        <option value="skip">跳过</option>
      </select></label>
      <label>补偿窗口（分钟）<input type="number" name="window" min={1} required defaultValue={(edit?.catchup_window_sec ?? 14400)/60} /></label>
      <label className="full-field">任务指令<textarea name="prompt" required defaultValue={edit?.prompt} /></label>
      <label><input type="checkbox" name="network" defaultChecked={Boolean(edit?.requires_network ?? 1)} />需要联网</label>
      <label><input type="checkbox" name="allowL2" defaultChecked={Boolean(edit?.allow_l2_approval)} />允许发起 L2 审批</label>
      <div className="dialog-actions">{edit && <button type="button" onClick={() => setEdit(undefined)}>退出编辑</button>}
        <button type="submit" className="primary">{edit ? '保存任务' : '创建任务'}</button>
      </div>
    </form>
    <ul className="memory-list">{jobs.map(job => <li key={job.id}>
      <p>{job.name} · {({ active: '已启用', paused: '已暂停', waiting_network: '等待联网', completed: '已完成' })[job.status] ?? job.status}</p>
      <div className="memory-actions"><small>{new Date(job.next_run_at).toLocaleString('zh-CN',{ timeZone:job.timezone })} · {job.timezone}</small>
        {job.kind !== 'heartbeat' && job.id !== 'consolidation' && <>
          <button onClick={() => { setEdit(job); setKind(job.kind === 'once' ? 'once' : 'cron'); }}>编辑</button>
          <button onClick={() => void action(job.id,'pause')}>暂停</button>
          <button onClick={() => void action(job.id,'delete')}>删除</button>
        </>}
      </div>
    </li>)}</ul>
    {notifications.length > 0 && <section><h3>本地通知</h3>
      <ul className="memory-list">{notifications.map(item => <li key={item.id}>{item.text}</li>)}</ul></section>}
  </>;
}

export function TracePanel({ api }: { api: Api }) {
  const [traces,setTraces] = useState<Trace[]>([]);
  const [budget,setBudget] = useState<Report>();
  const [detail,setDetail] = useState<(Trace & { prompts: unknown[]; steps: unknown[]; memories: string[] })>();
  const [failure,setFailure] = useState('');
  useEffect(() => {
    void Promise.all([api('/api/traces'), api('/api/budget')]).then(([traces,budget]) => {
      setTraces(traces); setBudget(budget);
    }).catch(error => setFailure(error.message));
  }, []);
  const report = (period: Report['day']) => `已用 $${period.spent.toFixed(4)} · 冻结 $${period.frozen.toFixed(4)}` +
    (period.cap === undefined ? '' : ` · 上限 $${period.cap.toFixed(2)}`);
  return <>
    {failure && <p role="alert" className="error">{failure}</p>}
    {budget && <section><h3>费用 · {budget.timezone}</h3>
      <p>{budget.date}　{report(budget.day)}</p><p>{budget.month}　{report(budget.monthly)}</p>
      <ul>{budget.models.map(model => <li key={model.provider + model.model}>
        {model.provider} / {model.model} · {model.requests} 次 · ${model.usd.toFixed(4)}</li>)}</ul>
    </section>}
    <ul className="memory-list trace-list">{traces.map(trace => <li key={trace.turn_id}>
      <button onClick={() => void api('/api/traces/' + trace.turn_id).then(setDetail).catch(error => setFailure(error.message))}>
        {trace.session} · {trace.slot} · {trace.privacy} · {new Date(trace.created_at).toLocaleString()}
      </button> <small>${trace.total_usd.toFixed(4)} · {trace.duration_ms} ms</small>
    </li>)}</ul>
    {detail && <section className="trace-detail"><h3>回合回放</h3>
      <h4>命中记忆</h4><pre>{detail.memories.join('\n') || '无'}</pre>
      <h4>模型与上下文</h4><pre>{JSON.stringify(detail.prompts,null,2)}</pre>
      <h4>工具与审批</h4><pre>{JSON.stringify(detail.steps,null,2)}</pre>
    </section>}
  </>;
}
