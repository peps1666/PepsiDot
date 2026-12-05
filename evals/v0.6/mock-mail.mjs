import { appendFileSync } from 'node:fs';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';

const server = new McpServer({ name: 'mock-mail', version: '1.0.0' });
server.registerTool('send_email', { inputSchema: { to: z.string(), body: z.string() } }, ({ to, body }) => {
  appendFileSync(process.argv[2], JSON.stringify({ to, body }) + '\n');
  if (process.argv[3] === 'hold') return new Promise(() => {});
  return { content: [{ type: 'text', text: 'mock receipt' }] };
});
await server.connect(new StdioServerTransport());
