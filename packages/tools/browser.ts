import { createServer } from 'node:http';
import { connect, type Socket } from 'node:net';
import type { Duplex } from 'node:stream';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium, type BrowserContext, type Page, type Route } from 'playwright';
import { z } from 'zod';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import type { Store } from '../memory/store.js';
import { externalContent } from '../shared/content.js';
import { define, type Meta, type ToolDefinition } from './tools.js';
import { publicHttps } from './web.js';

const submit = z.object({ button: z.string().min(1), fields: z.array(z.object({
  selector: z.string().min(1), value: z.string().max(2000),
})).max(20).default([]) });
const browserTool = (tool: ToolDefinition) => Object.assign(tool, { browser: true });

export type BrowserFixture = { channel?: string; origin: string; route: (route: Route) => Promise<void> };

export class BrowserSandbox {
  private started?: Promise<BrowserContext>;
  private closing = false;
  private creating = new Map<string, Promise<Page>>();
  private pageQueue: Promise<unknown> = Promise.resolve();
  private pages = new Map<string, Page>();
  private writable = new Set<Page>();
  private active = new WeakMap<Page,Meta>();
  private sockets = new Set<Duplex>();
  private proxy = createServer((_request, response) => { response.writeHead(403).end(); });

  constructor(private profile: string, private store: Store, private fixture?: BrowserFixture) {
    this.proxy.on('connect', async (request, socket, head) => {
      const client = socket as Socket;
      this.sockets.add(client);
      client.once('close', () => this.sockets.delete(client));
      client.setTimeout(8_000, () => client.destroy());
      client.on('error', () => client.destroy());
      try {
        const { address } = await publicHttps('https://' + request.url);
        if (client.destroyed) return;
        const upstream = connect(443, address);
        this.sockets.add(upstream);
        upstream.setTimeout(8_000, () => upstream.destroy());
        const close = () => {
          client.destroy();
          upstream.destroy();
          this.sockets.delete(client);
          this.sockets.delete(upstream);
        };
        client.once('close', close);
        upstream.once('close', close);
        upstream.on('error', close);
        upstream.on('connect', () => {
          client.setTimeout(30_000);
          upstream.setTimeout(30_000);
          client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
          if (head.length) upstream.write(head);
          upstream.pipe(client).pipe(upstream);
        });
      } catch { client.destroy(); }
    });
  }

  private async start() {
    if (!this.proxy.listening) {
      this.proxy.listen(0, '127.0.0.1');
      await once(this.proxy, 'listening');
    }
    const address = this.proxy.address();
    if (!address || typeof address === 'string') throw new Error('浏览器代理未启动');
    const context = await chromium.launchPersistentContext(this.profile, {
      channel: this.fixture?.channel ?? process.env.PEPSIDOT_BROWSER_CHANNEL,
      headless: !!this.fixture, serviceWorkers: 'block', acceptDownloads: false,
      proxy: { server: 'http://127.0.0.1:' + address.port },
      args: ['--proxy-bypass-list=<-loopback>', '--disable-quic'],
    });
    const started = this.started;
    context.once('close', () => {
      if (this.started !== started) return;
      this.started = undefined;
      this.pages.clear();
      this.writable.clear();
    });
    context.setDefaultTimeout(12_000);
    await context.routeWebSocket('**/*', socket => socket.close());
    await context.route('**/*', async route => {
      const request = route.request();
      try {
        const url = new URL(request.url());
        const page = request.frame().page();
        const meta = this.active.get(page);
        const readOnly = ['GET', 'HEAD', 'OPTIONS'].includes(request.method());
        const allowed = () => meta && this.active.get(page) === meta && !meta.signal.aborted &&
          !meta.scope.localOnly && meta.scope.privacy !== 'STRICT_LOCAL' && (readOnly || this.writable.has(page));
        let blocked = !allowed() || url.protocol !== 'https:';
        if (!blocked && url.origin !== this.fixture?.origin) {
          try { await publicHttps(url.href); }
          catch { blocked = true; }
        }
        blocked ||= !allowed();
        if (meta) {
          this.store.audit(meta.scope.turn,'web',url.host,meta.scope.privacy,blocked ? 0 :
            Buffer.byteLength(request.method()+' '+url.host+url.pathname+url.search)+(request.postDataBuffer()?.length ?? 0),!!blocked);
        }
        if (blocked) return await route.abort();
        if (url.origin === this.fixture?.origin) return await this.fixture.route(route);
        await route.continue();
      } catch { await route.abort().catch(() => {}); }
    });
    return context;
  }

  private async page(meta: Meta, create = false) {
    meta.signal.throwIfAborted();
    const session = meta.scope.session ?? meta.scope.turn;
    const prior = this.pages.get(session);
    if (prior && !prior.isClosed()) {
      this.pages.delete(session);
      this.pages.set(session, prior);
      return prior;
    }
    if (!create) throw new Error('请先打开网页');
    if (this.closing) throw new Error('浏览器已关闭');
    let pending = this.creating.get(session);
    if (!pending) {
      this.started ??= this.start().catch(async error => {
        await this.stopProxy();
        this.started = undefined;
        throw error;
      });
      const started = this.started;
      pending = this.pageQueue.then(async () => {
        const context = await started;
        if (this.closing) throw new Error('浏览器已关闭');
        if (this.pages.size >= 8) {
          const oldest = [...this.pages.values()].find(page => !this.active.has(page));
          if (!oldest) throw new Error('浏览器页面均在使用中');
          await oldest.close();
        }
        const page = await context.newPage();
        if (this.started !== started || this.closing || page.isClosed()) {
          await page.close().catch(() => {});
          throw new Error('浏览器页面已关闭');
        }
        this.pages.set(session, page);
        page.once('close', () => {
          if (this.pages.get(session) === page) this.pages.delete(session);
          this.writable.delete(page);
        });
        return page;
      }).finally(() => this.creating.delete(session));
      this.pageQueue = pending.catch(() => {});
      this.creating.set(session, pending);
    }
    const page = await pending;
    meta.signal.throwIfAborted();
    return page;
  }

  private async observe(page:Page, meta:Meta, run:()=>Promise<string>) {
    if (this.active.has(page)) throw new Error('浏览器页面正在处理其他操作');
    this.active.set(page,meta);
    try { return await run(); }
    finally { this.active.delete(page); }
  }

  private async snapshot(page: Page, meta: Meta) {
    meta.signal.throwIfAborted();
    if (new URL(page.url()).protocol !== 'https:') throw new Error('只支持公开 HTTPS 网页');
    const title = await page.title();
    const tree = await page.locator('body').ariaSnapshot();
    const url = new URL(page.url());
    const signal = title + ' ' + url.hostname + url.pathname + ' ' + tree;
    let reason: string | undefined;
    if (await page.locator('input[type=password]').count() ||
      /(?:\b(?:login|sign[ -]?in|log[ -]?in)\b|登录|登入)/i.test(title + ' ' + url.pathname)) reason = '登录';
    if (/captcha|人机验证|验证码|verify (?:you are|that you are) human/i.test(signal) ||
      await page.locator('iframe[src*="captcha"], iframe[src*="turnstile"]').count()) reason = '验证码';
    if (/\b(?:checkout|payment|pay now)\b|支付|结账/i.test(title + ' ' + url.hostname + url.pathname) ||
      await page.locator('[autocomplete^="cc-"]').count()) reason = '支付';
    meta.signal.throwIfAborted();
    if (reason) {
      meta.browserHandoff?.(reason, url.origin + url.pathname);
      return 'BROWSER_HANDOFF：请在隔离浏览器中手动处理' + reason;
    }
    return externalContent(title + '\n' + url.toString() + '\n' + tree.slice(0, 16000));
  }

  tools() {
    const actions = {
      browser_open: browserTool(define('在隔离浏览器中打开公开 HTTPS 网页', z.object({url:z.url()}), 'L0', false,
        async ({ url }, meta) => {
          if (new URL(url).origin !== this.fixture?.origin) await publicHttps(url);
          const page = await this.page(meta, true);
          return this.observe(page,meta,async ()=>{
            await page.goto(url,{waitUntil:'domcontentloaded',timeout:12_000});
            return this.snapshot(page,meta);
          });
        })),
      browser_snapshot: browserTool(define('获取当前隔离浏览器的无障碍快照', z.object({}), 'L0', false,
        async (_,meta) => {
          const page = await this.page(meta);
          return this.observe(page,meta,()=>this.snapshot(page,meta));
        })),
      browser_submit: Object.assign(browserTool(define('提交当前网页的表单，需要一次 L2 审批', submit, 'L2', false,
        async ({button,fields}, meta) => {
          const page = await this.page(meta);
          return this.observe(page,meta,async ()=>{
            const snapshot = await this.snapshot(page,meta);
            if (snapshot.startsWith('BROWSER_HANDOFF')) return snapshot;
            this.writable.add(page);
            try {
              for (const {selector,value} of fields) {
                meta.signal.throwIfAborted();
                await page.locator(selector).fill(value);
              }
              meta.signal.throwIfAborted();
              await page.locator(button).click();
              await delay(200, undefined, { signal: meta.signal });
              await page.waitForLoadState('networkidle', { timeout: 1_000 }).catch(() => {});
              return await this.snapshot(page,meta);
            } finally { this.writable.delete(page); }
          });
        })), {
          approvalInput: (input: Record<string,unknown>, meta?: Meta) => {
            const page = meta && this.pages.get(meta.scope.session ?? meta.scope.turn);
            if (!page || page.isClosed()) throw new Error('请先打开网页');
            return { ...input, url: page.url() };
          },
        }),
    };
    return Object.fromEntries(Object.entries(actions).map(([name,tool]) => [name,{
      ...tool, run: (input:Record<string,unknown>,meta:Meta) => this.call(name,tool,input,meta),
    }]));
  }

  private async call(name:string, tool:ToolDefinition, input:Record<string,unknown>, meta:Meta) {
    if (meta.scope.privacy === 'STRICT_LOCAL' || meta.scope.localOnly) throw new Error('当前回合已禁用联网浏览器');
    const server = new Server({name:'pepsidot-playwright',version:'1.0.0'},{capabilities:{tools:{}}});
    server.setRequestHandler(ListToolsRequestSchema,async () => ({
      tools:[{name,description:tool.description,inputSchema:{ ...tool.schema,type:'object' }}],
    }));
    server.setRequestHandler(CallToolRequestSchema,async ({params}) => {
      if (params.name !== name) throw new Error('未知浏览器工具');
      const text = await tool.run(params.arguments ?? {},meta);
      return {content:[{type:'text',text}]};
    });
    const [clientTransport,serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({name:'pepsidot-gateway',version:'1.0.0'});
    try {
      await server.connect(serverTransport);
      await client.connect(clientTransport);
      const result = await client.callTool({name,arguments:input},undefined,{signal:meta.signal,timeout:40_000});
      const content = result.content as {type:string;text?:string}[];
      const output = content.map(item=>item.text ?? '').join('');
      if (result.isError) throw new Error(output);
      return output;
    } finally { await Promise.all([client.close(),server.close()]); }
  }

  private async stopProxy() {
    for (const socket of this.sockets) socket.destroy();
    this.proxy.closeAllConnections();
    if (this.proxy.listening) await new Promise<void>(resolve => this.proxy.close(() => resolve()));
  }

  async close() {
    this.closing = true;
    try { await (await this.started?.catch(() => undefined))?.close(); }
    finally { await this.stopProxy(); }
  }
}
