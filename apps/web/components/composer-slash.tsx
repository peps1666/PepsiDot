import { useId, useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react';

const commands = [
  { name: 'remember', description: '记住一条长期记忆' },
  { name: 'today', description: '打开今日脉搏' },
  { name: 'chronicle', description: '打开时间轴' },
  { name: 'private', description: '切换仅本地推理' },
  { name: 'focus', description: '切换专注伴侣模式' },
  { name: 'stop', description: '停止当前生成' },
] as const;

export type SlashCommand = typeof commands[number]['name'];

export function parseSlashCommand(draft: string) {
  const [, name, argument = ''] = /^\/([a-z]+)(?:\s+([\s\S]*))?$/i.exec(draft.trim()) ?? [];
  const command = commands.find(entry => entry.name === name?.toLowerCase());
  const args = argument.trim();
  if (command && (command.name === 'remember' ? !!args : !args)) return { name: command.name, args };
}

export function useSlashMenu(draft: string, select: (name: SlashCommand) => void) {
  const id = useId();
  const list = useRef<HTMLUListElement>(null);
  const [selection, setSelection] = useState({ draft: '', index: 0 });
  const [dismissed, setDismissed] = useState<string>();
  const matches = dismissed !== draft && !/[\r\n]/.test(draft) && /^\/[a-z]*$/i.test(draft)
    ? commands.filter(command => command.name.startsWith(draft.slice(1).toLowerCase())) : [];
  const index = selection.draft === draft ? selection.index : 0;
  const active = matches[index];
  useLayoutEffect(() => {
    if (active) list.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' });
  }, [active]);
  const choose = (name: SlashCommand) => {
    setDismissed('/' + name);
    select(name);
  };

  return {
    onChange: () => { setSelection({ draft: '', index: 0 }); setDismissed(undefined); },
    onBlur: () => setDismissed(draft),
    onFocus: () => setDismissed(undefined),
    controls: active ? id : undefined,
    activeDescendant: active ? `${id}-${active.name}` : undefined,
    handleKey(event: KeyboardEvent<HTMLTextAreaElement>) {
      if (!active || event.nativeEvent.isComposing || event.shiftKey || event.ctrlKey || event.metaKey || event.altKey) return false;
      switch (event.key) {
        case 'ArrowUp':
        case 'ArrowDown': {
          const step = event.key === 'ArrowUp' ? -1 : 1;
          setSelection({ draft, index: (index + step + matches.length) % matches.length });
          break;
        }
        case 'Enter':
        case 'Tab':
          choose(active.name);
          break;
        case 'Escape':
          setDismissed(draft);
          break;
        default:
          return false;
      }
      event.preventDefault();
      return true;
    },
    popover: active && (
      <div className="workspace-picker slash-picker">
        <ul id={id} ref={list} role="listbox" aria-label="快捷指令">
          {matches.map((command, option) => (
            <li key={command.name} id={`${id}-${command.name}`} role="option" aria-selected={index === option}
              onMouseDown={event => event.preventDefault()} onClick={() => choose(command.name)}>
              <code>/{command.name}</code>
              <span>{command.description}</span>
            </li>
          ))}
        </ul>
      </div>
    ),
  };
}
