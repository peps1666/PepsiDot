import { useEffect, useRef, useState } from 'react';
import { Icon } from '../icons.js';

export function CopyButton({ text, label = '复制', className = 'code-copy-btn' }: { text: string; label?: string; className?: string }) {
  const [status, setStatus] = useState('');
  const timeout = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; clearTimeout(timeout.current); };
  }, []);

  const copy = async () => {
    try {
      if (!navigator.clipboard) throw new Error('Clipboard API unavailable');
      await navigator.clipboard.writeText(text);
    } catch {
      if (!alive.current) return;
      const previous = document.activeElement;
      const input = document.createElement('textarea');
      input.value = text;
      input.readOnly = true;
      input.style.cssText = 'position:fixed;opacity:0;pointer-events:none';
      (previous?.closest('dialog[open]') ?? document.body).append(input);
      input.select();
      let copied = false;
      try { copied = document.execCommand('copy'); } catch { /* Clipboard can be disabled. */ }
      finally {
        input.remove();
        if (previous instanceof HTMLElement) previous.focus({ preventScroll: true });
      }
      announce(copied ? '已复制' : '复制失败');
      return;
    }
    if (alive.current) announce('已复制');
  };

  const announce = (message: string) => {
    clearTimeout(timeout.current);
    setStatus(message);
    timeout.current = setTimeout(() => setStatus(''), 1600);
  };

  return <button type="button" className={className} onClick={() => void copy()}>
    <Icon name={status === '已复制' ? 'check' : 'copy'} />
    {label}<span className="visually-hidden" role="status">{status}</span>
  </button>;
}
