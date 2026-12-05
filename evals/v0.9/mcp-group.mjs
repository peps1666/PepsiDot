import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';

const server = new McpServer({ name: 'group-fixture', version: '1.0.0' });
for (let index = 1; index <= 13; index++) {
  const name = 'lookup_' + index;
  server.registerTool(name, { description: name, annotations: { readOnlyHint: true, destructiveHint: false } },
    () => ({ content: [{ type: 'text', text: name + ' 完成' }] }));
}
await server.connect(new StdioServerTransport());
