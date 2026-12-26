import { normalizeFsPath } from '@/shared/lib/paths';
import { expect, it, vi } from 'vitest';
import { parseQuickPath, parseQuickLine, quickMatches, fileChoices } from './quick-open';

it('preserves drive letters and path separators and accepts a line and optional column', () => {
  expect(parseQuickPath('C:\\sample\\A.java:80:12 ')).toEqual({ query: 'C:/sample/A.java', line: 80, column: 12 });
  expect(parseQuickPath('c:/mod')).toEqual({ query: 'c:/mod' });
  expect(parseQuickPath('New Ship.java:1')).toEqual({ query: 'New Ship.java', line: 1, column: 1 });
  expect(parseQuickLine('40，3')).toEqual({ line: 40, column: 3 });
  expect(parseQuickLine('9:2')).toEqual({ line: 9, column: 2 });
  for (const raw of ['1.2', '0', '3:0', '3:-2', 'xx', '1:']) expect(parseQuickLine(raw)).toBeUndefined();
});
it('ranks exact names, words and CamelCase before scattered text with stable ties and a result limit', () => {
  const names = ['defaultplayer.java', 'DefaultPlayer.java', 'dp', 'DP', 'StarShipWeaponPlugin.java', '常用舰船.java'];
  const choices = names.map((name) => ({ name, detail: 'src/Project', run: vi.fn() }));
  const matches = (query: string) => quickMatches(choices, query).items.map((c) => c.name);
  expect(matches('dp')).toEqual(['dp', 'DP', 'DefaultPlayer.java', 'defaultplayer.java']);
  expect(matches('sswp')).toEqual(['StarShipWeaponPlugin.java']);
  expect(matches('src 常船')).toEqual(['常用舰船.java']);
  expect(matches('src/Project')).toEqual(names);
  expect(quickMatches(choices, 'java', 2)).toMatchObject({ total: 4, items: [choices[5], choices[0]] });
  expect(quickMatches(choices, '', 1)).toMatchObject({ total: 6, items: [choices[0]] });
});
it('deduplicates the current source and visits the intended read-only file with live coordinates', () => {
  const open = vi.fn();
  const recent = [{ path: 'M:/a/src/Orbit.java', readOnly: false }];
  const source = { sessionId: 'a', modRoot: 'M:/a', label: 'A', directory: null, readOnly: false };
  const files = ['a', 'b'].map((id) => ({
    key: normalizeFsPath('M:/' + id + '/SRC/ORBIT.JAVA'),
    path: 'M:/' + id + '/src/Orbit.java',
    name: 'Orbit.java',
    relative: 'src/Orbit.java',
    size: 12,
    source: { ...source, readOnly: id === 'b' },
  }));
  let input = 'orbit';
  const choices = fileChoices(files, recent, open, () => input);
  expect(choices.map((c) => c.hint)).toEqual(['最近', 'A · 只读']);
  input = 'orbit:7:11';
  choices[1]!.run();
  expect(open).toHaveBeenCalledExactlyOnceWith({ path: 'M:/b/src/Orbit.java', line: 7, column: 11 }, true);
});

it('keeps all ranked choices available for paging and defers line reads until display', () => {
  const read = vi.fn(() => 'source');
  const choices = Array.from({ length: 5000 }, (_, i) => ({
    name: 'signal' + i,
    keywords: 'signal' + i,
    get detail() {
      return read();
    },
    run: vi.fn(),
  }));
  expect(quickMatches(choices, '').items).toBe(choices);
  const matches = quickMatches(choices, 'signal');
  expect(matches.items).toHaveLength(5000);
  expect(matches.items.at(-1)).toBe(choices[4999]);
  expect(read).not.toHaveBeenCalled();
});
