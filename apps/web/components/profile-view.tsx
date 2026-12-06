import { useEffect, useState, type FormEvent } from 'react';
import { Icon } from '../icons.js';

export type ProfileName = 'SOUL.md' | 'USER.md';

const descriptions: Record<ProfileName, string> = {
  'SOUL.md': '定义 PepsiDot 的行为准则、回复风格与协作边界。保存后将在下一轮对话中自动生效。',
  'USER.md': '记录你的个人背景、常用技术栈与工作习惯，帮助智能体提供更贴合的本地协助。',
};

export function ProfileView({
  name,
  initialText,
  onSave,
}: {
  name: ProfileName;
  initialText: string;
  onSave: (name: ProfileName, text: string) => Promise<void>;
}) {
  const [text, setText] = useState(initialText);
  const [savedText, setSavedText] = useState(initialText);
  const [saving, setSaving] = useState(false);
  const [status, setStatus] = useState('');
  const [error, setError] = useState('');

  useEffect(() => {
    setText(initialText);
    setSavedText(initialText);
    setStatus('');
    setError('');
  }, [name, initialText]);

  const dirty = text !== savedText;

  const submit = async (event?: FormEvent) => {
    event?.preventDefault();
    if (saving) return;
    setSaving(true);
    setError('');
    setStatus('');
    try {
      await onSave(name, text);
      setSavedText(text);
      setStatus('已保存到本地画像，下一轮对话自动生效');
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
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
        <form className="profile-card" onSubmit={event => void submit(event)}>
          <div className="profile-card-bar">
            <div className="profile-meta">
              <span className={`pill ${dirty ? 'amber' : 'green'}`}>
                {dirty ? '未保存修改' : '已同步'}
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
                    setStatus('');
                  }}
                >
                  <Icon name="undo" />
                  还原更改
                </button>
              )}
              <button type="submit" className="primary btn-sm" disabled={saving || !dirty}>
                <Icon name="check" />
                {saving ? '保存中…' : '保存'}
              </button>
            </div>
          </div>
          <textarea
            className="profile-editor"
            aria-label={name + ' 内容'}
            value={text}
            onChange={event => {
              setText(event.target.value);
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
