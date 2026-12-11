import { chromium, expect as browserExpect } from '@playwright/test';
import { build } from 'vite';
import { expect, test, vi } from 'vitest';
import { extractArtifacts } from '../../apps/web/components/artifact-canvas.js';
import { speechRecognitionAvailable, speechSynthesisAvailable } from '../../apps/web/components/voice-controls.js';

test('extracts six-line CommonMark fences, respecting fence length, indentation and CRLF', () => {
  const markdown = ['开头', '  ````typescript filename=demo.ts', '  const x = 1;', '  ```', '  三', '  四', '  五', '  六', '  ````',
    '~~~text', 'short block', '~~~'].join('\r\n');
  expect(extractArtifacts(markdown)).toEqual([{
    id: 'artifact-1', title: 'typescript 代码块', language: 'typescript',
    content: 'const x = 1;\n```\n三\n四\n五\n六', kind: 'code',
  }]);
});

test('extracts SVG once from a fence and separately from standalone markup', () => {
  const raw = '<svg viewBox="0 0 8 8"><circle r="3" /></svg>';
  const empty = '<svg xmlns="http://www.w3.org/2000/svg" />';
  const result = extractArtifacts(`~~~xml\n${raw}\n~~~\n\n${empty}\n`);
  expect(result.map(({ kind, language, content }) => [kind, language, content]))
    .toEqual([['svg', 'svg', raw], ['svg', 'svg', empty]]);
  expect(new Set(result.map(item => item.id)).size).toBe(2);
  expect(extractArtifacts('行内 `<svg />` 示例')).toEqual([]);
});

test('recognizes long Markdown with embedded artifacts and skips short prose', () => {
  const document = ['# 工作计划', '', ...Array.from({ length: 20 }, (_, index) => `第 ${index + 1} 项安排。`)].join('\n');
  expect(extractArtifacts('短消息')).toEqual([]);
  expect(extractArtifacts(document)).toEqual([{
    id: 'artifact-document', title: '工作计划', language: 'markdown', content: document, kind: 'markdown',
  }]);
  expect(extractArtifacts(document + '\n\n<svg />').map(item => item.kind)).toEqual(['svg', 'markdown']);
});

test('speech detection works without a browser and recognizes the prefixed Web Speech API', () => {
  expect(speechRecognitionAvailable()).toBe(false);
  expect(speechSynthesisAvailable()).toBe(false);
  vi.stubGlobal('window', {
    SpeechRecognition: {},
    webkitSpeechRecognition: class {},
    speechSynthesis: { speak() {}, cancel() {} },
    SpeechSynthesisUtterance: class {},
  });
  try {
    expect(speechRecognitionAvailable()).toBe(true);
    expect(speechSynthesisAvailable()).toBe(true);
  } finally {
    vi.unstubAllGlobals();
  }
});

test('renders a CSP-compatible, inert SVG and exercises companion controls in Chromium', async () => {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink"
      viewBox="0 0 40 40" width="40" height="40" onload="window.svgExecuted = true">
    <script>window.svgExecuted = true</script>
    <foreignObject width="30" height="30"><div xmlns="http://www.w3.org/1999/xhtml">removed</div></foreignObject>
    <a xlink:href="javascript:window.svgExecuted=true"><text>removed</text></a>
    <defs><linearGradient id="a"><stop offset="0" stop-color="red" /></linearGradient></defs>
    <circle cx="20" cy="20" r="10" fill="url(#a)" onmouseover="window.svgExecuted=true"/>
    <rect width="5" height="5" fill="url(https://example.test/external.svg#color)" />
  </svg>`;
  const entryId = '\0dot-component-fixture';
  const entry = String.raw`
    import { createElement, Fragment } from 'react';
    import { createRoot } from 'react-dom/client';
    import { ArtifactCanvas } from '/apps/web/components/artifact-canvas.tsx';
    import { TodayPulse } from '/apps/web/components/today-pulse.tsx';
    import { ChroniclePanel } from '/apps/web/components/chronicle-panel.tsx';
    import { VoiceInputButton, ReadAloudButton, speechRecognitionAvailable, speechSynthesisAvailable } from '/apps/web/components/voice-controls.tsx';
    import '/apps/web/styles/tokens.css';
    const artifact = { id: 'svg', kind: 'svg', language: 'svg', title: '测试图', content: payload };
    window.voiceAvailability = [speechRecognitionAvailable(), speechSynthesisAvailable()];
    createRoot(document.getElementById('app')).render(createElement(Fragment, null,
      createElement(ArtifactCanvas, { artifact, close() {} }),
      createElement(TodayPulse, { orbState: 'vault', onPrompt() {}, onSelectSession() {} }),
      createElement(ChroniclePanel, {
        onDiscuss: prompt => { window.discussed = prompt; }, onSelectSession() {}, onFollowMail() {},
      }),
      createElement(VoiceInputButton, { onTranscript: text => { window.transcript = text; } }),
      createElement(ReadAloudButton, { text: '## 标题\n\n**正文**和[链接](https://example.com)' }),
    ));
  `;
  const result = await build({
    configFile: false,
    logLevel: 'silent',
    plugins: [{
      name: 'dot-component-fixture',
      resolveId(id) { if (id === 'dot-component-fixture') return entryId; },
      load(id) { if (id === entryId) return 'const payload = ' + JSON.stringify(svg) + ';\n' + entry; },
    }],
    build: { write: false, rollupOptions: { input: 'dot-component-fixture' } },
  });
  if (!('output' in result)) throw new Error('Expected a single fixture bundle.');
  const assets = new Map(result.output.map(file => [file.fileName, file]));
  const script = result.output.find(file => file.type === 'chunk' && file.isEntry)!;
  const styles = result.output.filter(file => file.fileName.endsWith('.css'))
    .map(file => `<link rel="stylesheet" href="/${file.fileName}">`).join('');
  const browser = await chromium.launch({
    channel: process.env.PEPSIDOT_BROWSER_CHANNEL ?? (process.platform === 'win32' ? 'msedge' : undefined),
    headless: true,
  });
  try {
    const page = await browser.newPage({ viewport: { width: 375, height: 740 }, reducedMotion: 'reduce' });
    const messages: string[] = [];
    page.on('console', message => {
      if (message.type() === 'error') messages.push(`${JSON.stringify(message.location())} ${message.text()}`);
    });
    page.on('pageerror', error => messages.push(error.message));
    await page.addInitScript(() => {
      class MockRecognition {
        lang = '';
        interimResults = true;
        continuous = true;
        onresult?: (result: { resultIndex: number; results: { transcript: string }[][] }) => void;
        onend?: () => void;
        start() {
          Object.assign(window, { recognitionOptions: [this.lang, this.interimResults, this.continuous] });
        }
        stop() {
          this.onresult?.({ resultIndex: 0, results: [[{ transcript: '测试转写' }]] });
          this.onend?.();
        }
        abort() {}
      }
      class MockUtterance extends EventTarget {
        constructor(public text: string) { super(); }
      }
      Object.defineProperties(window, {
        SpeechRecognition: { value: undefined },
        webkitSpeechRecognition: { value: MockRecognition },
        SpeechSynthesisUtterance: { value: MockUtterance },
        speechSynthesis: { value: {
          speak(utterance: MockUtterance) { Object.assign(window, { spoken: utterance.text }); },
          cancel() { Object.assign(window, { speechCanceled: true }); },
        } },
      });
    });
    await page.route('http://dot-components.test/**', async route => {
      const url = new URL(route.request().url());
      const path = url.pathname;
      if (path === '/api/chronicle' && url.searchParams.get('kind') === 'memory' && url.searchParams.get('q') === '月度') {
        await route.fulfill({ json: { days: 30, timezone: 'Asia/Shanghai', items: [{
          id: 'memory-1', kind: 'memory', subkind: 'fact', title: '月度计划',
          summary: '核对文档', privacy: 'PUBLIC', at: new Date(2024, 0, 4, 9, 2).getTime(),
        }] } });
        return;
      }
      if (path === '/') {
        await route.fulfill({
          contentType: 'text/html',
          headers: { 'Content-Security-Policy': "default-src 'self'; frame-ancestors 'none'; base-uri 'none'; object-src 'none'" },
          body: `<!DOCTYPE html><html lang="zh-CN"><meta charset="utf-8">${styles}<div id="app"></div>
            <script type="module" src="/${script.fileName}"></script></html>`,
        });
        return;
      }
      const asset = assets.get(path.slice(1));
      if (!asset) {
        await route.fulfill({ status: 404, json: { error: 'Missing fixture route' } });
        return;
      }
      await route.fulfill({
        contentType: path.endsWith('.css') ? 'text/css' : 'application/javascript',
        body: asset.type === 'chunk' ? asset.code : typeof asset.source === 'string' ? asset.source : Buffer.from(asset.source),
      });
    });

    await page.goto('http://dot-components.test/');
    const canvas = page.getByRole('region', { name: '画布预览' });
    const drawing = canvas.getByRole('img', { name: '测试图' });
    await browserExpect(drawing).toBeVisible();
    await browserExpect(drawing.locator('script, foreignObject, a, [onload], [onmouseover]')).toHaveCount(0);
    await browserExpect(drawing.locator('circle')).toHaveAttribute('fill', /^url\(#dot-svg-.+-a\)$/);
    await browserExpect(drawing.locator('rect')).not.toHaveAttribute('fill');
    expect(await page.evaluate(() => Reflect.get(window, 'svgExecuted'))).toBeUndefined();
    expect(messages).toEqual([]);
    await canvas.getByRole('button', { name: '源码' }).click();
    await browserExpect(canvas.locator('pre')).toContainText('window.svgExecuted');
    await browserExpect(canvas.locator('pre .syntax-tag').first()).toBeVisible();

    const presence = page.locator('.dot-orb__core');
    await browserExpect(presence).toHaveCSS('animation-name', 'none');
    const mic = page.getByRole('button', { name: '语音输入', exact: true });
    expect(await page.evaluate(() => Reflect.get(window, 'voiceAvailability'))).toEqual([true, true]);
    await mic.click();
    const stopMic = page.getByRole('button', { name: '停止语音输入' });
    await browserExpect(stopMic).toHaveAttribute('aria-pressed', 'true');
    await stopMic.click();
    await browserExpect(mic).toHaveAttribute('aria-pressed', 'false');
    expect(await page.evaluate(() => Reflect.get(window, 'recognitionOptions'))).toEqual(['zh-CN', false, false]);
    expect(await page.evaluate(() => Reflect.get(window, 'transcript'))).toBe('测试转写');
    await page.getByRole('button', { name: '朗读', exact: true }).click();
    await browserExpect(page.getByRole('button', { name: '停止朗读' })).toHaveAttribute('aria-pressed', 'true');
    expect(await page.evaluate(() => Reflect.get(window, 'spoken'))).toBe('标题 正文和链接');
    await page.getByRole('button', { name: '停止朗读' }).click();
    await browserExpect(page.getByRole('button', { name: '朗读', exact: true })).toHaveAttribute('aria-pressed', 'false');
    expect(await page.evaluate(() => Reflect.get(window, 'speechCanceled'))).toBe(true);

    await browserExpect(page.getByText('当前网关尚未提供时间轴。')).toBeVisible();
    await browserExpect(page.getByText('从一件想聊的小事开始吧。')).toBeVisible();
    const chronicle = page.getByRole('region', { name: '时间轴' });
    await chronicle.getByRole('button', { name: '记忆', exact: true }).click();
    await chronicle.getByRole('searchbox', { name: '搜索时间轴' }).fill('月度');
    await browserExpect(chronicle.getByRole('heading', { name: '01月04日' })).toBeVisible();
    await browserExpect(chronicle.locator('time')).toHaveText('09:02');
    await chronicle.getByRole('button', { name: '围绕此项聊聊' }).click();
    expect(await page.evaluate(() => Reflect.get(window, 'discussed'))).toContain('月度计划');
    expect(messages).toEqual([]);
  } finally {
    await browser.close();
  }
}, 30_000);
