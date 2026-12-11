import { Modal } from './modal.js';

const shortcuts = [
  ['Ctrl / Cmd + K', '打开或关闭命令面板'],
  ['Alt + F', '切换专注伴侣模式'],
  ['Enter', '发送消息'],
  ['Shift + Enter', '在消息中换行'],
  ['@', '引用工作区文件'],
  ['Ctrl / Cmd + S', '保存画像或技能'],
  ['Escape', '关闭弹窗或侧栏'],
  ['?', '打开快捷键帮助'],
] as const;

export function ShortcutsModal({ close }: { close: () => void }) {
  return <Modal title="键盘快捷键" icon="terminal" close={close}>
    <dl className="shortcut-list">
      {shortcuts.map(([key, action]) => <div key={key}>
        <dt><kbd>{key}</kbd></dt>
        <dd>{action}</dd>
      </div>)}
    </dl>
  </Modal>;
}
