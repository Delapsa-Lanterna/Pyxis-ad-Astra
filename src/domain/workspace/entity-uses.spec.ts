import { expect, it } from 'vitest';
import { entityUses, relationSelection } from './entity-uses';
import type { CsvTableKey, EntityRecordKind, RowData } from '@/shared/types';

function file(entityKind: EntityRecordKind, data: RowData) {
  return entityUses({ kind: 'file', entityKind, id: 'sample', name: '', relPath: 'test', data });
}
function row(table: CsvTableKey, data: RowData) {
  return entityUses({ kind: 'table', table, rowKey: 'row', id: 'sample', name: '', data });
}

it('selects physical reference fields without descriptions, tags, scripts or graphics', () => {
  const { tables, files } = relationSelection(false);
  expect(files.variant).toEqual(expect.arrayContaining(['hullId', 'weaponGroups', 'modules', 'sMods', 'permaMods', 'hullMods', 'wings']));
  expect(files.ship).toEqual(['builtInMods', 'builtInWings', 'builtInWeapons']);
  expect(files.faction).toEqual(expect.arrayContaining(['shipRoles', 'knownShips', 'knownWeapons', 'illegalCommodities']));
  expect(files.projectile).toEqual(['behaviorSpec']);
  expect(files.weapon).toEqual(['projectileSpecId']);
  expect(tables.ships).toEqual(expect.arrayContaining(['system id', 'defense id', 'travel drive', 'codex variant id']));
  expect(tables.hullmods).toEqual([]);
  expect(tables.descriptions).toEqual(['type']);
  expect(tables.weapons).not.toContain('tags');
  expect(tables.weapons).not.toContain('name');
});

it('retains every written entry in group order, including duplicate and missing slots', () => {
  expect(
    file('variant', {
      weaponGroups: [{ weapons: { A: 'first', 'B.C': 'first' } }, { weapons: { A: 'last', gone: 'unknown' } }],
      tags: ['gun'],
      displayName: 'first',
    }),
  ).toEqual([
    { kind: 'weapon', id: 'first', path: 'weaponGroups[0]["weapons"]["A"]' },
    { kind: 'weapon', id: 'first', path: 'weaponGroups[0]["weapons"]["B.C"]' },
    { kind: 'weapon', id: 'last', path: 'weaponGroups[1]["weapons"]["A"]' },
    { kind: 'weapon', id: 'unknown', path: 'weaponGroups[1]["weapons"]["gone"]' },
  ]);
  const uses = file('variant', {
    hullId: 'skin',
    wings: ['', 'wing'],
    modules: [{ left: 'v1' }, { left: 'v2' }],
    permaMods: ['a'],
    sMods: ['a'],
    hullMods: ['a'],
  });
  expect(uses.map((item) => item.path).sort()).toEqual([
    'hullId',
    'hullMods[0]',
    'modules[0]["left"]',
    'modules[1]["left"]',
    'permaMods[0]',
    'sMods[0]',
    'wings[1]',
  ]);
  expect(file('variant', { modules: { left: 'v' } })).toEqual([{ kind: 'variant', id: 'v', path: 'modules["left"]' }]);
});

it('follows schema references in nested values and role keys without treating policy fields as variants', () => {
  expect(
    file('faction', {
      knownShips: { hulls: ['a', 'b'], tags: ['ships'] },
      shipRoles: { combat: { includeDefault: true, fallback: 'test', demo: 1 } },
      illegalCommodities: ['organs'],
    }),
  ).toEqual([
    { kind: 'ship', id: 'a', path: 'knownShips["hulls"][0]' },
    { kind: 'ship', id: 'b', path: 'knownShips["hulls"][1]' },
    { kind: 'variant', id: 'demo', path: 'shipRoles["combat"]["demo"]' },
    { kind: 'commodities', id: 'organs', path: 'illegalCommodities[0]' },
  ]);
  expect(file('projectile', { behaviorSpec: { projectileSpec: 'sub', emptySpec: 'empty' } }).map((item) => item.id)).toEqual([
    'sub',
    'empty',
  ]);
  expect(file('weapon', { projectileSpecId: 'shot' })).toEqual([{ kind: 'projectile', id: 'shot', path: 'projectileSpecId' }]);
  expect(file('system', { weaponDataId: 'gun', droneVariant: 'drone' }).map((item) => item.kind)).toEqual(['weapon', 'variant']);
  expect(file('ship', { builtInWeapons: { B: 'gun' }, builtInMods: ['mod'], builtInWings: ['wing'] }).map((item) => item.kind)).toEqual([
    'hullmods',
    'wings',
    'weapon',
  ]);
  expect(file('skin', { baseHullId: 'hull', removeBuiltInMods: ['m'], systemId: 'drive' }).map((item) => item.kind)).toEqual([
    'ship',
    'hullmods',
    'system',
  ]);
});

it('follows table-specific ID rules in addition to declared references', () => {
  expect(
    row('ships', { 'defense id': 'shield', 'system id': 'jump', 'codex variant id': 'loadout' })
      .map((item) => item.kind)
      .sort(),
  ).toEqual(['system', 'system', 'variant']);
  expect(row('wings', { variant: 'loadout' })).toEqual([{ kind: 'variant', id: 'loadout', path: 'variant' }]);
  expect(row('simOpponents', { 'variant id': 'test_wing' })[0]?.kind).toBe('wings');
  expect(row('simOpponents', { 'variant id': 'test' })[0]?.kind).toBe('variant');
  expect(row('descriptions', { type: 'SHIP_SYSTEM' })).toEqual([{ kind: 'system', id: 'sample', path: 'id' }]);
  expect(row('corvusSpawnpoints', { faction: 'test' })[0]?.kind).toBe('faction');
  expect(
    row('specialItems', { plugin: 'com.fs.starfarer.api.campaign.impl.items.GenericSpecialItemPlugin', 'plugin params': ' a, b, ' }).map(
      (item) => item.id,
    ),
  ).toEqual(['a', 'b']);
  expect(row('specialItems', { plugin: 'unknown', 'plugin params': 'a' })).toEqual([]);
});
