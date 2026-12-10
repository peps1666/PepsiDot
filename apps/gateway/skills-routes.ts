import type { Hono } from 'hono';
import { z } from 'zod';
import type { Skills } from '../../packages/tools/skills.js';
import type { Broadcast } from './app.js';
import { HttpError, readJson } from './http-error.js';

const skillName = z.string().regex(/^[a-z0-9][a-z0-9-]{0,40}$/);
const skillInput = z.record(z.string(), z.unknown());

export function registerSkills(app: Hono, skills: Skills, broadcast: Broadcast) {
  app.get('/api/skills', c => c.json(skills.list()));
  app.get('/api/skills/:name', c => {
    const skill = skills.get(skillName.parse(c.req.param('name')));
    if (!skill) throw new HttpError(404, '技能不存在');
    return c.json(skill);
  });
  app.put('/api/skills/:name', async c => {
    const name = skillName.parse(c.req.param('name'));
    const input = skillInput.parse(await readJson(c.req));
    const saved = skills.save({ ...input, name });
    broadcast({ topic: 'skills', action: 'save' });
    return c.json(saved);
  });
  app.delete('/api/skills/:name', c => {
    const name = skillName.parse(c.req.param('name'));
    let deleted: boolean;
    try { deleted = skills.delete(name); }
    catch (error) {
      if (error instanceof Error && error.message === '不能删除内置技能') throw new HttpError(409, error.message);
      throw error;
    }
    if (!deleted) throw new HttpError(404, '技能不存在');
    broadcast({ topic: 'skills', action: 'delete' });
    return c.json({ deleted: true });
  });
}
