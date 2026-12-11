import { createElement, useId, useMemo, useState, type ReactNode } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { Icon } from '../icons.js';
import { highlight } from '../lib/highlight.js';
import { CopyButton } from './copy-button.js';
import '../styles/dot-companion.css';

export type ArtifactItem = {
  id: string;
  title: string;
  language: string;
  content: string;
  kind: 'markdown' | 'code' | 'svg';
};

const svgDocument = /^(?:<\?xml[^?]*\?>\s*)?<svg(?=[\s/>])(?:[^<>]*\/>|[\s\S]*<\/svg\s*>)$/i;

export function extractArtifacts(markdown: string): ArtifactItem[] {
  const lines = markdown.replace(/\r\n?/g, '\n').split('\n');
  const artifacts: ArtifactItem[] = [];
  let prose = '';
  let proseStart = 0;
  const proseParts: string[] = [];

  function add(line: number, language: string, content: string, kind: ArtifactItem['kind']) {
    const title = kind === 'markdown'
      ? content.match(/^ {0,3}#{1,6}\s+(.+?)\s*#*\s*$/m)?.[1]?.slice(0, 100) ?? 'Markdown 文档'
      : kind === 'svg' ? 'SVG 图像' : language === 'text' ? '文本代码块' : `${language} 代码块`;
    artifacts.push({ id: line < 0 ? 'artifact-document' : `artifact-${line}`, title, language, content, kind });
  }

  function scanProse() {
    const svgBlocks = /^[ \t]*(?:<\?xml[^?]*\?>\s*)?<svg(?=[\s/>])(?:[^<>]*?\/>|[\s\S]*?<\/svg\s*>)[ \t]*(?=$|\n)/gim;
    for (const match of prose.matchAll(svgBlocks)) {
      const line = proseStart + prose.slice(0, match.index).split('\n').length - 1;
      add(line, 'svg', match[0].trim(), 'svg');
    }
    proseParts.push(prose.replace(svgBlocks, '').trim());
    prose = '';
  }

  for (let index = 0; index < lines.length; index++) {
    const opener = /^( {0,3})(`{3,}|~{3,})(.*)$/.exec(lines[index]);
    if (!opener || (opener[2][0] === '`' && opener[3].includes('`'))) {
      if (!prose) proseStart = index;
      prose += lines[index] + '\n';
      continue;
    }

    scanProse();
    const start = index;
    const fence = opener[2];
    const closing = new RegExp(`^ {0,3}${fence[0]}{${fence.length},}[ \t]*$`);
    const block: string[] = [];
    while (++index < lines.length && !closing.test(lines[index])) {
      const line = lines[index];
      const indent = line.match(/^ */)?.[0].length ?? 0;
      block.push(line.slice(Math.min(indent, opener[1].length)));
    }

    const content = block.join('\n').trimEnd();
    if (!content.trim()) continue;
    const info = opener[3].trim().split(/\s+/, 1)[0].toLowerCase();
    const language = /^[\w.+#-]{1,30}$/.test(info) ? info : 'text';
    if (svgDocument.test(content.trim())) add(start, 'svg', content.trim(), 'svg');
    else if (content.split('\n').length >= 6) {
      add(start, language, content, ['md', 'markdown'].includes(language) ? 'markdown' : 'code');
    }
  }
  scanProse();

  const documentProse = proseParts.filter(Boolean).join('\n');
  if (documentProse.length >= 800 || documentProse.split('\n').length >= 20) {
    add(-1, 'markdown', markdown.trim(), 'markdown');
  }
  return artifacts;
}

const codeExtensions: Readonly<Record<string, string>> = {
  js: 'js', javascript: 'js', jsx: 'jsx', ts: 'ts', typescript: 'ts', tsx: 'tsx',
  py: 'py', python: 'py', json: 'json', bash: 'sh', sh: 'sh', shell: 'sh',
  sql: 'sql', css: 'css', yaml: 'yaml', yml: 'yml',
};

const svgElements = new Set([
  'svg', 'g', 'defs', 'path', 'rect', 'circle', 'ellipse', 'line', 'polyline', 'polygon',
  'text', 'tspan', 'title', 'desc', 'linearGradient', 'radialGradient', 'stop', 'clipPath', 'mask',
]);
const svgAttributes: Readonly<Record<string, string>> = {
  viewBox: 'viewBox', preserveAspectRatio: 'preserveAspectRatio',
  width: 'width', height: 'height', d: 'd', points: 'points', x: 'x', y: 'y',
  x1: 'x1', y1: 'y1', x2: 'x2', y2: 'y2', cx: 'cx', cy: 'cy',
  r: 'r', rx: 'rx', ry: 'ry', fx: 'fx', fy: 'fy', dx: 'dx', dy: 'dy',
  transform: 'transform', opacity: 'opacity', 'fill-opacity': 'fillOpacity',
  'fill-rule': 'fillRule', 'clip-rule': 'clipRule', 'stroke-opacity': 'strokeOpacity',
  'stroke-width': 'strokeWidth', 'stroke-linecap': 'strokeLinecap', 'stroke-linejoin': 'strokeLinejoin',
  'stroke-miterlimit': 'strokeMiterlimit', 'stroke-dasharray': 'strokeDasharray',
  'stroke-dashoffset': 'strokeDashoffset', 'text-anchor': 'textAnchor', 'font-size': 'fontSize',
  'font-weight': 'fontWeight', 'dominant-baseline': 'dominantBaseline', gradientUnits: 'gradientUnits',
  gradientTransform: 'gradientTransform', spreadMethod: 'spreadMethod', offset: 'offset',
  'stop-opacity': 'stopOpacity', clipPathUnits: 'clipPathUnits', maskUnits: 'maskUnits',
  maskContentUnits: 'maskContentUnits',
};
const svgPaint: Readonly<Record<string, string>> = {
  fill: 'fill', stroke: 'stroke', 'stop-color': 'stopColor', 'clip-path': 'clipPath', mask: 'mask',
};

function svgImage(source: string, label: string, prefix: string): ReactNode {
  if (typeof document === 'undefined' || !svgDocument.test(source.trim()) || /<!\s*(?:doctype|entity)\b/i.test(source)) return null;
  const namespace = 'http://www.w3.org/2000/svg';
  const template = document.createElement('template');
  // Chromium reports inline-handler CSP violations even while parsing inert markup.
  // Remove those attributes before parsing; the drawing allowlist governs what reaches the live DOM.
  template.innerHTML = source.replace(/<[a-z][\w:-]*(?:"[^"]*"|'[^']*'|[^"'<>])*>/gi, tag =>
    tag.replace(/(\s+)([^\s=/>]+)(\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+))?/g,
      (attribute, _spacing: string, name: string) => /^on/i.test(name) ? '' : attribute));
  const root = template.content.firstElementChild;
  if (!root || root.localName !== 'svg' || root.namespaceURI !== namespace || root.nextElementSibling) return null;

  // Rebuild an inert drawing tree with geometry and presentation attributes only.
  function draw(element: Element, key: number, depth: number): ReactNode {
    const tag = element.localName;
    if (element.namespaceURI !== namespace || !svgElements.has(tag) || depth > 64) return null;
    const props: Record<string, string | number> = { key };
    for (const { name, value } of Array.from(element.attributes)) {
      if (name === 'id' && /^[\w.-]+$/.test(value)) props.id = prefix + value;
      if (Object.hasOwn(svgAttributes, name)) props[svgAttributes[name]] = value;
      if (Object.hasOwn(svgPaint, name)) {
        const reference = /^url\(#([\w.-]+)\)$/.exec(value.trim());
        if (reference) props[svgPaint[name]] = `url(#${prefix}${reference[1]})`;
        else if (/^(?:[a-z]+|#[\da-f]{3,8}|(?:rgba?|hsla?)\([\d\s,.%+/-]+\))$/i.test(value.trim())) {
          props[svgPaint[name]] = value;
        }
      }
    }
    if (depth === 0) Object.assign(props, { role: 'img', 'aria-label': label, className: 'dot-canvas__svg' });
    return createElement(tag, props, ...Array.from(element.childNodes, (child, index) => {
      if (child.nodeType === 1) return draw(child as Element, index, depth + 1);
      if ((child.nodeType === 3 || child.nodeType === 4) && ['text', 'tspan', 'title', 'desc'].includes(tag)) return child.nodeValue;
      return null;
    }));
  }
  return draw(root, 0, 0);
}

function downloadArtifact(artifact: ArtifactItem) {
  const { title, kind, language, content } = artifact;
  const safeTitle = title.replace(/[<>:"/\\|?*\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/g, '-')
    .trim().slice(0, 100).replace(/[. ]+$/, '');
  const extension = kind === 'markdown' ? 'md' : kind === 'svg' ? 'svg.txt'
    : Object.hasOwn(codeExtensions, language) ? codeExtensions[language] : 'txt';
  const url = URL.createObjectURL(new Blob([content], { type: 'text/plain;charset=utf-8' }));
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = `dot-${safeTitle || 'artifact'}.${extension}`;
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function ArtifactCanvas({ artifact, close }: { artifact: ArtifactItem; close: () => void }) {
  return <ArtifactPane key={artifact.id} artifact={artifact} close={close} />;
}

function ArtifactPane({ artifact, close }: { artifact: ArtifactItem; close: () => void }) {
  const [mode, setMode] = useState<'preview' | 'source'>('preview');
  const svgPrefix = 'dot-svg-' + useId().replace(/[^\w-]/g, '') + '-';
  const { title, language, content, kind } = artifact;
  const showCode = mode === 'source' || kind === 'code';
  const tokens = useMemo(() => showCode ? highlight(content, kind === 'svg' ? 'xml' : language) : [],
    [showCode, content, kind, language]);
  const drawing = useMemo(() => !showCode && kind === 'svg' ? svgImage(content, title, svgPrefix) : null,
    [showCode, kind, content, title, svgPrefix]);

  return (
    <aside className="dot-canvas" role="region" aria-label="画布预览">
      <header className="dot-canvas__header">
        <div className="dot-canvas__title">
          <h2>{title}</h2>
          <span className="dot-companion-badge">{language}</span>
        </div>
        <div className="dot-companion-actions" aria-label="画布操作" role="group">
          {kind !== 'code' && <>
            <button type="button" className="dot-companion-button" aria-pressed={mode === 'preview'} onClick={() => setMode('preview')}>预览</button>
            <button type="button" className="dot-companion-button" aria-pressed={mode === 'source'} onClick={() => setMode('source')}>源码</button>
          </>}
          <CopyButton text={content} className="dot-companion-button" />
          <button type="button" className="dot-companion-button" onClick={() => downloadArtifact(artifact)}><Icon name="download" />下载</button>
          <button type="button" className="dot-companion-button" onClick={close}><Icon name="close" />关闭</button>
        </div>
      </header>
      <div className="dot-canvas__body" tabIndex={0}>
        {showCode ? <pre className="dot-canvas__code"><code>{tokens.map((token, index) =>
          token.kind ? <span key={index} className={`syntax-${token.kind}`}>{token.text}</span> : token.text)}</code></pre>
          : kind === 'svg' ? drawing ?? <p className="dot-companion-status">无法预览此 SVG，可切换到源码查看。</p>
          : <div className="dot-canvas__markdown"><ReactMarkdown remarkPlugins={[remarkGfm]} skipHtml components={{
            a: ({ node, ...props }) => <a {...props} target="_blank" rel="noopener noreferrer" />,
            img: ({ alt }) => <span>{alt}</span>,
          }}>{content}</ReactMarkdown></div>}
      </div>
    </aside>
  );
}
