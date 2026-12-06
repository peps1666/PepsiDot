import { useEffect, useId, useRef, type ReactNode } from 'react';
import { Icon, type IconName } from '../icons.js';

export function Modal({
  title,
  icon,
  tone,
  close,
  children,
  wide = false,
}: {
  title: string;
  icon: IconName;
  tone?: 'amber' | 'vault' | 'green' | 'neutral';
  close: () => void;
  children: ReactNode;
  wide?: boolean;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  useEffect(() => {
    const node = dialog.current;
    if (node && !node.open) node.showModal();
  }, []);
  return (
    <dialog
      ref={dialog}
      aria-labelledby={titleId}
      className={wide ? 'wide' : ''}
      onCancel={event => {
        event.preventDefault();
        close();
      }}
    >
      <header className="dialog-header">
        <span className={`icon-tile${tone ? ` ${tone}` : ''}`}>
          <Icon name={icon} />
        </span>
        <h2 id={titleId}>{title}</h2>
        <button type="button" className="icon-button" onClick={close} aria-label="关闭">
          <Icon name="close" />
        </button>
      </header>
      <div className="dialog-body">{children}</div>
    </dialog>
  );
}
