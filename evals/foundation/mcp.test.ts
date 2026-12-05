import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { SSEServerTransport } from '@modelcontextprotocol/sdk/server/sse.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { expect, test } from 'vitest';
import { configSchema } from '../../packages/shared/config.js';
import { Store } from '../../packages/memory/store.js';
import { OutboundNetworkAuditor } from '../../packages/router/network.js';
import { MCPHostManager } from '../../packages/tools/mcp.js';

function echoServer(name: string) {
  const server = new McpServer({ name, version: '1.0.0' });
  server.registerTool('ping', {}, () => ({ content: [{ type: 'text', text: name }] }));
  return server;
}

test('真实回环 MCP Streamable HTTP 与 SSE 调用及私密屏蔽', async () => {
  const httpMcp = echoServer('HTTP fixture');
  const http = new StreamableHTTPServerTransport({ sessionIdGenerator: randomUUID, enableJsonResponse: true });
  const sse = new Map<string, { transport: SSEServerTransport; mcp: McpServer }>();
  await httpMcp.connect(http);
  const server = createServer((request, response) => {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1');
    if (url.pathname === '/mcp') {
      void http.handleRequest(request, response).catch(() => response.destroy());
    } else if (url.pathname === '/sse' && request.method === 'GET') {
      const transport = new SSEServerTransport('/messages', response);
      const mcp = echoServer('SSE fixture');
      sse.set(transport.sessionId, { transport, mcp });
      void mcp.connect(transport).catch(() => response.destroy());
    } else {
      const match = sse.get(url.searchParams.get('sessionId') ?? '');
      if (url.pathname === '/messages' && match) {
        void match.transport.handlePostMessage(request, response).catch(() => response.destroy());
      } else {
        response.writeHead(404).end();
      }
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const store = new Store(':memory:');
  try {
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const config = configSchema.parse({
      mcp: [
        { name: 'http', transport: 'http', url: base + '/mcp', permissions: { ping: 'L0' } },
        { name: 'sse', transport: 'sse', url: base + '/sse', permissions: { ping: 'L0' } },
      ],
    });
    const manager = new MCPHostManager(config.mcp, new OutboundNetworkAuditor(store), process.cwd());
    const publicTurn = store.begin('test', 'PUBLIC');
    const signal = AbortSignal.timeout(8000);
    const failures: string[] = [];
    const discovered = await manager.discover({ turn: publicTurn, privacy: 'PUBLIC' }, signal, name => failures.push(name));
    try {
      expect(failures).toEqual([]);
      const meta = { scope: { turn: publicTurn, privacy: 'PUBLIC' as const }, signal, taint() {}, mutation() {} };
      await expect(discovered.tools.mcp_http_ping.run({}, meta)).resolves.toContain('HTTP fixture');
      await expect(discovered.tools.mcp_sse_ping.run({}, meta)).resolves.toContain('SSE fixture');
      const privateScope = { turn: store.begin('test', 'STRICT_LOCAL'), privacy: 'STRICT_LOCAL' as const };
      expect((await manager.discover(privateScope, signal, name => failures.push(name))).tools).toEqual({});
      expect(store.db.prepare("SELECT COUNT(*) AS n FROM outbound_audit WHERE privacy = 'STRICT_LOCAL'").get()).toEqual({ n: 0 });
    } finally { await discovered.close(); }
  } finally {
    await httpMcp.close();
    await Promise.allSettled([...sse.values()].map(item => item.mcp.close()));
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    store.db.close();
  }
});
