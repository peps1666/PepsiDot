import type { ZodType } from 'zod';

function balancedEnd(text: string, start: number): number | undefined {
  const stack: string[] = [];
  let quoted = false;
  for (let i = start; i < text.length; i++) {
    const char = text[i];
    if (quoted) {
      if (char === '\\') i++;
      else if (char === '"') quoted = false;
    } else if (char === '"') quoted = true;
    else if (char === '{' || char === '[') stack.push(char === '{' ? '}' : ']');
    else if (char === '}' || char === ']') {
      if (stack.pop() !== char) return;
      if (!stack.length) return i + 1;
    }
  }
}

export function parseModelJson<T>(text: string, schema: ZodType<T>): T {
  const openings = /<think>|\[|\{/gi;
  for (let match = openings.exec(text); match; match = openings.exec(text)) {
    if (match[0].startsWith('<')) {
      const closing = /<\/think>/gi;
      closing.lastIndex = openings.lastIndex;
      if (closing.exec(text)) openings.lastIndex = closing.lastIndex;
      continue;
    }
    const end = balancedEnd(text, match.index);
    if (end === undefined) continue;
    let value: unknown;
    try { value = JSON.parse(text.slice(match.index, end)); }
    catch { continue; }
    const result = schema.safeParse(value);
    if (result.success) return result.data;
    openings.lastIndex = end;
  }
  throw new Error('模型回复没有符合要求的 JSON');
}
