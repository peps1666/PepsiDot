import type { Hono } from 'hono';
import { z } from 'zod';
import type { ConnectorRegistry } from '../../packages/connectors/registry.js';
import type { Vaults } from '../../packages/memory/vaults.js';
import type { Broadcast } from './app.js';
import { uuid } from './validation.js';

export function registerApps(app: Hono, registry: ConnectorRegistry, vaults: Vaults, broadcast: Broadcast) {
  app.get('/api/apps', c => c.json(registry.list()));
  app.post('/api/apps/vaults/sync', async c => {
    await vaults.refresh();
    return c.json({ vaults: registry.list().vaults });
  });
  app.post('/api/apps/mail/:accountId/test', async c => {
    const watcher = registry.mail(c.req.param('accountId'));
    return watcher ? c.json(await watcher.test()) : c.json({ error:'邮箱账户不存在' },404);
  });
  app.post('/api/apps/mail/:accountId/sync', async c => {
    const watcher = registry.mail(c.req.param('accountId'));
    return watcher ? c.json({ folders:await watcher.sync() }) : c.json({ error:'邮箱账户不存在' },404);
  });
  app.post('/api/apps/:kind/:id/test', async c => {
    const result = await registry.test(c.req.param('kind'),c.req.param('id'));
    return result ? c.json(result) : c.json({ error:'应用不存在或未提供测试' },404);
  });
  app.get('/api/mail/digests', c => {
    const limit = z.coerce.number().int().min(1).max(200).default(50).parse(c.req.query('limit'));
    return c.json(registry.digests(c.req.query('accountId') ?? '',c.req.query('valuableOnly') !== '0',limit));
  });
  app.post('/api/mail/digests/:id/chat', c => {
    const session = registry.followUp(uuid.parse(c.req.param('id')));
    if (session) broadcast({ topic: 'sessions', session, action: 'create' });
    return session ? c.json({ session }) : c.json({ error:'邮件摘要不存在' },404);
  });
}
