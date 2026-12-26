import { expect, it } from 'vitest';
import { readTextContent } from '@/shared/runtime/text-document';
import { sourceSymbols } from './code-symbols';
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
