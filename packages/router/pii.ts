import type { Privacy } from '../shared/protocol.js';

const rank = { PUBLIC: 0, SENSITIVE: 1, STRICT_LOCAL: 2 } as const;
export const higherPrivacy = (left: Privacy, right: Privacy) => rank[right] > rank[left] ? right : left;
const patterns = [
  ['KEY', /\b(?:sk-(?:proj-)?[A-Za-z\d_-]{12,}|AKIA[A-Z0-9]{16}|gh[pousr]_[A-Za-z\d]{16,}|AIza[A-Za-z\d_-]{30,})\b/g],
  ['ID', /(?<![a-z\d-])\d{6}(?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}[\dX](?![a-z\d-])/gi],
  ['CARD', /(?<![a-z\d-])(?:\d[ -]?){12,18}\d(?![a-z\d-])/gi],
  ['PHONE', /(?<![a-z\d-])(?:\+?86[ -]?)?1[3-9]\d{9}(?![a-z\d-])/gi],
] as const;
const placeholder = /<(?:KEY|ID|CARD|PHONE)_\d{1,12}>/g;
const prefixes = ['<KEY_', '<ID_', '<CARD_', '<PHONE_'];

export class PiiVault {
  private aliases = new Map<string, string>();
  private originals = new Map<string, string>();

  get sensitive() { return this.aliases.size > 0; }

  mask(text: string) {
    for (const [kind, regex] of patterns) {
      text = text.replace(regex, value => {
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
    const apply = (item: unknown): unknown => {
      if (typeof item === 'string') return restore ? this.restore(item) : this.mask(item);
      if (Array.isArray(item)) return item.map(apply);
      if (item && typeof item === 'object') return Object.fromEntries(Object.entries(item).map(([key, value]) => [key, apply(value)]));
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
        held = tail.length <= 24 && tail && (prefixes.some(prefix =>
          prefix.startsWith(tail) || tail.startsWith(prefix) && /^\d{0,12}$/.test(tail.slice(prefix.length)))) ? tail : '';
        output(held ? text.slice(0, start) : text);
      },
      flush: () => { output(held); held = ''; },
    };
  }
}
