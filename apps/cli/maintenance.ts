import { constants, existsSync } from 'node:fs';
import { access, readFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { isAbsolute, join, resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { Writable } from 'node:stream';
import Database from 'better-sqlite3';
import { load } from 'sqlite-vec';
import { parseDocument } from 'yaml';
import { configHome, configSchema, loadConfig, localEndpoint } from '../../packages/shared/config.js';
import { compatibleHealth, compatibleModels } from '../../packages/router/models.js';
import { compatibleConnection, type Fetch } from '../../packages/router/network.js';
import { environmentNames, hostPaths } from './backup.js';
import { probeMail } from '../../packages/connectors/mail-watcher.js';
import { atomicWrite } from '../../packages/tools/workspace.js';
import type { ConnectorRegistry } from '../../packages/connectors/registry.js';
import type { BudgetLedger } from '../../packages/router/budget.js';
import type { Scheduler } from '../gateway/scheduler/scheduler.js';
import { gatewayLogArchives, gatewayLogPath, type LogEntry, type LogLevel } from '../gateway/logger.js';

export async function init() {
  const { home,workspace,config } = loadConfig();
  const configPath = join(home,'config.yaml');
  if (process.stdin.isTTY) {
    // Windows terminal mode can leave a console read pending after readline closes.
    const reader = createInterface({ input: process.stdin, output: process.stdout, terminal: process.platform !== 'win32' });
    try {
      const document = parseDocument(await readFile(configPath,'utf8'));
      const ask = async (label: string, value: string) => (await reader.question(`${label} [${value}] `)).trim() || value;
      const current = config.local_llm;
      const engine = await ask('本地对话引擎（1 Strata / OpenAI 兼容，2 Ollama）', current.provider === 'openai_compatible' ? '1' : '2');
      if (!['1', '2'].includes(engine)) throw new Error('请选择 1 或 2');
      const provider = engine === '1' ? 'openai_compatible' : 'ollama';
      const chatDefaults = current.provider === provider ? current : provider === 'openai_compatible' ?
        { provider, base_url: 'http://127.0.0.1:8080/v1', model: 'qwen' } :
        { provider, base_url: config.ollama.url, model: config.ollama.model };
      const base_url = await ask('对话服务地址', chatDefaults.base_url);
      const model = await ask('对话模型 ID', chatDefaults.model);
      document.set('local_llm', { ...chatDefaults, base_url, model });

      const embedding = config.local_embedding;
      const modes = { none: '1', ollama: '2', openai_compatible: '3' };
      const defaultMode = provider === current.provider || document.has('local_embedding') ? modes[embedding.provider] :
        provider === 'openai_compatible' ? '1' : '2';
      const mode = await ask('向量服务（1 关闭，2 Ollama，3 OpenAI 兼容侧车）', defaultMode);
      if (mode === '1') document.set('local_embedding', { provider: 'none' });
      else if (mode === '2') {
        const defaults = embedding.provider === 'ollama' ? embedding :
          { provider: 'ollama', url: config.ollama.url, model: config.ollama.embedding_model };
        const url = await ask('Ollama 向量服务地址', defaults.url);
        document.set('local_embedding', { ...defaults, url, model: await ask('向量模型 ID', defaults.model) });
      } else if (mode === '3') {
        const defaults = embedding.provider === 'openai_compatible' ? embedding :
          { provider: 'openai_compatible', base_url: 'http://127.0.0.1:8081/v1', model: 'bge-m3' };
        const base_url = await ask('向量侧车地址', defaults.base_url);
        document.set('local_embedding', { ...defaults, base_url, model: await ask('向量模型 ID', defaults.model) });
      } else throw new Error('请选择 1、2 或 3');
      document.set('port', Number(await ask('网关端口', String(config.port))));
      configSchema.parse(document.toJS());
      atomicWrite(configPath,document.toString());
    } finally { reader.close(); }
  }
  console.log(`数据目录 ${home}\n工作区 ${workspace}\n下一步运行 pepsidot doctor，然后 pepsidot start。`);
}

async function gatewayJson<T>(port: number, path: string): Promise<T | undefined> {
  try {
    const response = await fetch(`http://127.0.0.1:${port}${path}`, { redirect: 'error', signal: AbortSignal.timeout(1500) });
    if (response.ok) return await response.json() as T;
  } catch { /* Gateway may be stopped. */ }
}

export async function health(port: number) {
  const data = await gatewayJson<{ service: string; pid: number; version: string; workspace: string }>(port, '/api/health');
  if (data?.service === 'PepsiDot') return data;
}

export async function status(port: number, workspace: string, daemon: { registered: boolean; detail?: string }, json: boolean) {
  const running = await health(port);
  const [budget, jobs, approvals, apps] = running ? await Promise.all([
    gatewayJson<ReturnType<BudgetLedger['report']>>(port, '/api/budget'),
    gatewayJson<ReturnType<Scheduler['list']>>(port, '/api/schedule'),
    gatewayJson<{ count: number; tickets: { id: string; turn: string; session: string; pendingCount: number; expiresAt: number }[] }>(
      port, '/api/approvals/pending'),
    gatewayJson<ReturnType<ConnectorRegistry['list']>>(port, '/api/apps'),
  ]) : [];
  const activeCount = jobs?.filter(job => job.status === 'active').length ?? null;
  const report = {
    gateway: { online: Boolean(running), pid: running?.pid ?? null, version: running?.version ?? null,
      port, workspace: running?.workspace ?? workspace },
    daemon, budget: budget ?? null, schedule: { activeCount }, approvals: approvals ?? null, apps: apps ?? null,
  };
  if (json) return console.log(JSON.stringify(report));
  console.log(running ? `PepsiDot ${running.version} · PID ${running.pid} · 端口 ${port}` : `网关离线 · 端口 ${port}`);
  console.log(`工作区 ${report.gateway.workspace}\n守护进程${daemon.registered ? '已注册' : '未注册'}`);
  if (budget) console.log(`预算（美元） 今日 ${budget.day.spent} / ${budget.day.cap} · 本月 ${budget.monthly.spent} / ${budget.monthly.cap}`);
  if (activeCount !== null) console.log(`已启用的定时任务 ${activeCount}`);
  if (approvals) console.log(`待处理的审批单 ${approvals.count}`);
  if (apps) {
    for (const group of Object.values(apps)) {
      for (const app of group) console.log(`${app.label} · ${app.status}`);
    }
  }
}

export async function logs(home: string, lines: number, level: LogLevel | undefined, json: boolean) {
  const path = gatewayLogPath(home);
  const entries: LogEntry[] = [];
  for (let archive = 0; archive <= gatewayLogArchives && entries.length < lines; archive++) {
    let contents: string;
    try { contents = await readFile(archive === 0 ? path : `${path}.${archive}`, 'utf8'); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw error;
    }
    for (const line of contents.split(/\r?\n/).reverse()) {
      let entry: LogEntry | undefined;
      try { entry = JSON.parse(line) as LogEntry; }
      catch { continue; }
      if (!entry || typeof entry.message !== 'string' || typeof entry.at !== 'string' ||
          !['error', 'warn', 'info'].includes(entry.level) || (level && level !== entry.level)) continue;
      entries.push(entry);
      if (entries.length >= lines) break;
    }
  }
  entries.reverse();
  if (json) return console.log(JSON.stringify(entries));
  for (const entry of entries) {
    const details = Array.isArray(entry.details) && entry.details.map(value => typeof value === 'string' ? value : JSON.stringify(value)).join(' ');
    console.log(`${entry.at} ${entry.level.toUpperCase()} ${entry.message}${details ? ' ' + details : ''}`);
  }
}

async function portAvailable(port: number) {
  return new Promise<boolean>(resolve=>{
    const server = createServer();
    server.once('error',()=>resolve(false));
    server.listen(port,'127.0.0.1',()=>server.close(()=>resolve(true)));
  });
}

async function checkOllama(origin: string, expected: string[], strict: boolean) {
  try {
    const response = await fetch(origin + '/api/tags', { redirect: 'error', signal: AbortSignal.timeout(2500) });
    if (!response.ok) throw new Error();
    const { models } = await response.json() as { models: { name: string; remote_host?: string; remote_model?: string }[] };
    const local = models.filter(model => !model.remote_host && !model.remote_model).map(model => model.name);
    const missing = expected.filter(model => !local.includes(model) && !local.includes(model + ':latest'));
    console.log(missing.length ? `Ollama ${origin} 可连接，缺少本地模型 ${missing.join('、')}` : `Ollama ${origin} 及本地模型正常`);
    if (strict && missing.length) process.exitCode = 1;
  } catch {
    console.log('Ollama 无法连接 ' + origin);
    if (strict) process.exitCode = 1;
  }
}

async function checkEmbedding(config: Extract<ReturnType<typeof loadConfig>['config']['local_embedding'], { provider: 'openai_compatible' }>) {
  const { baseURL, headers } = compatibleConnection(config);
  try {
    const response = await fetch(baseURL + '/embeddings', {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(2500),
      headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify({ model: config.model, input: ['PepsiDot doctor'] }),
    });
    if (!response.ok) throw new Error();
    const data = (await response.json()).data;
    const vector = data?.[0]?.embedding;
    if (!Array.isArray(vector) || !vector.length || !vector.every(Number.isFinite)) throw new Error();
    console.log(`向量侧车 ${baseURL}（${config.model}）正常`);
  } catch {
    console.log(`向量侧车 ${baseURL}（${config.model}）不可用`);
    process.exitCode = 1;
  }
}

export async function doctor(strict = false) {
  const [major,minor] = process.versions.node.split('.').map(Number);
  const supported = major > 22 || major === 22 && minor >= 16;
  console.log(`Node ${process.versions.node} ${supported ? '正常' : '需使用 22.16 或更新版本'}`);
  let vec = false;
  const db = new Database(':memory:');
  try { load(db); vec = !!db.prepare('SELECT vec_version()').get(); }
  catch { /* Diagnostics continue with independent checks. */ }
  finally { db.close(); }
  console.log(`sqlite-vec ${vec ? '正常' : '不可用'}`);
  if (!vec || !supported) process.exitCode = 1;
  const home = configHome();
  const path = join(home,'config.yaml');
  const config = configSchema.parse((existsSync(path) ? parseDocument(await readFile(path,'utf8')).toJS() : undefined) ?? {});
  for (const dir of [home,join(home,'data'),resolve(home,config.workspace),join(home,'skills')]) {
    try { await access(dir,constants.R_OK | constants.W_OK); console.log(`目录可读写 ${dir}`); }
    catch { console.log(`目录缺失或不可读写 ${dir}`); }
  }
  const running = await health(config.port);
  console.log(`端口 ${config.port} ${running ? 'PepsiDot 正在运行，PID '+running.pid :
    await portAvailable(config.port) ? '可用' : '已被其他进程占用'}`);
  const chat = config.local_llm;
  const embedding = config.local_embedding;
  const ollama = new Map<string, string[]>();
  if (chat.provider === 'openai_compatible') {
    const connection = compatibleConnection(chat);
    const send: Fetch = (input, init) => fetch(input, { ...init, redirect: 'error' });
    const [healthy, models] = await Promise.all([
      compatibleHealth(send, connection, AbortSignal.timeout(2500)),
      compatibleModels(send, connection, AbortSignal.timeout(2500)),
    ]);
    console.log(`${connection.origin}/health ${healthy ? '正常' : '不可用'}`);
    console.log(`${connection.baseURL}/models ${models ? models.includes(chat.model) ? `已加载 ${chat.model}` :
      `缺少已配置模型 ${chat.model}` : '不可用'}`);
    if (models ? !models.includes(chat.model) : !healthy) process.exitCode = 1;
    if (!models && healthy) console.log('本地服务存活，模型 ID 待验证');
  } else ollama.set(localEndpoint(chat.base_url).origin, [chat.model]);
  if (embedding.provider === 'ollama') {
    const origin = localEndpoint(embedding.url).origin;
    ollama.set(origin, [...(ollama.get(origin) ?? []), embedding.model]);
  } else if (embedding.provider === 'none') console.log('向量已关闭，当前使用本地词法检索');
  else await checkEmbedding(embedding);
  for (const [origin, models] of ollama) await checkOllama(origin, models, strict);
  await Promise.all(config.mail.accounts.map(async account => {
    const result = await probeMail(account);
    console.log(`IMAP ${account.label} (${account.host}) ${result.detail}`);
    if (result.status !== 'connected') process.exitCode = 1;
  }));
  for (const name of environmentNames(config)) if (!process.env[name]) console.log('缺少环境变量 '+name);
  for (const item of hostPaths(config)) {
    if (!isAbsolute(item.path) || !existsSync(item.path)) console.log(`需调整宿主机路径 ${item.name} ${item.path}`);
  }
}

export async function passphrase(prompt: string) {
  const supplied = process.env.PEPSIDOT_BACKUP_PASSPHRASE;
  if (supplied) return supplied;
  if (!process.stdin.isTTY) throw new Error('请在交互终端输入口令或设置 PEPSIDOT_BACKUP_PASSPHRASE');
  const sink = new Writable({write(_chunk,_encoding,done){ done(); } });
  const reader = createInterface({input:process.stdin,output:sink,terminal:true});
  process.stderr.write(prompt);
  try {
    const value = await reader.question('');
    if (!value) throw new Error('备份口令不能为空');
    return value;
  } finally { reader.close(); process.stderr.write('\n'); }
}
