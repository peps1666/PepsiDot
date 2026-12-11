import '../styles/dot-companion.css';

export type DotOrbState = 'idle' | 'thinking' | 'streaming' | 'vault' | 'offline';

export function DotOrb({ state = 'idle', size = 'md', label }: {
  state?: DotOrbState;
  size?: 'sm' | 'md' | 'lg';
  label?: string;
}) {
  return (
    <span className={`dot-orb dot-orb--${size}`} data-state={state}
      role={label ? 'img' : undefined} aria-label={label} aria-hidden={!label}>
      <span className="dot-orb__halo" />
      <span className="dot-orb__orbit" />
      <span className="dot-orb__core" />
    </span>
  );
}
