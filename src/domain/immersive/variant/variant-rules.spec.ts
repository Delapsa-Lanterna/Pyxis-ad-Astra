import { describe, expect, it } from 'vitest';
import { jointObject } from '@/domain/joint-edit';
import { requireRowData } from '@/shared/lib/row-data';
import { variantJointFixture } from '@/test/fixtures/joint-edit/variant-joint-edit';
import cases from '@/test/fixtures/variant-rules.json';
import { equipmentOpCost } from '../fields';
import { remainingOp, weaponEquipIncompatibility } from './variant-actions';
import { projectVariantPanel } from './variant-panel';

describe('shared external and editor variant rules', () => {
  it.each(cases.equipment)('loads weapon and wing costs from "$raw"', ({ raw, weapon, wing }) => {
    expect(equipmentOpCost('weapons', { OPs: raw })).toBe(weapon);
    expect(equipmentOpCost('wings', { 'op cost': raw })).toBe(wing);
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
