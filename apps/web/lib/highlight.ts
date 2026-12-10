type TokenKind = 'comment' | 'string' | 'keyword' | 'number' | 'tag' | 'operator';
type Token = { text: string; kind?: TokenKind };

const words: Record<string, string> = {
  js: 'async await break case catch class const continue default delete else export extends false finally for function if import in let new null return super switch this throw true try typeof undefined var while yield from of',
  ts: 'interface type implements declare namespace as enum readonly keyof unknown never any number string boolean public private protected',
  python: 'and as assert async await break class continue def del elif else except False finally for from global if import in is lambda None nonlocal not or pass raise return True try while with yield',
  json: 'true false null',
  bash: 'case do done echo elif else esac export false fi for function if in local read return set then true until while',
  sql: 'add all alter and as asc between by case create delete desc distinct drop else end exists from group having in insert into is join left like limit not null on or order outer primary right select set table then union update values when where with',
  css: 'auto block flex grid inherit initial none relative absolute static transparent unset important',
  html: '',
};
const aliases: Record<string, string> = { javascript: 'js', jsx: 'js', typescript: 'ts', tsx: 'ts', py: 'python', sh: 'bash', shell: 'bash', xml: 'html' };

export function highlight(code: string, language: string): Token[] {
  const requested = language.toLowerCase();
  const lang = Object.hasOwn(aliases, requested) ? aliases[requested] : requested;
  if (!Object.hasOwn(words, lang)) return [{ text: code }];
  const keywords = new Set((lang === 'ts' ? words.js + ' ' + words.ts : words[lang]).split(' '));
  const comment = lang === 'html' ? '<!--[\\s\\S]*?(?:-->|$)'
    : lang === 'sql' ? '--[^\\n]*|/\\*[\\s\\S]*?(?:\\*/|$)'
      : lang === 'python' || lang === 'bash' ? '#[^\\n]*'
        : lang === 'css' ? '/\\*[\\s\\S]*?(?:\\*/|$)' : '//[^\\n]*|/\\*[\\s\\S]*?(?:\\*/|$)';
  const pattern = new RegExp([
    '(?<comment>' + comment + ')',
    '(?<string>"(?:\\\\.|[^"\\\\])*"|\\x27(?:\\\\.|[^\\x27\\\\])*\\x27|\x60(?:\\\\.|[^\x60\\\\])*\x60)',
    lang === 'html' ? '(?<tag></?[a-zA-Z][\\w:-]*|/?>)' : '(?<tag>(?!))',
    '(?<number>\\b(?:0x[\\da-fA-F]+|\\d+(?:\\.\\d+)?)\\b)',
    '(?<word>[a-zA-Z_$][\\w$]*)',
    '(?<operator>===|!==|=>|[-+*/%=!?:&|])',
  ].join('|'), 'g');
  const tokens: Token[] = [];
  let end = 0;
  for (const match of code.matchAll(pattern)) {
    if (match.index > end) tokens.push({ text: code.slice(end, match.index) });
    const word = lang === 'sql' ? match[0].toLowerCase() : match[0];
    const kind = match.groups?.word ? (keywords.has(word) ? 'keyword' : undefined) : Object.keys(match.groups ?? {}).find(key => match.groups?.[key]) as TokenKind | undefined;
    tokens.push({ text: match[0], kind });
    end = match.index + match[0].length;
  }
  if (end < code.length) tokens.push({ text: code.slice(end) });
  return tokens;
}
