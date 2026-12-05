import type { Embed } from '../memory/memories.js';
import type { Config } from '../shared/config.js';
import type { OutboundNetworkAuditor } from './network.js';

export function ollamaEmbeddings(config: Config, network: OutboundNetworkAuditor): Embed {
  const url = new URL(config.ollama.url);
  if (url.hostname === 'localhost') url.hostname = '127.0.0.1';
  const model = config.ollama.embedding_model;
  let localModel = false;
  return async (scope, texts, signal, purpose) => {
    const send = network.for(scope, 'ollama_embed', url.origin);
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(20_000)]);
    if (!localModel) {
      const check = await send(url.origin + '/api/show', {
        method: 'POST', headers: { 'content-type': 'application/json' }, signal: deadline,
        body: JSON.stringify({ model }),
      });
      const details = check.ok ? await check.json() as Record<string, unknown> : undefined;
      if (!details?.model_info || details.remote_host || details.remote_model) throw new Error('本机 Embedding 模型不可用');
      localModel = true;
    }
    let input = texts;
    if (/^nomic-embed-text(?::|$)/.test(model)) {
      input = texts.map(text => `search_${purpose}: ${text}`);
    } else if (/^qwen3-embedding(?::|$)/i.test(model) && purpose === 'query') {
      input = texts.map(text => `Instruct: Retrieve personal memory facts that answer the question.\nQuery: ${text}`);
    }
    const response = await send(url.origin + '/api/embed', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      signal: deadline,
      body: JSON.stringify({ model, input }),
    });
    if (!response.ok) throw new Error('本地 Embedding 不可用');
    return (await response.json()).embeddings;
  };
}
