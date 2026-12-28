import type { GameLogChunk, GameLogCursor } from '@/shared/types';

export interface GameLogTail {
  path: string;
  cursor: GameLogCursor | null;
  start: number;
  bytes: Uint8Array;
  clippedLine: boolean;
}
export const logEncodings = [
  { label: 'UTF-8', value: 'utf-8' },
  { label: 'GBK / GB18030', value: 'gb18030' },
  { label: 'Windows-1252', value: 'windows-1252' },
];

export function acceptLogChunk(previous: GameLogTail | undefined, chunk: GameLogChunk): GameLogTail {
  const { path, start, cursor, clippedLine } = chunk;
  if (
    previous &&
    previous.path === path &&
    previous.clippedLine === clippedLine &&
    !chunk.bytesBase64 &&
    ((chunk.append && previous.cursor) || (!cursor && !previous.cursor))
  )
    return previous;
  const added = Uint8Array.from(atob(chunk.bytesBase64), (char) => char.charCodeAt(0));
  if (!chunk.append) return { path, cursor, start, clippedLine, bytes: added };
  // Join the retained and appended bytes before decoding because a multibyte character can span writes.
  const kept = previous!.bytes.subarray(start - previous!.start);
  const bytes = new Uint8Array(kept.length + added.length);
  bytes.set(kept);
  bytes.set(added, kept.length);
  return { path, cursor, start, clippedLine, bytes };
}

export function decodeLog(tail: GameLogTail, encoding: string) {
  const start = tail.clippedLine ? tail.bytes.indexOf(10) + 1 : 0;
  if (tail.clippedLine && !start) return { text: '', problem: '日志末尾有超长行，最近 128 KiB 内没有换行。正在等待下一行。' };
  try {
    const decoder = new TextDecoder(encoding, { fatal: true });
    // The next read can complete a trailing character while the writer is still active.
    return { text: decoder.decode(tail.bytes.subarray(start), { stream: true }), problem: '' };
  } catch (error) {
    return { text: '', problem: '无法按所选编码显示，请切换日志编码。' + String(error) };
  }
}

export function stackFrame(text: string) {
  const match = /(?:^|\s)at[ \t]+([^\s()]+)\(([^():/\\\s]+\.java):([1-9]\d*)\)/u.exec(text);
  if (!match) return;
  const method = match[1]!,
    sourceName = match[2]!,
    line = Number(match[3]);
  if (!Number.isSafeInteger(line)) return;
  const qualified = method.slice(method.lastIndexOf('/') + 1);
  const dot = qualified.lastIndexOf('.');
  if (dot < 1 || dot === qualified.length - 1) return;
  const binary = qualified.slice(0, dot);
  if (!/^[$_\p{ID_Start}][$\p{ID_Continue}]*(?:\.[$_\p{ID_Start}][$\p{ID_Continue}]*)*$/u.test(binary)) return;
  const top = binary.slice(0, binary.lastIndexOf('.') + 1) + sourceName.slice(0, -5);
  // Use the source filename to resolve anonymous classes without splitting a top-level name that contains $.
  const name = binary.startsWith(top + '$') ? top : binary;
  const from = match.index + match[0].indexOf('(') - method.length;
  return { name, sourceName, line, from, to: match.index + match[0].length };
}

export interface LogClasses {
  types: Set<string>;
  longest: number;
  packages: Set<string>;
}
export type LogScope = 'all' | 'type' | 'package';
function belongs(record: string, scope: LogScope, index: LogClasses) {
  for (const match of record.matchAll(/[$_\p{ID_Start}][$\p{ID_Continue}]*(?:\.[$_\p{ID_Start}][$\p{ID_Continue}]*)*/gu)) {
    const token = match[0],
      dot = token.lastIndexOf('.');
    const owner = dot >= 0 ? token.slice(0, dot) : '';
    for (const type of [token, owner]) {
      if (index.types.has(type)) return true;
      const last = type.lastIndexOf('.');
      // A dollar sign is also legal in a class name, so check each possible boundary in the binary name.
      for (let nested = type.indexOf('$', last + 2); nested > 0 && nested <= index.longest; nested = type.indexOf('$', nested + 1)) {
        if (index.types.has(type.slice(0, nested))) return true;
      }
      if (scope === 'package' && (index.packages.has(type) || (last > 0 && index.packages.has(type.slice(0, last))))) return true;
    }
  }
  return false;
}

// The game prefixes only the first line of a Log4j record. Keep causes, stack frames and continuations together.
export function filterGameLog(text: string, query: string, scope: LogScope, index: LogClasses, errors: boolean) {
  const term = query.trim().toLowerCase();
  if (!term && scope === 'all' && !errors) return text;
  const selected: string[] = [];
  let start = 0;
  function collect(end: number) {
    if (end === start) return;
    const entry = text.slice(start, end);
    if (errors && !/\b(?:FATAL|ERROR)\b|(?:^|\s)(?:Caused by:|\S+(?:Error|Exception)\b)/u.test(entry)) return;
    if (term && !entry.toLowerCase().includes(term)) return;
    if (scope !== 'all' && !belongs(entry, scope, index)) return;
    selected.push(entry);
  }
  for (const match of text.matchAll(/^(?:\d+[ \t]+\[.*?\][ \t]+)?(?:TRACE|DEBUG|INFO|WARN|ERROR|FATAL)\b/gm)) {
    collect(match.index);
    start = match.index;
  }
  collect(text.length);
  return selected.join('');
}
