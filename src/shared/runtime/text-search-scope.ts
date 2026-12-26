import { StateEffect, StateField, type EditorState, type EditorSelection } from '@codemirror/state';
import { getSearchQuery, searchPanelOpen } from '@codemirror/search';

export const setTextScope = StateEffect.define<EditorSelection | null>();
export const textSearchScope = StateField.define<EditorSelection | null>({
  create: () => null,
  update(value, transaction) {
    for (const effect of transaction.effects) if (effect.is(setTextScope)) return effect.value;
    if (!value) return null;
    if (!searchPanelOpen(transaction.state) || getSearchQuery(transaction.state).test !== withinTextScope) return null;
    return transaction.docChanged ? value.map(transaction.changes) : value;
  },
});

// Keep the original set of ranges while Next changes the live selection.
// A deleted range stays empty; it must never widen the replacement to the whole file.
export function withinTextScope(_match: string, state: EditorState, from: number, to: number): boolean {
  const scope = state.field(textSearchScope);
  if (!scope) return true;
  const ranges = scope.ranges;
  let left = 0,
    right = ranges.length;
  while (left < right) {
    const middle = (left + right) >>> 1;
    if (ranges[middle]!.from <= from) left = middle + 1;
    else right = middle;
  }
  const range = ranges[left - 1];
  return !!range && !range.empty && to <= range.to;
}
