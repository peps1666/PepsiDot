#!/usr/bin/env node
import { randomUUID } from 'node:crypto';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline/promises';
import { open, unlink, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import WebSocket from 'ws';
import { listenGateway } from '../gateway/server.js';
import { configHome, loadConfig } from '../../packages/shared/config.js';
import type { Event } from '../../packages/shared/protocol.js';

import { exportBackup, restoreBackup } from './backup.js';
import { daemon, startupPidFile } from './daemon.js';
import { doctor, health, init, passphrase } from './maintenance.js';

const [action, ...args] = process.argv.slice(2);

async function chat() {
  const { config } = loadConfig();
  const strict = args.includes('--strict');
  const text = args.filter(arg => arg !== '--strict').join(' ').trim();
  const url = `http://127.0.0.1:${config.port}`;
  const api = async (path: string, body?: object) => {
    const response = await fetch(url + path, {
      method: body ? 'POST' : 'GET', headers: { 'x-pepsidot': '1', 'content-type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (!response.ok) throw new Error('本地网关拒绝了请求');
  };
  await api('/api/health');
  const socket = new WebSocket(`ws://127.0.0.1:${config.port}/ws?session=main`);
  await once(socket, 'open');
  const stop = () => { void api('/api/sessions/main/cancel', {}).catch(() => socket.close()); };
  process.on('SIGINT', stop);
  const send = (text: string) => /^(?:停|停止|取消|\/stop)$/i.test(text)
    ? api('/api/sessions/main/cancel', {})
    : new Promise<void>((resolve, reject) => {
    const requestId = randomUUID();
    let turn: string | undefined;
    const receive = (raw: Buffer) => {
      const event = JSON.parse(raw.toString()) as Event;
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
    void api('/api/sessions/main/chat', { text, strict, requestId }).catch(error => { clear(); reject(error); });
  });
  try {
    if (text) await send(text);
    else {
      const reader = createInterface({ input: process.stdin, output: process.stdout });
      try {
        while (true) {
          const input = (await reader.question('你 › ')).trim();
          if (input === '/exit') break;
          if (input) await send(input);
        }
      } finally { reader.close(); }
    }
  } finally {
    process.off('SIGINT', stop);
    socket.close();
  }
}

async function worker(home?: string, startup = false) {
  const gateway = await listenGateway({home});
  const pidFile = startup ? startupPidFile(gateway.home) : undefined;
  if (pidFile) {
    try { await writeFile(pidFile,String(process.pid)); }
    catch (error) { await gateway.close(); throw error; }
  }
  let stopping = false;
  const stop = () => {
    if (stopping) return;
    stopping = true;
    void gateway.close().then(() => { if (pidFile) return unlink(pidFile).catch(error => { if (error.code !== 'ENOENT') throw error; }); })
      .catch(() => { process.exitCode = 1; }).finally(() => {
      if (process.connected) process.disconnect?.();
    });
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  if (process.send) {
    process.once('disconnect', stop);
    process.on('message', message => { if (message === 'stop') stop(); });
  }
  console.log(`PepsiDot 已启动 http://127.0.0.1:${gateway.port}`);
  process.send?.('ready');
}

async function supervisedStart() {
  let stopped = false;
  let child: ReturnType<typeof fork> | undefined;
  const stop = () => {
    stopped = true;
    if (child?.connected) child.send('stop', () => {});
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  let failures = 0;
  try {
    while (!stopped) {
      const launch = Date.now();
      let ready = false;
      child = fork(fileURLToPath(import.meta.url), ['gateway-worker'], { windowsHide: true });
      child.on('message', message => { if (message === 'ready') ready = true; });
      const [code] = await once(child, 'exit') as [number | null, NodeJS.Signals | null];
      if (stopped || code === 0) break;
      if (!ready) {
        process.exitCode = code ?? 1;
        break;
      }
      failures = Date.now() - launch >= 60_000 ? 1 : failures + 1;
      if (failures > 5) throw new Error('网关多次退出，已停止自动重启');
      console.error('网关异常退出，正在恢复');
      await delay(250 * 2 ** (failures - 1));
    }
  } finally {
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
  }
}

try {
  if (action === 'start') {
    await supervisedStart();
  } else if (action === 'gateway-worker' && (process.send || args.includes('--standalone'))) {
    const at = args.indexOf('--home');
    if (at >= 0 && !args[at+1]) throw new Error('--home 需要数据目录');
    await worker(at >= 0 ? args[at+1] : undefined,args.includes('--startup'));
  } else if (action === 'init') {
    await init();
  } else if (action === 'doctor') {
    await doctor();
  } else if (action === 'daemon') {
    const { home,config } = loadConfig();
    if (args[0] === 'status') {
      try { console.log(await daemon('status',fileURLToPath(import.meta.url),home,config.port)); }
      catch { console.log('未找到已注册的 PepsiDot 守护任务'); }
      const running = await health(config.port);
      console.log(running ? '网关在线，PID '+running.pid : '网关未响应');
    } else console.log(await daemon(args[0],fileURLToPath(import.meta.url),home,config.port));
  } else if (action === 'backup') {
    const [operation,archive,...flags] = args;
    if (!archive || !['export','restore'].includes(operation) || flags.some(flag=>flag!=='--encrypt')) {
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
    console.log('pepsidot init | doctor | start\npepsidot daemon install | uninstall | status\npepsidot backup export <archive> [--encrypt] | restore <archive>\npepsidot chat [--strict] [消息]\n交互模式输入 /exit 退出。');
  }
} catch (error) {
  process.stderr.write(`${error instanceof Error ? error.message : 'PepsiDot 启动失败'}\n`);
  process.exitCode = 1;
}
