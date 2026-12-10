import { useEffect, useState, type ReactNode } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { Icon } from '../icons.js';
import { useLifetime } from '../hooks/use-lifetime.js';
import { ApiError, errorMessage } from '../lib/api.js';
import { highlight } from '../lib/highlight.js';
import { optionalApi } from '../lib/optional-api.js';
import { Modal } from './modal.js';

type Entry = { name: string; path: string; directory: boolean; size: number; mtimeMs: number; privacy: string };
type Tree = { path: string; entries: Entry[] };
type Preview = Omit<Entry, 'name' | 'directory'> & { binary: boolean; content: string | null };
type TrashItem = { name: string; originalPath: string; size: number; deletedAt: string | number };

function useWorkspaceResource<T>(route: string, revision: number) {
  const [result, setResult] = useState<{ route: string; revision: number; data?: T; error?: string; unavailable?: boolean }>();
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    void optionalApi<T>(route, 'GET', undefined, signal)
      .then(data => { if (!signal.aborted) setResult({ route, revision, data }); })
      .catch(error => {
        if (!signal.aborted) setResult(error instanceof ApiError && error.status === 404
          ? { route, revision, unavailable: true } : { route, revision, error: errorMessage(error) });
      });
    return () => controller.abort();
  }, [route, revision]);
  return result?.route === route && result.revision === revision ? result : undefined;
}

function Resource<T>({ result, children, name }: {
  result: ReturnType<typeof useWorkspaceResource<T>>;
  children: (data: T) => ReactNode;
  name: string;
}) {
  if (result?.data !== undefined) return children(result.data);
  if (result?.error) return <p role="alert">{result.error}</p>;
  return <p className="muted" role="status">{result?.unavailable ? `${name}当前不可用。` : `正在读取${name}…`}</p>;
}

function fileSize(bytes: number) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function PrivacyBadge({ privacy }: { privacy: string }) {
  if (privacy !== 'STRICT_LOCAL' && privacy !== 'SENSITIVE') return null;
  return <span className={`pill ${privacy === 'STRICT_LOCAL' ? 'vault' : 'amber'}`}>
    <Icon name="lock" />{privacy}
  </span>;
}

function FilePreview({ path, revision, onReference }: { path: string; revision: number; onReference: (path: string) => void }) {
  const result = useWorkspaceResource<Preview>('/api/workspace/file?' + new URLSearchParams({ path }), revision);
  return <section className="workspace-file-preview" aria-label="文件预览">
    <Resource result={result} name="文件预览">{file => {
      const language = file.path.split('.').at(-1)?.toLowerCase() ?? '';
      return <>
        <div className="workspace-preview-heading">
          <div>
            <h3>{file.path}</h3>
            <div className="workspace-file-meta">
              <span>{fileSize(file.size)}</span>
              <time dateTime={new Date(file.mtimeMs).toISOString()}>{new Date(file.mtimeMs).toLocaleString()}</time>
              <PrivacyBadge privacy={file.privacy} />
            </div>
          </div>
          <button type="button" className="btn-sm" onClick={() => onReference(file.path)}>引用到对话</button>
        </div>
        {file.binary ? <p className="muted">二进制文件，只显示文件信息。</p>
          : file.content === null ? <p className="muted">此文件没有可预览的内容。</p>
          : ['md', 'markdown'].includes(language)
            ? <div className="workspace-markdown"><ReactMarkdown remarkPlugins={[remarkGfm]} skipHtml
                components={{
                  img: ({ alt }) => alt ? <span>{alt}</span> : null,
                  a: ({ children }) => <span>{children}</span>,
                }}>{file.content}</ReactMarkdown></div>
            : <pre className="workspace-code"><code>{highlight(file.content, language).map((token, index) =>
                <span key={index} className={token.kind && 'syntax-' + token.kind}>{token.text}</span>)}</code></pre>}
      </>;
    }}</Resource>
  </section>;
}

function FileBrowser({ revision, onReference }: { revision: number; onReference: (path: string) => void }) {
  const [directory, setDirectory] = useState('.');
  const [file, setFile] = useState<string>();
  const result = useWorkspaceResource<Tree>('/api/workspace/tree?' + new URLSearchParams({ path: directory }), revision);
  const parts = directory === '.' ? [] : directory.split(/[\\/]/).filter(Boolean);
  const browse = (path: string) => { setFile(undefined); setDirectory(path); };
  return <div className="workspace-browser">
    <nav className="workspace-breadcrumbs" aria-label="工作区路径">
      <button type="button" className="btn-sm ghost" aria-current={!parts.length ? 'location' : undefined} onClick={() => browse('.')}>工作区</button>
      {parts.map((part, index) => <span key={index}>
        <span aria-hidden="true">/</span>
        <button type="button" className="btn-sm ghost" aria-current={index === parts.length - 1 ? 'location' : undefined}
          onClick={() => browse(parts.slice(0, index + 1).join('/'))}>{part}</button>
      </span>)}
    </nav>
    <Resource result={result} name="工作区目录">{tree => {
      const entries = [...tree.entries].sort((a, b) => Number(b.directory) - Number(a.directory) || a.name.localeCompare(b.name));
      return entries.length ? <ul className="workspace-file-list" aria-label="目录内容">
        {entries.map(entry => <li key={entry.path}>
          <button type="button" aria-current={file === entry.path ? 'true' : undefined}
            onClick={() => entry.directory ? browse(entry.path) : setFile(entry.path)}>
            <Icon name={entry.directory ? 'folder' : 'file'} />
            <span className="workspace-entry-name">{entry.name}</span>
            <PrivacyBadge privacy={entry.privacy} />
            {!entry.directory && <small>{fileSize(entry.size)}</small>}
          </button>
        </li>)}
      </ul> : <p className="panel-empty">此目录为空。</p>;
    }}</Resource>
    {file && <FilePreview path={file} revision={revision} onReference={onReference} />}
  </div>;
}

function Trash({ revision }: { revision: number }) {
  const lifetime = useLifetime();
  const [restoring, setRestoring] = useState<string>();
  const [status, setStatus] = useState<{ name: string; text: string; error?: boolean }>();
  const [restores, setRestores] = useState(0);
  const result = useWorkspaceResource<{ items: TrashItem[] }>('/api/workspace/trash', revision + restores);
  const restore = async (item: TrashItem) => {
    setRestoring(item.name);
    setStatus(undefined);
    const { signal } = lifetime.current;
    try {
      const { path } = await optionalApi<{ path: string }>('/api/workspace/trash/' + encodeURIComponent(item.name) + '/restore', 'POST', undefined, signal);
      if (signal.aborted) return;
      setRestores(value => value + 1);
      setStatus({ name: item.name, text: `已恢复 ${path}` });
    } catch (error) {
      if (!signal.aborted) setStatus({ name: item.name, error: true, text: error instanceof ApiError && error.status === 409
        ? `目标已存在，无法恢复 ${item.originalPath}。` : errorMessage(error) });
    } finally {
      if (!signal.aborted) setRestoring(undefined);
    }
  };
  return <>
    {status && !status.error && <p className="muted" role="status">{status.text}</p>}
    <Resource result={result} name="工作区回收站">{({ items }) => items.length ? <ul className="workspace-trash-list" aria-label="回收站文件">
      {items.map(item => <li key={item.name}>
        <div className="workspace-trash-row">
          <div>
            <strong>{item.originalPath}</strong>
            <div className="workspace-file-meta">
              <span>{fileSize(item.size)}</span>
              <time dateTime={new Date(item.deletedAt).toISOString()}>{new Date(item.deletedAt).toLocaleString()}</time>
            </div>
          </div>
          <button type="button" className="btn-sm" disabled={restoring !== undefined} onClick={() => void restore(item)}>
            {restoring === item.name ? '正在恢复…' : '恢复'}
          </button>
        </div>
        {status?.error && status.name === item.name && <p className="workspace-restore-error" role="alert">{status.text}</p>}
      </li>)}
    </ul> : <p className="panel-empty">回收站为空。</p>}</Resource>
  </>;
}

export function WorkspaceDrawer({ revision, close, onReference }: {
  revision: number; close: () => void; onReference: (path: string) => void;
}) {
  const [tab, setTab] = useState<'files' | 'trash'>('files');
  return <Modal title="工作区文件" icon="folder" close={close}>
    <aside className="workspace-drawer" aria-label="工作区文件">
      <div className="studio-segments" role="group" aria-label="工作区文件视图">
        <button type="button" aria-pressed={tab === 'files'} onClick={() => setTab('files')}>文件浏览</button>
        <button type="button" aria-pressed={tab === 'trash'} onClick={() => setTab('trash')}>回收站</button>
      </div>
      {tab === 'files' ? <FileBrowser revision={revision} onReference={onReference} /> : <Trash revision={revision} />}
    </aside>
  </Modal>;
}
