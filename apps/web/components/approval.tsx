import { useEffect, useState } from 'react';
import type { Ticket } from '../../../packages/shared/protocol.js';
import { approvalStatuses, approvalStatusTone } from './chat-view.js';
import { Modal } from './modal.js';

function SkillReview({ input }: { input: { name?: string; warning?: string; diff?: string } }) {
  return (
    <>
      <p>{input.name}</p>
      {input.warning && <p className="error">{input.warning}</p>}
      <pre className="diff" aria-label="技能 Diff">
        {input.diff?.split('\n').map((line, index) => (
          <span
            key={index}
            className={line.startsWith('+') ? 'diff-add' : line.startsWith('-') ? 'diff-remove' : ''}
          >
            {line}
            {'\n'}
          </span>
        ))}
      </pre>
    </>
  );
}

export function Approval({
  ticket,
  close,
  commit,
}: {
  ticket: Ticket;
  close: () => void;
  commit: (selected: Record<string, string>) => Promise<void>;
}) {
  const [excluded, setExcluded] = useState<Set<string>>(() => new Set());
  const [now, setNow] = useState(Date.now);
  const selected = new Set(ticket.items.filter(item => item.status === 'PENDING' && !excluded.has(item.id)).map(item => item.id));
  const remaining = Math.max(0, Math.ceil((ticket.expiresAt - now) / 1000));
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  const save = async () => {
    if (saving || !remaining) return;
    setSaving(true);
    setError('');
    try {
      await commit(
        Object.fromEntries(
          ticket.items.filter(item => selected.has(item.id)).map(item => [item.id, item.hash]),
        ),
      );
      close();
    } catch (err) {
      setError(String(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal title="审批外部操作" icon="shield" tone="amber" close={close}>
      <p className="panel-intro">勾选允许执行的项目。提交后，其余项目将被拒绝。</p>
      <p className="muted">截止 <time dateTime={new Date(ticket.expiresAt).toISOString()}>{new Date(ticket.expiresAt).toLocaleString('zh-CN')}</time>
        {' · '}{remaining ? `剩余 ${remaining} 秒` : '已到期'}</p>
      <div className="approval-list">
        {ticket.items.map(item => (
          <div className="approval-item" key={item.id}>
            <label className="item-heading">
              <input
                type="checkbox"
                checked={selected.has(item.id)}
                disabled={item.status !== 'PENDING' || saving || !remaining}
                onChange={event => {
                  const next = new Set(excluded);
                  if (event.target.checked) next.delete(item.id);
                  else next.add(item.id);
                  setExcluded(next);
                }}
              />
              <strong>{item.name}</strong>
              <span className={`pill ${approvalStatusTone[item.status]}`}>
                {approvalStatuses[item.status]}
              </span>
            </label>
            <div className="approval-payload">
              {item.name === 'skill_save' ? (
                <SkillReview input={item.input as { name?: string; warning?: string; diff?: string }} />
              ) : (
                <pre>{JSON.stringify(item.input, null, 2)}</pre>
              )}
            </div>
          </div>
        ))}
      </div>
      {error && (
        <p role="alert" className="error">
          {error}
        </p>
      )}
      <footer className="dialog-actions">
        <button type="button" onClick={close} disabled={saving}>
          暂不处理
        </button>
        <button
          type="button"
          className={selected.size ? 'primary' : 'danger'}
          disabled={saving || !remaining}
          onClick={() => void save()}
        >
          {selected.size ? `批准 ${selected.size} 项` : '拒绝全部'}
        </button>
      </footer>
    </Modal>
  );
}
