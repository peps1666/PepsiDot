import type { Hono } from 'hono';
import { z } from 'zod';
import type { Config } from '../../packages/shared/config.js';
import { version } from '../../packages/shared/protocol.js';
import { readGatewayLogs, redactLogText } from './logger.js';

const logQuery = z.object({
  limit: z.coerce.number().int().min(1).max(500).default(100),
  level: z.enum(['info', 'warn', 'error']).optional(),
  q: z.string().max(200).optional(),
});

const configured = (name?: string) => name !== undefined && Boolean(process.env[name]);
type Slot = NonNullable<Config['slots']['main']>;

function modelSummary(choice: Slot['primary']) {
  const { provider, model } = choice;
  if (!('key_env' in choice)) return { provider, model };
  return { provider, model, keyEnv: choice.key_env, envConfigured: configured(choice.key_env) };
}

function slotSummary(slot?: Slot) {
  return slot && { primary: modelSummary(slot.primary), fallback: slot.fallback.map(modelSummary) };
}

function channelSummary(envVar?: string, ownerId?: string) {
  return { configured: envVar !== undefined, envVar, envConfigured: configured(envVar), ownerConfigured: Boolean(ownerId) };
}

function configSummary(config: Config, workspace: string) {
  const chat = config.local_llm;
  const embedding = config.local_embedding;
  const chatKey = chat.provider === 'openai_compatible' ? chat.api_key_env : undefined;
  const embeddingKey = embedding.provider === 'openai_compatible' ? embedding.api_key_env : undefined;
  const { cloud, slots, budget, channels } = config;
  return {
    port: config.port, workspace, maxSteps: config.max_steps, contextTokens: config.context_tokens,
    localLlm: { provider: chat.provider, model: chat.model, baseUrl: chat.base_url,
      allowPrivateLan: chat.allow_private_lan, apiKeyEnv: chatKey, apiKeyConfigured: configured(chatKey) },
    localEmbedding: { provider: embedding.provider, model: embedding.provider === 'none' ? undefined : embedding.model,
      url: embedding.provider === 'ollama' ? embedding.url : embedding.provider === 'openai_compatible' ? embedding.base_url : undefined,
      apiKeyEnv: embeddingKey, apiKeyConfigured: configured(embeddingKey) },
    cloud: cloud && modelSummary(cloud),
    slots: { main: slotSummary(slots.main), fast: slotSummary(slots.fast),
      heartbeat: slotSummary(slots.heartbeat), private: slotSummary(slots.private) },
    budget: { dailyHardCapUsd: budget.daily_hard_cap_usd, monthlyHardCapUsd: budget.monthly_hard_cap_usd,
      softWarnRatio: budget.soft_warn_ratio, interactiveReserveRatio: budget.interactive_reserve_ratio,
      timezone: budget.timezone, pricedModels: Object.keys(config.pricing) },
    privacy: { strictRules: config.privacy_rules, sensitiveRules: config.privacy_rules_sensitive,
      strictLocalChannelEgress: config.strict_local_channel_egress, confirmStrictLocalEgress: config.confirm_strict_local_egress },
    dnd: config.dnd, heartbeat: config.heartbeat,
    vaults: config.vaults.map(({ id, path, privacy, include_globs }) => ({ id, path, privacy, includeGlobs: include_globs })),
    channels: { telegram: channelSummary(channels.telegram?.token_env, channels.telegram?.owner_id),
      feishu: channelSummary(channels.feishu?.app_secret_env, channels.feishu?.owner_id) },
    webhooks: Object.entries(config.webhooks).map(([id, hook]) => ({ id, targetChannel: hook.target_channel,
      envVar: hook.secret_env, envConfigured: configured(hook.secret_env) })),
    mcp: config.mcp.map(entry => ({ name: entry.name, description: redactLogText(entry.description), transport: entry.transport,
      timeoutMs: entry.timeout_ms, permissionCount: Object.keys(entry.permissions).length })),
    commands: Object.keys(config.commands),
    mailAccounts: config.mail.accounts.map(account => ({ id: account.id, label: account.label, host: account.host,
      port: account.port, folders: account.folders, privacy: account.privacy, targetChannel: account.target_channel,
      authConfigured: configured(account.password_env ?? account.access_token_env) })),
  };
}

export function registerDiagnostics(app: Hono, config: Config, home: string, workspace: string) {
  const startedAt = new Date().toISOString();
  const uptimeAtStart = process.uptime();
  app.get('/api/health', c => c.json({ service: 'PepsiDot', pid: process.pid, version, workspace,
    startedAt, uptimeSec: Math.floor(process.uptime() - uptimeAtStart), nodeVersion: process.version }));
  app.get('/api/config/summary', c => c.json(configSummary(config, workspace)));
  app.get('/api/logs', async c => {
    const { limit, level, q } = logQuery.parse(c.req.query());
    return c.json(await readGatewayLogs(home, { limit, level, query: q }));
  });
}
