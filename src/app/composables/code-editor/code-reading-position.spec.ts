import { expect, it, onTestFinished } from 'vitest';
import { shallowRef } from 'vue';
import { createFieldInputs } from '@/shared/runtime/field-inputs';
import { createTextDocument, readTextContent, writeTextContent } from '@/shared/runtime/text-document';
import { codePosition, restoreCodePosition } from './code-reading-position';

function sample(text: string) {
  const document = createTextDocument(shallowRef(readTextContent(text)), shallowRef(null), shallowRef(100), createFieldInputs());
  onTestFinished(() => document.dispose());
  return document;
}

it('restores the direction and UTF-16 columns of the primary selection without changing mixed separators or history', () => {
  const source = '😀a\r\n中文\nend';
  const file = sample(source);
  file.dispatch(file.state.value.update({ selection: { anchor: 9, head: 2 } }));
  file.scroll = { top: 283, left: 415 };
  const position = codePosition(file);
  expect(position).toEqual({ line: 1, column: 3, anchorLine: 3, anchorColumn: 3, top: 283, left: 415 });
  const restored = sample(source);
  restoreCodePosition(restored, position);
  expect(restored.state.value.selection.main).toMatchObject({ anchor: 9, head: 2 });
  expect(codePosition(restored)).toEqual(position);
  expect(writeTextContent(restored.content.value)).toBe(source);
  expect(restored.canUndo.value).toBe(false);
  restored.locate(2, 2);
  expect(restored.scroll).toBeUndefined();
  expect(restored.state.value.selection.main.head).toBe(5);
});
it('keeps the visible source line independent of selection, horizontal scroll and the previous document height', () => {
  const file = sample('a\nb\nc\nd\ne');
  const position = { line: 5, column: 2, anchorLine: 3, anchorColumn: 1, topLine: 2, top: 7, left: 29 };
  restoreCodePosition(file, position);
  expect(file.scroll).toEqual({ topLine: 2, top: 7, left: 29 });
  expect(codePosition(file)).toEqual(position);
  file.locate(4);
  expect(file.scroll).toBeUndefined();
});
it('limits old anchors and cursors to the current lines of a shortened file', () => {
  const file = sample('hi\n1');
  restoreCodePosition(file, { line: 0, column: 0, anchorLine: 4500, anchorColumn: 30, top: 67000, left: 300 });
  expect(file.state.value.selection.main).toMatchObject({ anchor: 4, head: 0 });
  expect(codePosition(file)).toMatchObject({ line: 1, column: 1, anchorLine: 2, anchorColumn: 2 });
});
