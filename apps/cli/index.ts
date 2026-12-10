#!/usr/bin/env node
import { randomUUID } from 'node:crypto';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline/promises';
import { open, unlink, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import WebSocket from 'ws';
import { listenGateway } from '../gateway/server.js';
import { installFileLogger, type LogLevel } from '../gateway/logger.js';
import { sessionName } from '../gateway/validation.js';
import { configHome, loadConfig } from '../../packages/shared/config.js';
import { version, type Event } from '../../packages/shared/protocol.js';

import { exportBackup, restoreBackup } from './backup.js';
import { daemon, daemonRegistration, startupPidFile } from './daemon.js';
import { doctor, health, init, logs, passphrase, status } from './maintenance.js';

const [action, ...args] = process.argv.slice(2);
const entry = fileURLToPath(import.meta.url);
const gatewayOffline = '无法连接本地网关，请先运行 pepsidot start';

const help = `PepsiDot ${version}

用法 pepsidot <命令> [选项]
  init                                 初始化本地配置
  doctor [--strict]                    检查运行环境
  start                                启动网关
  status [--json]                      查看网关和应用状态
  logs [-n <行数>] [--level error|warn|info] [--json]
  daemon install | uninstall | status | restart
  chat [--session <id>] [--strict] [消息]
  backup export <archive> [--encrypt] | restore <archive>
  --version, -v                        显示版本
  --help, -h                           显示帮助

交互聊天输入 /exit 退出。`;

async function chat() {
  const { config } = loadConfig();
  let session = 'main';
  let strict = false;
  const words: string[] = [];
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === '--strict') strict = true;
    else if (arg === '--session') {
      const requested = sessionName.safeParse(args[++index]);
      if (!requested.success) throw new Error('--session 需要有效的会话 ID');
      session = requested.data;
    } else words.push(arg);
  }
  const text = words.join(' ').trim();
  const url = `http://127.0.0.1:${config.port}`;
  const sessionPath = `/api/sessions/${encodeURIComponent(session)}`;
  const api = async (path: string, body?: object) => {
    const response = await fetch(url + path, {
      method: body ? 'POST' : 'GET', headers: { 'x-pepsidot': '1', 'content-type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(10_000),
    }).catch(() => { throw new Error(gatewayOffline); });
    if (!response.ok) {
      const payload = await response.json().catch(() => null) as { error?: unknown } | null;
      throw new Error(typeof payload?.error === 'string' ? payload.error : '本地网关拒绝了请求');
    }
  };
  await api('/api/health');
  const socket = new WebSocket(`ws://127.0.0.1:${config.port}/ws?session=${encodeURIComponent(session)}`, { handshakeTimeout: 10_000 });
  socket.on('error', () => socket.terminate());
  await once(socket, 'open').catch(() => { throw new Error(gatewayOffline); });
  const idle = new AbortController();
  let sending = false;
  const stop = () => {
    if (!sending) idle.abort();
    else void api(sessionPath + '/cancel', {}).catch(() => socket.terminate());
  };
  process.on('SIGINT', stop);
  const send = (text: string) => /^(?:停|停止|取消|\/stop)$/i.test(text)
    ? api(sessionPath + '/cancel', {})
    : new Promise<void>((resolve, reject) => {
    const requestId = randomUUID();
    let turn: string | undefined;
    const receive = (raw: Buffer) => {
      let event: Event;
      try { event = JSON.parse(raw.toString()) as Event; }
      catch { return; }
      if (!event || typeof event !== 'object') return;
      if (event.type === 'start' && event.requestId === requestId) turn = event.turn;
      if (!turn || event.turn !== turn) return;
      if (event.type === 'delta') process.stdout.write(event.text);
      if (event.type === 'error') process.stderr.write(`\n${event.text}\n`);
      if (event.type === 'BROWSER_HANDOFF') console.log(`\n请在隔离浏览器中处理${event.reason} ${event.url}\n`);
      if (event.type === 'mutation') console.log(`\n${event.mutation.diff}`);
      if (event.type === 'approval' && event.ticket.items.some(item => item.status === 'PENDING')) {
        console.log(`\n有待处理的审批，请打开 ${url}\n`);
      }
      if (event.type === 'done') {
        console.log();
        clear();
        if (event.status !== 'finished') process.exitCode = 1;
        resolve();
      }
    };
    const disconnected = () => { clear(); reject(new Error('网关连接已关闭')); };
    const clear = () => {
      socket.off('message', receive);
      socket.off('close', disconnected);
    };
    socket.on('message', receive);
    socket.once('close', disconnected);
    void api(sessionPath + '/chat', { text, strict, requestId }).catch(error => { clear(); reject(error); });
  });
  const submit = async (input: string) => {
    sending = true;
    try { await send(input); } finally { sending = false; }
  };
  try {
    if (text) await submit(text);
    else {
      const reader = createInterface({ input: process.stdin, output: process.stdout });
      reader.on('SIGINT', stop);
      reader.once('close', () => idle.abort());
      try {
        while (!idle.signal.aborted) {
          const input = (await reader.question('你 › ', { signal: idle.signal })).trim();
          if (input === '/exit') break;
          if (input) await submit(input);
        }
      } catch (error) {
        if (!idle.signal.aborted) throw error;
      } finally { reader.close(); }
    }
  } finally {
    process.off('SIGINT', stop);
    socket.close();
  }
}

async function worker(home?: string, startup = false) {
  const log = installFileLogger(home ?? configHome());
  log('info', 'gateway starting', { pid: process.pid });
  const gateway = await listenGateway({home}).catch(error => {
    log('error', 'gateway startup failed', error);
    throw error;
  });
  const pidFile = startup ? startupPidFile(gateway.home) : undefined;
  if (pidFile) try { await writeFile(pidFile,String(process.pid)); }
  catch (error) {
    log('error', 'gateway startup failed', error);
    await gateway.close();
    throw error;
  }
  let stopping = false;
  const stop = () => {
    if (stopping) return;
    stopping = true;
    log('info', 'gateway stopping');
    void gateway.close().then(() => { if (pidFile) return unlink(pidFile).catch(error => { if (error.code !== 'ENOENT') throw error; }); })
      .then(() => log('info', 'gateway stopped'))
      .catch(error => { log('error', 'gateway shutdown failed', error); process.exitCode = 1; }).finally(() => {
      if (process.connected) process.disconnect?.();
    });
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  if (process.send) {
    process.once('disconnect', stop);
    process.on('message', message => { if (message === 'stop') stop(); });
  }
  log('info', 'gateway started', { pid: process.pid, port: gateway.port });
  console.log(`PepsiDot 已启动 http://127.0.0.1:${gateway.port}`);
  process.send?.('ready');
}

async function supervisedStart() {
  const stopping = new AbortController();
  let child: ReturnType<typeof fork> | undefined;
  let escalation: ReturnType<typeof setTimeout> | undefined;
  const stop = () => {
    if (stopping.signal.aborted) {
      child?.kill('SIGKILL');
      return;
    }
    stopping.abort();
    if (child?.connected) child.send('stop', () => {});
    if (child) escalation = setTimeout(() => child?.kill('SIGKILL'), 8000);
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  let failures = 0;
  try {
    while (!stopping.signal.aborted) {
      const launch = Date.now();
      let ready = false;
      child = fork(entry, ['gateway-worker'], { windowsHide: true });
      child.on('message', message => { if (message === 'ready') ready = true; });
      const [code] = await once(child, 'exit') as [number | null, NodeJS.Signals | null];
      child = undefined;
      if (stopping.signal.aborted || code === 0) break;
      if (!ready) {
        process.exitCode = code ?? 1;
        break;
      }
      failures = Date.now() - launch >= 60_000 ? 1 : failures + 1;
      if (failures > 5) throw new Error('网关多次退出，已停止自动重启');
      console.error('网关异常退出，正在恢复');
      try { await delay(250 * 2 ** (failures - 1), undefined, { signal: stopping.signal }); }
      catch (error) { if (!stopping.signal.aborted) throw error; }
    }
  } finally {
    clearTimeout(escalation);
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
  }
}

try {
  if (action === '--version' || action === '-v') {
    console.log(version);
  } else if (action === 'start') {
    await supervisedStart();
  } else if (action === 'gateway-worker' && (process.send || args.includes('--standalone'))) {
    const at = args.indexOf('--home');
    if (at >= 0 && !args[at+1]) throw new Error('--home 需要数据目录');
    await worker(at >= 0 ? args[at+1] : undefined,args.includes('--startup'));
  } else if (action === 'init') {
    await init();
  } else if (action === 'doctor') {
    await doctor(args.includes('--strict'));
  } else if (action === 'status') {
    const { values } = parseArgs({ args, options: { json: { type: 'boolean' } } });
    const { home, workspace, config } = loadConfig();
    await status(config.port, workspace, await daemonRegistration(entry, home, config.port), Boolean(values.json));
  } else if (action === 'logs') {
    const { values } = parseArgs({ args, options: {
      lines: { type: 'string', short: 'n', default: '50' }, level: { type: 'string' }, json: { type: 'boolean' },
    } });
    const lines = Number(values.lines);
    if (!/^\d+$/.test(values.lines) || !Number.isSafeInteger(lines)) throw new Error('-n 需要非负整数');
    if (values.level !== undefined && !['error', 'warn', 'info'].includes(values.level)) {
      throw new Error('--level 需要 error、warn 或 info');
    }
    await logs(configHome(), lines, values.level as LogLevel | undefined, Boolean(values.json));
  } else if (action === 'daemon') {
    const { home,config } = loadConfig();
    if (args[0] === 'status') {
      const service = await daemonRegistration(entry, home, config.port);
      console.log(service.detail ?? '未找到已注册的 PepsiDot 守护任务');
      const running = await health(config.port);
      console.log(running ? '网关在线，PID '+running.pid : '网关未响应');
    } else console.log(await daemon(args[0],entry,home,config.port));
  } else if (action === 'backup') {
    const [operation,archive,...flags] = args;
    if (!archive || !['export','restore'].includes(operation) || flags.some(flag=>flag!=='--encrypt') ||
      operation === 'restore' && (archive === '--encrypt' || flags.length)) {
      throw new Error('用法 pepsidot backup export <archive> [--encrypt] 或 pepsidot backup restore <archive>');
    }
    if (operation === 'export') {
      const password = flags.includes('--encrypt') ? await passphrase('输入备份口令 ') : undefined;
      console.log('已导出 '+await exportBackup(configHome(),archive,password));
    } else {
      const file = await open(archive,'r');
      const header = Buffer.alloc(10);
      try { await file.read(header); } finally { await file.close(); }
      const password = header.toString() === 'PEPSIDOT1\0' ? await passphrase('输入备份口令 ') : undefined;
      const {missingEnv,missingPaths,priorWorkspace} = await restoreBackup(configHome(),archive,password);
      console.log('已恢复 '+configHome());
      for (const name of missingEnv) console.log('缺少环境变量 '+name);
      for (const item of missingPaths) if (item) console.log('需调整宿主机路径 '+item.name+' '+item.path);
      if (priorWorkspace) console.log('原工作区 '+priorWorkspace+' 的内容已恢复到新数据目录下的 workspace');
    }
  } else if (action === 'chat') {
    await chat();
  } else {
    console.log(help);
  }
} catch (error) {
  process.stderr.write(`${error instanceof Error ? error.message : 'PepsiDot 启动失败'}\n`);
  process.exitCode = 1;
}
