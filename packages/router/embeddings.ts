import type { Embed } from '../memory/memories.js';
import { localEndpoint, type Config } from '../shared/config.js';
import { compatibleConnection, type OutboundNetworkAuditor } from './network.js';

function embeddingInput(model: string, texts: string[], purpose: Parameters<Embed>[3]) {
  if (/^nomic-embed-text(?::|$)/.test(model)) {
    return texts.map(text => `search_${purpose}: ${text}`);
  }
  if (/^qwen3-embedding(?::|$)/i.test(model) && purpose === 'query') {
    return texts.map(text => `Instruct: Retrieve personal memory facts that answer the question.\nQuery: ${text}`);
  }
  return texts;
}

function validateVectors(vectors: unknown, count: number): number[][] {
  if (!Array.isArray(vectors) || vectors.length !== count || vectors.some(vector =>
    !Array.isArray(vector) || !vector.length || vector.length !== vectors[0].length ||
    vector.some(value => !Number.isFinite(value)))) {
    throw new Error('Embedding 返回了无效的向量');
  }
  return vectors;
}

export function ollamaEmbeddings(config: Config, network: OutboundNetworkAuditor): Embed {
  return ollamaEmbed({ url: config.ollama.url, model: config.ollama.embedding_model, allow_private_lan: false }, network);
}

function ollamaEmbed(backend: Omit<Extract<Config['local_embedding'], { provider: 'ollama' }>, 'provider'>,
  network: OutboundNetworkAuditor): Embed {
  const url = localEndpoint(backend.url);
  const model = backend.model;
  let verifiedUntil = 0;
  return async (scope, texts, signal, purpose) => {
    const send = network.for(scope, 'ollama_embed', url.origin, backend.allow_private_lan);
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(20_000)]);
    if (verifiedUntil <= Date.now()) {
      const check = await send(url.origin + '/api/show', {
        method: 'POST', headers: { 'content-type': 'application/json' }, signal: deadline,
        body: JSON.stringify({ model }),
      });
      if (!check.ok) await check.body?.cancel();
      const details = check.ok ? await check.json() as Record<string, unknown> : undefined;
      if (!details?.model_info || details.remote_host || details.remote_model) throw new Error('本机 Embedding 模型不可用');
      verifiedUntil = Date.now() + 45_000;
    }
    const input = embeddingInput(model, texts, purpose);
    try {
      const response = await send(url.origin + '/api/embed', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        signal: deadline,
        body: JSON.stringify({ model, input }),
      });
      if (!response.ok) { await response.body?.cancel(); throw new Error('本地 Embedding 不可用'); }
      return validateVectors((await response.json())?.embeddings, texts.length);
    } catch (error) {
      verifiedUntil = 0;
      throw error;
    }
  };
}

export function embeddingIdentity(config: Config) {
  const backend = config.local_embedding;
  if (backend.provider === 'none') return;
  if (backend.provider === 'ollama' && localEndpoint(backend.url).origin === localEndpoint(config.ollama.url).origin) {
    return backend.model;
  }
  const endpoint = backend.provider === 'ollama' ? localEndpoint(backend.url).origin : compatibleConnection(backend).baseURL;
  return JSON.stringify([backend.provider, endpoint, backend.model]);
}

export function localEmbeddings(config: Config, network: OutboundNetworkAuditor): Embed | undefined {
  const backend = config.local_embedding;
  if (backend.provider === 'none') return;
  if (backend.provider === 'ollama') return ollamaEmbed(backend, network);
  return async (scope, texts, signal, purpose) => {
    const connection = compatibleConnection(backend);
    const send = network.for(scope, 'local_embed', connection.origin, backend.allow_private_lan);
    const response = await send(connection.baseURL + '/embeddings', {
      method: 'POST', headers: { ...connection.headers, 'content-type': 'application/json' },
      signal: AbortSignal.any([signal, AbortSignal.timeout(20_000)]),
      body: JSON.stringify({ model: backend.model, input: embeddingInput(backend.model, texts, purpose) }),
    });
    if (!response.ok) { await response.body?.cancel(); throw new Error('本地 Embedding 不可用'); }
    const data = (await response.json())?.data as { index?: number; embedding: number[] }[] | undefined;
    if (!Array.isArray(data) || data.some(row => !row || typeof row !== 'object')) {
      throw new Error('Embedding 返回了无效的向量列表');
    }
    if (data.some(row => row.index !== undefined)) {
      data.sort((a, b) => (a.index ?? -1) - (b.index ?? -1));
      if (data.some((row, index) => row.index !== index)) throw new Error('Embedding 返回了无效的向量序号');
    }
    return validateVectors(data.map(row => row.embedding), texts.length);
  };
}
