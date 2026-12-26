import { afterEach, expect, it } from 'vitest';
import { EditorSelection, EditorState } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { history, undo } from '@codemirror/commands';
import { getSearchQuery, openSearchPanel, setSearchQuery, SearchQuery } from '@codemirror/search';
import { textSearchFeatures } from '@/shared/runtime/text-features';
import { textFoldMarker, textFoldPlaceholder } from './text-editor-controls';

let view: EditorView;
afterEach(() => {
  view.destroy();
});
function open(readOnly = false) {
  view = new EditorView({
    // Native checkbox input/change events require a connected element.
    parent: document.body,
    state: EditorState.create({ doc: 'value value', extensions: [history(), textSearchFeatures, EditorState.readOnly.of(readOnly)] }),
  });
  openSearchPanel(view);
  return view.dom;
}
it('uses SVG folding controls and calls the supplied unfold action', () => {
  open();
  const marker = textFoldMarker(true);
  expect(marker.textContent).toBe('');
  expect(marker.querySelector('svg')).not.toBeNull();
  let unfolded = 0;
  const placeholder = textFoldPlaceholder(view, () => {
    unfolded++;
  });
  placeholder.click();
  expect(unfolded).toBe(1);
  expect(placeholder.getAttribute('aria-label')).toBe('已折叠代码');
});
it('synchronizes search, replaces through native history and closes through the SVG button', () => {
  const dom = open(),
    find = dom.querySelector<HTMLInputElement>('[name="search"]')!,
    replace = dom.querySelector<HTMLInputElement>('[name="replace"]')!;
  find.value = 'value';
  find.dispatchEvent(new Event('input'));
  replace.value = 'count';
  replace.dispatchEvent(new Event('input'));
  const confirm = dom.querySelector<HTMLButtonElement>('[name="replaceAll"]')!;
  confirm.click();
  expect(view.state.doc.toString()).toBe('value value');
  expect(confirm.textContent).toBe('确认替换 2 处');
  confirm.click();
  expect(view.state.doc.toString()).toBe('count count');
  undo(view);
  expect(view.state.doc.toString()).toBe('value value');
  view.dispatch({ effects: setSearchQuery.of(new SearchQuery({ search: '[', regexp: true })) });
  expect(find.getAttribute('aria-invalid')).toBe('true');
  expect(getSearchQuery(view.state).regexp).toBe(true);
  const close = dom.querySelector<HTMLButtonElement>('[name="close"]')!;
  expect(close.textContent).toBe('');
  expect(close.querySelector('svg')).not.toBeNull();
  close.click();
  expect(dom.querySelector('.cm-search')).toBeNull();
});
it('keeps the search query and selection stable while composing in either search input', () => {
  const dom = open(),
    find = dom.querySelector<HTMLInputElement>('[name="search"]')!,
    replace = dom.querySelector<HTMLInputElement>('[name="replace"]')!;
  function type(field: HTMLInputElement, raw: string) {
    field.value = raw;
    field.dispatchEvent(new InputEvent('input', { isComposing: true }));
    for (const key of ['Enter', 'Escape']) {
      const event = new KeyboardEvent('keydown', { key, isComposing: true, bubbles: true, cancelable: true });
      field.dispatchEvent(event);
      expect(event.defaultPrevented).toBe(false);
      expect(dom.querySelector('.cm-search')).not.toBeNull();
    }
  }
  type(find, 'val');
  expect(getSearchQuery(view.state).search).toBe('');
  find.value = 'value';
  find.dispatchEvent(new CompositionEvent('compositionend'));
  expect(getSearchQuery(view.state).search).toBe('value');
  find.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  expect(view.state.sliceDoc(view.state.selection.main.from, view.state.selection.main.to)).toBe('value');
  type(replace, '样');
  expect(getSearchQuery(view.state).replace).toBe('');
  expect(view.state.doc.toString()).toBe('value value');
  replace.value = '样本';
  replace.dispatchEvent(new CompositionEvent('compositionend'));
  replace.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  expect(view.state.doc.toString()).toBe('样本 value');
  undo(view);
  expect(view.state.doc.toString()).toBe('value value');
});
it('preserves a read-only search surface without replace controls', () => {
  const dom = open(true);
  expect(dom.querySelector('[name="search"]')!.getAttribute('aria-invalid')).toBe('false');
  expect(dom.querySelector<HTMLInputElement>('[name="search"]')).not.toBeNull();
  expect(dom.querySelector('[name="replace"]')!.parentElement!.hidden).toBe(true);
  expect(view.state.doc.toString()).toBe('value value');
});

it('restricts regex matches to the original selection while navigating, replacing and undoing', () => {
  const dom = open();
  view.dispatch({ selection: { anchor: 6, head: 11 } });
  view.dispatch({ effects: setSearchQuery.of(new SearchQuery({ search: 'val(ue)', regexp: true, replace: '$1' })) });
  const count = dom.querySelector('output')!;
  const click = (key: string) => dom.querySelector<HTMLButtonElement>('[name="' + key + '"]')!.click();
  expect(count.textContent).toBe('2 / 2');
  click('selection');
  expect(count.textContent).toBe('1 / 1');
  click('next');
  expect(view.state.selection.main.from).toBe(6);
  view.dispatch({ changes: { from: 0, insert: 'value ' } });
  expect(count.textContent).toBe('1 / 1');
  click('replaceAll');
  click('replaceAll');
  expect(view.state.doc.toString()).toBe('value value ue');
  expect(count.textContent).toBe('没有匹配结果');
  undo(view);
  expect(view.state.doc.toString()).toBe('value value value');
  expect(count.textContent).toBe('1 / 1');
  click('selection');
  expect(count.textContent).toBe('3 / 3');
});
it('keeps an emptied scope empty and cancels stale confirmation before a batch edit', () => {
  const dom = open();
  view.dispatch({ selection: { anchor: 0, head: 5 }, effects: setSearchQuery.of(new SearchQuery({ search: 'value', replace: 'other' })) });
  const scope = dom.querySelector<HTMLInputElement>('[name="selection"]')!;
  scope.click();
  const button = dom.querySelector<HTMLButtonElement>('[name="replaceAll"]')!;
  button.click();
  expect(button.textContent).toBe('确认替换 1 处');
  view.dispatch({ changes: { from: 0, to: 5 } });
  expect(button.textContent).toBe('替换全部');
  expect(button.disabled).toBe(true);
  expect(scope.checked).toBe(true);
  button.click();
  expect(view.state.doc.toString()).toBe(' value');
  scope.click();
  button.click();
  const replace = dom.querySelector<HTMLInputElement>('[name="replace"]')!;
  replace.value = 'new';
  replace.dispatchEvent(new Event('input'));
  button.click();
  expect(button.textContent).toBe('确认替换 1 处');
  expect(view.state.doc.toString()).toBe(' value');
  replace.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  expect(button.textContent).toBe('替换全部');
  expect(dom.querySelector('.cm-search')).not.toBeNull();
});
it('retains separate matches for multi-selection edits and allows disjoint search scopes', () => {
  const dom = open();
  view.dispatch({ changes: { from: 0, insert: 'value ' } });
  view.dispatch({
    selection: EditorSelection.create([EditorSelection.range(0, 5), EditorSelection.range(12, 17)]),
    effects: setSearchQuery.of(new SearchQuery({ search: 'value' })),
  });
  dom.querySelector<HTMLInputElement>('[name="selection"]')!.click();
  dom.querySelector<HTMLButtonElement>('[name="select"]')!.click();
  expect(view.state.selection.ranges.map((r) => r.from)).toEqual([0, 12]);
  view.dispatch(view.state.replaceSelection('编号'));
  expect(view.state.doc.toString()).toBe('编号 value 编号');
  undo(view);
  expect(view.state.doc.toString()).toBe('value value value');
});
