import type { EditorState } from '@codemirror/state';
import { DocInput, syntaxTree } from '@codemirror/language';
import { javaLanguage } from '@codemirror/lang-java';
import { sourceOffset, type TextContent } from '@/shared/runtime/text-content';
import { textStream, type TextSyntax } from '@/shared/runtime/text-syntax';

export interface CodeSymbol {
  references?: number | null;
  detail?: string | null;
  name: string;
  kind: string;
  depth: number;
  range: { start: number; end: number };
}

// 本地语法树和 JDT 都按源码顺序提供声明。光标移动只需找到不晚于它的最后一项。
export function symbolIndex(entries: readonly CodeSymbol[], offset: number) {
  let low = 0,
    high = entries.length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (entries[middle]!.range.start <= offset) low = middle + 1;
    else high = middle;
  }
  return low - 1;
}

const outlines = new WeakMap<TextContent, { mode: TextSyntax; entries: CodeSymbol[] }>();
export const outlineNames: Record<TextSyntax, string> = {
  java: '类与方法大纲',
  json: '配置字段',
  csv: '表格列',
  xml: '元素大纲',
  properties: '配置项',
  groovy: '构建脚本',
  kotlin: '构建脚本',
  log: '警告与异常',
  plain: '文本标题',
};

const javaScope = /^(?:Class|Method|(?:Compact)?Constructor|Interface|Enum|Record|AnnotationType)Declaration$/;

// 只沿当前增量树向上找。声明名的定位范围不包含方法体，按上一条大纲推断会跨越右花括号。
export function javaBreadcrumb(state: EditorState) {
  const names: string[] = [];
  const current = syntaxTree(state).resolveInner(state.selection.main.head, 1);
  for (let node: typeof current | null = current; node; node = node.parent) {
    if (!javaScope.test(node.name)) continue;
    const name = node.getChild('Definition');
    if (name) names.push(state.sliceDoc(name.from, name.to));
  }
  return names.reverse().join(' › ');
}

// These are navigation hints for incomplete drafts. Semantic queries use JDT or the game parsers.
export function sourceSymbols(content: TextContent, mode: TextSyntax): CodeSymbol[] {
  const cached = outlines.get(content);
  if (cached?.mode === mode) return cached.entries;
  const entries: CodeSymbol[] = [];
  const text = content.text;
  function add(name: string, kind: string, depth: number, from: number, to: number) {
    if (!name) return;
    entries.push({ name, kind, depth, range: { start: sourceOffset(content, from), end: sourceOffset(content, to) } });
  }
  if (mode === 'plain' || mode === 'log') {
    const match = mode === 'plain' ? /^\s*(#{1,6})\s+(.+)/ : /(?:^|\s)(ERROR|WARN|FATAL|Caused by:|\S+(?:Exception|Error)\b).*/;
    let start = 0;
    for (const line of text.iterLines()) {
      const found = match.exec(line);
      if (found)
        add(found[2] ?? found[0].trim(), mode, mode === 'plain' ? found[1]!.length - 1 : 0, start + found.index, start + line.length);
      start += line.length + 1;
    }
  } else {
    const language = mode === 'java' ? javaLanguage : textStream(mode);
    const input = mode === 'csv' ? text.line(1).text : new DocInput(text);
    const tree = language.parser.parse(input);
    let depth = 0,
      scriptName = false;
    tree.iterate({
      enter(item) {
        const { name: tag, from, to } = item;
        if (tag === 'Document' || tag === 'Program') return;
        if (mode === 'java') {
          if (tag !== 'Definition') return;
          let owner = item.node.parent;
          if (owner?.name === 'VariableDeclarator') owner = owner.parent;
          if (!owner || !(javaScope.test(owner.name) || owner.name === 'FieldDeclaration' || owner.name === 'EnumConstant')) return;
          let level = 0;
          for (let parent = owner.parent; parent; parent = parent.parent)
            if (/^(?:Class|Interface|Enum|Record|AnnotationType)Body$/.test(parent.name)) level++;
          add(text.sliceString(from, to), owner.name, level, from, to);
          return;
        }
        const word = text.sliceString(from, to);
        if (tag === 'bracket') {
          depth = Math.max(0, depth + ('[{('.includes(word) ? 1 : -1));
          return;
        }
        if (tag === 'tagName') {
          if (word.startsWith('</')) depth = Math.max(0, depth - 1);
          else add(word.slice(1), tag, depth++, from + 1, to);
          return;
        }
        if (tag === 'angleBracket') depth = Math.max(0, depth - 1);
        if (tag === 'comment') return;
        const script = mode === 'kotlin' || mode === 'groovy';
        if (tag === 'propertyName' || (script && (scriptName || /^(?:plugins|dependencies|repositories)$/.test(word)))) {
          const label = word.replace(/^["']|["']$/g, '');
          add(label, tag, Math.max(0, depth - Number(mode === 'json')), from, to);
        }
        scriptName = script && /^(?:task|fun|def|val|var|register|create|class|interface|object)$/.test(word);
      },
    });
  }
  outlines.set(content, { mode, entries });
  return entries;
}
