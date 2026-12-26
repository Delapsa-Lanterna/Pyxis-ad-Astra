import { expect, it } from 'vitest';
import { readTextContent } from '@/shared/runtime/text-document';
import { EditorState } from '@codemirror/state';
import { javaLanguage } from '@codemirror/lang-java';
import { javaBreadcrumb, sourceSymbols, symbolIndex } from './code-symbols';
it('retains raw UTF-16 ranges after CRLF and skips disabled keys and quoted fragments', () => {
  const raw = '{\r\n # "disabled": false,\r\n key: { "星🪐": "id: #name", "end": 1 }\r\n}';
  const content = readTextContent(raw);
  const entries = sourceSymbols(content, 'json');
  expect(entries.map((entry) => [entry.name, entry.depth, raw.slice(entry.range.start, entry.range.end)])).toEqual([
    ['key', 0, 'key'],
    ['星🪐', 1, '"星🪐"'],
    ['end', 1, '"end"'],
  ]);
  expect(sourceSymbols(content, 'json')).toBe(entries);
  expect(sourceSymbols(content, 'plain')).not.toBe(entries);
});
it('keeps duplicate headers and ignores further records', () => {
  const entries = sourceSymbols(readTextContent('id,"name",id,\r\nx,test,last'), 'csv');
  expect(entries.map((entry) => entry.name)).toEqual(['id', 'name', 'id']);
  expect(entries[2]?.range.start).toBe(10);
});
it('uses syntax nodes for Java symbols when the file is outside the active JDT scope', () => {
  const content = readTextContent('class Main { int field; Main(){} void call(int parameter) { int local; } class Inner{} }');
  expect(sourceSymbols(content, 'java').map((entry) => [entry.name, entry.depth])).toEqual([
    ['Main', 0],
    ['field', 1],
    ['Main', 1],
    ['call', 1],
    ['Inner', 1],
  ]);
});
it('reads XML elements, build tasks, log errors and plain headings', () => {
  const entries = sourceSymbols(readTextContent('<a><b/><c></c></a>'), 'xml');
  expect(entries.map((entry) => [entry.name, entry.depth])).toEqual([
    ['a', 0],
    ['b', 1],
    ['c', 1],
  ]);
  expect(sourceSymbols(readTextContent('tasks.register("bundle") {}'), 'kotlin').map((entry) => entry.name)).toEqual(['bundle']);
  expect(sourceSymbols(readTextContent('2 WARN sample\n3 INFO sample'), 'log').map((entry) => entry.name)).toEqual(['WARN sample']);
  expect(sourceSymbols(readTextContent('## Hello\nText'), 'plain')[0]?.name).toBe('Hello');
});

it('tracks the actual Java body around the caret without carrying a previous method across braces', () => {
  const doc = '// 🪐\nclass Outer { void run(int p) { String s = "class Wrong {}"; }  record 内(int arg) { 内 { int n = arg; } } }';
  const state = EditorState.create({ doc, extensions: javaLanguage });
  const at = (key: string) => javaBreadcrumb(state.update({ selection: { anchor: doc.indexOf(key) } }).state);
  expect(at('//')).toBe('');
  expect(at('class Outer')).toBe('Outer');
  expect(at('int p')).toBe('Outer › run');
  expect(at('Wrong')).toBe('Outer › run');
  expect(at('  record')).toBe('Outer');
  expect(at('int n')).toBe('Outer › 内 › 内');
  expect(at('int arg')).toBe('Outer › 内');
  expect(javaBreadcrumb(state.update({ selection: { anchor: doc.length } }).state)).toBe('');
  expect(javaBreadcrumb(EditorState.create({ doc }))).toBe('');
  expect(sourceSymbols(readTextContent(doc), 'java').map((entry) => entry.name)).toEqual(['Outer', 'run', '内', '内']);
});

it('tracks ordered declarations by raw offset through a long outline and repeated names', () => {
  const text = Array.from({ length: 5000 }, (_, i) => 'same = ' + i).join('\r\n');
  const entries = sourceSymbols(readTextContent(text), 'properties');
  expect(entries).toHaveLength(5000);
  expect(symbolIndex([], 1)).toBe(-1);
  expect(symbolIndex(entries, -1)).toBe(-1);
  for (const i of [0, 300, 4399, 4999]) {
    const entry = entries[i]!;
    expect(symbolIndex(entries, entry.range.start)).toBe(i);
    expect(symbolIndex(entries, entry.range.end)).toBe(i);
    expect(symbolIndex(entries, entry.range.start - 1)).toBe(i - 1);
  }
  expect(symbolIndex(entries, text.length)).toBe(4999);
});
