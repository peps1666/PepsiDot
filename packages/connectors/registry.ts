import { accessSync, statSync } from 'node:fs';
import { dirname, isAbsolute } from 'node:path';
import { Workspace } from '../tools/workspace.js';
import { randomUUID } from 'node:crypto';
import type { ChannelAdapter } from '../channels/types.js';
import type { Config } from '../shared/config.js';
import { localEndpoint } from '../shared/config.js';
import type { Store } from '../memory/store.js';
import type { ModelRouter } from '../router/models.js';
import { compatibleHealth, compatibleModels } from '../router/models.js';
import { compatibleConnection, type OutboundNetworkAuditor } from '../router/network.js';
import type { MCPHostManager } from '../tools/mcp.js';
import { MailDigestEngine } from './mail-digest.js';
import { MailWatcher, type DigestRow, type MailBatch, type MailClientFactory } from './mail-watcher.js';

type Health = { status: string; detail?: string; tools?: number };
type VaultPath = { workspace: Workspace; dev: number; ino: number };
const health = (ok: boolean, detail?: string): Health => ({ status:ok ? 'connected' : 'error', detail });
const configured = (enabled: boolean) => ({ status:enabled ? 'configured' : 'unconfigured' });
function pathHealth(path: string, store: Store, config: Config, cache?: Map<string, VaultPath>) {
  if (!isAbsolute(path)) return health(false,'Vault 路径需为宿主机绝对路径');
  let stat;
  try {
    accessSync(path,4);
    stat = statSync(path);
    if (!stat.isDirectory()) return health(false,'Vault 路径需指向目录');
  } catch { return health(false,'目录不存在或不可读'); }
  if (!store.db.memory) {
    try {
      const home = dirname(dirname(store.db.name));
      const prior = cache?.get(path);
      const workspace = prior?.dev === stat.dev && prior.ino === stat.ino ? prior.workspace :
        new Workspace(path,config.privacy_rules,home,config.privacy_rules_sensitive);
      workspace.resolve('.');
      if (prior?.workspace !== workspace) cache?.set(path, { workspace, dev: stat.dev, ino: stat.ino });
    } catch { return health(false,'Vault 路径未通过工作区沙箱校验'); }
  }
  return health(true);
}

export function digestContent(row: DigestRow) {
  return {
    id:row.id, account_id:row.account_id, folder:row.folder, from_addr:row.from_addr, subject:row.subject,
    received_at:row.received_at, privacy_level:row.privacy_level, is_valuable:row.is_valuable, urgency:row.urgency,
    category:row.category, title:row.title, summary:JSON.parse(row.summary_json) as string[],
    action_items:JSON.parse(row.action_items_json) as string[], linked_session:row.linked_session,
  };
}

export class ConnectorRegistry {
  private watchers: Map<string, MailWatcher>;
  private checks = new Map<string,Health & { testedAt: number }>();
  private stop = new AbortController();
  private vaultPaths = new Map<string, VaultPath>();

  constructor(private config: Config, private store: Store, private adapters: ChannelAdapter[], private mcp: MCPHostManager,
    private network: OutboundNetworkAuditor, router: ModelRouter, deliver: MailBatch, mailClient?: MailClientFactory) {
    const engine = new MailDigestEngine(router);
    this.watchers = new Map(config.mail.accounts.map(account =>
      [account.id,new MailWatcher(account,store,engine,deliver,network,mailClient)]));
  }

  start() { this.watchers.forEach(watcher => watcher.start()); }
  async close() {
    this.stop.abort();
    await Promise.allSettled([this.mcp.close(), ...[...this.watchers.values()].map(watcher => watcher.close())]);
  }
  mail(id: string) { return this.watchers.get(id); }

  private cloudModels() {
    const all = [this.config.cloud, ...Object.values(this.config.slots).flatMap(slot => slot ? [slot.primary,...slot.fallback] : [])];
    return [...new Map(all.flatMap(model => model && 'key_env' in model ? [[model.provider + ':' + model.model,model] as const] : [])).entries()];
  }

  list() {
    const db = this.store.db;
    const counts = db.prepare<[string], { files: number; chunks: number }>(`SELECT count(DISTINCT f.id) files,count(c.id) chunks
      FROM vault_files f LEFT JOIN vault_chunks c ON c.file_id=f.id WHERE f.mount_id=?`);
    return {
      channels: [
        { id:'web', label:'Web', permission:'L0–L2', ...health(true) },
        { id:'cli', label:'CLI', permission:'L0–L2', ...health(true,'使用本地网关') },
        ...(['feishu','telegram'] as const).map(id => {
          const adapter = this.adapters.find(adapter => adapter.channel === id);
          const state = !adapter && this.config.channels[id] ? health(false,'缺少凭证或连接器未启动') : configured(Boolean(adapter));
          const live = adapter?.status?.();
          return { id, label:id === 'feishu' ? '飞书' : 'Telegram', permission:'L0–L2', ...state, ...this.checks.get('channels:' + id), ...(live && { status:live }) };
        }),
      ],
      mail: [...this.watchers.values()].map(watch => {
        const { id,label,host,privacy,folders } = watch.account;
        const statuses = watch.status();
        const status = statuses.find(item => ['error','backoff'].includes(item.status))?.status ??
          statuses.find(item => item.status !== 'idle')?.status ?? 'idle';
        const { count } = db.prepare<[string],{ count:number }>('SELECT count(*) count FROM mail_events WHERE account_id=? AND notified=1').get(id)!;
        return { id,label,host,privacy,folders,permission:'L0',status, folderStatus:statuses, notified:count };
      }),
      mcp: this.config.mcp.map(server => ({ id:server.name,label:server.name,transport:server.transport,
        permission:'逐工具 L0/L2/L3', ...configured(true),...this.checks.get('mcp:' + server.name),...this.mcp.health(server.name) })),
      vaults: this.config.vaults.map(vault => ({ id:vault.id,label:vault.id,path:vault.path,privacy:vault.privacy,permission:'L0',
        ...counts.get(vault.id),...pathHealth(vault.path,this.store,this.config,this.vaultPaths) })),
      webhooks: Object.entries(this.config.webhooks).map(([id,hook]) => ({
        id,label:id,permission:'L0',...health(Boolean(process.env[hook.secret_env]),'HMAC 验证'),
        lastReceivedAt:db.prepare('SELECT max(received_at) at FROM webhook_events WHERE hook_id=?').pluck().get(id),
      })),
      models: [{ id:'local',label:this.config.local_llm.model,provider:this.config.local_llm.provider,
        permission:'推理',...configured(true),...this.checks.get('models:local') },
        ...this.cloudModels().map(([id,model]) => ({ id,label:model.model,provider:model.provider,permission:'推理',
          ...(process.env[model.key_env] ? configured(true) : health(false,'缺少环境变量 ' + model.key_env)),
          ...this.checks.get('models:' + id) }))],
      browser: [{ id:'browser',label:'受控浏览器',permission:'L0 / L2',...configured(true) }],
    };
  }

  async test(kind: string, id: string) {
    const signal = AbortSignal.any([this.stop.signal,AbortSignal.timeout(8_000)]);
    let result: Health;
    try {
      if (kind === 'channels' && ['web','cli','feishu','telegram'].includes(id)) {
        if (id === 'web' || id === 'cli') result = health(true,'本地网关已响应');
        else {
          const adapter = this.adapters.find(adapter => adapter.channel === id);
          result = adapter?.test ? health(await adapter.test()) : health(false,'当前渠道未配置探测');
        }
      } else if (kind === 'mcp' && this.config.mcp.some(server => server.name === id)) {
        const discovery = await this.mcp.discover({ privacy:'PUBLIC' },signal,() => {},id,{ forceRefresh: true });
        try {
          const group = discovery.groups[id];
          result = group ? { ...health(true), tools:group.names.length } : health(false,'连接或工具列表读取失败');
        } finally { await discovery.close(); }
      } else if (kind === 'vaults') {
        const vault = this.config.vaults.find(vault => vault.id === id);
        if (!vault) return;
        result = pathHealth(vault.path,this.store,this.config);
      } else if (kind === 'webhooks' && Object.hasOwn(this.config.webhooks,id)) {
        result = health(Boolean(process.env[this.config.webhooks[id].secret_env]),'检查 HMAC 环境变量');
      } else if (kind === 'models' && id === 'local') {
        const backend = this.config.local_llm;
        if (backend.provider === 'ollama') {
          const origin = localEndpoint(backend.base_url).origin;
          const send = this.network.for({ privacy:'STRICT_LOCAL' },'ollama',origin,backend.allow_private_lan);
          const response = await send(origin+'/api/tags',{ signal });
          if (!response.ok) {
            await response.body?.cancel();
            result = health(false,'Ollama 返回 HTTP ' + response.status);
          } else {
            const payload = await response.json() as { models?: { name:string; remote_host?:string; remote_model?:string }[] };
            result = health(Boolean(payload.models?.some(model =>
              !model.remote_host && !model.remote_model && [backend.model,backend.model+':latest'].includes(model.name))), '检查已安装的本地模型');
          }
        } else {
          const connection = compatibleConnection(backend);
          const send = this.network.for({ privacy:'STRICT_LOCAL' },'local_llm',connection.origin,backend.allow_private_lan);
          const models = await compatibleModels(send,connection,signal);
          result = models ? health(models.includes(backend.model),'检查 /models 中的模型') :
            health(await compatibleHealth(send,connection,signal),'检查 /health');
        }
      } else if (kind === 'models') {
        const model = this.cloudModels().find(([key]) => key === id)?.[1];
        if (!model) return;
        if (!process.env[model.key_env]) result = health(false,'缺少环境变量 ' + model.key_env);
        else {
          const url = { openai:'https://api.openai.com/v1/models', anthropic:'https://api.anthropic.com/v1/models',
            gemini:'https://generativelanguage.googleapis.com/v1beta/models', deepseek:'https://api.deepseek.com/models' }[model.provider];
          const key = process.env[model.key_env]!;
          const headers: Record<string,string> = model.provider === 'gemini' ? { 'x-goog-api-key':key } :
            model.provider === 'anthropic' ? { 'x-api-key':key,'anthropic-version':'2023-06-01' } : { authorization:'Bearer '+key };
          const response = await this.network.for({ privacy:'PUBLIC' },'provider_probe')(url,{ headers,signal });
          await response.body?.cancel();
          result = health(response.ok,'查询供应商模型列表');
        }
      } else return;
    } catch { result = health(false,'连接失败或超时'); }
    const checked = { ...result, testedAt: Date.now() };
    this.checks.set(kind + ':' + id,checked);
    return checked;
  }

  digests(account: string, valuableOnly: boolean, limit: number) {
    return this.store.db.prepare<[string,string,number,number], DigestRow>(`SELECT * FROM mail_events
      WHERE (?='' OR account_id=?) AND (?=0 OR is_valuable=1) ORDER BY received_at DESC,id LIMIT ?`)
      .all(account,account,Number(valuableOnly),limit).map(digestContent);
  }

  followUp(id: string) {
    const db = this.store.db;
    return this.store.transaction(() => {
      const row = db.prepare<[string],DigestRow>('SELECT * FROM mail_events WHERE id=? AND is_valuable=1').get(id);
      if (!row) return;
      if (row.linked_session && this.store.sessions.get(row.linked_session)) return row.linked_session;
      const session = 'mail-' + randomUUID().slice(0,12);
      this.store.sessions.create(session,row.title || row.subject || '邮件跟进',row.privacy_level === 'STRICT_LOCAL' ? 'STRICT_LOCAL' : 'PUBLIC');
      db.prepare('UPDATE mail_events SET linked_session=? WHERE id=?').run(session,id);
      return session;
    });
  }
}
