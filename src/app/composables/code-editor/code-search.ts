import { readTextContent, sourceOffset } from '@/shared/runtime/text-content';

export interface SearchPattern {
  term: string;
  sensitive: boolean;
  word: boolean;
  regex: boolean;
  replacement: string | null;
}
export interface CodeHit {
  from: number;
  to: number;
  line: number;
  column: number;
  prefix: string;
  value: string;
  suffix: string;
  insert: string | null;
}
export interface SearchRequest {
  pattern: SearchPattern;
  texts: string[];
  limit: number;
}
export interface SearchReply {
  groups: CodeHit[][];
  limited: boolean;
}
export function searchExpression(query: SearchPattern) {
  if (!query.term) throw new Error('请输入搜索内容');
  let pattern = query.regex ? query.term : query.term.replace(/[.*+?^{}$()|[\]\\]/g, '\\$&');
  if (query.word) pattern = '(?<![\\p{L}\\p{M}\\p{N}_$])(?:' + pattern + ')(?![\\p{L}\\p{M}\\p{N}_$])';
  return new RegExp(pattern, query.sensitive ? 'gmu' : 'gimu');
}

function substitute(replacement: string, match: RegExpMatchArray) {
  // Expand only the match and its numbered or named captures.
  let length = 0;
  function capture(token: string) {
    if (token[0] === '\\') return token === '\\n' ? '\n' : token === '\\r' ? '\r' : token === '\\t' ? '\t' : '\\';
    if (token === '$$') return '$';
    if (token === '$&') return match[0];
    if (token[1] === '<') return match.groups ? (match.groups[token.slice(2, -1)] ?? '') : token;
    const index = Number(token.slice(1));
    if (index > 0 && index < match.length) return match[index] ?? '';
    const first = Number(token[1]);
    if (token.length === 3 && first > 0 && first < match.length) return (match[first] ?? '') + token[2];
    return token;
  }
  return replacement.replace(/\$(?:[$&]|\d{1,2}|<[^>]+>)|\\[nrt\\]/g, (token) => {
    const value = capture(token);
    length += value.length;
    if (length > 4 * 1024 * 1024) throw new Error('一处替换的内容过长，请缩短替换文字或调整正则表达式');
    return value;
  });
}

export function searchBatch({ texts, pattern, limit }: SearchRequest): SearchReply {
  const expression = searchExpression(pattern);
  const groups: CodeHit[][] = [];
  let inserted = 0;
  for (const source of texts) {
    const hits: CodeHit[] = [];
    groups.push(hits);
    const display = source.replace(/\r\n?/g, '\n');
    let content: ReturnType<typeof readTextContent> | undefined;
    for (const match of display.matchAll(expression)) {
      if (!limit) return { groups, limited: true };
      content ??= readTextContent(source);
      const start = match.index!,
        end = start + match[0].length;
      const line = content.text.lineAt(start);
      const last = end <= line.to ? line : content.text.lineAt(end);
      const replacement = pattern.replacement;
      const insert = replacement === null ? null : pattern.regex ? substitute(replacement, match) : replacement;
      inserted += insert?.length ?? 0;
      if (inserted > 8 * 1024 * 1024) throw new Error('替换内容过长，请缩小搜索范围');
      hits.push({
        from: sourceOffset(content, start),
        to: sourceOffset(content, end),
        line: line.number,
        column: start - line.from + 1,
        prefix: display.slice(Math.max(line.from, start - 60), start),
        value: match[0].length > 160 ? match[0].slice(0, 159) + '…' : match[0],
        suffix: display.slice(end, Math.min(last.to, end + 100)),
        insert,
      });
      limit--;
    }
  }
  return { groups, limited: false };
}
