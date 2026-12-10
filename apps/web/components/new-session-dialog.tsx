import { useRef, useState, type FormEvent } from 'react';
import type { SessionSummary } from '../../../packages/shared/protocol.js';
import { useLifetime } from '../hooks/use-lifetime.js';
import { Icon } from '../icons.js';
import { api, errorMessage } from '../lib/api.js';
import { Modal } from './modal.js';

export function NewSessionDialog({ initialPrivate = false, onClose, onCreated }: {
  initialPrivate?: boolean; onClose: () => void; onCreated: (session: SessionSummary) => void;
}) {
  const [title, setTitle] = useState('');
  const [privateSession, setPrivateSession] = useState(initialPrivate);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const lifetime = useLifetime();
  const lock = useRef(false);

  const close = () => { if (!lock.current) onClose(); };
  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (lock.current) return;
    const { signal } = lifetime.current;
    lock.current = true;
    setSaving(true);
    setError('');
    try {
      const created = await api<SessionSummary>('/api/sessions', 'POST', {
        title: title.trim() || undefined,
        privacy_mode: privateSession ? 'STRICT_LOCAL' : 'PUBLIC',
      }, signal);
      if (!signal.aborted) onCreated(created);
    } catch (err) {
      if (!signal.aborted) setError(errorMessage(err));
    } finally {
      lock.current = false;
      if (!signal.aborted) setSaving(false);
    }
  };

  return <Modal title="新建会话" icon="chat" close={close}>
    <form className="session-form" onSubmit={event => void submit(event)}>
      <label className="field">
        会话名称
        <input autoFocus maxLength={100} value={title} disabled={saving}
          onChange={event => setTitle(event.target.value)} placeholder="留空时根据首条消息生成" />
      </label>
      <div className="session-private-box">
        <label className="check-field">
          <input type="checkbox" checked={privateSession} disabled={saving}
            onChange={event => setPrivateSession(event.target.checked)} />
          <Icon name="lock" />
          <strong>私密会话</strong>
        </label>
        <small>全程使用本地模型，屏蔽外部联网工具。</small>
      </div>
      {error && <p role="alert" className="error">{error}</p>}
      <footer className="dialog-actions">
        <button type="button" disabled={saving} onClick={close}>取消</button>
        <button className="primary" type="submit" disabled={saving}>打开会话 <Icon name="arrow" /></button>
      </footer>
    </form>
  </Modal>;
}
