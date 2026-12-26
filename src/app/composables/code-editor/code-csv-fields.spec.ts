import { it, expect } from 'vitest';
import { inspectBrowserDraft } from '@/test/browser/inspection';
import { renderGameCsvCell } from '@/shared/lib/starsector';
import { codeCsvFields } from './code-csv-fields';

function inspect(text: string, relative = 'data/hull_mods.csv') {
  const result = inspectBrowserDraft('csv', text);
  if (result.kind !== 'csv') throw new Error('expected csv');
  return codeCsvFields(result, text, relative, [
    ['hullmods', 'data/hull_mods.csv'],
    ['skills', 'data/skills.csv'],
    ['simOpponents', 'data/sim.csv'],
  ]);
}
it('addresses raw data columns across wrapped quotes, trailing empty cells and comments', () => {
  const source = '\ufeff"id",name,script\r\n#comment,"one\ncontinued",skip\r\n"#ship","中文,\r\n🌟","a.""Type"""\r\nnext,b,\n';
  const csv = inspect(source, 'Data\\Hull_Mods.CSV');
  expect(csv.locate(0)).toBeUndefined();
  expect(csv.locate(source.indexOf('script'))).toMatchObject({ role: 'header', path: 'script', field: { script: true } });
  expect(csv.locate(source.indexOf('continued'))).toBeUndefined();
  const name = csv.locate(source.indexOf('🌟'))!;
  expect(name).toMatchObject({ column: 1, id: '#ship', value: '中文,\n🌟', record: 1, role: 'cell' });
  expect(source.slice(name.range.start, name.range.end)).toBe('"中文,\r\n🌟"');
  expect(csv.locate(source.indexOf('Type'))).toMatchObject({ column: 2, value: 'a."Type"', field: { script: true } });
  expect(csv.locate(source.length - 1)).toMatchObject({
    path: 'script',
    value: '',
    id: 'next',
    range: { start: source.length - 1, end: source.length - 1 },
  });
  expect(csv.locate(source.length)).toBeUndefined();
});
it('keeps duplicate columns, nonbusiness rows and unknown files distinct', () => {
  const source = 'id,script,script\ns,first,last\ns2,only\n,none';
  const csv = inspect(source);
  expect(csv.locate(source.indexOf('first'))?.shadowed).toBe(true);
  expect(csv.locate(source.indexOf('last'))?.shadowed).toBe(false);
  expect(csv.locate(source.indexOf('only'))?.shadowed).toBe(false);
  expect(csv.locate(source.indexOf('none'))?.id).toBeUndefined();
  expect(inspect(source, 'copy.csv').locate(source.indexOf('last'))?.field).toBeUndefined();
  expect(inspect('id,name\n"#blank",empty', 'data/skills.csv').locate(12)?.id).toBeUndefined();
  expect(inspect('variant id,name\ntest,abc', 'data/sim.csv').locate(17)?.id).toBe('test');
});
it.each(['one,two', '"', '""', 'a"quote', 'one\nsecond', '#ship', '🌟', ''])('shares the game cell encoding for %j', (value) => {
  const source = 'id,script\n' + renderGameCsvCell(value, true, false) + ',' + renderGameCsvCell(value, false, false, true);
  const result = inspect(source);
  expect(result.rows[0]?.values).toEqual([value, value]);
  expect(result.rows[0]?.comment).toBe(false);
});
it('looks up a column near the end of a 5000 row document', () => {
  const text = ['id,script', ...Array.from({ length: 5000 }, (_, index) => 'a' + index + ',sample.Script')].join('\r\n');
  expect(inspect(text).locate(text.length)).toMatchObject({ record: 4999, column: 1, path: 'script', id: 'a4999' });
});

it('finds a mission registration after comments and quoted newlines in its physical index file', () => {
  const text = 'mission,label\r\n#demo,comment\r\nother,"one\ntwo"\r\n"demo",test';
  const csv = inspect(text, 'data/missions/mission_list.csv');
  const start = text.indexOf('"demo"');
  expect(csv.indexCell(['mission', 'demo'])).toEqual({ start, end: start + 6 });
  expect(csv.indexCell(['mission', 'removed'])).toBeUndefined();
});
