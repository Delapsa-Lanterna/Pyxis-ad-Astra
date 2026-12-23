import { describe, expect, it } from 'vitest';
import { normalizeFsPath } from '@/shared/lib/paths';
import { compareEquipment, variantSourceKey, variantSourceOptions, weaponFilterDefaults, weaponFilterMatches } from './variant-picker';
import { weaponJointFixture } from '@/test/fixtures/joint-edit/weapon-joint-edit';
import { wingJointFixture } from '@/test/fixtures/joint-edit/wing-joint-edit';
import { jointFixtureValues } from '@/test/fixtures/joint-edit/joint-record';
import { jointObject } from '@/domain/joint-edit';
import { projectWeaponPanel } from '../weapon/weapon-panel';
import { projectWingPanel } from '../wing/wing-panel';
import { weaponSlotCompatibility } from './variant-actions';

it('assigns separate path keys to named references and recognizes Core entries from a Core project', () => {
  const options = variantSourceOptions([
    { modRoot: 'M:/mods/a', name: 'Reference' },
    { modRoot: 'M:/mods/b', name: 'Reference' },
    { modRoot: 'M:/mods/empty', name: null },
  ]);
  expect(options.map(({ label }) => label)).toEqual(['原版 (Core)', '本 MOD', 'Reference (a)', 'Reference (b)', 'empty']);
  const location = { source: 'mod' as const, root: 'M:/game/starsector-core', relPath: 'data/weapons.csv', path: 'fixture' };
  expect(variantSourceKey(location, normalizeFsPath('M:/GAME/STARSECTOR-CORE'))).toBe('core');
  expect(variantSourceKey({ ...location, source: 'reference', root: 'm:\\mods\\A' }, null)).toBe(options[2]!.value);
  expect(options[2]!.value).not.toBe(options[3]!.value);
});

describe('equipment changes before installation', () => {
  it('compares the loaded price while leaving the entered price in each editable field', () => {
    const weapon = weaponJointFixture(),
      wing = wingJointFixture();
    const weapons = jointFixtureValues(weapon),
      wings = jointFixtureValues(wing);
    const gun = { ...jointObject(weapons.csv), OPs: '1.5' },
      fighter = { ...jointObject(wings.wing), 'op cost': '12.5' };
    const w = projectWeaponPanel(weapon, { ...weapons, csv: { state: 'present', value: gun } });
    const f = projectWingPanel(wing, { ...wings, wing: { state: 'present', value: fighter } });
    expect(w.primary.find((s) => s.id === 'OPs')).toMatchObject({ display: '1', diagnostic: expect.stringContaining('1.5') });
    expect(w.comparison.装配点数).toBe(1);
    expect(f.technical.find((s) => s.id === 'op cost')!.display).toBe('13');
    expect(f.comparison.装配点数).toBe(13);
    expect([gun.OPs, fighter['op cost']]).toEqual(['1.5', '12.5']);
  });
  it('compares the same unrounded source metrics and keeps the two inputs intact', () => {
    const snapshot = weaponJointFixture(),
      values = jointFixtureValues(snapshot);
    const current = projectWeaponPanel(snapshot, values).comparison;
    const next = projectWeaponPanel(snapshot, {
      ...values,
      csv: { state: 'present', value: { ...jointObject(values.csv), OPs: '8', range: '600', 'damage/shot': '90', 'energy/shot': '50' } },
    }).comparison;
    const before = structuredClone([current, next]);
    const actual = compareEquipment(current, next);
    expect(actual.map(({ label, display }) => [label, display])).toEqual([
      ['装配点数', '10 → 8 (-2)'],
      ['武器射程', '450 → 600 (+150)'],
      ['单发伤害', '75 → 90 (+15)'],
      ['持续伤害 / 秒', '500 → 600 (+100)'],
      ['持续幅能 / 秒', '400 → 333.33 (-66.67)'],
    ]);
    expect(actual.every((stat) => !stat.fields.length && stat.displayRuns!.map((run) => run.text).join('') === stat.display)).toBe(true);
    expect([current, next]).toEqual(before);
    expect(compareEquipment({ a: 0, b: 3, c: NaN, d: 0 }, { a: 0, b: 3.001, c: 4, d: Infinity, e: 1 }).map((stat) => stat.display)).toEqual(
      ['0 → 0', '3 → 3'],
    );
  });
  it('keeps heat, unavailable damage, hidden stats and beam output on their declared basis', () => {
    const snapshot = weaponJointFixture(),
      values = jointFixtureValues(snapshot);
    const current = projectWeaponPanel(snapshot, values).comparison;
    const weapon = (tags: string) =>
      projectWeaponPanel(snapshot, {
        ...values,
        spec: { state: 'present', value: { specClass: 'beam' } },
        csv: {
          state: 'present',
          value: { ...jointObject(values.csv), tags, noDPSInTooltip: true, 'damage/second': '120', 'energy/second': '80' },
        },
      }).comparison;
    expect(compareEquipment(current, weapon('')).map((s) => s.label)).toEqual(['装配点数', '武器射程']);
    expect(compareEquipment(current, weapon('no_standard_data')).map((s) => s.label)).toEqual(['装配点数']);
  });
  it('keeps support range, combat range and swarm availability separate', () => {
    const snapshot = wingJointFixture(),
      values = jointFixtureValues(snapshot);
    const stats = (role: string, tags: string) =>
      projectWingPanel(snapshot, {
        ...values,
        wing: { state: 'present', value: { ...jointObject(values.wing), range: '600', role, tags } },
      }).comparison;
    const current = stats('SUPPORT', '');
    expect(current).toMatchObject({ 支援范围: 600, 战机数量: 3, 单机结构: 750 });
    expect(compareEquipment(current, stats('FIGHTER', '')).map((stat) => stat.label)).toEqual([
      '装配点数',
      '战机数量',
      '更换时间 (秒)',
      '单机结构',
      '最高航速',
    ]);
    expect(compareEquipment(current, stats('FIGHTER', 'swarm_fighter')).map((stat) => stat.label)).toEqual(['单机结构', '最高航速']);
  });
});
describe('weapon selector slot defaults and independent filters', () => {
  it.each([
    ['BALLISTIC', ['BALLISTIC']],
    ['ENERGY', ['ENERGY']],
    ['MISSILE', ['MISSILE']],
    ['HYBRID', ['BALLISTIC', 'ENERGY']],
    ['SYNERGY', ['ENERGY', 'MISSILE']],
    ['COMPOSITE', ['BALLISTIC', 'MISSILE']],
    ['UNIVERSAL', ['BALLISTIC', 'ENERGY', 'MISSILE']],
  ])('initializes all three sizes for %s slots from their original rule', (type, types) => {
    for (const size of ['SMALL', 'MEDIUM', 'LARGE']) {
      const pure = ['BALLISTIC', 'ENERGY', 'MISSILE'].includes(type as string);
      expect(weaponFilterDefaults({ type, size })).toEqual({
        types,
        sizes: pure ? { SMALL: ['SMALL'], MEDIUM: ['SMALL', 'MEDIUM'], LARGE: ['MEDIUM', 'LARGE'] }[size] : [size],
      });
    }
  });
  it('lets six values determine results independently of slot compatibility', () => {
    const spec = { type: 'ENERGY', size: 'LARGE' };
    expect(weaponFilterMatches(spec, ['ENERGY'], ['SMALL', 'MEDIUM'])).toBe(false);
    expect(weaponFilterMatches(spec, ['ENERGY'], ['SMALL', 'MEDIUM', 'LARGE'])).toBe(true);
    expect(weaponSlotCompatibility({ type: 'ENERGY', size: 'MEDIUM' }, spec)).toBe('武器尺寸超过槽位');
    expect(weaponFilterMatches(spec, [], ['LARGE'])).toBe(false);
    expect(weaponFilterMatches(spec, ['ENERGY'], [])).toBe(false);
  });
  it.each([
    ['HYBRID', ['BALLISTIC', 'ENERGY']],
    ['SYNERGY', ['ENERGY', 'MISSILE']],
    ['COMPOSITE', ['BALLISTIC', 'MISSILE']],
    ['UNIVERSAL', ['BALLISTIC', 'ENERGY', 'MISSILE']],
  ])('classifies %s mount overrides in the original type unions', (mountTypeOverride, allowed) => {
    for (const type of ['BALLISTIC', 'ENERGY', 'MISSILE']) {
      expect(weaponFilterMatches({ type: 'BALLISTIC', mountTypeOverride, size: 'MEDIUM' }, [type], ['MEDIUM'])).toBe(
        (allowed as string[]).includes(type),
      );
    }
  });
});
