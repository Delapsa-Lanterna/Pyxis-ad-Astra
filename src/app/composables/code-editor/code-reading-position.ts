import { Transaction } from '@codemirror/state';
import type { TextDocument } from '@/shared/runtime/text-document';
import type { CodePosition } from '@/shared/types';

export function codePosition(document: TextDocument): CodePosition {
  const { doc, selection } = document.state.value;
  const { anchor, head } = selection.main;
  const start = doc.lineAt(anchor),
    end = doc.lineAt(head);
  return {
    line: end.number,
    column: head - end.from + 1,
    anchorLine: start.number,
    anchorColumn: anchor - start.from + 1,
    topLine: document.scroll?.topLine,
    top: document.scroll?.top ?? 0,
    left: document.scroll?.left ?? 0,
  };
}

export function restoreCodePosition(document: TextDocument, position: CodePosition) {
  const state = document.state.value;
  function offset(line: number, column: number) {
    const row = state.doc.line(Math.max(1, Math.min(line, state.doc.lines)));
    return Math.min(row.to, row.from + Math.max(0, column - 1));
  }
  document.dispatch(
    state.update({
      selection: {
        anchor: offset(position.anchorLine, position.anchorColumn),
        head: offset(position.line, position.column),
      },
      annotations: Transaction.addToHistory.of(false),
    }),
  );
  document.scroll = { topLine: position.topLine, top: position.top, left: position.left };
}
