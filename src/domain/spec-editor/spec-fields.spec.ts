import { describe, expect, it } from 'vitest';
import { fieldPathParents, fieldLocationState, specFieldLocations } from './spec-fields';
import { shipFieldLocations, SHIP_SECTIONS } from './ship/spec-ship-fields';
import { projectileFieldLocations, projectileSections } from './projectile/spec-projectile-fields';
import { weaponFieldLocations, weaponSections } from './weapon/spec-weapon-fields';
import { normalizeShipSpec } from './ship/spec-ship-editing';
import { normalizeWeaponSpec } from '@/domain/editors/weapon-spec';

describe('spec field locations', () => {
  it('keeps false, null and zero distinct from absent local overrides and includes pending or invalid descendants', () => {
    const pending = fieldPathParents(['weaponSlots[0].locations[0]', 'styleSpec["glow"]']);
    const issues = fieldPathParents(['weaponSlots[0].locations[1]']);
    const before = { flag: false, zero: 0, nullable: null, removed: 'local' };
    const now = { flag: false, zero: 0, nullable: null, changed: true };
    const check = (path: string) => fieldLocationState(path, now, before, pending, issues);
    for (const key of ['flag', 'zero', 'nullable']) expect(check(key)).toEqual({ defined: true, modified: false, problem: false });
    expect(check('removed')).toEqual({ defined: false, modified: true, problem: false });
    expect(check('changed')).toMatchObject({ modified: true, defined: true });
    expect(check('weaponSlots[0].locations')).toMatchObject({ modified: true, problem: true });
    expect(check('weaponSlots[0].locations[1]')).toMatchObject({ modified: false, problem: true });
    expect(check('styleSpec.glow')).toMatchObject({ modified: true });
    expect(check('weaponSlots[1]')).toEqual({ defined: false, modified: false, problem: false });
  });
  it('binds exact slot, bay port, engine and boundary paths to the inspector sections', () => {
    const ship = normalizeShipSpec({
      bounds: [1, 2, -3, 4],
      weaponSlots: [
        { id: 'W1', type: 'ENERGY' },
        { id: 'B1', type: 'LAUNCH_BAY', locations: [1, 2, 3, 4] },
      ],
      engineSlots: [{ style: 'CUSTOM' }, { style: 'HIGH_TECH' }],
    });
    const locations = specFieldLocations(SHIP_SECTIONS, shipFieldLocations(ship));
    const byPath = new Map(locations.map((field) => [field.path, field]));
    expect(byPath.size).toBe(locations.length);
    expect(byPath.get('weaponSlots[0].angle')).toMatchObject({ section: 'weapons', label: expect.stringContaining('W1') });
    expect(byPath.get('weaponSlots[1].locations[3]')).toMatchObject({ section: 'launchBays', label: 'B1 · 起降口 2 Y' });
    expect(byPath.has('weaponSlots[1].angle')).toBe(false);
    expect(byPath.get('engineSlots[0].styleId')?.section).toBe('engines');
    expect(byPath.has('engineSlots[1].styleId')).toBe(false);
    expect(byPath.get('bounds[3]')?.section).toBe('bounds');
  });
  it('follows turret and hardpoint offsets and visible editing branches', () => {
    const weapon = normalizeWeaponSpec({ specClass: 'projectile', turretOffsets: [1, 2, 0, 0], hardpointOffsets: [4, 6] });
    const locations = specFieldLocations(weaponSections(weapon), weaponFieldLocations(weapon));
    const byPath = new Map(locations.map((field) => [field.path, field]));
    expect(byPath.get('turretOffsets[3]')?.label).toContain('发射点 2');
    expect(byPath.get('hardpointAngleOffsets[0]')?.section).toBe('hardpointBarrels');
    expect(byPath.has('hardpointAngleOffsets[1]')).toBe(false);
    expect(byPath.has('projectileSpecId')).toBe(true);
    const custom = projectileFieldLocations({ explosionSpec: {} }, [{ style: 'CUSTOM' }]);
    expect(specFieldLocations(projectileSections(true), custom).some((field) => field.path === 'engineSlots[0].styleId')).toBe(true);
    expect(specFieldLocations(projectileSections(false), custom).some((field) => field.section === 'slots')).toBe(false);
  });
});
