import { describe, expect, it } from 'vitest';
import { jointObject } from '@/domain/joint-edit';
import { requireRowData } from '@/shared/lib/row-data';
import { sortVariantSlots } from '@/shared/lib/starsector/variant-modules';
import { fixtureCsvRecord, fixtureSpecRecord } from '@/test/fixtures/joint-edit/joint-record';
import { variantJointFixture } from '@/test/fixtures/joint-edit/variant-joint-edit';
import cases from '@/test/fixtures/variant-rules.json';
import { equipmentOpCost } from '../fields';
import { immersiveDisplayValues } from '../source-records';
import { remainingOp, weaponEquipIncompatibility } from './variant-actions';
import { projectVariantPanel } from './variant-panel';

describe('shared external and editor variant rules', () => {
  it.each(cases.equipment)('loads weapon and wing costs from "$raw"', ({ raw, weapon, wing }) => {
    expect(equipmentOpCost('weapons', { OPs: raw })).toBe(weapon);
    expect(equipmentOpCost('wings', { 'op cost': raw })).toBe(wing);
  });
  it.each(cases.slotOrder)('matches the observed map order and all mounting costs %#', ({ groups, order, heavy, totals }) => {
    const slots = groups.flat();
    expect(sortVariantSlots(slots.map((id) => [id, 1])).map(([id]) => id)).toEqual(order);
    const snapshot = variantJointFixture();
    const hull = snapshot.hull!;
    hull.builtInWeapons = {};
    hull.slots = slots.map((id) => ({ id, type: 'ENERGY', size: 'SMALL' }));
    snapshot.records.push(
      fixtureCsvRecord('heavy', 'weapons', { id: 'heavy' }, { OPs: '16777216' }),
      fixtureCsvRecord('light', 'weapons', { id: 'light' }, { OPs: '1' }),
    );
    expect(
      heavy.map((mount) => {
        const weaponGroups = groups.map((group) => ({
          weapons: Object.fromEntries(group.map((id) => [id, id === mount ? 'heavy' : 'light'])),
        }));
        hull.weapons = Object.fromEntries(slots.map((id) => [id, id === mount ? 'heavy' : 'light']));
        return projectVariantPanel(snapshot, { variant: { state: 'present', value: { weaponGroups } } }).variants[0]!.opUsed;
      }),
    ).toEqual(totals);
  });
  it.each(cases.hullSizes)('uses the $size cost and allocation limit', ({ size, modCost, limit }) => {
    const snapshot = variantJointFixture();
    const result = projectVariantPanel(snapshot, {
      spec: { state: 'present', value: { hullSize: size } },
      mod: { state: 'present', value: { cost_frigate: '5', cost_dest: '0x1.4p3', cost_cruiser: '15', cost_capital: '25' } },
    }).variants[0]!;
    expect(result.fluxLimit).toBe(limit);
    expect(result.mods[0]!.cost).toBe(modCost);
  });
  it.each(cases.mounts)('checks mount compatibility %#', ({ slot, weapon, hints, compatible }) => {
    const spec = requireRowData(weapon, 'Expected a weapon');
    expect(weaponEquipIncompatibility(slot, { hints }, spec) === '').toBe(compatible);
    const snapshot = variantJointFixture();
    snapshot.hull!.slots[1] = { ...slot, id: 'WS2' };
    const result = projectVariantPanel(snapshot, {
      'weapon-csv': { state: 'present', value: { hints, OPs: '10' } },
      'weapon-spec': { state: 'present', value: spec },
    }).variants[0]!;
    const issues = result.diagnostics.filter((issue) => issue.code === 'variant.weapon_compatibility');
    expect(issues.map((issue) => issue.path)).toEqual(compatible ? [] : ['weaponSlots["WS2"]']);
  });
  it.each(['WS1', 'WS2'])('preserves an empty assignment on %s even after fitting the weapon', (slot) => {
    const snapshot = variantJointFixture();
    const weaponGroups = [{ weapons: { [slot]: '' } }, { weapons: { [slot]: 'chaingun' } }];
    const result = projectVariantPanel(snapshot, {
      variant: { state: 'present', value: { variantId: 'aurora_refit', hullId: 'aurora', weaponGroups } },
    }).variants[0]!;
    expect(result.opUsed).toBeNaN();
    const issues = result.diagnostics.map((issue) => issue.code);
    expect(issues).toContain('variant.weapon_id_empty');
    expect(issues).not.toContain('variant.weapon_slot_duplicate');
  });
  it('reports the raw cost issues independently of each game charge and the declared bay count', () => {
    const snapshot = variantJointFixture();
    const result = projectVariantPanel(snapshot, {
      csv: { state: 'present', value: { 'fighter bays': '2147483647', 'ordnance points': '55' } },
      'weapon-csv': { state: 'present', value: { OPs: '9.7' } },
      wing: { state: 'present', value: { 'op cost': '-3' } },
      mod: { state: 'present', value: { cost_cruiser: '4.9' } },
    }).variants[0]!;
    expect(result.opUsed).toBe(17);
    expect(result.bayCount).toBe(2147483647);
    expect(result.wings).toHaveLength(1);
    const issues = result.diagnostics.map((issue) => issue.code);
    expect(issues).toEqual(expect.arrayContaining(['variant.weapon_op_invalid', 'variant.wing_op_invalid', 'variant.hullmod_op_invalid']));
  });
  it.each(cases.budgets)('checks the loaded budget and signed balance %#', ({ weapon, wing, mod, used, remaining }) => {
    const snapshot = variantJointFixture();
    const result = projectVariantPanel(snapshot, {
      'weapon-csv': { state: 'present', value: { OPs: weapon } },
      wing: { state: 'present', value: { 'op cost': wing } },
      mod: { state: 'present', value: { cost_cruiser: mod } },
    }).variants[0]!;
    expect(result.opUsed).toBe(used ?? NaN);
    expect(remainingOp(result.opTotal, result.opUsed)).toBe(remaining ?? NaN);
  });
  it.each([
    ['float', '41e0000000000000', 2147483648, 2147483647],
    ['integer', '9223372036854775807', Number('9223372036854775807'), -1],
    ['integer', '2147483648', 2147483648, -2147483648],
    ['integer', '-2147483648', -2147483648, -2147483648],
    ['integer', '2', 2, 2],
  ] as const)('keeps %s %s in local and inherited flux fields', (kind, value, loaded, expected) => {
    const snapshot = variantJointFixture();
    const record = snapshot.records.find((entry) => entry.key === 'variant')!;
    snapshot.hull!.weapons = {};
    const variant = { variantId: 'aurora_refit', hullId: 'aurora', fluxVents: loaded };
    const field = { kind, value };
    record.document!.content = { kind: 'object', value: [['fluxVents', field]] };
    record.value = { state: 'present', value: variant };
    const read = () => projectVariantPanel(snapshot, immersiveDisplayValues(snapshot)).variants[0]!;
    const local = read();
    expect(local.vents).toBe(expected);
    expect(local.opUsed).toBe(expected);
    record.value = { state: 'present', value: { variantId: 'aurora_refit', hullId: 'aurora' } };
    record.document!.content = { kind: 'object', value: [] };
    record.composition = {
      replace: false,
      excluded: [],
      layers: [{ source: { ...record.source!, source: 'core' }, version: record.sourceVersion!, data: variant, replace: false }],
    };
    snapshot.hull!.fluxNumbers = { fluxVents: field };
    const inherited = read();
    expect(inherited.vents).toBe(expected);
    expect(inherited.opUsed).toBe(local.opUsed);
    expect(remainingOp(inherited.opTotal, inherited.opUsed)).toBe(remainingOp(local.opTotal, local.opUsed));
    record.value = { state: 'present', value: { ...variant, fluxVents: 3 } };
    expect(read().vents).toBe(3);
  });
  it('identifies inherited skin budgets and their owning file', () => {
    const snapshot = variantJointFixture();
    const skin = fixtureSpecRecord('skin', 'skin', { skinHullId: 'custom', baseHullId: 'aurora' });
    const path = 'M:/source/data/hulls/skins/custom.skin';
    skin.composition = {
      replace: false,
      excluded: [],
      layers: [
        {
          source: { ...skin.source!, root: 'M:/source', path, source: 'reference' },
          version: { ...skin.sourceVersion!, path },
          data: { ordnancePoints: 70 },
          replace: false,
        },
      ],
    };
    snapshot.records.push(skin);
    snapshot.hull!.skinKeys = ['skin'];
    snapshot.hull!.fields['ordnance points']!.push({ recordKey: 'skin', path: 'ordnancePoints' });
    const read = () => projectVariantPanel(snapshot, immersiveDisplayValues(snapshot)).variants[0]!;
    expect(read().opTotal).toBe(70);
    expect(read().opSource).toContain(path);
    skin.value = { state: 'present', value: { skinHullId: 'custom', baseHullId: 'aurora', ordnancePoints: 71 } };
    expect(read().opSource).toContain(skin.source!.path);
    expect(read().opTotal).toBe(71);
  });
  it('keeps each physical missing mod and module occurrence', () => {
    const snapshot = variantJointFixture();
    snapshot.hull!.modules = [{ slotId: 'port', variantKey: 'unknown' }];
    const value = {
      hullMods: ['missing', 'missing'],
      permaMods: ['other'],
      sMods: ['also'],
      modules: [{ port: 'sub' }, { port: 'absent' }],
    };
    const report = projectVariantPanel(snapshot, { variant: { state: 'present', value } }).variants[0]!;
    expect(report.diagnostics.map((issue) => issue.path)).toEqual(
      expect.arrayContaining(['hullMods[0]', 'hullMods[1]', 'permaMods[0]', 'sMods[0]', 'modules[1]["port"]']),
    );
  });
  it('keeps the budget unknown for non-text equipment and diagnoses missing built-ins', () => {
    const snapshot = variantJointFixture();
    snapshot.hull!.weapons = {};
    snapshot.hull!.builtInWeapons = { missing: 'absent' };
    const value = { hullMods: [7], wings: [false], weaponGroups: [{ weapons: { main: 5 } }] };
    const report = projectVariantPanel(snapshot, { variant: { state: 'present', value } }).variants[0]!;
    expect(report.diagnostics.map((issue) => issue.path)).toEqual(
      expect.arrayContaining(['hullMods[0]', 'wings[0]', 'weaponGroups[0].weapons["main"]', 'builtInWeapons["missing"]']),
    );
    expect(report.opUsed).toBeNaN();
  });
  it('charges and displays each heron_Attack weapon once using the final WS 010', () => {
    const snapshot = variantJointFixture();
    const hull = snapshot.hull!;
    const laserSlots = ['WS 001', 'WS 002', 'WS 003', 'WS 004', 'WS 009', 'WS 010'];
    hull.slots = [
      ...laserSlots.map((id) => ({ id, type: 'ENERGY', size: 'SMALL' })),
      { id: 'WS 005', type: 'UNIVERSAL', size: 'MEDIUM' },
      { id: 'WS 010', type: 'SYSTEM', size: 'SMALL' },
    ];
    hull.builtInWeapons = {};
    const lasers = Object.fromEntries(laserSlots.map((id) => [id, 'pdlaser']));
    hull.weapons = { 'WS 005': 'hveldriver', ...lasers };
    snapshot.records.push(
      fixtureSpecRecord('laser-spec', 'weapon', { id: 'pdlaser', specClass: 'beam', type: 'ENERGY', size: 'SMALL' }),
      fixtureSpecRecord('driver-spec', 'weapon', { id: 'hveldriver', specClass: 'projectile', type: 'BALLISTIC', size: 'MEDIUM' }),
      fixtureCsvRecord('laser', 'weapons', { id: 'pdlaser' }, { 'energy/second': '40', 'damage/second': '75', OPs: '3' }),
      fixtureCsvRecord(
        'driver',
        'weapons',
        { id: 'hveldriver' },
        { 'energy/shot': '350', 'damage/shot': '275', chargedown: '2', 'burst size': '1', OPs: '13' },
      ),
    );
    const weaponGroups = [{ weapons: { 'WS 005': 'hveldriver' } }, { weapons: lasers }];
    const result = projectVariantPanel(snapshot, { variant: { state: 'present', value: { weaponGroups } } }).variants[0]!;
    expect(result.stats.find((stat) => stat.id.endsWith('/weapon-flux'))!.display).toBe('415');
    expect(result.weapons).toHaveLength(7);
    expect(result.weapons.find((row) => row.slot.id === 'WS 010')!.slot.type).toBe('SYSTEM');
    expect(result.opUsed).toBe(31);
  });
  it('uses numeric game settings and explains unavailable or overflowing flux', () => {
    const snapshot = variantJointFixture();
    const read = () =>
      projectVariantPanel(snapshot, {
        variant: { state: 'present', value: { fluxVents: 4, fluxCapacitors: 4 } },
        csv: { state: 'present', value: { 'max flux': '500', 'flux dissipation': '40', 'shield type': 'OMNI', 'shield upkeep': '1e38' } },
      }).variants[0]!;
    snapshot.referenceSettings.values = { fluxPerCapacitor: '0x1.9p7', dissipationPerVent: '0x1.4p3' };
    expect(read().capacity).toBe(1300);
    expect(read().dissipation).toBe(80);
    snapshot.referenceSettings.values = { fluxPerCapacitor: 1e38, dissipationPerVent: '' };
    const report = read();
    expect(report.capacity).toBeNaN();
    expect(report.dissipation).toBeNaN();
    expect(report.shieldFlux).toBeNaN();
    expect(report.diagnostics.filter((issue) => issue.code === 'variant.flux_overflow').map((issue) => issue.path)).toEqual([
      'fluxPerCapacitor',
      'shield upkeep',
    ]);
    expect(report.diagnostics.find((issue) => issue.code === 'variant.flux_source')).toMatchObject({
      path: 'dissipationPerVent',
      message: expect.stringContaining('dissipationPerVent'),
    });
  });
  it.each(cases.allocations)('preserves the JSON allocation kind %#', ({ raw, loaded }) => {
    const snapshot = variantJointFixture();
    const variant = jointObject(snapshot.records.find((record) => record.key === 'variant')!.value);
    const result = projectVariantPanel(snapshot, { variant: { state: 'present', value: { ...variant, fluxVents: raw } } }).variants[0]!;
    expect(result.vents).toBe(loaded);
  });
  it.each(cases.flux)('applies each single-precision flux operation %#', ({ base, count, increment, total }) => {
    const snapshot = variantJointFixture();
    const variant = jointObject(snapshot.records.find((record) => record.key === 'variant')!.value);
    snapshot.referenceSettings.values = { fluxPerCapacitor: increment, dissipationPerVent: increment };
    const result = projectVariantPanel(snapshot, {
      variant: { state: 'present', value: { ...variant, fluxCapacitors: count, fluxVents: count } },
      csv: { state: 'present', value: { 'max flux': String(base), 'flux dissipation': String(base) } },
    }).variants[0]!;
    expect(result.capacity).toBe(total);
    expect(result.dissipation).toBe(total);
  });
});
