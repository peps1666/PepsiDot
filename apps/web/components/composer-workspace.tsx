import { useEffect, useId, useLayoutEffect, useRef, useState, type DragEvent, type KeyboardEvent, type RefObject } from 'react';
import { useLifetime } from '../hooks/use-lifetime.js';
import { Icon } from '../icons.js';
import { ApiError, errorMessage } from '../lib/api.js';
import { optionalApi } from '../lib/optional-api.js';

export const composerLimit = 24_000;
const fileLimit = 512 * 1024;

function mentionAt(text: string, caret: number) {
  const match = /(?:^|\s)@(\S*)$/.exec(text.slice(0, caret));
  if (!match) return;
  return {
    query: match[1],
    start: caret - match[1].length - 1,
    end: caret + (/^\S*/.exec(text.slice(caret))?.[0].length ?? 0),
  };
}

function fileReference(path: string) {
  const fence = '`'.repeat(Math.max(0, ...Array.from(path.matchAll(/`+/g), match => match[0].length)) + 1);
  const padding = /^(?:`|\s)|(?:`|\s)$/.test(path) ? ' ' : '';
  return fence + padding + path + padding + fence;
}

function unavailable(error: unknown, message: string) {
  return error instanceof ApiError && error.status === 404 ? message : errorMessage(error);
}

export function useComposerWorkspace(
  input: RefObject<HTMLTextAreaElement | null>,
  draft: string,
  setDraft: (text: string) => void,
  visible: boolean,
) {
  const lifetime = useLifetime();
  const listId = useId();
  const list = useRef<HTMLUListElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const nextCaret = useRef<number>(undefined);
  const uploadLock = useRef(false);
  const [caret, setCaret] = useState<number>();
  const [composing, setComposing] = useState(false);
  const [dismissed, setDismissed] = useState<string>();
  const [activeIndex, setActiveIndex] = useState(0);
  const [result, setResult] = useState<{ query: string; files: string[]; message: string }>();
  const [uploading, setUploading] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [uploadStatus, setUploadStatus] = useState<{ text: string; error?: boolean }>();
  const token = visible && caret !== undefined ? mentionAt(draft, caret) : undefined;
  const tokenKey = token ? `${token.start}:${token.query}` : undefined;
  const mention = !composing && tokenKey !== dismissed ? token : undefined;
  const query = mention?.query;
  const current = result?.query === query ? result : undefined;
  const files = result?.files ?? [];

  useEffect(() => {
    setActiveIndex(0);
    if (query === undefined) {
      setResult(undefined);
      return;
    }
    const controller = new AbortController();
    const { signal } = controller;
    const timer = setTimeout(() => {
      const params = new URLSearchParams({ q: query, limit: '12' });
      void optionalApi<{ files: string[] }>('/api/workspace/files?' + params, 'GET', undefined, signal)
        .then(({ files }) => {
          if (!signal.aborted) setResult({ query, files, message: files.length ? '' : '未找到匹配的文件。' });
        })
        .catch(error => {
          if (!signal.aborted) setResult({ query, files: [], message: unavailable(error, '当前网关尚未提供工作区文件搜索。') });
        });
    }, 150);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [query]);

  useLayoutEffect(() => {
    if (nextCaret.current === undefined) return;
    input.current?.setSelectionRange(nextCaret.current, nextCaret.current);
    nextCaret.current = undefined;
  }, [draft, input]);

  useEffect(() => {
    list.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' });
  }, [activeIndex, current]);

  useEffect(() => {
    if (!uploadStatus || uploadStatus.error) return;
    const timer = setTimeout(() => setUploadStatus(undefined), 5000);
    return () => clearTimeout(timer);
  }, [uploadStatus]);

  const readSelection = () => {
    const node = input.current;
    setCaret(node && node.selectionStart === node.selectionEnd ? node.selectionStart : undefined);
  };

  const insert = (path: string) => {
    if (!mention) return;
    const tail = draft.slice(mention.end);
    const reference = fileReference(path) + (/^\s/.test(tail) ? '' : ' ');
    const text = draft.slice(0, mention.start) + reference + tail;
    if (text.length > composerLimit) {
      setUploadStatus({ error: true, text: '草稿空间不足，无法插入此路径。' });
      setDismissed(tokenKey);
      return;
    }
    nextCaret.current = mention.start + reference.length;
    setDismissed(tokenKey);
    setDraft(text);
    input.current?.focus();
    setCaret(nextCaret.current);
  };

  const handleKey = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (!mention || event.nativeEvent.isComposing) return false;
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      setDismissed(tokenKey);
    } else if (current && files.length && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
      event.preventDefault();
      const step = event.key === 'ArrowDown' ? 1 : -1;
      setActiveIndex(index => (index + step + files.length) % files.length);
    } else if (current && files[activeIndex] && !event.shiftKey && (event.key === 'Enter' || event.key === 'Tab')) {
      event.preventDefault();
      insert(files[activeIndex]);
    } else {
      return false;
    }
    return true;
  };

  const upload = async (file: File) => {
    if (uploadLock.current) return;
    if (file.size === 0) {
      setUploadStatus({ error: true, text: '文件内容不能为空' });
      return;
    }
    if (file.size > fileLimit || /\.(?:pem|key|pfx|p12)$/i.test(file.name)) {
      setUploadStatus({ error: true, text: file.size > fileLimit
        ? '文件大小不能超过 512 KiB。' : '无法上传密钥或证书文件（.pem、.key、.pfx、.p12）。' });
      return;
    }
    const { signal } = lifetime.current;
    uploadLock.current = true;
    setUploading(true);
    setUploadStatus(undefined);
    try {
      const bytes = new Uint8Array(await file.arrayBuffer());
      const chunks: string[] = [];
      for (let offset = 0; offset < bytes.length; offset += 16_384) {
        chunks.push(String.fromCharCode(...bytes.subarray(offset, offset + 16_384)));
      }
      const { path } = await optionalApi<{ path: string }>('/api/workspace/inbox', 'POST',
        { filename: file.name, contentBase64: btoa(chunks.join('')) }, signal);
      if (signal.aborted || !input.current) return;
      const latest = input.current.value;
      const text = latest + (latest && !/\s$/.test(latest) ? '\n' : '') + '请查看文件 ' + fileReference(path) + ' ';
      if (text.length <= composerLimit) setDraft(text);
      setUploadStatus({ text: text.length <= composerLimit ? `已上传 ${path}` : `已上传 ${path}。草稿长度已达上限。` });
      setCaret(undefined);
    } catch (error) {
      if (!signal.aborted) setUploadStatus({ error: true, text: unavailable(error, '当前网关尚未提供工作区文件上传。') });
    } finally {
      uploadLock.current = false;
      if (!signal.aborted) setUploading(false);
    }
  };

  const fileDrag = (event: DragEvent) => event.dataTransfer.types.includes('Files');

  return {
    formProps: {
      'data-file-drop': dragging,
      onDragOver(event: DragEvent) {
        if (!fileDrag(event)) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = uploading ? 'none' : 'copy';
        setDragging(!uploading);
      },
      onDragLeave(event: DragEvent) {
        if (!(event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget))) setDragging(false);
      },
      onDrop(event: DragEvent) {
        if (!fileDrag(event)) return;
        event.preventDefault();
        setDragging(false);
        if (event.dataTransfer.files.length > 1) {
          setUploadStatus({ error: true, text: '请一次上传一个文件。' });
          return;
        }
        const file = event.dataTransfer.files.item(0);
        if (file) void upload(file);
      },
    },
    textareaProps: {
      'aria-controls': mention && files.length ? listId : undefined,
      'aria-activedescendant': mention && current && files[activeIndex] ? `${listId}-${activeIndex}` : undefined,
      onChange() { setDismissed(undefined); readSelection(); },
      onSelect: readSelection,
      onFocus: readSelection,
      onCompositionStart() { setComposing(true); },
      onCompositionEnd() { setComposing(false); readSelection(); },
      onBlur() { setCaret(undefined); },
    },
    composing,
    handleKey,
    picker: mention && (
      <div className="workspace-picker" onMouseDown={event => event.preventDefault()}>
        {files.length ? <ul ref={list} id={listId} role="listbox" aria-label="工作区文件" aria-busy={!current}>
          {files.map((path, index) => (
            <li key={path} id={`${listId}-${index}`} role="option" aria-selected={!!current && index === activeIndex}
              onClick={() => insert(path)}>
              <Icon name="file" /><span>{path}</span>
            </li>
          ))}
        </ul> : <p role="status">{result?.message ?? '正在查找工作区文件…'}</p>}
      </div>
    ),
    attachment: (
      <>
        <input ref={fileInput} type="file" hidden onChange={event => {
          const file = event.target.files?.item(0);
          event.target.value = '';
          if (file) void upload(file);
        }} />
        <button type="button" className="icon-button workspace-attach" aria-label="上传文件到工作区"
          title="上传文件到工作区" disabled={uploading} onClick={() => fileInput.current?.click()}>
          <Icon name="paperclip" />
        </button>
      </>
    ),
    feedback: uploading ? <p className="workspace-upload-status" role="status">正在上传文件…</p>
      : uploadStatus && <p className={`workspace-upload-status${uploadStatus.error ? ' error' : ''}`}
        role={uploadStatus.error ? 'alert' : 'status'}>{uploadStatus.text}</p>,
  };
}
