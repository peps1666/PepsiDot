import type { Privacy, ToolCall } from '../shared/protocol.js';

const rank = { PUBLIC: 0, SENSITIVE: 1, STRICT_LOCAL: 2 } as const;
export const higherPrivacy = (left: Privacy, right: Privacy) => rank[right] > rank[left] ? right : left;
const patterns = [
  ['KEY', /\b(?:sk-(?:proj-)?[A-Za-z\d_-]{12,}|AKIA[A-Z0-9]{16}|gh[pousr]_[A-Za-z\d]{16,}|AIza[A-Za-z\d_-]{30,}|github_pat_[A-Za-z0-9_]{20,}|xox[baprs]-[A-Za-z0-9-]{10,}|\d{8,10}:[A-Za-z0-9_-]{35}(?![A-Za-z0-9_-]))(?!\w)/g],
  ['ID', /(?<![a-z\d-])\d{6}(?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}[\dX](?![a-z\d-])/gi],
  ['PHONE', /(?<![a-z\d-])(?:\+?86[ -]?)?1[3-9]\d[ -]?\d{4}[ -]?\d{4}(?![a-z\d-])/gi],
  ['CARD', /(?<![a-z\d-])(?:\d[ -]?){12,18}\d(?![a-z\d-])/gi],
] as const;
const placeholder = /<(?:KEY|ID|CARD|PHONE)_\d{1,12}>/g;
const prefixes = ['<KEY_', '<ID_', '<CARD_', '<PHONE_'];
export const hasPiiPlaceholder = (text: string) => text.search(placeholder) !== -1;
const identifierChar = /[a-z\d_+-]/i;
const digit = /\d/;
const separator = /[ -]/;

function validCard(value: string) {
  const digits = value.replace(/[ -]/g, '');
  // The 13-digit cards in circulation use the Visa prefix.
  if (digits.length === 13 ? digits[0] !== '4' : !/^[2-6]/.test(digits)) return false;
  let sum = 0;
  for (let i = digits.length - 1; i >= 0; i--) {
    const digit = Number(digits[i]) * ((digits.length - i) % 2 ? 1 : 2);
    sum += digit > 9 ? digit - 9 : digit;
  }
  return sum % 10 === 0;
}

function isToolCall(value: unknown): value is ToolCall {
  if (!value || typeof value !== 'object') return false;
  const call = value as Partial<ToolCall>;
  return typeof call.id === 'string' && typeof call.name === 'string';
}

export class PiiVault {
  private aliases = new Map<string, string>();
  private originals = new Map<string, string>();

  get sensitive() { return this.aliases.size > 0; }

  mask(text: string) {
    for (const [kind, regex] of patterns) {
      text = text.replace(regex, value => {
        if (kind === 'CARD' && !validCard(value)) return value;
        const existing = this.aliases.get(value);
        if (existing) return existing;
        const alias = `<${kind}_${this.aliases.size + 1}>`;
        this.aliases.set(value, alias);
        this.originals.set(alias, value);
        return alias;
      });
    }
    return text;
  }

  restore(text: string) {
    return text.replace(placeholder, token => this.originals.get(token) ?? token);
  }

  transform<T>(value: T, restore = false): T {
    const applyText = (text: string) => restore ? this.restore(text) : this.mask(text);
    const applyCall = (call: ToolCall) => ({ ...call, input: apply(call.input, false) });
    const apply = (item: unknown, protocol = true): unknown => {
      if (typeof item === 'string') return applyText(item);
      if (Array.isArray(item)) return item.map(value => apply(value, protocol));
      if (item && typeof item === 'object') {
        const record = item as Record<string, unknown>;
        if (protocol && record.role === 'assistant' && Array.isArray(record.calls) && record.calls.every(isToolCall) &&
          typeof record.text === 'string') {
          return { ...record, text: applyText(record.text), calls: record.calls.map(applyCall) };
        }
        if (protocol && (record.role === 'tool' || record.type === 'tool' || record.type === 'tool_result') &&
          isToolCall(record.call)) {
          return { ...record, call: applyCall(record.call),
            ...(typeof record.text === 'string' && { text: applyText(record.text) }) };
        }
        if (protocol && (record.role === 'system' || record.role === 'user' ||
          (record.role === 'assistant' && record.calls === undefined)) && typeof record.text === 'string') {
          return { ...record, text: applyText(record.text) };
        }
        return Object.fromEntries(Object.entries(record).map(([key, value]) => [key, apply(value, protocol)]));
      }
      return item;
    };
    return apply(value) as T;
  }

  stream(send: (safe: string, visible: string) => void) {
    let held = '';
    const output = (part: string) => {
      if (!part) return;
      const safe = this.mask(part);
      send(safe, this.restore(safe));
    };
    return {
      push: (part: string) => {
        const text = held + part;
        const start = text.lastIndexOf('<');
        const tail = start >= 0 ? text.slice(start) : '';
        let cut = prefixes.some(prefix => tail &&
          (prefix.startsWith(tail) || tail.startsWith(prefix) && /^\d{0,12}$/.test(tail.slice(prefix.length))))
          ? start : text.length;
        // Scan back from the boundary to retain identifiers and separated numeric runs.
        const end = cut - Number(separator.test(text[cut - 1] ?? ''));
        let numeric = end;
        while (digit.test(text[numeric - 1] ?? '')) {
          numeric--;
          if (separator.test(text[numeric - 1] ?? '') && digit.test(text[numeric - 2] ?? '')) numeric--;
        }
        if (numeric < end) cut = numeric;
        while (identifierChar.test(text[cut - 1] ?? '')) cut--;
        if (text[cut - 1] === ':') {
          const botId = /(?:^|\W)(\d{8,10}):$/.exec(text.slice(Math.max(0, cut - 12), cut));
          if (botId) cut -= botId[1].length + 1;
        }
        for (const [, regex] of patterns) {
          for (const match of text.matchAll(regex)) {
            if (match.index < cut && match.index + match[0].length > cut) cut = match.index;
          }
        }
        held = text.slice(cut);
        output(text.slice(0, cut));
      },
      flush: () => { output(held); held = ''; },
    };
  }
}
