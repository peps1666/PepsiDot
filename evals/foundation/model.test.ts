import { expect, test } from 'vitest';
import { configSchema } from '../../packages/shared/config.js';
import { Store } from '../../packages/memory/store.js';
import { SdkModelRouter } from '../../packages/router/models.js';
import { OutboundNetworkAuditor } from '../../packages/router/network.js';

test('云模型流式协议探针使用配置的地址、凭证与出站计数', async () => {
  const store = new Store(':memory:');
  const key = 'PEPSIDOT_EVAL_CLOUD_KEY';
  const previous = process.env[key];
  process.env[key] = 'fixture-key';
  try {
    const config = configSchema.parse({ cloud: { provider: 'openai', model: 'fixture', key_env: key } });
    const auditor = new OutboundNetworkAuditor(store, async (input, init) => {
      expect(String(input)).toBe('https://api.openai.com/v1/chat/completions');
      expect(new Headers(init?.headers).get('authorization')).toBe('Bearer fixture-key');
      const body = await new Response(init?.body).json();
      expect(body).toMatchObject({ model: 'fixture', stream: true });
      const base = { id: 'fixture', object: 'chat.completion.chunk', created: 1, model: 'fixture' };
      const chunks = [
        { index: 0, delta: { role: 'assistant', content: '模型流已接通' }, finish_reason: null },
        { index: 0, delta: {}, finish_reason: 'stop' },
      ];
      return new Response(chunks.map(chunk => 'data: ' + JSON.stringify({ ...base, choices: [chunk] }) + '\n\n').join('') +
        'data: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } });
    });
    const router = new SdkModelRouter(config, auditor);
    const seen: string[] = [];
    const response = await router.generate({ privacy: 'PUBLIC' }, {
      messages: [{ role: 'user', text: '协议探针' }], tools: {}, signal: AbortSignal.timeout(1000),
      onText: text => seen.push(text),
    });
    expect(response.text).toBe('模型流已接通');
    expect(seen.join('')).toBe(response.text);
    const audit = store.db.prepare<[], { host: string; publicBytes: number }>('SELECT host, publicBytes FROM outbound_audit').get();
    expect(audit?.host).toBe('api.openai.com');
    expect(audit?.publicBytes).toBeGreaterThan(0);
  } finally {
    if (previous === undefined) delete process.env[key];
    else process.env[key] = previous;
    store.db.close();
  }
});
