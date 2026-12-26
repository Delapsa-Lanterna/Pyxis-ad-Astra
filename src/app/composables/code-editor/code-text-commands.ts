import { countColumn, Transaction, type ChangeSet, type ChangeSpec } from '@codemirror/state';
import { Decoration, EditorView, ViewPlugin, type ViewUpdate, type Command } from '@codemirror/view';
import {
  addCursorAbove,
  addCursorBelow,
  copyLineDown,
  copyLineUp,
  deleteLine,
  deleteTrailingWhitespace,
  indentLess,
  indentMore,
  indentSelection,
  moveLineDown,
  moveLineUp,
  selectLine,
  toggleBlockComment,
  toggleComment,
  cursorMatchingBracket,
  selectMatchingBracket,
  selectParentSyntax,
} from '@codemirror/commands';
import { selectNextOccurrence, selectSelectionMatches } from '@codemirror/search';
import { foldAll, foldCode, unfoldAll, unfoldCode, indentRange, getIndentUnit } from '@codemirror/language';

// CodeMirror accepts a serialized style attribute for both lines and the editor.
export function codeAttributes(values: Record<`--${string}`, string>) {
  return {
    style: Object.entries(values)
      .map(([key, value]) => key + ':' + value)
      .join(';'),
  };
}
function guides(view: EditorView) {
  const markers = new Map<number, Decoration>();
  const { state } = view,
    step = getIndentUnit(state);
  const ranges = [];
  let last = -1;
  for (const { from, to } of view.visibleRanges) {
    let pos = from;
    while (pos <= to) {
      const line = state.doc.lineAt(pos);
      pos = line.to + 1;
      if (line.from === last) continue;
      last = line.from;
      const width = countColumn(/^[ \t]*/.exec(line.text)![0], state.tabSize);
      if (width < step) continue;
      let marker = markers.get(width);
      if (!marker) {
        marker = Decoration.line({
          class: 'code-indent-guide',
          attributes: codeAttributes({ '--indent-width': width + 'ch', '--indent-step': step + 'ch' }),
        });
        markers.set(width, marker);
      }
      ranges.push(marker.range(line.from));
    }
  }
  return Decoration.set(ranges);
}
export const codeGuides = ViewPlugin.fromClass(
  class {
    decorations;
    constructor(view: EditorView) {
      this.decorations = guides(view);
    }
    update(update: ViewUpdate) {
      if (update.docChanged || update.viewportChanged || getIndentUnit(update.state) !== getIndentUnit(update.startState))
        this.decorations = guides(update.view);
    }
  },
  { decorations: (v) => v.decorations },
);

export const joinLines: Command = (view) => {
  const { state } = view;
  if (state.readOnly) return false;
  const changes: ChangeSpec[] = [];
  let last = 0;
  for (const { from, to, empty } of state.selection.ranges) {
    const first = state.doc.lineAt(from).number;
    const end = empty ? first + 1 : state.doc.lineAt(to).number;
    for (let i = Math.max(first, last + 1); i <= Math.max(first, end - 1) && i < state.doc.lines; i++) {
      last = i;
      const left = state.doc.line(i),
        right = state.doc.line(i + 1);
      const cut = right.text.match(/^[ \t]*/)![0].length;
      const gap = left.length && !/[ \t]$/.test(left.text) && cut < right.length ? ' ' : '';
      changes.push({ from: left.to, to: right.from + cut, insert: gap });
    }
  }
  if (changes.length) view.dispatch({ changes, userEvent: 'input.join', scrollIntoView: true });
  return true;
};
function alignIndent(view: EditorView, whole: boolean) {
  const { state } = view;
  if (state.readOnly) return false;
  // CodeMirror counts the BOM as indentation on the first line and its children.
  // Compute on a BOM-free state and apply only the mapped whitespace changes.
  const strip =
    state.doc.sliceString(0, 1) === '\ufeff'
      ? state.update({ changes: { from: 0, to: 1 }, annotations: Transaction.addToHistory.of(false) })
      : null;
  const source = strip?.state ?? state;
  function apply(changes: ChangeSet) {
    if (changes.empty) return;
    view.dispatch({ changes: strip ? changes.map(strip.changes.invert(state.doc)) : changes, userEvent: 'input.indent' });
  }
  if (whole) apply(indentRange(source, 0, source.doc.length));
  else indentSelection({ state: source, dispatch: (transaction) => apply(transaction.changes) });
  return true;
}
export const indentDocument: Command = (view) => alignIndent(view, true);
export const indentSelected: Command = (view) => alignIndent(view, false);
type TextCommand = [string, string, Command];
export const selectionCommands: TextCommand[] = [
  ['向上添加光标', 'Ctrl+Alt+↑', addCursorAbove],
  ['向下添加光标', 'Ctrl+Alt+↓', addCursorBelow],
  ['选中下一个匹配', 'Ctrl+D', selectNextOccurrence],
  ['选中所有匹配', 'Ctrl+Shift+L', selectSelectionMatches],
  ['选中当前行', 'Alt+L', selectLine],
  ['扩大语法选区', 'Ctrl+I', selectParentSyntax],
  ['跳到配对括号', 'Ctrl+Shift+\\', cursorMatchingBracket],
  ['选中配对括号', '', selectMatchingBracket],
];
export const foldingCommands: TextCommand[] = [
  ['折叠当前代码块', 'Ctrl+Shift+[', foldCode],
  ['展开当前代码块', 'Ctrl+Shift+]', unfoldCode],
  ['折叠全部', 'Ctrl+Alt+[', foldAll],
  ['展开全部', 'Ctrl+Alt+]', unfoldAll],
];
export const editCommands: TextCommand[] = [
  ['向上移动行', 'Alt+↑', moveLineUp],
  ['向下移动行', 'Alt+↓', moveLineDown],
  ['向上复制行', 'Alt+Shift+↑', copyLineUp],
  ['向下复制行', 'Alt+Shift+↓', copyLineDown],
  ['删除当前行', 'Ctrl+Shift+K', deleteLine],
  ['合并行', 'Ctrl+J', joinLines],
  ['增加缩进', 'Ctrl+]', indentMore],
  ['减少缩进', 'Ctrl+[', indentLess],
  ['清除行尾空白', '', deleteTrailingWhitespace],
];
export const commentCommands: TextCommand[] = [
  ['切换注释', 'Ctrl+/', toggleComment],
  ['切换块注释', 'Alt+Shift+A', toggleBlockComment],
];
export const indentCommands: TextCommand[] = [
  ['调整选区缩进', 'Ctrl+Alt+\\', indentSelected],
  ['调整文件缩进', 'Shift+Alt+F', indentDocument],
];
