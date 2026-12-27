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

// Both parsers return declarations in source order, so a binary search can find the last start at or before the caret.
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

const javaScope = /^(?:Class|Method|(?:Compact)?Constructor|Interface|Enum|Record|AnnotationType(?:Element)?)Declaration$/;
const declarationTag = (owner: string) => (owner.startsWith('AnnotationType') ? 'Identifier' : 'Definition');

// Name ranges omit method bodies. Walk the current syntax tree to avoid carrying a scope past its closing brace.
export function javaBreadcrumb(state: EditorState) {
  const names: string[] = [];
  const current = syntaxTree(state).resolveInner(state.selection.main.head, 1);
  for (let node: typeof current | null = current; node; node = node.parent) {
    if (!javaScope.test(node.name)) continue;
    const name = node.getChild(declarationTag(node.name));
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
    const script = mode === 'kotlin' || mode === 'groovy';
    let depth = 0,
      scriptName = false;
    let registration = -1,
      taskArgument = false;
    tree.iterate({
      enter(item) {
        const { name: tag, from, to } = item;
        if (tag === 'Document' || tag === 'Program') return;
        if (mode === 'java') {
          if (tag !== 'Definition' && tag !== 'Identifier') return;
          let owner = item.node.parent;
          if (owner?.name === 'VariableDeclarator') owner = owner.parent;
          if (!owner || !(javaScope.test(owner.name) || /^(?:FieldDeclaration|ConstantDeclaration|EnumConstant)$/.test(owner.name))) return;
          if (tag !== declarationTag(owner.name) || (tag === 'Identifier' && owner.getChild(tag)?.from !== from)) return;
          let level = 0;
          for (let parent = owner.parent; parent; parent = parent.parent)
            if (/^(?:Class|Interface|Enum|Record|AnnotationType)Body$/.test(parent.name)) level++;
          add(text.sliceString(from, to), owner.name, level, from, to);
          return;
        }
        const word = text.sliceString(from, to);
        if (tag === 'bracket') {
          taskArgument = registration >= 0 && word === '(' && /^\s*(?:<[^;=(){}]+>\s*)?$/.test(text.sliceString(registration, from));
          registration = -1;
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
        // Gradle passes the task name as an argument in both register<Task>(name) and create(name: value).
        const taskName = taskArgument && tag === 'string';
        if (word !== 'name') taskArgument = false;
        if (
          tag === 'propertyName' ||
          taskName ||
          (script && ((scriptName && tag !== 'keyword') || /^(?:plugins|dependencies|repositories)$/.test(word)))
        ) {
          const label = word.replace(/^["']|["']$/g, '');
          add(label, tag, Math.max(0, depth - Number(mode === 'json')), from, to);
        }
        scriptName =
          script &&
          tag === 'keyword' &&
          /^(?:task|fun|def|val|var|class|interface|object)$/.test(word) &&
          !(word === 'class' && text.sliceString(Math.max(0, from - 2), from) === '::');
        if (script && (word === 'register' || word === 'create')) registration = to;
      },
    });
  }
  outlines.set(content, { mode, entries });
  return entries;
}
