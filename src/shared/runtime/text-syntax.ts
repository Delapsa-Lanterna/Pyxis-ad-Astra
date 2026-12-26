import { foldService, matchBrackets, StreamLanguage, type StringStream } from '@codemirror/language';
import type { Text } from '@codemirror/state';

export const syntaxLabels = {
  java: 'Java',
  json: '游戏 JSON',
  csv: 'CSV',
  groovy: 'Groovy',
  kotlin: 'Kotlin',
  xml: 'XML',
  properties: 'Properties',
  log: '日志',
  plain: '纯文本',
};
export type TextSyntax = keyof typeof syntaxLabels;
export function textSyntax(path?: string | null): TextSyntax {
  const ext = path?.match(/\.([^.\\/]+)$/)?.[1]?.toLowerCase();
  switch (ext) {
    case 'java':
    case 'csv':
    case 'properties':
    case 'xml':
    case 'log':
      return ext;
    case 'json':
    case 'ship':
    case 'wpn':
    case 'proj':
    case 'variant':
    case 'skin':
    case 'system':
    case 'skill':
    case 'faction':
      return 'json';
    case 'gradle':
    case 'groovy':
      return 'groovy';
    case 'kt':
    case 'kts':
      return 'kotlin';
    default:
      return 'plain';
  }
}
type Mode = Exclude<TextSyntax, 'plain' | 'java'>;
type Scan = { depth: number; block: string; quoted: boolean; header: boolean };
const initial = (): Scan => ({ depth: 0, block: '', quoted: false, header: true });
function block(stream: StringStream, state: Scan, end: string) {
  const index = stream.string.indexOf(end, stream.pos);
  state.block = index === -1 ? end : '';
  stream.pos = index < 0 ? stream.string.length : index + end.length;
  return end.length === 3 && end !== '-->' ? 'string' : 'comment';
}
function csv(stream: StringStream, state: Scan) {
  if (stream.sol() && !state.quoted && stream.peek() === '#') {
    stream.skipToEnd();
    return 'comment';
  }
  if (!state.quoted && stream.eat(',')) return 'separator';
  if (state.header) {
    stream.eatWhile(/[^,]/);
    return 'propertyName';
  }
  while (!stream.eol()) {
    if (!state.quoted && stream.peek() === ',') break;
    if (stream.next() === '"') state.quoted = !state.quoted;
  }
  return /^[-+]?\d+(?:\.\d+)?$/.test(stream.current()) ? 'number' : 'string';
}
function quoted(stream: StringStream, json: boolean) {
  const quote = stream.next();
  while (!stream.eol()) {
    const next = stream.next();
    if (next === quote) break;
    if (next === '\\') stream.next();
  }
  return json && stream.match(/^\s*[:=]/, false) ? 'propertyName' : 'string';
}
function token(mode: Mode, stream: StringStream, state: Scan): string | null {
  if (mode === 'csv') {
    const tag = csv(stream, state);
    if (stream.eol()) state.header = false;
    return tag;
  }
  if (state.block) return block(stream, state, state.block);
  if (stream.eatSpace()) return null;
  if (mode === 'log') {
    if (stream.match(/^(?:FATAL|ERROR|WARN(?:ING)?|Caused by:|\S+(?:Exception|Error)\b)/)) return 'keyword';
    if (stream.match(/^\S+\.java:\d+/)) return 'typeName';
    if (stream.match(/^\d+/)) return 'number';
    stream.eatWhile(/\S/);
    return null;
  }
  if (mode === 'properties') {
    const first = !stream.string.slice(0, stream.pos).trim();
    if (first && stream.match(/^[!#].*/)) return 'comment';
    if (first && stream.match(/^(?:\\.|[^\s:=\\])+/)) return 'propertyName';
    if (stream.match(/^[:=]/)) return 'separator';
    stream.skipToEnd();
    return 'string';
  }
  if (mode === 'xml') {
    if (stream.match('<!--')) return block(stream, state, '-->');
    if (stream.match(/^<\/?[\w:.-]+/)) {
      state.depth = Math.max(0, state.depth + (stream.current().startsWith('</') ? -1 : 1));
      return 'tagName';
    }
    if (stream.match('/>')) {
      state.depth = Math.max(0, state.depth - 1);
      return 'angleBracket';
    }
    if (stream.match(/^[\w:.-]+(?=\s*=)/)) return 'attributeName';
    if (stream.match(/^["']/, false)) return quoted(stream, false);
    stream.next();
    stream.eatWhile(/[^<>"'\s/]/);
    return null;
  }
  const json = mode === 'json';
  if (json ? stream.eat('#') : stream.match('//')) {
    stream.skipToEnd();
    return 'comment';
  }
  if (!json) {
    if (stream.match('/*')) return block(stream, state, '*/');
    if (stream.match('"""')) return block(stream, state, '"""');
    if (mode === 'groovy' && stream.match("'''")) return block(stream, state, "'''");
  }
  if (stream.match(/^["']/, false)) return quoted(stream, json);
  if (stream.eat(/[[{(]/)) {
    state.depth++;
    return 'bracket';
  }
  if (stream.eat(/[\]})]/)) {
    state.depth = Math.max(0, state.depth - 1);
    return 'bracket';
  }
  if (stream.match(/^[+-]?(?:0[xX][\da-fA-F]+|(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][-+]?\d+)?[dfDF]?)/)) return 'number';
  if (stream.match(/^[\p{L}_$][\p{L}\p{N}_$-]*/u)) {
    const word = stream.current();
    if (json && stream.match(/^\s*[:=]/, false)) return 'propertyName';
    if (/^(?:true|false|null)$/i.test(word)) return 'bool';
    if (json) return 'string';
    if (
      /^(?:def|val|var|void|return|public|private|static|class|interface|import|package|apply|plugin|plugins|dependencies|repositories|task|tasks|fun|object|if|else|for|in|new|try|catch|throw|override|extends|implementation|compileOnly|testImplementation)$/.test(
        word,
      )
    )
      return 'keyword';
    if (stream.match(/^\s*\{/, false)) return 'propertyName';
    return /^[A-Z]/.test(word) ? 'typeName' : 'variableName';
  }
  stream.next();
  return null;
}
const streams = new Map<Mode, StreamLanguage<Scan>>();
export function textStream(mode: Mode) {
  const cached = streams.get(mode);
  if (cached) return cached;
  const script = mode === 'kotlin' || mode === 'groovy';
  const commentTokens = script
    ? { line: '//', block: { open: '/*', close: '*/' } }
    : mode === 'xml'
      ? { block: { open: '<!--', close: '-->' } }
      : mode === 'log'
        ? undefined
        : { line: '#' };
  const language = StreamLanguage.define<Scan>({
    name: mode,
    startState: initial,
    token: (stream, state) => token(mode, stream, state),
    blankLine: (state) => {
      state.header = false;
    },
    indent: (state, after, context) => {
      if (mode === 'log' || mode === 'csv' || mode === 'properties' || state.block) return null;
      return Math.max(0, state.depth - Number(/^\s*(?:[}\])]|<\/)/.test(after))) * context.unit;
    },
    languageData: { commentTokens, indentOnInput: /^\s*[}\])]\s*$/ },
    mergeTokens: false,
  });
  streams.set(mode, language);
  return language;
}
export const foldBlocks = foldService.of((state, start, end) => {
  const line = state.doc.lineAt(start);
  if (line.number === state.doc.lines) return null;
  const last = /[[{(](?=\s*(?:#.*|\/\/.*)?$)/.exec(line.text);
  if (!last) return null;
  const match = matchBrackets(state, start + last.index, 1, { maxScanDistance: 200000 });
  if (match?.matched && match.end && match.end.from > end + 1) return { from: end, to: match.end.from };
  return null;
});

export function indentationFold(text: Text, lineNumber: number) {
  const line = text.line(lineNumber),
    next = lineNumber + 1;
  const indent = line.text.search(/\S/);
  if (indent < 0 || next > text.lines || text.line(next).text.search(/\S/) <= indent) return null;
  let current = next;
  while (current < text.lines && text.line(current + 1).text.search(/\S/) > indent) current++;
  return { from: line.to, to: text.line(current).to };
}
