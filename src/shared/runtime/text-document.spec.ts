import { afterEach, describe, expect, it } from 'vitest';
import { shallowRef } from 'vue';
import { Transaction } from '@codemirror/state';
import { Text } from '@codemirror/state';
import { ensureSyntaxTree, foldEffect, foldedRanges, indentUnit, language } from '@codemirror/language';
import { SearchQuery, getSearchQuery, setSearchQuery } from '@codemirror/search';
import { textIndentation, completionInfoPosition } from './text-features';
import type { EditContext } from '@/shared/types';
import { createFieldInputs } from './field-inputs';
import {
  createTextDocument,
  createTextReader,
  readTextContent,
  newlineLabel,
  sameTextContent,
  writeTextContent,
  sourceOffset,
  displayOffset,
  sourceSlice,
  textSourceTransaction,
  type TextDocument,
} from './text-document';

const documents: TextDocument[] = [];
afterEach(() => {
  for (const doc of documents.splice(0)) doc.dispose();
});
function open(source: string, file = 'Sample.txt') {
  const value = shallowRef(readTextContent(source));
  const context = shallowRef<EditContext | null>({ targetKey: 'sample', baselineGeneration: 1, handoff: 'load' });
  const limit = shallowRef(100);
  const path = shallowRef<string | null>(file);
  const doc = createTextDocument(value, context, limit, createFieldInputs(), undefined, path);
  documents.push(doc);
  return { value, context, limit, path, doc, raw: () => writeTextContent(value.value) };
}
describe('immutable text documents', () => {
  it('maps an independent reading selection through edits and undo while preserving exact line separators', () => {
    const { doc, path, raw, value } = open('one\r\ntwo\nthree', 'read.java');
    const reader = createTextReader(doc, shallowRef(path.value!), createFieldInputs());
    const copy = reader.document;
    try {
      expect(copy.state.value.doc).toBe(doc.state.value.doc);
      copy.locate(2, 2);
      doc.locate(3, 1);
      const snapshot = doc.content.value;
      doc.dispatch(doc.state.value.update({ changes: { from: 1, to: 2, insert: 'n' } }));
      expect(doc.state.value.doc).not.toBe(snapshot.text);
      expect(doc.content.value).toBe(snapshot);
      expect(copy.state.value.selection.main.head).toBe(5);
      doc.dispatch(doc.state.value.update({ changes: { from: 0, insert: 'new\n' } }));
      expect(copy.state.value.selection.main.head).toBe(9);
      expect(doc.state.value.selection.main.head).toBe(12);
      expect(writeTextContent(copy.content.value)).toBe(raw());
      expect(copy.canUndo.value).toBe(false);
      expect(doc.undo()).toBe(true);
      expect(copy.state.value.selection.main.head).toBe(5);
      expect(writeTextContent(copy.content.value)).toBe('one\r\ntwo\nthree');
      value.value = readTextContent('replacement\rfile');
      expect(writeTextContent(copy.content.value)).toBe('replacement\rfile');
      expect(copy.canUndo.value).toBe(false);
    } finally {
      reader.release();
    }
    doc.replaceSource('later');
    expect(copy.state.value.doc.length).toBe(0);
  });
  it.each(['', '甲🪐\n乙\r\n丙\r丁', '\r\n\r\n', 'x\ny'])('maps raw UTF-16 locations and source slices: %j', (source) => {
    const value = readTextContent(source);
    for (let from = 0; from <= value.text.length; from++) {
      expect(displayOffset(value, sourceOffset(value, from))).toBe(from);
      for (let to = from; to <= value.text.length; to++)
        expect(sourceSlice(value, from, to)).toBe(source.slice(sourceOffset(value, from), sourceOffset(value, to)));
    }
  });
  it.each([
    ['class Sample {\n  void run() {}\n}', '  '],
    ['class Sample {\n\tvoid run() {}\n}', '\t'],
    ['\uFEFFclass Type {}', '    '],
    ['\uFEFFclass Type {\n  void f() {}\n}', '  '],
    ['', '    '],
    ['x'.repeat(10485760), '    '],
  ])('detects bounded indentation for a document', (source, expected) => {
    expect(textIndentation(Text.of(source.split('\n')))).toBe(expected);
  });
  it('keeps language, search and folds with the document across save and surface rebinding', () => {
    const { doc, context, path } = open('class Sample {\n  void run() {\n    int value = 1;\n  }\n}', 'Sample.java');
    doc.configureSurface([]);
    expect(doc.state.value.facet(language)?.name).toBe('java');
    expect(doc.state.value.facet(indentUnit)).toBe('  ');
    const errors: number[] = [];
    ensureSyntaxTree(doc.state.value, doc.state.value.doc.length, 1000)!.iterate({
      enter(node) {
        if (node.type.isError) errors.push(node.from);
      },
    });
    expect(errors).toEqual([]);
    doc.dispatch(
      doc.state.value.update({
        effects: [setSearchQuery.of(new SearchQuery({ search: 'value', replace: 'next' })), foldEffect.of({ from: 14, to: 50 })],
      }),
    );
    context.value = { ...context.value!, handoff: 'save', baselineGeneration: 2 };
    doc.configureSurface([]);
    expect(getSearchQuery(doc.state.value).search).toBe('value');
    expect(foldedRanges(doc.state.value).size).toBe(1);
    path.value = 'Moved.java';
    expect(foldedRanges(doc.state.value).size).toBe(1);
    path.value = 'Moved.txt';
    expect(doc.state.value.facet(language)).toBeNull();
    expect(getSearchQuery(doc.state.value).search).toBe('value');
  });
  it('pauses long-line syntax before parsing and restores it after deletion without losing history', () => {
    const { doc, raw } = open('class Sample {}', 'Sample.java');
    doc.configureSurface([]);
    doc.dispatch(doc.state.value.update({ changes: { from: 0, insert: 'x'.repeat(20001) } }));
    expect(doc.lightweight.value).toBe(true);
    expect(doc.state.value.facet(language)).toBeNull();
    doc.undo();
    expect(doc.lightweight.value).toBe(false);
    expect(doc.state.value.facet(language)?.name).toBe('java');
    expect(raw()).toBe('class Sample {}');
  });
  it('keeps the original bytes and history across syntax, BOM and line-ending changes', () => {
    const source = '\ufeff{# sample\r\n"id":"sample",\n}';
    const { doc, path, raw } = open(source, 'example.wpn');
    doc.configureSurface([]);
    expect(doc.state.value.facet(language)?.name).toBe('json');
    expect(newlineLabel(doc.content.value)).toBe('混合换行');
    doc.dispatch(doc.state.value.update({ changes: { from: doc.state.value.doc.line(2).to, to: doc.state.value.doc.length } }));
    expect(newlineLabel(doc.content.value)).toBe('CRLF');
    path.value = 'example.csv';
    expect(doc.state.value.facet(language)?.name).toBe('csv');
    doc.undo();
    expect(raw()).toBe(source);
    path.value = 'build.gradle.kts';
    expect(doc.state.value.facet(language)?.name).toBe('kotlin');
    doc.dispatch(doc.state.value.update({ changes: { from: 0, insert: 'x'.repeat(20001) } }));
    expect(doc.lightweight.value).toBe(true);
    expect(doc.state.value.facet(language)).toBeNull();
    doc.undo();
    expect(doc.state.value.facet(language)?.name).toBe('kotlin');
    expect(raw()).toBe(source);
  });
  it('keeps only the separator map in source edit, undo and redo effects', () => {
    const source = '文'.repeat(20001) + '\r\na\nb\rc';
    const { doc, raw } = open(source);
    const metadata = () => {
      const { endings, newline, uniform } = doc.content.value;
      expect(doc.transaction?.effects.map((effect) => effect.value)).toContainEqual({ endings, newline, uniform });
    };
    const edit = textSourceTransaction(doc.state.value, [
      { from: 0, to: 0, text: '!' },
      { from: source.length, to: source.length, text: '\n新\r\n行' },
    ]);
    doc.dispatch(edit);
    const changed = '!' + source + '\n新\r\n行';
    expect(raw()).toBe(changed);
    metadata();
    expect(doc.undo()).toBe(true);
    expect(raw()).toBe(source);
    metadata();
    expect(doc.redo()).toBe(true);
    expect(raw()).toBe(changed);
    metadata();
  });
  it('uses the current first newline for insertion and LF after the last newline is removed', () => {
    const { doc, raw } = open('a\r\nb\nc');
    doc.dispatch(doc.state.value.update({ changes: { from: 1, to: 2 } }));
    doc.dispatch(doc.state.value.update({ changes: { from: 0, insert: '\n' } }));
    expect(raw()).toBe('\nab\nc');
    doc.replaceSource('single');
    doc.dispatch(doc.state.value.update({ changes: { from: 0, insert: '\n' } }));
    expect(raw()).toBe('\nsingle');
  });
  it.each(['', '😀中文', 'a\nb\n', 'a\r\nb\r\n', 'a\rb\r', 'a\r\nb\nc\rd'])(
    'round trips %j and restores edited newline boundaries',
    (source) => {
      const { doc, raw } = open(source);
      expect(raw()).toBe(source);
      doc.dispatch(doc.state.value.update({ changes: { from: 0, to: doc.state.value.doc.length, insert: '新\n文' } }));
      expect(raw()).toBe('新' + (source.match(/\r\n|\r|\n/)?.[0] ?? '\n') + '文');
      doc.undo();
      expect(raw()).toBe(source);
      doc.redo();
      expect(raw()).toContain('新');
    },
  );
  it('keeps untouched mixed endings across multiple ranges, deletion, insertion and undo', () => {
    const { doc, raw } = open('first\r\nsecond\nthird\rfinal');
    doc.dispatch(
      doc.state.value.update({
        changes: [
          { from: 6, to: 12, insert: '中文' },
          { from: 19, insert: 'new\n' },
        ],
      }),
    );
    expect(raw()).toBe('first\r\n中文\nthird\rnew\r\nfinal');
    doc.separateHistory();
    doc.dispatch(doc.state.value.update({ changes: { from: 5, to: 6, insert: '' } }));
    expect(raw()).toBe('first中文\nthird\rnew\r\nfinal');
    doc.undo();
    expect(raw()).toBe('first\r\n中文\nthird\rnew\r\nfinal');
    doc.undo();
    expect(raw()).toBe('first\r\nsecond\nthird\rfinal');
  });
  it('groups adjacent typing within 500 ms and separates save capture without losing earlier history', () => {
    const { doc, raw } = open('');
    const type = (insert: string, time: number) =>
      doc.dispatch(
        doc.state.value.update({
          changes: { from: doc.state.value.doc.length, insert },
          annotations: [Transaction.userEvent.of('input.type'), Transaction.time.of(time)],
        }),
      );
    type('h', 1000);
    type('ello', 1200);
    doc.separateHistory();
    type('w', 1300);
    type('orld', 1400);
    doc.undo();
    expect(raw()).toBe('hello');
    doc.undo();
    expect(raw()).toBe('');
    doc.redo();
    expect(raw()).toBe('hello');
    type('!', 2100);
    type('?', 2701);
    doc.undo();
    expect(raw()).toBe('hello!');
  });
  it('retains selection and original history for save and identity, resets on external load', () => {
    const { doc, value, context, raw } = open('😀\r\nabc\rxyz');
    doc.locate(2, 3);
    expect(doc.state.value.selection.main.head).toBe(5);
    doc.replaceSource('changed');
    context.value = { ...context.value!, baselineGeneration: 2, handoff: 'save' };
    context.value = { ...context.value!, baselineGeneration: 3, handoff: 'identity' };
    expect(doc.canUndo.value).toBe(true);
    const accepts = doc.captureContent();
    doc.locate(1, 2);
    expect(accepts()).toBe(true);
    doc.replaceSource('later');
    expect(accepts()).toBe(false);
    value.value = readTextContent('external\r\n');
    context.value = { ...context.value!, baselineGeneration: 4, handoff: 'external' };
    expect(raw()).toBe('external\r\n');
    expect(doc.canUndo.value).toBe(false);
    doc.replaceSource('new');
    doc.dispose();
    expect(doc.canUndo.value).toBe(false);
    expect(doc.state.value.doc.length).toBe(0);
  });
  it('enforces one retained group across native history pruning and grouped typing', () => {
    const { doc, limit, raw } = open('');
    limit.value = 1;
    for (let i = 0; i < 60; i++) doc.replaceSource(String(i));
    for (const char of ['a', 'b'])
      doc.dispatch(
        doc.state.value.update({
          changes: { from: doc.state.value.doc.length, insert: char },
          annotations: Transaction.userEvent.of('input.type'),
        }),
      );
    expect(raw()).toBe('59ab');
    expect(doc.undo()).toBe(true);
    expect(raw()).toBe('59');
    expect(doc.undo()).toBe(false);
    expect(doc.redo()).toBe(true);
    expect(raw()).toBe('59ab');
  });
  it('updates native history retention target while preserving redo and immutable capture', () => {
    const { doc, limit, value, raw } = open('base');
    doc.replaceSource('one');
    doc.replaceSource('two');
    doc.replaceSource('three');
    const captured = value.value;
    limit.value = 1;
    doc.undo();
    expect(raw()).toBe('two');
    expect(doc.canUndo.value).toBe(false);
    expect(doc.undo()).toBe(false);
    doc.redo();
    expect(sameTextContent(value.value, captured)).toBe(true);
    expect(writeTextContent(captured)).toBe('three');
  });
});

it('puts completion details outside the list with bounded space on every side', () => {
  const space = { left: 0, top: 0, right: 532, bottom: 466 };
  const list = { left: 65, right: 531, top: 150, bottom: 270 };
  const info = { left: 0, top: 0, right: 180, bottom: 98 };
  const style = (changes: Partial<typeof list>) => {
    const bounds = { ...list, ...changes };
    return completionInfoPosition(bounds, bounds, info, space).style;
  };
  expect(style({})).toContain('top:calc(100%');
  expect(style({ top: 330, bottom: 450 })).toContain('bottom:calc(100%');
  expect(style({ left: 230 })).toContain('right:calc(100%');
  expect(style({ right: 300 })).toContain('left:calc(100%');
  expect(style({ top: 200, bottom: 432 })).toContain('max-height:197px');
});
