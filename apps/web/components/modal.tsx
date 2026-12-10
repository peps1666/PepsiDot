import { useLayoutEffect, useId, useRef, type ReactNode } from 'react';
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
  const pressedBackdrop = useRef(false);
  const titleId = useId();
  useLayoutEffect(() => {
    const node = dialog.current;
    const previous = document.activeElement;
    if (node && !node.open) node.showModal();
    return () => {
      if (node?.open) node.close();
      if (previous instanceof HTMLElement && previous.isConnected) previous.focus({ preventScroll: true });
    };
  }, []);
  return (
    <dialog
      ref={dialog}
      aria-labelledby={titleId}
      className={wide ? 'wide' : ''}
      onPointerDown={event => {
        const rect = event.currentTarget.getBoundingClientRect();
        pressedBackdrop.current = event.target === event.currentTarget &&
          (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom);
      }}
      onClick={event => {
        if (!pressedBackdrop.current || event.target !== event.currentTarget) return;
        const rect = event.currentTarget.getBoundingClientRect();
        if (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom) close();
      }}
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
