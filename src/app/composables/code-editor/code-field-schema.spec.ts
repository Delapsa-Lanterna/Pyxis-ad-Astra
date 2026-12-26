import { expect, it } from 'vitest';
import { codeSchema, childSchema } from './code-field-schema';
import { entitySchema } from '@/domain/schema/config-schema-registry';
import { schemaInitialValue } from '@/domain/schema/schema-values';

it('selects file schemas by exact game path or entity extension', () => {
  for (const [path, id] of [
    ['DATA\\CONFIG\\SETTINGS.JSON', 'game-settings'],
    ['MOD_INFO.json', 'mod-info'],
    ['data/strings/strings.json', 'strings'],
    ['a/b/Example.WPN', 'spec-weapon'],
    ['a.proj', 'spec-projectile'],
    ['a.ship', 'spec-ship'],
    ['a.system', 'spec-system'],
    ['a.faction', 'faction'],
    ['a.skin', 'skin'],
    ['a.variant', 'variant'],
    ['a.skill', 'skill'],
    ['Data\\Missions\\alpha\\Descriptor.json', 'mission'],
  ] as const)
    expect(codeSchema(path, {})?.schema.id, path).toBe(id);
  for (const other of [
    'test/mod_info.json',
    'settings.json',
    'config/strings.json',
    'sample.json',
    'ship',
    'a.json.bak',
    'data/missions/descriptor.json',
    'descriptor.json',
    'data/missions/a/b/descriptor.json',
  ])
    expect(codeSchema(other, {}), other).toBeUndefined();
  expect(codeSchema('mod_info.json', {})!.root.nested?.find((x) => x.key === 'modPlugin')?.script).toBe(true);
  expect(codeSchema('a.faction', {})!.root.nested?.some((x) => x.key === 'displayName')).toBe(true);
});
it('binds descriptor fields independently of the mission list and description text', () => {
  const schema = codeSchema('data/missions/Alpha/descriptor.json', {})!;
  expect(schema.mission).toBe('Alpha');
  expect(schema.wrapper).toBe('descriptor');
  expect(schema.root.nested?.map((x) => x.key)).toEqual(['title', 'difficulty', 'icon', 'background']);
});
it('projects flattened field paths and shared definitions without mutating the registry', () => {
  const before = JSON.stringify(entitySchema('ship'));
  const ship = codeSchema('a.ship', {})!;
  const field = (key: string) => ship.root.nested!.find((item) => item.key === key)!;
  expect(childSchema(field('center'), '1', 12, true)?.type).toBe('float');
  expect(childSchema(field('weaponSlots'), '0', {}, true)?.nested?.some((item) => item.key === 'id')).toBe(true);
  expect(childSchema(field('builtInWeapons'), 'WS 001', 'gun', false)?.source).toBe('csv:weapons.id');
  const missile = codeSchema('a.proj', { specClass: 'missile' })!;
  const engine = missile.root.nested!.find((x) => x.key === 'engineSpec')!;
  expect(childSchema(engine, 'maxSpeed', 25, false)?.type).toBe('float');
  expect(missile.visible(engine)).toBe(true);
  expect(missile.root.nested?.some((x) => x.key === 'explosionSpec')).toBe(true);
  const weapon = codeSchema('a.wpn', {})!;
  expect(weapon.root.nested?.some((item) => item.key === 'turretOffsets')).toBe(true);
  expect(JSON.stringify(entitySchema('ship'))).toBe(before);
});
it('resolves indexed module entries, per-slot weapons and visibility against the active file', () => {
  const variant = codeSchema('a.variant', {})!;
  const group = variant.root.nested!.find((item) => item.key === 'weaponGroups')!.item!;
  const weapons = group.nested!.find((item) => item.key === 'weapons')!;
  expect(weapons.keySchema?.source).toBe('hull:weaponSlots');
  expect(childSchema(weapons, 'port', 'lightmg', false)?.source).toBe('csv:weapons.id');
  const modules = variant.root.nested!.find((item) => item.key === 'modules')!;
  const first = childSchema(modules, '0', {}, true)!;
  expect(first.keySchema?.source).toBe('hull:moduleSlots');
  expect(childSchema(first, 'module.1', 'side', false)?.source).toBe('csv:variants.variantId');
  expect(schemaInitialValue(modules)).toEqual([]);
  for (const aiType of ['CUSTOM', 'WEAPON_BOOST']) {
    const system = codeSchema('a.system', { aiType })!;
    const script = system.root.nested!.find((item) => item.key === 'aiScript')!;
    expect(system.visible(script)).toBe(aiType === 'CUSTOM');
  }
});
