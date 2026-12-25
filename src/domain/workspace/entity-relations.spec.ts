import { expect, it } from 'vitest';
import { entityRelations, recordKey, type RecordProject } from './entity-relations';
import type { RelationSubject, EntityRecord, EntityRecordKind, RowData, CsvTableKey } from '@/shared/types';

function row(table: CsvTableKey, id: string, data: RowData = {}, rowKey = id) {
  return { kind: 'table' as const, table, rowKey, id, name: id, data };
}
function file(entityKind: EntityRecordKind, id: string, data: RowData = {}): EntityRecord {
  return { kind: 'file', entityKind, id, relPath: 'data/' + id, name: id, data };
}
function project(id: string, records: EntityRecord[], ...references: string[]): RecordProject {
  return { sessionId: id, modRoot: id, name: id, records, lookup: [id, ...references] };
}
const gun = row('weapons', 'gun');
const target = { sessionId: 'weapons', entry: gun };
const loadout = file('variant', 'assault', { weaponGroups: [{ weapons: { left: 'gun', right: 'gun' } }], hullId: 'missing' });
const variant: RelationSubject = { sessionId: 'fleet', entry: { kind: 'variant', id: 'assault', name: 'Assault' } };
const weapons = project('weapons', [gun, file('weapon', 'gun', { projectileSpecId: 'shot' })], 'core');
const core = project('core', [file('projectile', 'shot'), gun]);
const fleet = project('fleet', [loadout], 'weapons', 'core');

it('combines the matching spec with a table subject and resolves all distinct physical uses in lookup order', () => {
  const bypass = project('bypass', [loadout], 'core');
  const overridden = project('local', [loadout, gun], 'weapons');
  const data = [bypass, core, overridden, weapons, fleet];
  const { links } = entityRelations(data, target)!;
  expect(links.map((link) => [link.direction, link.location.project.modRoot, link.location.record.id, link.use?.path])).toEqual([
    ['pair', 'weapons', 'gun', undefined],
    ['reference', 'core', 'shot', 'projectileSpecId'],
    ['usage', 'fleet', 'assault', 'weaponGroups[0]["weapons"]["left"]'],
    ['usage', 'fleet', 'assault', 'weaponGroups[0]["weapons"]["right"]'],
  ]);
  const outbound = entityRelations(data, variant)!.links;
  expect(outbound[0]).toMatchObject({ missing: true, use: { id: 'missing' }, location: { project: { modRoot: 'fleet' } } });
  expect(outbound.slice(1).map((link) => link.location.record)).toEqual([gun, gun]);
  const reordered = { ...fleet, lookup: ['fleet', 'core', 'weapons'] };
  expect(entityRelations([weapons, core, reordered], target)!.links.filter((link) => link.direction === 'usage')).toEqual([]);
  expect(entityRelations([weapons, core, reordered], variant)!.links.at(-1)!.location.project).toBe(core);
});

it('keeps the old public identity for other projects and overlays edits, insertion and deletion only at the author', () => {
  const next = row('weapons', 'new', {}, gun.rowKey);
  const local = file('variant', 'extra', { weaponGroups: [{ weapons: { A: 'new', B: 'gun' } }] });
  const drafts = new Map<string, EntityRecord>([
    [recordKey(gun), next],
    [recordKey(local), local],
  ]);
  const changed = { ...weapons, drafts };
  const users = entityRelations([changed, fleet, core], target)!.links.filter((link) => link.direction === 'usage');
  expect(users.map((link) => [link.location.record.id, link.use?.id, link.previous, link.location.draft])).toEqual([
    ['extra', 'new', false, true],
    ['extra', 'gun', true, true],
    ['assault', 'gun', true, false],
    ['assault', 'gun', true, false],
  ]);
  expect(entityRelations([changed, fleet, core], variant)!.links.at(-1)!.location.record.id).toBe('gun');
  expect(
    entityRelations(
      [changed, { ...fleet, drafts: new Map([[recordKey(loadout), file('variant', 'assault', { wings: ['wing'] })]]) }, core],
      target,
    )!.links,
  ).toHaveLength(2);
  expect(entityRelations([{ ...weapons, drafts: new Map([[recordKey(gun), null]]) }], target)).toBeNull();
  expect(entityRelations([{ ...weapons, sessionId: 'reopened' }], target)).toBeNull();
});

it('retains duplicate targets and distinguishes type-specific descriptions, skin hulls and self-links', () => {
  const skin = file('skin', 'skin', { baseHullId: 'base', descriptionId: 'shared' });
  const mod = project('fleet', [
    file('variant', 'assault', { hullId: 'skin', modules: { self: 'assault' }, hullMods: ['double'] }),
    skin,
    row('descriptions', 'shared', { type: 'WEAPON' }, 'incorrect'),
    row('descriptions', 'shared', { type: 'SHIP' }, 'ship'),
    row('hullmods', 'double', {}, 'one'),
    row('hullmods', 'double', {}, 'two'),
  ]);
  const { links } = entityRelations([mod], variant)!;
  expect(links.filter((item) => item.duplicates === 2).map((item) => item.location.record)).toEqual(mod.records.slice(-2));
  expect(links.filter((item) => item.use?.id === 'assault').map((item) => item.direction)).toEqual(['reference', 'usage']);
  expect(links[0]!.location.record).toBe(skin);
  const related = entityRelations([mod], { sessionId: 'fleet', entry: { kind: 'skin', name: '', id: 'skin' } })!.links;
  expect(related.map((item) => item.use?.id)).toEqual(['base', 'shared', 'skin']);
  expect(related[1]!.location.record).toBe(mod.records[3]);
});
