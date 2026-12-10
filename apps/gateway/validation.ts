import { z } from 'zod';

export const message = z.strictObject({
  text: z.string().trim().min(1).max(24_000), strict: z.boolean().default(false), requestId: z.uuid().optional(),
});
export const profileText = z.strictObject({ text: z.string().max(24_000) });
export const sessionName = z.string().regex(/^[a-z0-9][a-z0-9_:-]{0,82}$/i);
export const uuid = z.uuid();
export const queryText = z.string().max(200).default('');
