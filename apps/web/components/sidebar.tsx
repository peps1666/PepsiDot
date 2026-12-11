import type { MouseEvent } from 'react';
import type { SessionSummary } from '../../../packages/shared/protocol.js';
import { Icon } from '../icons.js';
import { DotOrb, type DotOrbState } from './dot-orb.js';
import type { ProfileName } from './profile-view.js';

export type View =
  | { kind: 'chat' }
  | { kind: 'today' }
  | { kind: 'chronicle' }
  | { kind: 'memory' }
  | { kind: 'skills' }
  | { kind: 'apps' }
  | { kind: 'schedule' }
  | { kind: 'trace' }
  | { kind: 'system' }
  | { kind: 'profile'; name: ProfileName };

export type Theme = 'light' | 'dark';

type Props = {
  theme: Theme;
  orbState: DotOrbState;
  focusMode: boolean;
  view: View;
  sessionKey: string;
  sessionInfo?: SessionSummary;
  recentSessions: SessionSummary[];
  filter: string;
  workspace: string;
  session: string;
  unreadMail: number;
  onTheme: () => void;
  onCloseMenu: () => void;
  onSession: (key: string) => void;
  onNew: () => void;
  onView: (view: View) => void;
  onWorkspace: () => void;
  onFilter: (filter: string) => void;
  onExportMarkdown: (event: MouseEvent<HTMLAnchorElement>) => void;
};

export function Sidebar({
  theme, orbState, focusMode, view, sessionKey, sessionInfo, recentSessions, filter, workspace, session, unreadMail,
  onTheme, onCloseMenu, onSession, onNew, onView, onWorkspace, onFilter, onExportMarkdown,
}: Props) {
  return <>
    <div className="sidebar-backdrop" onClick={() => onCloseMenu()} aria-hidden="true" />
    <aside className="sidebar" id="workbench-sidebar" inert={focusMode}>
      <div className="sidebar-header">
        <div className="brand">
          <DotOrb state={orbState} size="sm" />
          <span className="brand-text">
            <span className="brand-name">PepsiDot</span>
            <span className="brand-sub">本地工作台</span>
          </span>
        </div>
        <div className="sidebar-controls">
          <button
            type="button"
            className="icon-button"
            aria-label={theme === 'dark' ? '切换浅色主题' : '切换深色主题'}
            title={theme === 'dark' ? '切换浅色主题' : '切换深色主题'}
            onClick={onTheme}
          >
            <Icon name={theme === 'dark' ? 'sun' : 'moon'} />
          </button>
        </div>
      </div>

      <div className="sidebar-body">
        <section className="nav-section" aria-label="会话列表">
          <div className="nav-section-header">
            <span className="nav-label">会话</span>
          </div>
          <div className="session-list">
            {['main', ...new Set([
              ...(sessionKey === 'main' || sessionInfo?.kind === 'system' || sessionInfo?.archived ? [] : [sessionKey]),
              ...recentSessions.filter(item => item.id !== 'main' && !item.archived).slice(0, 7).map(item => item.id),
            ])].map(key => {
              const info = (key === sessionKey ? sessionInfo : undefined) ?? recentSessions.find(item => item.id === key);
              const isPrivate = key.startsWith('private-') || info?.privacy_mode === 'STRICT_LOCAL';
              const isActive = view.kind === 'chat' && sessionKey === key;
              return (
                <button
                  key={key}
                  type="button"
                  className={`nav-item${isPrivate ? ' session-private' : ''}${isActive ? ' nav-active' : ''}`}
                  onClick={() => onSession(key)}
                  title={key}
                >
                  <Icon name={isPrivate ? 'lock' : 'chat'} />
                  <span className="nav-item-label">{key === 'main' ? '主会话' : info?.title ?? key}</span>
                  {isPrivate && <small className="pill vault" aria-hidden="true">私密</small>}
                </button>
              );
            })}
          </div>
          <button
            type="button"
            className="new-session-btn"
            onClick={onNew}
          >
            <Icon name="plus" />
            新建会话
          </button>
        </section>

        <nav className="nav-section" aria-label="工作台工具">
          <div className="nav-section-header">
            <span className="nav-label">工作台</span>
          </div>
          <button type="button" className={`nav-item${view.kind === 'today' ? ' nav-active' : ''}`}
            onClick={() => onView({ kind: 'today' })}>
            <Icon name="sparkles" /><span className="nav-item-label">今日脉搏</span>
          </button>
          <button type="button" className={`nav-item${view.kind === 'chronicle' ? ' nav-active' : ''}`}
            onClick={() => onView({ kind: 'chronicle' })}>
            <Icon name="clock" /><span className="nav-item-label">时间轴</span>
          </button>
          <button type="button" className={`nav-item${view.kind === 'apps' ? ' nav-active' : ''}`}
            onClick={() => onView({ kind: 'apps' })}>
            <Icon name="folder" /><span className="nav-item-label">已连接应用</span>
            {unreadMail > 0 && <small className="pill amber" aria-hidden="true">{unreadMail}</small>}
          </button>
          <button
            type="button"
            className={`nav-item${view.kind === 'memory' ? ' nav-active' : ''}`}
            onClick={() => onView({ kind: 'memory' })}
          >
            <Icon name="memory" />
            <span className="nav-item-label">记忆宫殿</span>
          </button>
          <button type="button" className={`nav-item${view.kind === 'skills' ? ' nav-active' : ''}`}
            onClick={() => onView({ kind: 'skills' })}>
            <Icon name="file" /><span className="nav-item-label">技能库</span>
          </button>
          <button
            type="button"
            className={`nav-item${view.kind === 'schedule' ? ' nav-active' : ''}`}
            onClick={() => onView({ kind: 'schedule' })}
          >
            <Icon name="clock" />
            <span className="nav-item-label">定时任务</span>
          </button>
          <button
            type="button"
            className={`nav-item${view.kind === 'trace' ? ' nav-active' : ''}`}
            onClick={() => onView({ kind: 'trace' })}
          >
            <Icon name="trace" />
            <span className="nav-item-label">Trace 与费用</span>
          </button>
          <button type="button" className={`nav-item${view.kind === 'system' ? ' nav-active' : ''}`}
            onClick={() => onView({ kind: 'system' })}>
            <Icon name="shield" /><span className="nav-item-label">系统诊断</span>
          </button>
          <button type="button" className="nav-item" aria-haspopup="dialog" onClick={onWorkspace}>
            <Icon name="folder" /><span className="nav-item-label">工作区文件</span>
          </button>
        </nav>

        <nav className="nav-section" aria-label="智能体画像">
          <div className="nav-section-header">
            <span className="nav-label">画像</span>
          </div>
          {(['SOUL.md', 'USER.md', 'HEARTBEAT.md'] as const).map(name => (
            <button
              key={name}
              type="button"
              className={`nav-item${view.kind === 'profile' && view.name === name ? ' nav-active' : ''}`}
              onClick={() => { if (view.kind !== 'profile' || view.name !== name) onView({ kind: 'profile', name }); }}
            >
              <Icon name={name === 'USER.md' ? 'person' : name === 'HEARTBEAT.md' ? 'clock' : 'file'} />
              <span className="nav-item-label">{name}</span>
            </button>
          ))}
        </nav>

        <div className="side-bottom">
          <div className="search-field">
            <Icon name="search" />
            <input
              id="history"
              aria-label="查找会话记录"
              value={filter}
              onChange={event => onFilter(event.target.value)}
              placeholder="筛选当前会话…"
            />
            {filter && (
              <button
                type="button"
                className="icon-button"
                aria-label="清除搜索"
                onClick={() => onFilter('')}
              >
                <Icon name="close" />
              </button>
            )}
          </div>
          <div className="side-footer-links">
            <a className="btn-link transcript-link" href={session + '/transcript'} download>
              <Icon name="download" />
              导出会话记录
            </a>
            <a className="btn-link transcript-link" href={session + '/transcript?format=md'} download onClick={onExportMarkdown}>
              <Icon name="download" />
              导出 Markdown
            </a>
          </div>
          <div className="workspace-path" title={workspace || '等待连接'}>
            <Icon name="folder" />
            <code>{workspace || '等待连接'}</code>
          </div>
        </div>
      </div>
    </aside>
  </>;
}
