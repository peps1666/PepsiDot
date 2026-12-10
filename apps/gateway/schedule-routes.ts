import type { Hono } from 'hono';
import { z } from 'zod';
import { HttpError, readJson } from './http-error.js';
import { jobInput, type Scheduler } from './scheduler/scheduler.js';

export function registerSchedule(app: Hono, scheduler: Scheduler) {
  app.get('/api/schedule', c => c.json(scheduler.list()));
  app.post('/api/schedule', async c => {
    const body = z.object({ job: jobInput, confirmL2: z.boolean().default(false) }).parse(await readJson(c.req));
    return c.json(scheduler.upsert(body.job, body.confirmL2), 201);
  });
  app.post('/api/schedule/:id/pause', c => c.json({ paused: scheduler.pause(c.req.param('id')) }));
  app.post('/api/schedule/:id/run', async c => {
    const runId = await scheduler.runNow(c.req.param('id'));
    return c.json({ accepted: true, runId }, 202);
  });
  app.post('/api/schedule/:id/resume', c => {
    const id = c.req.param('id');
    if (!scheduler.list().some(job => job.id === id)) throw new HttpError(404, '任务不存在');
    return c.json({ resumed: scheduler.resume(id) });
  });
  app.get('/api/schedule/:id/runs', c => {
    const id = c.req.param('id');
    if (!scheduler.list().some(job => job.id === id)) throw new HttpError(404, '任务不存在');
    const limit = z.coerce.number().int().min(1).max(200).default(50).parse(c.req.query('limit'));
    return c.json(scheduler.runs(id, limit));
  });
  app.delete('/api/schedule/:id', c => c.json({ removed: scheduler.delete(c.req.param('id')) }));
  app.get('/api/notifications', c => c.json(scheduler.notices()));
}
