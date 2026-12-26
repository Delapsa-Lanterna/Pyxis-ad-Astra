import { EditorState, type Text } from '@codemirror/state';
import {
  crosshairCursor,
  drawSelection,
  highlightActiveLine,
  highlightActiveLineGutter,
  keymap,
  rectangularSelection,
} from '@codemirror/view';
import { textSearchScope } from './text-search-scope';
import { indentWithTab } from '@codemirror/commands';
import { foldBlocks, indentationFold, textStream, textSyntax } from './text-syntax';
import { java } from '@codemirror/lang-java';
import {
  bracketMatching,
  codeFolding,
  foldGutter,
  foldService,
  foldKeymap,
  HighlightStyle,
  indentOnInput,
  indentUnit,
  syntaxHighlighting,
} from '@codemirror/language';
import { closeBrackets, closeBracketsKeymap } from '@codemirror/autocomplete';
import { createTextSearchPanel, textFoldMarker, textFoldPlaceholder } from '@/shared/ui/text-editor-controls';
import { tags } from '@lezer/highlight';
import { highlightSelectionMatches, openSearchPanel, search, searchKeymap } from '@codemirror/search';

export function textIndentation(text: Text): string {
  const widths: number[] = [];
  for (const line of text.sliceString(0, Math.min(text.length, 16384)).split('\n').slice(0, 200)) {
    const prefix = /^([ \t]+)\S/.exec(line)?.[1];
    if (!prefix || /^\s*\*/.test(line)) continue;
    if (prefix.includes('\t')) return '\t';
    widths.push(prefix.length);
  }
  const gcd = (left: number, right: number): number => (right ? gcd(right, left % right) : left);
  const width = widths.reduce(gcd, 0);
  return ' '.repeat(width || 4);
}
const highlighting = syntaxHighlighting(
  HighlightStyle.define([
    { tag: [tags.keyword, tags.modifier], class: 'text-token-keyword' },
    { tag: [tags.string, tags.character], class: 'text-token-string' },
    { tag: [tags.number, tags.bool, tags.null], class: 'text-token-value' },
    { tag: tags.comment, class: 'text-token-comment' },
    { tag: [tags.typeName, tags.className, tags.propertyName, tags.attributeName, tags.tagName], class: 'text-token-type' },
  ]),
);
const longLines = new WeakMap<Text, boolean>();
export function hasLongTextLine(text: Text): boolean {
  if (text.length <= 20000) return false;
  const cached = longLines.get(text);
  if (cached !== undefined) return cached;
  // Immutable children share complete lines, so edits revisit only changed branches.
  const found = text.children ? text.children.some(hasLongTextLine) : [...text.iterLines()].some((line) => line.length > 20000);
  longLines.set(text, found);
  return found;
}
const foldIndented = foldService.of((state, start) => indentationFold(state.doc, state.doc.lineAt(start).number));
export function textLanguageFeatures(path: string | null | undefined, text: Text) {
  const mode = textSyntax(path);
  if (mode === 'plain' || hasLongTextLine(text)) return [];
  const language = mode === 'java' ? java() : textStream(mode);
  if (mode === 'csv') return [language, highlighting];
  return [
    language,
    highlighting,
    indentOnInput(),
    indentUnit.of(textIndentation(text)),
    mode === 'java' ? [] : mode === 'xml' || mode === 'log' || mode === 'properties' ? foldIndented : foldBlocks,
    codeFolding({ placeholderDOM: textFoldPlaceholder }),
    foldGutter({ markerDOM: textFoldMarker }),
    keymap.of([...foldKeymap, indentWithTab]),
  ];
}
export const textSearchFeatures = [
  EditorState.allowMultipleSelections.of(true),
  drawSelection(),
  rectangularSelection(),
  crosshairCursor(),
  highlightActiveLine(),
  highlightActiveLineGutter(),
  textSearchScope,
  closeBrackets(),
  bracketMatching(),
  highlightSelectionMatches(),
  keymap.of(closeBracketsKeymap),
  search({ top: true, createPanel: createTextSearchPanel }),
  keymap.of([...searchKeymap, { key: 'Mod-h', run: openSearchPanel, scope: 'editor search-panel' }]),
  EditorState.phrases.of({
    Find: '查找',
    Replace: '替换',
    next: '下一个',
    previous: '上一个',
    all: '选择全部',
    'match case': '区分大小写',
    regexp: '正则表达式',
    'by word': '全词匹配',
    replace: '替换当前',
    'replace all': '替换全部',
    close: '关闭查找',
    'Fold line': '折叠代码',
    'Unfold line': '展开代码',
    'folded code': '已折叠代码',
    unfold: '展开',
    'Folded lines': '已折叠行',
    'Unfolded lines': '已展开行',
    to: '至',
    'Go to line': '跳转到行',
    go: '跳转',
    'Invalid regexp': '正则表达式无效',
    'No matches found': '没有匹配结果',
  }),
];
