import { expect, it } from 'vitest';
import type { CodeRecord } from './code-script-uses';
import { gameUses, textureSelection } from './code-game-uses';

const base = { source: { sessionId: 'demo', modRoot: 'M:/demo', label: '测试', readOnly: false }, name: 'sample', relative: 'sample' };
const path = 'graphics/fx/beam.png';
const rows: CodeRecord[] = [
  {
    ...base,
    target: { kind: 'file', entityKind: 'variant', id: 'ship', relPath: 'sample.variant' },
    data: { hullId: 'gun', weaponGroups: [{ weapons: { 'S.1': 'gun', B: 'gun' } }], tags: ['gun'] },
  },
  {
    ...base,
    target: { kind: 'file', entityKind: 'weapon', id: 'gun', relPath: 'sample.wpn' },
    data: { turretSprite: path, textureType: ['graphics\\fx\\beam.png', path], tags: [path] },
  },
  { ...base, target: { kind: 'table', table: 'hullmods', id: 'plugin', rowKey: 'key' }, data: { sprite: path, name: path } },
  { ...base, target: { kind: 'table', table: 'ships', id: 'ship', rowKey: 'id' }, data: { 'system id': 'gun' } },
];
it('looks up authored slots by target kind, including dictionary keys and duplicate installs', () => {
  expect(gameUses(rows, { value: 'gun', target: 'weapon' }).map((m) => m.field)).toEqual([
    'weaponGroups[0]["weapons"]["S.1"]',
    'weaponGroups[0]["weapons"]["B"]',
  ]);
  expect(gameUses(rows, { value: 'gun', target: 'ship' })).toEqual([{ record: rows[0], field: 'hullId' }]);
  expect(gameUses(rows, { value: 'gun', target: 'system' })).toEqual([{ record: rows[3], field: 'system id' }]);
  expect(gameUses(rows, { value: '', target: 'weapon' })).toEqual([]);
});
it('resolves texture arrays and image columns while leaving names and tags alone', () => {
  const { files, tables } = textureSelection(true);
  expect(files.weapon).toContain('textureType');
  expect(tables.hullmods).toEqual(['sprite']);
  expect(tables.ships).toBeUndefined();
  expect(gameUses(rows, { value: path, target: 'texture' }).map((m) => m.field)).toEqual([
    'turretSprite',
    'textureType[0]',
    'textureType[1]',
    'sprite',
  ]);
});
