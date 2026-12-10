import { AsyncLocalStorage } from 'node:async_hooks';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js';
import { CallToolResultSchema } from '@modelcontextprotocol/sdk/types.js';
import { externalContent } from '../shared/content.js';
import type { McpConfig } from '../shared/config.js';
import type { Fetch, OutboundNetworkAuditor, Scope } from '../router/network.js';
import { PiiVault } from '../router/pii.js';
import type { ToolDefinition } from './tools.js';

export function childEnvironment() {
  const allow = /^(?:PATH|PATHEXT|SYSTEMROOT|WINDIR|SYSTEMDRIVE|COMSPEC|TEMP|TMP|LANG|LC_ALL|HOME|USER|XDG_CONFIG_HOME|USERPROFILE|APPDATA|LOCALAPPDATA)$/i;
  return Object.fromEntries(Object.entries(process.env)
    .filter((entry): entry is [string, string] => allow.test(entry[0]) && typeof entry[1] === 'string'));
}

type Connection = {
  name: string;
  client: Client;
  ready: Promise<void>;
  abort: AbortController;
  leases: number;
  idle?: ReturnType<typeof setTimeout>;
  closing?: Promise<void>;
  stderr: () => string;
  stopCapture: () => void;
};

const blocked = (scope: Scope) => scope.privacy === 'STRICT_LOCAL' || scope.localOnly;
class InactiveMcpScope extends Error {}

export class MCPHostManager {
  private status = new Map<string, { status: 'connected' | 'error'; tools?: number; testedAt: number; stderr?: string }>();
  private current = new Map<string, Connection>();
  private connections = new Set<Connection>();
  private scopes = new AsyncLocalStorage<{ scope: Scope; active: boolean }>();
  private stopped = false;
  private idleTtlMs: number;

  health(name: string) { return this.status.get(name); }

  constructor(private config: McpConfig[], private network: OutboundNetworkAuditor, private cwd: string,
    options?: { idleTtlMs?: number }) {
    this.idleTtlMs = options?.idleTtlMs ?? 0;
  }

  private retire(connection: Connection) {
    if (this.current.get(connection.name) === connection) this.current.delete(connection.name);
    clearTimeout(connection.idle);
  }

  private dispose(connection: Connection) {
    this.retire(connection);
    connection.closing ??= Promise.resolve().then(async () => {
      connection.abort.abort();
      try { await connection.client.close(); }
      finally { this.connections.delete(connection); }
    });
    return connection.closing;
  }

  async close() {
    this.stopped = true;
    await Promise.allSettled([...this.connections].map(connection => this.dispose(connection)));
  }

  private async withScope<T>(scope: Scope, call: () => Promise<T>) {
    if (blocked(scope)) throw new InactiveMcpScope('STRICT_LOCAL 已禁用 MCP');
    const context = { scope, active: true };
    try { return await this.scopes.run(context, call); }
    finally { context.active = false; }
  }

  private connect(server: McpConfig, scope: Scope) {
    const client = new Client({ name: 'pepsidot', version: '0.3.0' });
    const audited: Fetch = async (input, init) => {
      const context = this.scopes.getStore();
      if (!context?.active || blocked(context.scope)) throw new InactiveMcpScope('STRICT_LOCAL 已禁用 MCP');
      return this.network.for(context.scope, 'mcp')(input, init);
    };
    const transport = server.transport === 'stdio'
      ? new StdioClientTransport({ command: server.command!, args: server.args, cwd: this.cwd,
        env: childEnvironment(), stderr: 'pipe' })
      : server.transport === 'http'
        ? new StreamableHTTPClientTransport(new URL(server.url!), { fetch: audited })
        : new SSEClientTransport(new URL(server.url!), { fetch: audited, eventSourceInit: { fetch: audited } });
    const stderrLimit = 2048;
    const stderr = Buffer.alloc(stderrLimit);
    let captureStderr = true;
    let stderrBytes = 0;
    if (transport instanceof StdioClientTransport) transport.stderr?.on('data', (chunk: Buffer) => {
      if (!captureStderr) return;
      const bytes = chunk.subarray(-stderrLimit);
      const retained = Math.min(stderrBytes, stderrLimit - bytes.length);
      stderr.copyWithin(0, stderrBytes - retained, stderrBytes);
      bytes.copy(stderr, retained);
      stderrBytes = retained + bytes.length;
    });
    const abort = new AbortController();
    const signal = AbortSignal.any([abort.signal, AbortSignal.timeout(server.timeout_ms)]);
    const connection: Connection = {
      name: server.name, client, abort, leases: 0,
      ready: Promise.resolve().then(() => this.withScope(scope,
        () => client.connect(transport, { signal, timeout: server.timeout_ms }))),
      stderr: () => new PiiVault().mask(stderr.toString('utf8', 0, stderrBytes)).trim().slice(-stderrLimit),
      stopCapture: () => { captureStderr = false; },
    };
    this.current.set(server.name, connection);
    this.connections.add(connection);
    const broken = () => {
      if (!connection.closing) {
        if (this.current.get(connection.name) === connection) {
          this.status.set(server.name, { status: 'error', testedAt: Date.now() });
        }
        void this.dispose(connection).catch(() => {});
      }
    };
    client.onclose = broken;
    transport.onerror = error => { if (!(error instanceof InactiveMcpScope)) broken(); };
    void connection.ready.catch(broken);
    return connection;
  }

  private acquire(server: McpConfig, scope: Scope, forceRefresh: boolean) {
    let connection = this.current.get(server.name);
    if (forceRefresh && connection && !connection.leases) {
      void this.dispose(connection).catch(() => {});
      connection = undefined;
    }
    connection ??= this.connect(server, scope);
    clearTimeout(connection.idle);
    connection.leases++;
    const entry = connection;
    let released = false;
    return { entry, release: () => {
      if (released) return;
      released = true;
      if (--entry.leases > 0) return;
      if (entry.closing || this.current.get(entry.name) !== entry || this.idleTtlMs <= 0) return this.dispose(entry);
      entry.idle = setTimeout(() => void this.dispose(entry).catch(() => {}), this.idleTtlMs).unref();
    }, get released() { return released; } };
  }

  async discover(scope: Scope, signal: AbortSignal, onFailure: (name: string) => void, selected?: string,
    { forceRefresh = false }: { forceRefresh?: boolean } = {}) {
    const tools: Record<string, ToolDefinition> = {};
    const groups: Record<string, { description: string; names: string[] }> = Object.create(null);
    const leases: ReturnType<MCPHostManager['acquire']>[] = [];
    const close = () => Promise.allSettled(leases.map(lease => lease.release()));
    if (this.stopped || blocked(scope) || signal.aborted) return { tools, groups, close };
    const results = await Promise.all(this.config.filter(server => !selected || server.name === selected).map(async server => {
      let lease: ReturnType<MCPHostManager['acquire']> | undefined;
      try {
        lease = this.acquire(server, scope, forceRefresh);
        leases.push(lease);
        const { entry } = lease;
        const client = entry.client;
        let abort: (() => void) | undefined;
        try {
          await Promise.race([entry.ready, new Promise<never>((_, reject) => {
            abort = () => reject(signal.reason);
            if (signal.aborted) abort();
            else signal.addEventListener('abort', abort, { once: true });
          })]);
        } finally {
          if (abort) signal.removeEventListener('abort', abort);
        }
        signal.throwIfAborted();
        if (blocked(scope)) throw new Error('STRICT_LOCAL 已禁用 MCP');
        const options = { signal, timeout: server.timeout_ms };
        const definitions = [];
        const group = { description: server.description, names: [] as string[] };
        const serverTools: Record<string, ToolDefinition> = {};
        let cursor: string | undefined;
        for (let page = 0; page < 8; page++) {
          const result = await this.withScope(scope, () => client.listTools(cursor ? { cursor } : undefined, options));
          definitions.push(...result.tools);
          cursor = result.nextCursor;
          if (!cursor) break;
        }
        const activeLease = lease;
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
              if (blocked(meta.scope) || meta.localOnly) throw new Error('STRICT_LOCAL 已禁用 MCP');
              if (activeLease.released || entry.closing) throw new Error('MCP 连接已关闭');
              meta.signal.throwIfAborted();
              const result = await this.withScope(meta.scope, () =>
                client.callTool({ name: definition.name, arguments: input }, CallToolResultSchema,
                  { signal: meta.signal, timeout: server.timeout_ms }));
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
        if (this.current.get(server.name) === entry) {
          this.status.set(server.name,{ status:'connected',tools:group.names.length,testedAt:Date.now() });
        }
        entry.stopCapture();
        return { name: server.name, group, serverTools };
      } catch {
        if (!signal.aborted && !blocked(scope)) {
          const tail = lease?.entry.stderr();
          const current = this.current.get(server.name);
          if (!current || current === lease?.entry) {
            this.status.set(server.name, { status:'error', testedAt:Date.now(), ...(tail && { stderr: tail }) });
          }
          onFailure(server.name);
        }
        await lease?.release()?.catch(() => {});
      }
    }));
    for (const result of results) {
      if (!result) continue;
      Object.assign(tools, result.serverTools);
      groups[result.name] = result.group;
    }
    return { tools, groups, close };
  }
}
