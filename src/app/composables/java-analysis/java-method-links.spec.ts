import { expect, it, onTestFinished, vi } from 'vitest';
import { Compartment, EditorState } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { history, undo, undoDepth } from '@codemirror/commands';
import { readTextContent } from '@/shared/runtime/text-document';
import { javaMethodLinks } from './java-method-links';

const source = '// 星🪐\r\nclass Orbit {\r\n\tvoid run() {} void run(int i) {}\n    int count() { return 0; }\r\n}';

function setup() {
  const frame = vi.spyOn(window, 'requestAnimationFrame').mockReturnValue(0);
  const open = vi.fn();
  const content = readTextContent(source);
  const outline = ['run()', 'run(int', 'count()'].map((key, i) => ({
    name: key.split('(')[0]!,
    depth: 1,
    kind: 'MethodDeclaration',
    detail: i === 1 ? 'run(int)' : key,
    references: i,
    range: { start: source.indexOf(key), end: source.indexOf(key) + key.indexOf('(') },
  }));
  const slot = new Compartment();
  const links = (valid: boolean) =>
    javaMethodLinks(
      [{ ...outline[0]!, kind: 'TypeDeclaration' }, { ...outline[2]!, references: null }, ...outline],
      valid ? content : undefined,
      open,
    );
  const state = EditorState.create({ doc: content.text, extensions: [history(), slot.of(links(true))] });
  const view = new EditorView({ state, parent: document.body });
  onTestFinished(() => {
    view.destroy();
    frame.mockRestore();
  });
  return { view, open, links, slot, buttons: () => Array.from(view.contentDOM.querySelectorAll('button')) };
}

it('keeps resolved overloads together and passes their distinct document offsets without moving the selection', () => {
  const { view, open, buttons } = setup();
  const rows = view.contentDOM.querySelectorAll('.code-method-links');
  expect(rows).toHaveLength(2);
  expect(rows[0]!.nextElementSibling?.textContent).toContain('void run()');
  expect(rows[1]!.nextElementSibling?.textContent).toContain('int count()');
  expect(buttons().map((button) => button.title)).toEqual(['run() · 0 处引用', 'run(int) · 1 处引用', 'count() · 2 处引用']);
  expect(buttons().map((button) => button.dataset.label)).toEqual(['run() · 0 处引用', 'run(int) · 1 处引用', '2 处引用']);
  expect(view.contentDOM.textContent).not.toContain('引用');
  for (const button of buttons()) button.click();
  expect(open.mock.calls).toEqual(['run()', 'run(int', 'count()'].map((key) => [view.state.doc.toString().indexOf(key)]));
  expect(view.state.selection.main.head).toBe(0);
  expect(undoDepth(view.state)).toBe(0);
});

it('keeps pending rows aligned through edits, disables old controls and accepts new analysis after undo', () => {
  const { view, open, links, slot, buttons } = setup();
  const old = buttons()[0]!;
  view.dispatch({ changes: { from: 0, insert: '// edit\n' } });
  view.dispatch({ effects: slot.reconfigure(links(false)) });
  view.dispatch({ changes: { from: 0, insert: '// second\n' } });
  expect(buttons()).toHaveLength(3);
  expect(buttons().every((button) => button.disabled)).toBe(true);
  expect(buttons()[0]!.parentElement?.nextElementSibling?.textContent).toContain('void run()');
  old.click();
  buttons()[0]!.click();
  expect(open).not.toHaveBeenCalled();
  const edits = undoDepth(view.state);
  expect(edits).toBeGreaterThan(0);
  for (let i = 0; i < edits; i++) expect(undo(view)).toBe(true);
  expect(view.state.doc.toString()).toBe(source.replaceAll('\r\n', '\n'));
  view.dispatch({ effects: slot.reconfigure(links(true)) });
  expect(buttons()[2]!.disabled).toBe(false);
  buttons()[2]!.click();
  expect(open).toHaveBeenCalledExactlyOnceWith(view.state.doc.toString().indexOf('count()'));
  expect(undoDepth(view.state)).toBe(0);
});
