import { expect, it } from 'vitest';
import { codeFileFilter } from './code-file-filter';
import { searchBatch, type SearchPattern } from './code-search';

const plain: SearchPattern = { term: 'arm', sensitive: false, regex: false, word: false, replacement: null };
function find(text: string, change: Partial<SearchPattern> = {}) {
  return searchBatch({ texts: [text], pattern: { ...plain, ...change }, limit: 200 }).groups[0]!;
}
it('uses Windows globs without treating literal path punctuation as regex', () => {
  const match = codeFileFilter('src/**/Test?.java, data/*.wpn，*.xml', 'out, **/build/**,src/test/');
  expect(
    [
      'src/test1.java',
      'SRC/one/Test🪐.java',
      'src/one/test12.java',
      'data/a.wpn',
      'data/nested/x.wpn',
      'src/test/TestB.java',
      'build/Test.xml',
      'dir/OUT/a.xml',
      'dir/in/a.xml',
    ].map(match),
  ).toEqual([true, true, false, true, false, false, false, false, true]);
  expect(codeFileFilter('a/**/b/**/c[*].txt', '')('a/b/b/c[ok].txt')).toBe(true);
  expect(codeFileFilter('', 'node_modules, .git')('foo/.github/a')).toBe(true);
  expect(codeFileFilter('**/*.java', '')('Entry.java')).toBe(true);
  expect(codeFileFilter('src\\**\\*.java', '')('src/f/Entry.java')).toBe(true);
});
it('matches identifiers on Unicode boundaries and keeps literal replacement strings', () => {
  const text = 'ARM arm armed star_arm 漢arm arm$ arm\u0301 (arm)';
  expect(find(text, { word: true }).map((x) => x.value)).toEqual(['ARM', 'arm', 'arm']);
  expect(find(text, { sensitive: true, word: true }).map((x) => x.value)).toEqual(['arm', 'arm']);
  expect(find('[*] $1 .*', { term: '[*]', replacement: '$&' })).toMatchObject([{ from: 0, to: 3, insert: '$&' }]);
  expect(() => find('a', { term: '[', regex: true })).toThrow(SyntaxError);
  expect(() => find('a', { term: '' })).toThrow('搜索内容');
});
it('preserves UTF-16 source offsets with BOM, mixed line endings and named captures', () => {
  const text = '\ufeff星🪐\r\nbeam1\rbeam2\nbeam3';
  const hits = find(text, { term: '(?<id>beam)(\\d)', regex: true, replacement: '$2 $<id> $$ $& $1 $12 $9\\n' });
  expect(hits.map((x) => [x.line, x.column, x.from, x.to, x.insert])).toEqual([
    [2, 1, 6, 11, '1 beam $ beam1 beam beam2 $9\n'],
    [3, 1, 12, 17, '2 beam $ beam2 beam beam2 $9\n'],
    [4, 1, 18, 23, '3 beam $ beam3 beam beam2 $9\n'],
  ]);
  for (const hit of hits) expect(text.slice(hit.from, hit.to)).toBe(hit.value);
  expect(find('a\r\nb\rc', { term: 'a\\nb', regex: true })).toMatchObject([{ from: 0, to: 4, line: 1, column: 1 }]);
});
it('advances zero width matches across surrogate pairs and caps only on a further result', () => {
  expect(find('🪐A', { term: '(?=.)', regex: true }).map((x) => x.from)).toEqual([0, 2]);
  const scan = (texts: string[]) => searchBatch({ pattern: plain, texts, limit: 2 });
  expect(scan(['arm arm', 'other']).limited).toBe(false);
  const over = scan(['arm', 'arm arm', 'arm']);
  expect(over.limited).toBe(true);
  expect(over.groups.map((x) => x.length)).toEqual([1, 1]);
  const large = find('a'.repeat(20000), { term: 'a+', regex: true })[0]!;
  expect(large.value).toHaveLength(160);
  expect(large.to).toBe(20000);
});
