import { useEffect, useState, type FormEvent } from 'react';
import { Icon } from '../icons.js';
import { api, errorMessage } from '../lib/api.js';
import { useLifetime } from '../hooks/use-lifetime.js';

export type ProfileName = 'SOUL.md' | 'USER.md';

const descriptions: Record<ProfileName, string> = {
  'SOUL.md': '定义 PepsiDot 的行为准则、回复风格与协作边界。保存后将在下一轮对话中自动生效。',
  'USER.md': '记录你的个人背景、常用技术栈与工作习惯，帮助智能体提供更贴合的本地协助。',
};

export function ProfileView({
  name,
  onDirty,
}: {
  name: ProfileName;
  onDirty: (dirty: boolean) => void;
}) {
  const lifetime = useLifetime();
  const [text, setText] = useState('');
  const [savedText, setSavedText] = useState('');
  const [loading, setLoading] = useState(true);
  const [loaded, setLoaded] = useState(false);
  const [saving, setSaving] = useState(false);
  const [status, setStatus] = useState('');
  const [error, setError] = useState('');

  useEffect(() => {
    const controller = new AbortController();
    void api<Partial<Record<ProfileName, string>>>('/api/profiles', 'GET', undefined, controller.signal)
      .then(profiles => {
        if (controller.signal.aborted) return;
        setText(profiles[name] ?? '');
        setSavedText(profiles[name] ?? '');
        setLoaded(true);
        setError('');
      })
      .catch(err => { if (!controller.signal.aborted) setError(errorMessage(err)); })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [name]);

  const dirty = text !== savedText;

  const submit = async (event?: FormEvent) => {
    event?.preventDefault();
    if (saving || !loaded || !dirty) return;
    const { signal } = lifetime.current;
    setSaving(true);
    setError('');
    setStatus('');
    try {
      await api('/api/profiles/' + name, 'PUT', { text }, signal);
      if (signal.aborted) return;
      setSavedText(text);
      onDirty(false);
      setStatus('已保存到本地画像，下一轮对话自动生效');
    } catch (err) {
      if (!signal.aborted) setError(errorMessage(err));
    } finally {
      if (!signal.aborted) setSaving(false);
    }
  };

  return (
    <div className="page-scroll">
      <div className="page-inner">
        <div className="page-banner">
          <p>{descriptions[name]}</p>
        </div>
        {error && (
          <p role="alert" className="error">
            {error}
          </p>
        )}
        {status && (
          <p role="status" className="turn-banner green">
            <Icon name="check" />
            <span>{status}</span>
          </p>
        )}
        {loading && <p role="status">正在加载画像…</p>}
        <form className="profile-card" aria-busy={loading} onSubmit={event => void submit(event)}>
          <div className="profile-card-bar">
            <div className="profile-meta">
              <span className={`pill ${dirty ? 'amber' : 'green'}`}>
                {loading ? '加载中' : dirty ? '未保存修改' : loaded ? '已同步' : '加载失败'}
              </span>
              <span>{text.length.toLocaleString()} / 24,000 字符</span>
            </div>
            <div className="row-actions">
              {dirty && (
                <button
                  type="button"
                  className="btn-sm"
                  disabled={saving}
                  onClick={() => {
                    setText(savedText);
                    onDirty(false);
                    setStatus('');
                  }}
                >
                  <Icon name="undo" />
                  还原更改
                </button>
              )}
              <button type="submit" className="primary btn-sm" disabled={saving || !dirty || !loaded}>
                <Icon name="check" />
                {saving ? '保存中…' : '保存'}
              </button>
            </div>
          </div>
          <textarea
            className="profile-editor"
            aria-label={name + ' 内容'}
            value={text}
            disabled={!loaded || saving}
            onChange={event => {
              setText(event.target.value);
              onDirty(event.target.value !== savedText);
              if (status) setStatus('');
            }}
            onKeyDown={event => {
              if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') {
                event.preventDefault();
                if (dirty) void submit();
              }
            }}
            maxLength={24_000}
            placeholder={`在这里编辑 ${name} 内容…`}
          />
        </form>
      </div>
    </div>
  );
}
