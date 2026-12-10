import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { Icon } from '../icons.js';
import { Modal } from './modal.js';

export type Command = { id: string; label: string; detail?: string; keywords?: string; run: () => void };

function score(query: string, value: string) {
  const text = value.toLowerCase();
  if (text.startsWith(query)) return 0;
  if (text.includes(query)) return 1;
  let position = 0;
  for (const character of query) {
    if (character === ' ') continue;
    position = text.indexOf(character, position) + 1;
    if (!position) return Infinity;
  }
  return 2;
}

export function CommandPalette({ commands, close }: { commands: Command[]; close: () => void }) {
  const [query, setQuery] = useState('');
  const [selectedId, setSelectedId] = useState<string>();
  const input = useRef<HTMLInputElement>(null);
  useLayoutEffect(() => { input.current?.focus(); }, []);
  const listId = useId();
  const needle = query.trim().toLowerCase();
  const results = commands.map(command => ({ command, rank: score(needle, `${command.label} ${command.keywords ?? ''}`) }))
    .filter(result => Number.isFinite(result.rank)).sort((a, b) => a.rank - b.rank).map(result => result.command);
  const matched = selectedId ? results.findIndex(command => command.id === selectedId) : -1;
  const active = results.length ? (matched >= 0 ? matched : 0) : -1;
  const activeId = active >= 0 ? `${listId}-${active}` : undefined;
  useEffect(() => {
    if (activeId) document.getElementById(activeId)?.scrollIntoView({ block: 'nearest' });
  }, [activeId]);

  const execute = (command: Command) => {
    // Closing the dialog restores focus. Let the command set focus afterward.
    flushSync(close);
    command.run();
  };

  return <Modal title="命令面板" icon="search" close={close}>
    <div className="search-field command-search">
      <Icon name="search" />
      <input ref={input} role="combobox" aria-label="搜索命令" aria-autocomplete="list" aria-expanded={results.length > 0}
        aria-controls={listId} aria-activedescendant={activeId}
        placeholder="搜索会话、页面或操作…" value={query}
        onChange={event => { setQuery(event.target.value); setSelectedId(undefined); }}
        onKeyDown={event => {
          if (event.nativeEvent.isComposing || !results.length) return;
          if (event.key === 'Enter') {
            event.preventDefault();
            execute(results[active]);
          } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
            event.preventDefault();
            const next = (active + (event.key === 'ArrowDown' ? 1 : -1) + results.length) % results.length;
            setSelectedId(results[next].id);
          } else if (event.key === 'Home' || event.key === 'End') {
            event.preventDefault();
            setSelectedId(results[event.key === 'Home' ? 0 : results.length - 1].id);
          }
        }} />
    </div>
    <div className="command-results" id={listId} role="listbox" aria-label="命令结果">
      {results.map((command, index) => <button type="button" role="option" tabIndex={-1}
        aria-selected={index === active} id={`${listId}-${index}`} key={command.id}
        onMouseEnter={() => setSelectedId(command.id)}
        onMouseMove={() => { if (active !== index) setSelectedId(command.id); }}
        onClick={() => execute(command)}>
        <span>{command.label}</span>{command.detail && <small>{command.detail}</small>}
      </button>)}
    </div>
    {!results.length && <p className="panel-empty" role="status">没有匹配的命令</p>}
  </Modal>;
}
