import { Compartment, EditorState, Facet, Prec, type Extension, type Text } from '@codemirror/state';
import { hasLongTextLine } from './text-content';
import {
  type Rect,
  type HoverTooltipSource,
  hoverTooltip,
  tooltips,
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
import { autocompletion, acceptCompletion, type CompletionSource, closeBrackets, closeBracketsKeymap } from '@codemirror/autocomplete';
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
  // Constrain tooltips to this editor so they stay clear of the toolbar, other panes and the results panel.
  tooltips({ position: 'absolute', tooltipSpace: (view) => view.scrollDOM.getBoundingClientRect() }),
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

export const textCompletionSource = Facet.define<CompletionSource, CompletionSource | undefined>({ combine: (items) => items[0] });
export function textHover(source: HoverTooltipSource) {
  return hoverTooltip(source, { hideOnChange: true });
}
export function textCompletions(delay: number, source: CompletionSource) {
  const timing = new Compartment();
  const manual = autocompletion({ interactionDelay: 0 });
  const automatic: Extension = [];
  const request: CompletionSource = async (context) => {
    const result = await source(context);
    // Explicit completion should respond to the first key. Keep the delay that guards against accidental automatic acceptance.
    if (result && context.view && !context.aborted) {
      const next = context.explicit ? manual : automatic;
      const current = timing.get(context.view.state);
      if (current && current !== next) context.view.dispatch({ effects: timing.reconfigure(next) });
    }
    return result;
  };
  return [
    textCompletionSource.of(source),
    timing.of(automatic),
    Prec.high(keymap.of([{ key: 'Tab', run: acceptCompletion }])),
    autocompletion({
      positionInfo: (_view, list, option, info, space) => completionInfoPosition(list, option, info, space),
      activateOnTypingDelay: delay,
      activateOnCompletion: (item) => item.type === 'folder',
      override: [request],
    }),
  ];
}

// Keep every row clickable. Reserve space outside the list even while the image is decoding.
export function completionInfoPosition(list: Rect, option: Rect, info: Rect, space: Rect) {
  const width = info.right - info.left;
  const height = info.bottom - info.top;
  const left = list.left - space.left;
  const right = space.right - list.right;
  const above = list.top - space.top;
  const below = space.bottom - list.bottom;
  const gap = 3;
  const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(value, max));
  const side = Math.max(left, right) - gap;
  if (side >= width || (side >= 140 && Math.max(above, below) < 70)) {
    const top = clamp(option.top, space.top + gap, space.bottom - height - gap);
    const horizontal = right >= width + gap || right >= left ? 'left' : 'right';
    const maxHeight = space.bottom - top - gap;
    return {
      style: `${horizontal}:calc(100% + ${gap}px);top:${top - list.top}px;max-width:${side}px;max-height:${maxHeight}px;overflow:auto`,
    };
  }
  const vertical = below >= height + gap || below >= above ? 'top' : 'bottom';
  const maxHeight = Math.max(above, below) - gap;
  if (maxHeight < 18) return { style: 'display:none' };
  const x = clamp(list.left, space.left + gap, space.right - width - gap);
  return {
    style: `${vertical}:calc(100% + ${gap}px);left:${x - list.left}px;max-width:${space.right - space.left - 2 * gap}px;max-height:${maxHeight}px;overflow:auto`,
  };
}
