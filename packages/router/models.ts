import { createOpenAI } from '@ai-sdk/openai';
import { createAnthropic } from '@ai-sdk/anthropic';
import { createGoogleGenerativeAI } from '@ai-sdk/google';
import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import { jsonSchema, streamText, tool, type LanguageModel, type ModelMessage } from 'ai';
import { isLocalModel, localEndpoint, type Config } from '../shared/config.js';
import type { Message, Slot, ToolCall } from '../shared/protocol.js';
import { compatibleConnection, OutboundNetworkAuditor, type Fetch, type Scope } from './network.js';
import { BudgetError, type BudgetLedger } from './budget.js';
import { PiiVault, higherPrivacy } from './pii.js';

export type ToolSpec = { description: string; schema: Record<string, unknown> };
export type Generation = {
  messages: Message[];
  tools: Record<string, ToolSpec>;
  signal: AbortSignal;
  onText: (text: string) => void;
  maxOutputTokens?: number;
  purpose?: 'summary';
};
export type GenerationMeta = { slot: Slot; provider: string; model: string;
  usage?: { input: number; output: number; cached: number } };
export interface ModelRouter {
  generate(scope: Scope, request: Generation): Promise<{ text: string; calls: ToolCall[]; meta?: GenerationMeta }>;
}
type ModelChoice = NonNullable<Config['slots']['main']>['primary'];
const probeTtlMs = 45_000;

export async function compatibleModels(send: Fetch, connection: ReturnType<typeof compatibleConnection>, signal: AbortSignal) {
  try {
    const response = await send(connection.baseURL + '/models', { headers: connection.headers, signal });
    if (!response.ok) { await response.body?.cancel(); return; }
    const payload = await response.json();
    if (Array.isArray(payload?.data) && payload.data.every((entry: { id?: unknown } | null) => typeof entry?.id === 'string')) {
      return payload.data.map((entry: { id: string }) => entry.id) as string[];
    }
  } catch { /* The backend may only support the health endpoint. */ }
}

export async function compatibleHealth(send: Fetch, connection: ReturnType<typeof compatibleConnection>, signal: AbortSignal) {
  try {
    const response = await send(connection.origin + '/health', { headers: connection.headers, signal });
    await response.body?.cancel();
    return response.ok;
  } catch { return false; }
}

function modelMessages(messages: Message[]): ModelMessage[] {
  const mapped: ModelMessage[] = [];
  for (const message of messages) {
    if (message.role === 'assistant') {
      mapped.push({ role: 'assistant', content: [
        ...(message.text ? [{ type: 'text' as const, text: message.text }] : []),
        ...(message.calls ?? []).map(call => ({
          type: 'tool-call' as const, toolCallId: call.id, toolName: call.name, input: call.input,
        })),
      ] });
    } else if (message.role === 'tool') {
      const part = { type: 'tool-result' as const, toolCallId: message.call.id,
        toolName: message.call.name, output: { type: 'text' as const, value: message.text } };
      const previous = mapped.at(-1);
      if (previous?.role === 'tool') previous.content.push(part);
      else mapped.push({ role: 'tool', content: [part] });
    } else {
      mapped.push({ role: message.role, content: message.text });
    }
  }
  return mapped;
}

function estimateInput(messages: Message[], tools: Generation['tools']) {
  const serialized = JSON.stringify([modelMessages(messages), tools]);
  const parts = serialized.match(/[a-zA-Z]+|[0-9]+|[^\x00-\x7f]|[\x00-\x7f]/gu) ?? [];
  return 16 + messages.length * 8 + parts.reduce((sum, part) => {
    if (/^[a-zA-Z0-9]/.test(part)) return sum + Math.ceil(part.length / 2);
    if (part.length === 2) return sum + 4;
    return sum + (part.charCodeAt(0) > 127 ? 2 : 1);
  }, 0);
}

export class SdkModelRouter implements ModelRouter {
  private verified = new Map<string, number>();

  constructor(private config: Config, private network: OutboundNetworkAuditor, private ledger?: BudgetLedger) {}

  private async model(scope: Scope, candidate: ModelChoice, signal: AbortSignal, purpose?: Generation['purpose']):
    Promise<{ model: LanguageModel; invalidate?: () => void }> {
    const backend = this.config.local_llm;
    const deadline = () => AbortSignal.any([signal, AbortSignal.timeout(5_000)]);
    if (candidate.provider === 'local_openai') {
      if (backend.provider !== 'openai_compatible') throw new Error('请配置 OpenAI 兼容的 local_llm');
      const connection = compatibleConnection(backend);
      const localFetch = this.network.for(scope, purpose === 'summary' ? 'local_summary' : 'local_llm',
        connection.origin, backend.allow_private_lan);
      const key = JSON.stringify([candidate.provider, connection.baseURL, candidate.model]);
      if ((this.verified.get(key) ?? 0) <= Date.now()) {
        const available = await compatibleModels(localFetch, connection, deadline());
        signal.throwIfAborted();
        if (available ? !available.includes(candidate.model) : !await compatibleHealth(localFetch, connection, deadline())) {
          throw new Error('OpenAI 兼容本地模型不可用');
        }
        // A health-only backend has confirmed reachability, without confirming the requested model.
        if (available) this.verified.set(key, Date.now() + probeTtlMs);
      }
      return { model: createOpenAICompatible({ name: 'local_openai', baseURL: connection.baseURL, apiKey: connection.apiKey,
        fetch: localFetch }).chatModel(candidate.model), invalidate: () => this.verified.delete(key) };
    }
    if (candidate.provider === 'ollama') {
      const ollama = backend.provider === 'ollama' ? backend : { base_url: this.config.ollama.url, allow_private_lan: false };
      const origin = localEndpoint(ollama.base_url).origin;
      const localFetch = this.network.for(scope, purpose === 'summary' ? 'ollama_summary' : 'ollama', origin, ollama.allow_private_lan);
      const key = JSON.stringify([candidate.provider, origin, candidate.model]);
      if ((this.verified.get(key) ?? 0) <= Date.now()) {
        const response = await localFetch(origin + '/api/show', {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ model: candidate.model }),
          signal: deadline(),
        });
        if (!response.ok) await response.body?.cancel();
        const model = response.ok ? await response.json() as Record<string, unknown> : undefined;
        if (!model?.model_info || model.remote_host || model.remote_model) {
          throw new Error('Ollama 未提供可用的本地模型');
        }
        this.verified.set(key, Date.now() + probeTtlMs);
      }
      return { model: createOpenAICompatible({
        name: 'ollama', baseURL: origin + '/v1', fetch: localFetch,
      }).chatModel(candidate.model), invalidate: () => this.verified.delete(key) };
    }
    const cloud = candidate;
    const apiKey = process.env[cloud.key_env];
    if (!apiKey) throw new Error(`缺少模型环境变量 ${cloud.key_env}`);
    const options = { apiKey, fetch: this.network.for(scope, purpose === 'summary' ? 'cloud_summary' : 'cloud_llm') };
    switch (cloud.provider) {
      case 'openai': return { model: createOpenAI(options).chat(cloud.model) };
      case 'anthropic': return { model: createAnthropic(options)(cloud.model) };
      case 'gemini': return { model: createGoogleGenerativeAI(options)(cloud.model) };
      case 'deepseek': return { model: createOpenAICompatible({
        ...options, name: 'deepseek', baseURL: 'https://api.deepseek.com/v1',
      }).chatModel(cloud.model) };
    }
  }

  async generate(scope: Scope, request: Generation) {
    const vault = scope.vault ?? new PiiVault();
    const masked = vault.transform(request.messages);
    if (vault.sensitive) scope.privacy = higherPrivacy(scope.privacy, 'SENSITIVE');
    const slot: Slot = scope.privacy === 'STRICT_LOCAL' ? 'private' : request.purpose === 'summary' ? 'fast' : scope.slot ?? 'main';
    const backend = this.config.local_llm;
    const local = { provider: backend.provider === 'openai_compatible' ? 'local_openai' : 'ollama', model: backend.model } as const;
    const chosen = this.config.slots[slot] ?? (slot !== 'private' ? this.config.slots.main : undefined);
    const preferred = chosen ? [chosen.primary, ...chosen.fallback] :
      slot !== 'private' && this.config.cloud ? [this.config.cloud] : [];
    const candidates = [...preferred, local].filter((entry, i, all) =>
      (!(scope.privacy === 'STRICT_LOCAL' || scope.localOnly) || isLocalModel(entry.provider)) &&
      all.findIndex(value => value.provider === entry.provider && value.model === entry.model) === i);
    let denied: BudgetError | undefined;
    let last: ModelChoice | undefined;
    let primaryCloudError: string | undefined;
    let implicitLocalUnavailable = false;
    const maxOutput = request.maxOutputTokens ?? 2048;
    for (const candidate of candidates) {
      request.signal.throwIfAborted();
      last = candidate;
      const isLocal = isLocalModel(candidate.provider);
      const price = isLocal ? undefined : this.config.pricing[`${candidate.provider}:${candidate.model}`] ?? this.config.pricing[candidate.model];
      const messages = isLocal ? request.messages : masked;
      let hold: Awaited<ReturnType<BudgetLedger['reserve']>> | undefined;
      let received = false;
      let visible = false;
      let invalidate: (() => void) | undefined;
      let usage: Parameters<BudgetLedger['settle']>[2];
      const observe = (tokens?: { inputTokens?: number; outputTokens?: number; cachedInputTokens?: number }) => {
        if (!tokens) return;
        received ||= (tokens.inputTokens ?? 0) > 0 || (tokens.outputTokens ?? 0) > 0;
        if (tokens.inputTokens !== undefined && tokens.outputTokens !== undefined) {
          usage = { input: tokens.inputTokens, output: tokens.outputTokens, cached: tokens.cachedInputTokens ?? 0 };
        }
      };
      const settle = () => {
        const reservation = hold;
        hold = undefined;
        if (!reservation) return;
        if (received) {
          const usd = this.ledger!.settle(reservation, price, usage);
          scope.onUsage?.(usd);
        } else this.ledger!.release(reservation.id);
      };
      try {
        const resolved = await this.model(scope, candidate, request.signal, request.purpose);
        invalidate = resolved.invalidate;
        hold = await this.ledger?.reserve({ turn: scope.turn, slot, priority: scope.priority ?? 'P0', provider: candidate.provider,
          model: candidate.model, price, estimatedInput: isLocal ? 0 : estimateInput(messages, request.tools),
          maxOutput, signal: request.signal });
        const tools = Object.fromEntries(Object.entries(request.tools).map(([name, spec]) =>
          [name, tool({ description: spec.description, inputSchema: jsonSchema(spec.schema) })]));
        scope.trace?.({ slot, provider: candidate.provider, model: candidate.model, messages: masked });
        const result = streamText({
          model: resolved.model,
          system: messages.filter(message => message.role === 'system').map(message => message.text).join('\n\n'),
          messages: modelMessages(messages.filter(message => message.role !== 'system')), tools,
          abortSignal: AbortSignal.any([request.signal, AbortSignal.timeout(180_000)]),
          maxRetries: 0, maxOutputTokens: maxOutput, onError: () => {},
        });
        let text = '';
        const calls: ToolCall[] = [];
        for await (const event of result.fullStream) {
          request.signal.throwIfAborted();
          if (event.type === 'error') throw event.error;
          if (event.type === 'abort') throw new Error('模型流已中断');
          if (event.type === 'text-delta') {
            visible ||= event.text.length > 0;
            received ||= visible;
            text += event.text;
            request.onText(event.text);
          }
          if (event.type === 'tool-call') {
            received = true;
            calls.push({ id: event.toolCallId, name: event.toolName, input: event.input });
          }
          if (event.type === 'tool-input-delta' || event.type === 'reasoning-delta') received = true;
          if (event.type === 'finish-step') observe(event.usage);
          if (event.type === 'finish') observe(event.totalUsage);
        }
        request.signal.throwIfAborted();
        if (hold) {
          try { observe(await result.usage); }
          catch (error) { if (!received) throw error; }
          settle();
        }
        return { text, calls, meta: { slot, provider: candidate.provider, model: candidate.model, usage } };
      } catch (error) {
        if (!(error instanceof BudgetError)) invalidate?.();
        settle();
        request.signal.throwIfAborted();
        const message = error instanceof Error ? error.message : String(error);
        const key = 'key_env' in candidate && process.env[candidate.key_env];
        const detail = new PiiVault().mask(key ? message.replaceAll(key, '[REDACTED]') : message).slice(0, 1000);
        const status = error && typeof error === 'object' && 'statusCode' in error && typeof error.statusCode === 'number'
          ? 'HTTP ' + error.statusCode + ' ' : '';
        const attempt = status + detail;
        scope.trace?.({ slot, provider: candidate.provider, model: candidate.model, messages: [], attempt });
        if (error instanceof BudgetError) {
          denied = error;
        } else {
          if (!isLocal) primaryCloudError ??= attempt;
          if (candidate === local && !received) implicitLocalUnavailable = true;
        }
        if (visible) break;
      }
    }
    if (denied) throw new BudgetError(denied.message + '，本地接管不可用');
    if (primaryCloudError && implicitLocalUnavailable) throw new Error(primaryCloudError);
    if (last?.provider === 'ollama') throw new Error(`本地 Ollama 请求失败。请启动 Ollama 并确认已安装本机模型 ${last.model}。`);
    if (last?.provider === 'local_openai') throw new Error(`OpenAI 兼容本地模型请求失败。请运行 pepsidot doctor 并确认已加载 ${last.model}。`);
    throw new Error('云模型请求失败。请检查模型配置、密钥和网络连接。');
  }
}
