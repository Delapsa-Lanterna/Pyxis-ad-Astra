import type { CodeFile } from './use-code-catalog';
import { normalizeFsPath, pathBasename } from '@/shared/lib/paths';
import type { TextFileOpen } from '@/shared/types';

export interface CodeChoice {
  name: string;
  detail: string;
  hint?: string;
  keywords?: string;
  absolute?: string;
  run: () => unknown;
}
export interface CodeFileChoice extends CodeChoice {
  key: string;
}

export function parseQuickPath(input: string) {
  const text = input.trim().replaceAll('\\', '/');
  const parts = /:(\d+)(?::(\d+))?$/.exec(text);
  if (!parts) return { query: text };
  return { query: text.slice(0, parts.index).trimEnd(), line: Math.max(1, Number(parts[1])), column: Math.max(1, Number(parts[2] ?? 1)) };
}
export function parseQuickLine(input: string) {
  const parts = /^(\d+)(?:[:,，](\d+))?$/.exec(input.trim());
  if (!parts || !Number(parts[1]) || (parts[2] !== undefined && !Number(parts[2]))) return;
  return { line: Number(parts[1]), column: Number(parts[2] ?? 1) };
}

function matchScore(text: string, query: string) {
  const lower = text.toLowerCase();
  const begin = lower.indexOf(query);
  if (begin >= 0) return (text.length === query.length ? 10000 : begin === 0 ? 7500 : 5000) - Math.min(begin, 500);
  let score = 1000,
    at = 0;
  for (const char of query) {
    const next = lower.indexOf(char, at);
    if (next < 0) return 0;
    if (next === 0 || /[/_.\-\s]/.test(text[next - 1]!) || /[A-Z]/.test(text[next]!)) score += 90;
    else if (next === at) score += 45;
    score -= Math.min(next - at, 20);
    at = next + char.length;
  }
  return Math.max(1, Math.min(score, 4500));
}
export function quickMatches(choices: readonly CodeChoice[], input: string, limit = choices.length) {
  const terms = input.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (!terms.length) return { items: choices.length <= limit ? choices : choices.slice(0, limit), total: choices.length };
  const matched: { item: CodeChoice; score: number }[] = [];
  for (const item of choices) {
    let score = 0;
    for (const term of terms) {
      const name = matchScore(item.name, term);
      const value = name
        ? name + 3500
        : matchScore((term.includes(':/') ? item.absolute : undefined) ?? item.keywords ?? item.detail, term);
      if (!value) {
        score = 0;
        break;
      }
      score += value;
    }
    if (score) matched.push({ item, score });
  }
  matched.sort((a, b) => b.score - a.score);
  const total = matched.length;
  if (total > limit) matched.length = limit;
  return { items: matched.map((entry) => entry.item), total };
}
export function fileChoices(
  files: readonly CodeFile[],
  recent: readonly { path: string; readOnly: boolean }[],
  open: (target: TextFileOpen, readOnly: boolean) => unknown,
  input: () => string,
) {
  const result: CodeFileChoice[] = [];
  const known = new Set<string>();
  const indexed = new Map(files.map((file) => [file.key, file]));
  function add(key: string, path: string, name: string, detail: string, readOnly: boolean, hint: string) {
    if (known.has(key)) return;
    known.add(key);
    result.push({
      key,
      name,
      detail,
      hint,
      keywords: detail,
      absolute: path,
      run: () => {
        const { line, column } = parseQuickPath(input());
        return open({ path, line, column }, readOnly);
      },
    });
  }
  for (const { path, readOnly } of recent) {
    const key = normalizeFsPath(path);
    add(key, path, pathBasename(path), indexed.get(key)?.relative ?? path, readOnly, readOnly ? '最近 · 只读' : '最近');
  }
  for (const { key, path, name, source, relative } of files)
    add(key, path, name, relative, source.readOnly, source.label + (source.readOnly ? ' · 只读' : ''));
  return result;
}
