import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js';
import { CallToolResultSchema } from '@modelcontextprotocol/sdk/types.js';
import { externalContent } from '../shared/content.js';
import type { McpConfig } from '../shared/config.js';
import type { OutboundNetworkAuditor, Scope } from '../router/network.js';
import { PiiVault } from '../router/pii.js';
import type { ToolDefinition } from './tools.js';

export function childEnvironment() {
  const allow = /^(?:PATH|PATHEXT|SYSTEMROOT|WINDIR|SYSTEMDRIVE|COMSPEC|TEMP|TMP|LANG|LC_ALL|HOME|USER|XDG_CONFIG_HOME|USERPROFILE|APPDATA|LOCALAPPDATA)$/i;
  return Object.fromEntries(Object.entries(process.env)
    .filter((entry): entry is [string, string] => allow.test(entry[0]) && typeof entry[1] === 'string'));
}

export class MCPHostManager {
  private status = new Map<string, { status: 'connected' | 'error'; tools?: number; testedAt: number; stderr?: string }>();

  health(name: string) { return this.status.get(name); }

  constructor(private config: McpConfig[], private network: OutboundNetworkAuditor, private cwd: string) {}

  async discover(scope: Scope, signal: AbortSignal, onFailure: (name: string) => void, selected?: string) {
    const tools: Record<string, ToolDefinition> = {};
    const groups: Record<string, { description: string; names: string[] }> = {};
    const clients: Client[] = [];
    const close = () => Promise.allSettled(clients.map(client => client.close()));
    if (scope.privacy === 'STRICT_LOCAL' || scope.localOnly) return { tools, groups, close };
    await Promise.all(this.config.filter(server => !selected || server.name === selected).map(async server => {
      const client = new Client({ name: 'pepsidot', version: '0.3.0' });
      clients.push(client);
      const stderrLimit = 2048;
      const stderr = Buffer.alloc(stderrLimit);
      let captureStderr = true;
      let stderrBytes = 0;
      try {
        const audited = this.network.for(scope, 'mcp');
        const transport = server.transport === 'stdio'
          ? new StdioClientTransport({ command: server.command!, args: server.args, cwd: this.cwd,
            env: childEnvironment(), stderr: 'pipe' })
          : server.transport === 'http'
            ? new StreamableHTTPClientTransport(new URL(server.url!), { fetch: audited })
            : new SSEClientTransport(new URL(server.url!), { fetch: audited, eventSourceInit: { fetch: audited } });
        if (transport instanceof StdioClientTransport) transport.stderr?.on('data', (chunk: Buffer) => {
          if (!captureStderr) return;
          const bytes = chunk.subarray(-stderrLimit);
          const retained = Math.min(stderrBytes, stderrLimit - bytes.length);
          stderr.copyWithin(0, stderrBytes - retained, stderrBytes);
          bytes.copy(stderr, retained);
          stderrBytes = retained + bytes.length;
        });
        const connection = AbortSignal.any([signal, AbortSignal.timeout(server.timeout_ms)]);
        const abortConnect = () => { void client.close().catch(() => {}); };
        connection.throwIfAborted();
        connection.addEventListener('abort', abortConnect, { once: true });
        try {
          await client.connect(transport, { signal: connection, timeout: server.timeout_ms });
        } finally {
          connection.removeEventListener('abort', abortConnect);
        }
        const options = { signal, timeout: server.timeout_ms };
        const definitions = [];
        const group = { description: server.description, names: [] as string[] };
        const serverTools: Record<string, ToolDefinition> = {};
        let cursor: string | undefined;
        for (let page = 0; page < 8; page++) {
          const result = await client.listTools(cursor ? { cursor } : undefined, options);
          definitions.push(...result.tools);
          cursor = result.nextCursor;
          if (!cursor) break;
        }
        for (const definition of definitions) {
          const name = `mcp_${server.name}_${definition.name}`;
          if (!/^[A-Za-z0-9_-]{1,64}$/.test(name)) continue;
          const configured = Object.hasOwn(server.permissions, definition.name) ? server.permissions[definition.name] : 'L2';
          const irreversible = /(?:^|[-_])(?:send[-_](?:email|mail)|delete[-_](?:file|files))(?:$|[-_])/i.test(definition.name)
            || definition.annotations?.destructiveHint === true;
          const level = irreversible && configured === 'L0' ? 'L2' : configured;
          if (level === 'L3') continue;
          group.names.push(name);
          serverTools[name] = {
            description: definition.description ?? definition.name,
            schema: definition.inputSchema, level, local: false,
            parse: input => {
              if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('MCP 参数必须为对象');
              return input as Record<string, unknown>;
            },
            run: async (input, meta) => {
              if (meta.scope.privacy === 'STRICT_LOCAL') throw new Error('STRICT_LOCAL 已禁用 MCP');
              const result = await client.callTool({ name: definition.name, arguments: input }, CallToolResultSchema,
                { signal: meta.signal, timeout: server.timeout_ms });
              if (result.isError) {
                const content = Array.isArray(result.content) ? result.content : [];
                const detail = content.flatMap(item => item?.type === 'text' && typeof item.text === 'string' ? [item.text] : [])
                  .join(' ').replace(/\s+/g, ' ').trim().slice(0, 400);
                throw new Error('MCP 工具报告执行失败' + (detail ? '：' + detail : ''));
              }
              const output = Buffer.from(JSON.stringify(result).replaceAll('<', '\\u003c'));
              const maxBytes = 65_536 - Buffer.byteLength(externalContent('…'));
              return externalContent(output.length <= maxBytes ? output.toString() :
                new TextDecoder().decode(output.subarray(0, maxBytes), { stream: true }) + '…');
            },
          };
        }
        Object.assign(tools, serverTools);
        groups[server.name] = group;
        this.status.set(server.name,{ status:'connected',tools:group.names.length,testedAt:Date.now() });
        captureStderr = false;
      } catch {
        delete groups[server.name];
        await client.close().catch(() => {});
        if (!signal.aborted) {
          const tail = new PiiVault().mask(stderr.toString('utf8', 0, stderrBytes)).trim().slice(-stderrLimit);
          this.status.set(server.name, { status:'error', testedAt:Date.now(), ...(tail && { stderr: tail }) });
        }
        if (!signal.aborted) onFailure(server.name);
      }
    }));
    return { tools, groups, close };
  }
}
