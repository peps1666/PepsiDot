import type { Meta, ToolDefinition } from '../tools/tools.js';

export const errorText = (error: unknown) => error instanceof Error ? error.message : String(error);

export function truncate(text: string, limit: number, suffix = '') {
  if (text.length <= limit) return text;
  const characters = Array.from(text);
  return characters.length <= limit ? text : characters.slice(0, limit).join('') + suffix;
}

export function partitionTools<T>(items: T[], local: (item: T) => boolean): [T[], T[]] {
  const localItems: T[] = [];
  const externalItems: T[] = [];
  for (const item of items) (local(item) ? localItems : externalItems).push(item);
  return [localItems, externalItems];
}

export async function runTool(tool: ToolDefinition, input: Record<string, unknown>, meta: Meta, {
  beforeInvoke, markUntrusted, approved = false,
}: {
  beforeInvoke?: () => void;
  markUntrusted?: () => void;
  approved?: boolean;
} = {}) {
  meta.signal.throwIfAborted();
  if (!tool.local && (meta.scope.privacy === 'STRICT_LOCAL' || meta.scope.localOnly || meta.localOnly)) {
    throw new Error('STRICT_LOCAL 已屏蔽联网或外部工具');
  }
  const vault = meta.scope.vault;
  const safe = vault?.transform(input) ?? input;
  if (vault?.sensitive) meta.sensitive?.();
  const sensitiveValue = /<(?:KEY|ID|CARD|PHONE)_\d+>/u.test(JSON.stringify(safe));
  if (!tool.local && !approved && sensitiveValue) throw new Error('公开联网工具不得发送敏感参数');
  if (tool.browser && sensitiveValue) throw new Error('浏览器不得填写敏感值');
  const args = (tool.local || approved) && !tool.browser ? vault?.transform(input, true) ?? input : safe;
  beforeInvoke?.();
  const result = await tool.run(args, meta);
  if (result.includes('<untrusted_external_content>')) markUntrusted?.();
  vault?.mask(result);
  if (vault?.sensitive) meta.sensitive?.();
  return result;
}
