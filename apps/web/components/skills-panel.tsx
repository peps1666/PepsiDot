import { useEffect, useRef, useState, type FormEvent } from 'react';
import { useLifetime } from '../hooks/use-lifetime.js';
import { Icon } from '../icons.js';
import { ApiError, errorMessage } from '../lib/api.js';
import { optionalApi } from '../lib/optional-api.js';
import { Modal } from './modal.js';

const route = '/api/skills';
const floors = ['PUBLIC', 'SENSITIVE', 'STRICT_LOCAL'] as const;
type SkillFields = { description: string; privacy_floor: typeof floors[number]; requires_network: boolean; body: string };
type SkillInfo = Omit<SkillFields, 'body'> & { name: string; builtin: boolean; updatedAt: number };
type Skill = SkillInfo & Pick<SkillFields, 'body'>;
type Draft = SkillFields & { name: string };
const empty: Draft = { name: '', description: '', privacy_floor: 'PUBLIC', requires_network: false, body: '' };

function failure(error: unknown, fallback: string) {
  return error instanceof ApiError && error.status === 404 ? fallback : errorMessage(error);
}

export function SkillsPanel({ onUse, onDirtyChange }: {
  onUse: (name: string) => void;
  onDirtyChange?: (dirty: boolean) => void;
}) {
  const lifetime = useLifetime();
  const editor = useRef<HTMLFormElement>(null);
  const dirtyObserver = useRef(onDirtyChange);
  const [skills, setSkills] = useState<SkillInfo[]>([]);
  const [query, setQuery] = useState('');
  const [selection, setSelection] = useState<{ name: string }>();
  const [loaded, setLoaded] = useState<Skill>();
  const [draft, setDraft] = useState<Draft>();
  const [busy, setBusy] = useState(false);
  const [available, setAvailable] = useState(false);
  const [listStatus, setListStatus] = useState('正在加载技能…');
  const [status, setStatus] = useState('');
  const [error, setError] = useState('');
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [pendingAction, setPendingAction] = useState<{ run: () => void }>();

  useEffect(() => {
    const { signal } = lifetime.current;
    void optionalApi<SkillInfo[]>(route, 'GET', undefined, signal).then(rows => {
      if (signal.aborted) return;
      setSkills(rows);
      setAvailable(true);
      setListStatus('');
    }).catch(err => {
      if (!signal.aborted) setListStatus(failure(err, '当前网关尚未提供技能管理。'));
    });
  }, [lifetime]);

  useEffect(() => {
    if (!selection) return;
    const controller = new AbortController();
    const { signal } = controller;
    void optionalApi<Skill>(route + '/' + encodeURIComponent(selection.name), 'GET', undefined, signal).then(skill => {
      if (signal.aborted) return;
      setLoaded(skill);
      setDraft(skill);
      setStatus('');
    }).catch(err => {
      if (signal.aborted) return;
      setStatus('');
      setError(failure(err, '找不到该技能，请重新打开技能库刷新列表。'));
    });
    return () => controller.abort();
  }, [selection]);

  const choose = (name?: string) => {
    if (name && (name === loaded?.name || (name === selection?.name && !error))) return;
    setSelection(name ? { name } : undefined);
    setLoaded(undefined);
    setDraft(name ? undefined : empty);
    setConfirmDelete(false);
    setError('');
    setStatus(name ? '正在读取技能…' : '');
  };

  const save = async (event: FormEvent) => {
    event.preventDefault();
    if (!draft || !dirty || busy || pendingAction) return;
    const { name, body, description, privacy_floor, requires_network } = draft;
    if (!/^[a-z0-9][a-z0-9-]{0,40}$/.test(name)) {
      setError('技能名称需为 1–41 个小写字母、数字或连字符，并以字母或数字开头。');
      return;
    }
    if (!loaded && skills.some(skill => skill.name === name)) {
      setError('该技能名已存在，请选择列表中的技能进行编辑。');
      return;
    }
    if (!description.trim() || description.length > 300) {
      setError('描述需为 1–300 个字符。');
      return;
    }
    if (!body.trim() || body.length > 16_000) {
      setError('Markdown 内容需为 1–16000 个字符。');
      return;
    }
    const { signal } = lifetime.current;
    setBusy(true);
    setError('');
    setStatus('');
    try {
      const skill = await optionalApi<Skill>(route + '/' + encodeURIComponent(name), 'PUT',
        { body, description, privacy_floor, requires_network }, signal);
      if (signal.aborted) return;
      setSkills(rows => rows.some(row => row.name === skill.name)
        ? rows.map(row => row.name === skill.name ? skill : row)
        : [...rows, skill]);
      setLoaded(skill);
      setDraft(skill);
      setConfirmDelete(false);
      setStatus('技能已保存。');
    } catch (err) {
      if (!signal.aborted) setError(failure(err, '当前网关无法保存该技能。'));
    } finally {
      if (!signal.aborted) setBusy(false);
    }
  };

  const remove = async () => {
    if (!loaded || loaded.builtin || busy) return;
    const { signal } = lifetime.current;
    const { name } = loaded;
    setBusy(true);
    setError('');
    setStatus('');
    try {
      await optionalApi(route + '/' + encodeURIComponent(name), 'DELETE', undefined, signal);
      if (signal.aborted) return;
      setSkills(rows => rows.filter(skill => skill.name !== name));
      setSelection(undefined);
      setLoaded(undefined);
      setDraft(undefined);
      setConfirmDelete(false);
      setStatus('技能已删除。');
    } catch (err) {
      if (!signal.aborted) setError(failure(err, '当前网关无法删除该技能。'));
    } finally {
      if (!signal.aborted) setBusy(false);
    }
  };

  const term = query.trim().toLowerCase();
  const matches = skills.filter(skill => `${skill.name} ${skill.description}`.toLowerCase().includes(term));
  const baseline = loaded ?? empty;
  const dirty = !!draft && (Object.keys(empty) as (keyof Draft)[]).some(key => draft[key] !== baseline[key]);

  useEffect(() => {
    dirtyObserver.current = onDirtyChange;
    onDirtyChange?.(dirty);
  }, [dirty, onDirtyChange]);
  useEffect(() => () => dirtyObserver.current?.(false), []);

  useEffect(() => {
    const shortcut = (event: KeyboardEvent) => {
      if (event.key.toLowerCase() !== 's' || !(event.ctrlKey || event.metaKey) || event.altKey ||
        event.shiftKey || event.isComposing || !editor.current || document.querySelector('dialog[open]')) return;
      event.preventDefault();
      editor.current.requestSubmit();
    };
    window.addEventListener('keydown', shortcut);
    return () => window.removeEventListener('keydown', shortcut);
  }, []);

  const change = (fields: Partial<Draft>) => {
    if (!draft) return;
    setDraft({ ...draft, ...fields });
    setStatus('');
    setError('');
  };

  const restore = () => {
    setDraft(baseline);
    setStatus('');
    setError('');
    setConfirmDelete(false);
  };

  const guard = (run: () => void) => {
    if (dirty) setPendingAction({ run });
    else run();
  };

  return (
    <div className="page-scroll">
      <section className="page-inner">
        <div className="panel-toolbar">
          <div className="search-field">
            <Icon name="search" />
            <input aria-label="搜索技能" placeholder="按名称或描述搜索" value={query}
              onChange={event => setQuery(event.target.value)} />
          </div>
          <button type="button" className="primary" disabled={!available || busy} onClick={() => guard(() => choose())}>
            <Icon name="plus" />新建技能
          </button>
        </div>
        {listStatus && <p className="panel-empty" role="status">{listStatus}</p>}
        {available && <div className="skills-layout">
          <div>
            <ul className="skills-list" aria-label="技能列表">
              {matches.map(skill => <li key={skill.name}>
                <button type="button" aria-pressed={skill.name === (loaded?.name ?? selection?.name)}
                  disabled={busy} onClick={() => {
                    if (skill.name !== loaded?.name) guard(() => choose(skill.name));
                  }}>
                  <strong>{skill.name}</strong>
                  <span className="skills-description">{skill.description}</span>
                  <span className="skill-badges">
                    <span className="pill neutral">{skill.builtin ? '内置' : '自定义'}</span>
                    <span className={`pill ${skill.privacy_floor === 'PUBLIC' ? 'neutral' : 'vault'}`}>{skill.privacy_floor}</span>
                    {skill.requires_network && <span className="pill neutral">联网</span>}
                  </span>
                </button>
              </li>)}
            </ul>
            {!matches.length && <p className="panel-empty">暂无匹配技能</p>}
          </div>
          <div className="skill-editor">
            {status && <p className="muted" role="status">{status}</p>}
            {error && <p className="error" role="alert">{error}</p>}
            {draft ? <form ref={editor} noValidate className="form-card" onSubmit={event => void save(event)}>
              <fieldset disabled={busy}>
                <div className="skill-editor-heading">
                  <h3>{loaded?.name ?? '新技能'}</h3>
                  {dirty && <span className="pill neutral">有未保存修改</span>}
                </div>
                {!loaded && <label className="field">
                  技能名称
                  <input required maxLength={41} value={draft.name}
                    onChange={event => change({ name: event.target.value })} />
                </label>}
                <label className="field">
                  描述
                  <input value={draft.description}
                    onChange={event => change({ description: event.target.value })} />
                </label>
                <label className="field">
                  最低隐私等级
                  <select value={draft.privacy_floor} onChange={event =>
                    change({ privacy_floor: event.target.value as Draft['privacy_floor'] })}>
                    {floors.map(floor => <option key={floor}>{floor}</option>)}
                  </select>
                </label>
                <label className="skill-network">
                  <input type="checkbox" checked={draft.requires_network}
                    onChange={event => change({ requires_network: event.target.checked })} />
                  需要联网
                </label>
                {draft.privacy_floor === 'STRICT_LOCAL' && draft.requires_network &&
                  <p className="turn-banner amber" role="status">仅本地回合无法启用需要联网的技能。</p>}
                <label className="field">
                  Markdown 内容
                  <textarea rows={12} value={draft.body}
                    onChange={event => change({ body: event.target.value })} />
                </label>
                <div className="skill-editor-actions">
                  <button type="submit" className="primary" disabled={!dirty}>保存技能</button>
                  {dirty && <button type="button" onClick={restore}>还原更改</button>}
                  {loaded && <button type="button" onClick={() => guard(() => onUse(loaded.name))}>在对话中使用</button>}
                  {loaded && !loaded.builtin && !confirmDelete &&
                    <button type="button" className="danger" onClick={() => setConfirmDelete(true)}>删除</button>}
                </div>
                {confirmDelete && <div className="skill-editor-actions">
                  <span>确认删除 {loaded?.name}？</span>
                  <button type="button" onClick={() => setConfirmDelete(false)}>取消</button>
                  <button type="button" className="danger" onClick={() => void remove()}>确认删除</button>
                </div>}
              </fieldset>
            </form> : !selection && !status && <p className="panel-empty">选择一项技能查看内容</p>}
          </div>
        </div>}
        {pendingAction && <Modal title="有未保存修改" icon="alert" tone="amber" close={() => setPendingAction(undefined)}>
          <p>继续将放弃当前技能的未保存修改。</p>
          <footer className="dialog-actions">
            <button type="button" autoFocus onClick={() => setPendingAction(undefined)}>继续编辑</button>
            <button type="button" className="danger" onClick={() => {
              setPendingAction(undefined);
              restore();
              pendingAction.run();
            }}>放弃修改</button>
          </footer>
        </Modal>}
      </section>
    </div>
  );
}
