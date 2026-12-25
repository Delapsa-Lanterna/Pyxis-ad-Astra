import { it, expect } from 'vitest';
import { csvFieldSources, fieldSelection } from './csv-field-sources';
import { recordKey, type RecordProject } from './entity-relations';
import type { CsvTableKey, CsvFieldSubject, EntityRecord, RowData } from '@/shared/types';

function row(table: CsvTableKey, data: RowData, rowKey = 'row', id = 'x') {
  return { kind: 'table' as const, table, data, rowKey, id, name: id };
}
function spec(entityKind: 'ship' | 'weapon', data: RowData): EntityRecord {
  return { kind: 'file', entityKind, id: 'x', relPath: 'test', name: 'x', data };
}
function subject(entry: ReturnType<typeof row>, column: string): CsvFieldSubject {
  return { sessionId: 'own', entry, column, columns: [column] };
}
function project(name: string, records: EntityRecord[], ...references: string[]): RecordProject {
  return { name, modRoot: name, sessionId: name, lookup: [name, ...references], records };
}
const armor = 'armor rating';
const ship = (value: string, key?: string) => row('ships', { [armor]: value }, key);
const selected = ship('700');
const target = subject(selected, armor);
const a = project('A', [ship('600')]),
  b = project('B', [ship('650')]);
const core = { ...project('core', [ship('500')]), openCore: 'game', sessionId: 'own' };

it('explains the author draft, saved row and inherited value in actual workspace order', () => {
  const own = project('own', [selected], 'B', 'A', 'core');
  own.drafts = new Map([[recordKey(selected), ship('750.5')]]);
  const ref = { ...b, drafts: new Map([[recordKey(selected), ship('950')]]) };
  const list = [core, a, own, ref];
  const result = csvFieldSources(list, target, armor)!;
  expect(result.groups.map((g) => g.project.name)).toEqual(['own', 'B', 'A', 'core']);
  expect(result.groups.map((g) => g.rows[0]?.reading?.value)).toEqual([750, 650, 600, 500]);
  expect(result.current).toMatchObject({ location: { draft: true }, raw: '750.5', error: expect.any(String) });
  expect(result.baseline).toMatchObject({ location: { draft: false }, raw: '700', error: null });
  expect(result.inherited).toMatchObject({ location: { project: { name: 'B' } }, raw: '650' });
  expect(result.canRemove).toBe(true);
  own.lookup = ['own', 'A', 'B', 'core'];
  expect(csvFieldSources(list, target, armor)!.inherited?.raw).toBe('600');
  own.lookup = ['own', 'core'];
  expect(csvFieldSources(list, target, armor)!.inherited?.raw).toBe('500');
  expect(fieldSelection(target, armor)).toEqual({ core: false, id: 'x', tables: { ships: [armor] }, files: {} });
});
it('never fills a missing or blank cell from another row and refuses ambiguous removal', () => {
  const own = project('own', [ship('')], 'A', 'B');
  const first = project('A', [row('ships', {})]);
  const result = csvFieldSources([own, first, b], target, armor)!;
  expect(result.current).toMatchObject({ present: true, reading: { value: 1, status: 'default' } });
  expect(result.inherited).toMatchObject({ present: false, reading: { value: 1, status: 'default' } });
  const conflict = project('A', [ship('800'), ship('900', 'other')]);
  expect(csvFieldSources([own, conflict, b], target, armor)).toMatchObject({ lowerConflict: true, canRemove: false });
  const duplicate = project('own', [selected, ship('900', 'other')], 'A');
  expect(csvFieldSources([duplicate, a], target, armor)).toMatchObject({ ambiguous: true, canRemove: false });
  expect(csvFieldSources([own], target, armor)?.canRemove).toBe(false);
});
it('uses the original identity only for the local baseline of a renamed draft', () => {
  const original = row('ships', { [armor]: '7' }, 'row', 'old');
  const own = project('own', [], 'A');
  own.drafts = new Map([[recordKey(original), selected]]);
  expect(csvFieldSources([own, a], target, armor, original)).toMatchObject({
    baseline: { raw: '7', location: { originalId: 'old' } },
    canRemove: false,
  });
  own.drafts = new Map([[recordKey(original), null]]);
  expect(csvFieldSources([own, a], target, armor)).toBeUndefined();
});
it('disambiguates descriptions by type and preserves empty strings', () => {
  const item = row('descriptions', { type: 'SHIP', text1: '' });
  const own = project('own', [item, row('descriptions', { type: 'WEAPON', text1: 'other' }, 'other')], 'A');
  const external = project('A', [
    row('descriptions', { type: 'WEAPON', text1: 'other' }),
    row('descriptions', { type: 'SHIP', text1: 'ship description' }, 'two'),
  ]);
  const source = subject(item, 'text1');
  expect(fieldSelection(source, 'text1').tables.descriptions).toEqual(['text1', 'type']);
  expect(csvFieldSources([own, external], source, 'text1')).toMatchObject({
    ambiguous: false,
    canRemove: true,
    current: { raw: '' },
    inherited: { raw: 'ship description' },
  });
});
it('reads the first available matching spec independently of the row and resolves legacy keys only if absent', () => {
  const weapon = row('weapons', { 'burst size': '2.5', 'reload/sec': '6.75' });
  const item = subject(weapon, 'burst size');
  const own = project('own', [weapon], 'A', 'B');
  const first = project('A', [spec('weapon', { specClass: 'beam' })]);
  const second = project('B', [spec('weapon', { specClass: 'projectile' })]);
  expect(fieldSelection(item, 'burst size').files).toEqual({ weapon: ['specClass'] });
  expect(csvFieldSources([own, first, second], item, 'burst size')).toMatchObject({
    current: { reading: { value: 2.5 } },
    context: { value: 'beam' },
  });
  expect(csvFieldSources([own, second], item, 'burst size')?.current.reading?.value).toBe(2);
  expect(csvFieldSources([own], item, 'burst size')?.current.reading?.status).toBe('conditional');
  expect(fieldSelection(item, 'ammo/sec').tables.weapons).toEqual(['ammo/sec', 'reload/sec']);
  expect(csvFieldSources([own], item, 'ammo/sec')?.current).toMatchObject({ column: 'reload/sec', reading: { value: 6.75 } });
  weapon.data['ammo/sec'] = '';
  expect(csvFieldSources([own], item, 'ammo/sec')?.current.reading?.value).toBe(0);
  const local = project('own', [selected, spec('ship', { hullSize: 'CRUISER' })]);
  expect(csvFieldSources([local], target, 'cr %/day')!.current.reading?.value).toBe(10);
});
