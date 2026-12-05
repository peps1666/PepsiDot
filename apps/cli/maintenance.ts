import { constants, existsSync } from 'node:fs';
import { access, readFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { isAbsolute, join, resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { Writable } from 'node:stream';
import Database from 'better-sqlite3';
import { load } from 'sqlite-vec';
import { parseDocument } from 'yaml';
import { configHome, configSchema, loadConfig } from '../../packages/shared/config.js';
import { environmentNames, hostPaths } from './backup.js';
import { atomicWrite } from '../../packages/tools/workspace.js';

export async function init() {
  const { home,workspace,config } = loadConfig();
  const configPath = join(home,'config.yaml');
  if (process.stdin.isTTY) {
    const reader = createInterface({input:process.stdin,output:process.stdout});
    try {
      const model = (await reader.question(`Ollama 对话模型 [${config.ollama.model}] `)).trim() || config.ollama.model;
      const embedding = (await reader.question(`Ollama 嵌入模型 [${config.ollama.embedding_model}] `)).trim() ||
        config.ollama.embedding_model;
      const port = (await reader.question(`网关端口 [${config.port}] `)).trim();
      const document = parseDocument(await readFile(configPath,'utf8'));
      document.set('ollama',{...config.ollama,model,embedding_model:embedding});
      document.set('port',port ? Number(port) : config.port);
      configSchema.parse(document.toJS());
      atomicWrite(configPath,document.toString());
    } finally { reader.close(); }
  }
  console.log(`数据目录 ${home}\n工作区 ${workspace}\n下一步运行 pepsidot doctor，然后 pepsidot start。`);
}

export async function health(port: number) {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/api/health`,{signal:AbortSignal.timeout(1500)});
    if (!response.ok) return;
    const data = await response.json() as {service:string;pid:number};
    if (data.service === 'PepsiDot') return data;
  } catch { /* Gateway may be stopped. */ }
}

async function portAvailable(port: number) {
  return new Promise<boolean>(resolve=>{
    const server = createServer();
    server.once('error',()=>resolve(false));
    server.listen(port,'127.0.0.1',()=>server.close(()=>resolve(true)));
  });
}

export async function doctor() {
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
  const config = configSchema.parse(existsSync(path) ? parseDocument(await readFile(path,'utf8')).toJS() : {});
  for (const dir of [home,join(home,'data'),resolve(home,config.workspace),join(home,'skills')]) {
    try { await access(dir,constants.R_OK | constants.W_OK); console.log(`目录可读写 ${dir}`); }
    catch { console.log(`目录缺失或不可读写 ${dir}`); }
  }
  const running = await health(config.port);
  console.log(`端口 ${config.port} ${running ? 'PepsiDot 正在运行，PID '+running.pid :
    await portAvailable(config.port) ? '可用' : '已被其他进程占用'}`);
  try {
    const response = await fetch(new URL('/api/tags',config.ollama.url),{signal:AbortSignal.timeout(2500)});
    if (!response.ok) throw new Error();
    const { models } = await response.json() as {models:{name:string;remote_host?:string}[]};
    const local = models.filter(model=>!model.remote_host).map(model=>model.name);
    const missing = [config.ollama.model,config.ollama.embedding_model].filter(model=>
      !local.includes(model) && !local.includes(model+':latest'));
    console.log(missing.length ? 'Ollama 可连接，缺少本地模型 '+missing.join('、') : 'Ollama 及本地模型正常');
  } catch { console.log('Ollama 无法连接 '+config.ollama.url); }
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
