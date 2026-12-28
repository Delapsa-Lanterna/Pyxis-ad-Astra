import { describe, it, expect } from 'vitest';
import { normalizeWeaponSpec } from '@/domain/editors/weapon-spec';

import { findMirrorBarrelIndex } from '@/domain/editors/lib/mirror';
import {
  addWeaponBarrel,
  updateWeaponBarrel,
  weaponBarrelMove,
  deleteWeaponBarrel,
  previewWeaponOperation,
  projectWeaponBarrels,
} from '@/domain/spec-editor/weapon/spec-weapon-editing';

describe('weapon barrel geometry', () => {
  it.each(['turret', 'hardpoint'] as const)('inserts complete %s barrels before unfinished coordinates', (mode) => {
    const weapon = normalizeWeaponSpec({ [mode + 'Offsets']: [15, 8, 42.5], [mode + 'AngleOffsets']: [45] });
    expect(addWeaponBarrel(weapon, mode, { x: 20, y: 7 }, true)).toEqual({ i: 1, pair: 2 });
    expect(projectWeaponBarrels(weapon, mode)).toEqual({ offsets: [15, 8, 20, 7, 20, -7, 42.5], angles: [45, 0, 0] });
    deleteWeaponBarrel(weapon, mode, 1, true);
    expect(projectWeaponBarrels(weapon, mode)).toEqual({ offsets: [15, 8, 42.5], angles: [45] });
  });
  it.each(['turret', 'hardpoint'] as const)(
    'mirrors %s points above and below the horizontal axis through add, drag, rotate and delete',
    (mode) => {
      const weapon = normalizeWeaponSpec({ id: 'weapon', custom: { keep: true } });
      const added = addWeaponBarrel(weapon, mode, { x: 32, y: 12 }, true),
        g = projectWeaponBarrels(weapon, mode);
      expect(g.offsets).toEqual([32, 12, 32, -12]);
      expect(findMirrorBarrelIndex(g.offsets, 0)).toBe(1);
      updateWeaponBarrel(weapon, mode, added.i, added.pair, 'offset', { x: 41, y: 17 });
      expect(g.offsets).toEqual([41, 17, 41, -17]);
      updateWeaponBarrel(weapon, mode, added.i, added.pair, 'angle', { x: 42, y: 18 });
      expect(g.angles).toEqual([45, 315]);
      deleteWeaponBarrel(weapon, mode, 0, true);
      expect(g.offsets).toEqual([]);
      expect(g.angles).toEqual([]);
      expect(weapon.custom).toEqual({ keep: true });
    },
  );
  it.each(['turret', 'hardpoint'] as const)('nudges mirrored %s offsets without rounding the unaffected axis', (mode) => {
    const weapon = normalizeWeaponSpec({});
    addWeaponBarrel(weapon, mode, { x: 1.125, y: 0.5 }, true);
    const move = weaponBarrelMove(weapon, mode, 0, true);
    move(0, -0.5);
    move(0, -1);
    expect(projectWeaponBarrels(weapon, mode)).toEqual({ offsets: [1.125, -0.5, 1.125, 0.5], angles: [0, 0] });
  });
  it('adds one point on the horizontal centerline and rejects a left-right pair', () => {
    const weapon = normalizeWeaponSpec({});
    expect(addWeaponBarrel(weapon, 'turret', { x: 37, y: 0 }, true).pair).toBeNull();
    expect(projectWeaponBarrels(weapon, 'turret').offsets).toEqual([37, 0]);
    expect(findMirrorBarrelIndex([-20, 12, 20, 12], 0)).toBeNull();
  });
  it('uses the same snapped location for combined-key preview and creation', () => {
    const weapon = normalizeWeaponSpec({}),
      keys = { shiftKey: true, ctrlKey: true, altKey: true },
      point = { x: 2.24, y: 3.74 };
    const preview = previewWeaponOperation(weapon, 'turret', null, keys, point);
    expect(preview).toEqual({ kind: 'add', coord: { x: 2, y: 3.5 } });
    addWeaponBarrel(weapon, 'turret', { x: 2, y: 3.5 }, false);
    expect(projectWeaponBarrels(weapon, 'turret').offsets).toEqual([2, 3.5]);
  });
});
