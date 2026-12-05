import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { stringify } from 'yaml';
import { listenGateway } from '../../dist/apps/gateway/server.js';

const model = process.env.PEPSIDOT_OLLAMA_MODEL ?? 'qwen3:4b';
const url = process.env.PEPSIDOT_OLLAMA_URL ?? 'http://127.0.0.1:11434';
mkdirSync('.work', { recursive: true });
const home = mkdtempSync(resolve('.work', 'ollama-smoke-'));
writeFileSync(join(home, 'config.yaml'), stringify({
  ollama: { model, url },
  context_tokens: 2200,
  cloud: { provider: 'openai', model: 'never-use', key_env: 'PEPSIDOT_UNUSED_CLOUD_KEY' },
}));
const gateway = await listenGateway({ home, port: 0, extraction: false });
const api = `http://127.0.0.1:${gateway.port}`;
const get = route => fetch(api + route).then(response => response.json());
const post = (route, body) => fetch(api + route, {
  method: 'POST', headers: { 'x-pepsidot': '1', 'content-type': 'application/json' },
  body: JSON.stringify(body),
});
const marker = 'MANGO-8473';
const workspace = join(home, 'workspace');
const doc = join(workspace, 'api.md');
const original = Buffer.from('# API\r\nTODO_STATUS\r\n');
writeFileSync(doc, original);
writeFileSync(join(workspace, 'memo.md'), `---\nprivacy: strict_local\n---\n给定代号是 ${marker}。\n`);

async function run(session, text) {
  const started = performance.now();
  const requestId = randomUUID();
  const result = await post(`/api/sessions/${session}/chat`, { text, requestId, strict: true });
  assert.equal(result.status, 202);
  let firstToken;
  for (let i = 0; i < 2000; i++) {
    const state = await get(`/api/sessions/${session}`);
    const start = state.events.find(event => event.type === 'start' && event.requestId === requestId);
    const events = state.events.filter(event => event.turn === start?.turn);
    if (firstToken === undefined && events.some(event => event.type === 'delta')) {
      firstToken = Math.round(performance.now() - started);
    }
    const done = events.find(event => event.type === 'done');
    if (done) {
      assert.equal(done.status, 'finished', JSON.stringify(state.events));
      return { ...state, events, firstToken };
    }
    await delay(200);
  }
  throw new Error('OLLAMA_SMOKE_TIMEOUT');
}

try {
  const read = await run('private-read', '请用 read_file 读取 memo.md，找到其中的代号。最终只输出代号。 /no_think');
  assert(read.events.some(event => event.type === 'tool_result' && event.call.name === 'read_file' && event.text.includes(marker)));
  assert(read.events.filter(event => event.type === 'delta').map(event => event.text).join('').includes(marker));
  const followUp = await run('private-read', '请继续上轮对话，只回复笔记里的代号。' +
    '这段重复文字仅用于测试上下文压缩，无需复述。'.repeat(90) + ' /no_think');
  assert(followUp.events.filter(event => event.type === 'delta').map(event => event.text).join('').includes(marker));
  const edit = await run('private-edit', '请实际使用 edit_file 工具，把 api.md 中唯一的 TODO_STATUS 替换成 404 Not Found。保留其他内容。 /no_think');
  assert.equal(edit.mutations.length, 1);
  assert.equal(readFileSync(doc, 'utf8'), '# API\r\n404 Not Found\r\n');
  const reverted = await post(`/api/mutations/${edit.mutations[0].id}/undo`, {});
  assert.equal(reverted.status, 200);
  assert.deepEqual(readFileSync(doc), original);
  const audit = gateway.store.db.prepare(`
    SELECT COUNT(*) AS requests, SUM(publicBytes) AS publicBytes,
      SUM(kind = 'ollama_summary') AS summaryRequests FROM outbound_audit
  `).get();
  assert.equal(audit.publicBytes, 0);
  assert(audit.summaryRequests > 0);
  console.log(JSON.stringify({ model, home, firstTokenMs: read.firstToken, read: true, edit: true, byteUndo: true, ...audit }));
} finally {
  await gateway.close();
}
