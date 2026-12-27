import { SPEC_EDITOR_KINDS } from '@/shared/types';
import { describe, expect, it } from 'vitest';
import { specSchema } from './spec-schemas';
import { changedSpecIssues } from './spec-validation';
import { shipSpecIssues } from './ship/spec-ship-fields';
import { weaponSpecIssues } from './weapon/spec-weapon-fields';
import { projectileSpecIssues } from './projectile/spec-projectile-fields';
import { systemSpecIssues } from './system/spec-system-fields';
import { schemaFieldIssues } from '@/domain/schema/schema-validation';
import { createShipSpec, createSystemSpec, createSpecObject } from '@/domain/entity-write/spec-construction';
import { createWeaponSpec } from '@/domain/entity-write/spec-construction';
import { createProjectileSpec } from '@/domain/entity-write/spec-construction';
import type { JsonValue } from '@/shared/types';

describe('Spec schema validation', () => {
  it.each([
    [shipSpecIssues, { width: false }, 'width'],
    [weaponSpecIssues, { specClass: 'projectile', width: false }, 'width'],
    [projectileSpecIssues, { specClass: 'missile', width: false }, 'width'],
    [systemSpecIssues, { type: 'STAT_MOD', launchSpeed: false }, 'launchSpeed'],
  ] as const)('checks supplied fields in a partial document independently of visibility: %s', (check, value, path) => {
    expect(check(value, true).map((issue) => issue.path)).toEqual([path]);
    expect(check({}, true)).toEqual([]);
  });
  it('checks physical coordinate arrays, including every additional launch and firing point', () => {
    for (const value of [{ 0: 3, 1: 4 }, '3,4', [2], [0, 2, 4], null]) {
      expect(shipSpecIssues({ moduleAnchor: value }, true).map((issue) => issue.path)).toEqual(['moduleAnchor']);
      expect(projectileSpecIssues({ center: value }, true).map((issue) => issue.path)).toEqual(['center']);
    }
    const locations: JsonValue[] = [0, 1, 2, 3, 4, 5];
    const ship = { weaponSlots: [{ type: 'LAUNCH_BAY', locations }] };
    expect(shipSpecIssues(ship, true)).toEqual([]);
    expect(weaponSpecIssues({ turretOffsets: locations }, true)).toEqual([]);
    for (let index = 0; index < locations.length; index++) {
      locations[index] = 'invalid';
      expect(shipSpecIssues(ship, true).map((issue) => issue.path)).toEqual([`weaponSlots[0].locations[${index}]`]);
      expect(weaponSpecIssues({ turretOffsets: locations }, true).map((issue) => issue.path)).toEqual([`turretOffsets[${index}]`]);
      locations[index] = index;
    }
    locations[5] = '1e40';
    expect(shipSpecIssues(ship, true).map((issue) => issue.path)).toEqual(['weaponSlots[0].locations[5]']);
    expect(weaponSpecIssues({ turretOffsets: locations }, true).map((issue) => issue.path)).toEqual(['turretOffsets[5]']);
    locations.pop();
    expect(shipSpecIssues(ship, true).map((issue) => issue.path)).toEqual(['weaponSlots[0].locations']);
    expect(weaponSpecIssues({ hardpointOffsets: locations }, true).map((issue) => issue.path)).toEqual(['hardpointOffsets']);
  });
  it('reports the shared projectile condition once and retains unrelated physical fields', () => {
    expect(
      projectileSpecIssues({ specClass: 'projectile', glowRadius: 'bad', hitGlowRadius: 'bad' }, true).map((issue) => issue.path),
    ).toEqual(['glowRadius', 'hitGlowRadius']);
  });
  it('identifies orphaned builtin weapon mappings without changing their keys', () => {
    const ship = { weaponSlots: [{ id: 'new', type: 'BUILT_IN' }], builtInWeapons: { 'old.key': 'laser' } };
    expect(shipSpecIssues(ship, true).map((issue) => issue.path)).toEqual(['builtInWeapons["old.key"]']);
    expect(ship.builtInWeapons).toEqual({ 'old.key': 'laser' });
  });
  it('applies partial omission rules inside structured spec values', () => {
    expect(shipSpecIssues({ weaponSlots: [{ type: 'BALLISTIC' }], engineSlots: [{ style: 'CUSTOM' }] }, true)).toEqual([]);
    expect(weaponSpecIssues({ muzzleFlashSpec: {} }, true)).toEqual([]);
    expect(projectileSpecIssues({ explosionSpec: {} }, true)).toEqual([]);
  });
  it('checks raw bounds items with their declared numeric rule', () => {
    const ship = { ...createShipSpec('bounds-fixture'), spriteName: 'graphics/fixture.png' };
    for (const bounds of [[], [0, 0], [0, 0, 2.625, -1], [0, 0, '7e1', -2]])
      expect(shipSpecIssues({ ...ship, bounds }).filter((issue) => issue.path.startsWith('bounds'))).toEqual([]);
    for (const bounds of ['invalid', [0, 0, 'invalid', 2], [null, 0], [0, 0, 2.625], [5, 1e40]])
      expect(shipSpecIssues({ ...ship, bounds }).some((issue) => issue.path.startsWith('bounds'))).toBe(true);
  });
  it.each([
    ['requiresZeroFluxBoost', true, 'STAT_MOD', 'NONE'],
    ['minFractionToReload', 0.4, 'FAST_RELOAD', 'FAST_RELOAD'],
    ['reloadBaseAmmoAmountOnly', true, 'AMMO_RELOAD', 'AMMO_RELOAD'],
    ['allowFlameoutOnImpactWithFriendly', true, 'ENGINE_MOD', 'BURN_DRIVE'],
    ['engineActivateHiddenNozzles', false, 'STAT_MOD', 'NONE'],
    ['engineGlowMaxBlend', 0.6, 'STAT_MOD', 'NONE'],
    ['vulnerableChargeup', true, 'TELEPORTER', 'PHASE_TELEPORTER'],
    ['vulnerableChargedown', true, 'DISPLACER', 'PHASE_DISPLACER'],
    ['impactSound', 'sample-sound', 'EMP', 'EMP'],
    ['phaseChargedownVulnerabilityFraction', 0.2, 'PHASE_CLOAK', 'PHASE_CLOAK'],
  ])('validates system field %s in its execution branch', (key, value, type, aiType) => {
    const system = { ...createSystemSpec('sample'), type, aiType };
    expect(systemSpecIssues({ ...system, [key]: value })).toEqual([]);
    expect(systemSpecIssues({ ...system, [key]: [] }).map((issue) => issue.path)).toEqual([key]);
  });
  it.each([
    ['darkCore', true],
    ['darkCoreIter', 2],
    ['darkFringeIter', 3],
    ['coreWidthMult', 0.5],
  ])('validates projectile loader field %s', (key, value) => {
    const projectile = createProjectileSpec('sample', 'projectile');
    expect(projectileSpecIssues({ ...projectile, [key]: value })).toEqual([]);
    expect(projectileSpecIssues({ ...projectile, [key]: [] }).map((issue) => issue.path)).toEqual([key]);
  });
  it.each(
    specSchema('spec-system')
      .sections!.flatMap((section) => section.fields)
      .find((field) => field.key === 'aiType')!.options!,
  )('accepts system AI behavior %s through save validation', (aiType) => {
    expect(systemSpecIssues({ ...createSystemSpec('sample'), aiType })).toEqual([]);
  });
  it('accepts system filters with affected weapon and damage categories through save validation', () => {
    const weaponTypes = ['BALLISTIC', 'ENERGY', 'MISSILE', 'SYSTEM'];
    for (const soundFilterType of ['LOWPASS', 'NONE']) {
      for (const damageType of ['ENERGY', 'KINETIC', 'HIGH_EXPLOSIVE', 'FRAGMENTATION']) {
        expect(systemSpecIssues({ ...createSystemSpec('sample'), soundFilterType, damageType, weaponTypes })).toEqual([]);
      }
    }
  });
  it.each(['projectile', 'beam'] as const)('requires both %s sprite keys and keeps empty paths', (kind) => {
    const weapon = createWeaponSpec('sample', kind);
    if (kind === 'projectile') weapon.projectileSpecId = 'shot';
    expect(weaponSpecIssues(weapon)).toEqual([]);
    for (const key of ['turretSprite', 'hardpointSprite']) {
      expect(weapon[key]).toBe('');
      expect(weaponSpecIssues({ ...weapon, [key]: 'graphics/weapons/sample.png' })).toEqual([]);
      for (const value of [false, null, 1])
        expect(weaponSpecIssues({ ...weapon, [key]: value }).map((problem) => problem.path)).toEqual([key]);
      const incomplete = { ...weapon };
      delete incomplete[key];
      expect(weaponSpecIssues(incomplete).map((problem) => problem.path)).toEqual([key]);
      expect(weaponSpecIssues(incomplete, true)).toEqual([]);
    }
  });
  it.each(['turretOffsets', 'hardpointOffsets'])('distinguishes a missing %s axis from an empty mount and keeps old coordinates', (key) => {
    const weapon = createWeaponSpec('sample', 'beam');
    const previous = { ...weapon, [key]: [1] };
    const prior = weaponSpecIssues(previous);
    expect(prior).toEqual([
      expect.objectContaining({ path: key, code: 'spec.coordinate_invalid', message: expect.stringContaining('纵坐标') }),
    ]);
    expect(changedSpecIssues(prior, { ...previous, width: 600 }, previous, prior)).toEqual([]);
    const changed = { ...previous, [key]: [2] };
    expect(changedSpecIssues(weaponSpecIssues(changed), changed, previous, prior)).toEqual(prior);
    expect(weaponSpecIssues({ ...weapon, [key]: [1, 2] })).toEqual([]);
    expect(weaponSpecIssues({ ...weapon, [key]: [] })[0]?.message).toContain('至少需要一个发射点');
  });
  it('reports every weapon save rule from the shared asset', () => {
    const weapon = { ...createWeaponSpec('sample', 'projectile'), specClass: 'pulse', turretOffsets: [], hardpointOffsets: [] };
    expect(weaponSpecIssues(weapon).map((issue) => issue.code)).toEqual(
      expect.arrayContaining([
        'spec.weapon_class_unsupported',
        'spec.weapon_turret_barrel_required',
        'spec.weapon_hardpoint_barrel_required',
      ]),
    );
  });
  it('checks untouched fields and every slot independently of view mounting', () => {
    const ship = {
      ...createShipSpec('sample'),
      spriteName: 'graphics/sample.png',
      weaponSlots: [
        { id: 'A', type: 'BUILT_IN' },
        { id: 'A', type: 'BALLISTIC' },
      ],
    };
    const issues = shipSpecIssues(ship);
    expect(issues.some((issue) => issue.code === 'spec.slot_id_duplicate' && issue.path === 'weaponSlots[1].id')).toBe(true);
    expect(issues.some((issue) => issue.path === 'weaponSlots[0].angle')).toBe(true);
    const missing: Record<string, JsonValue> = { ...ship };
    delete missing.width;
    expect(shipSpecIssues(missing).some((issue) => issue.path === 'width')).toBe(true);
  });
  it('accepts an omitted module anchor and keeps game-required ship fields checked', () => {
    const ship = createShipSpec('sample');
    ship.spriteName = 'graphics/sample.png';
    delete ship.moduleAnchor;
    expect(shipSpecIssues(ship)).toEqual([]);
    const fields = specSchema('spec-ship').sections!.find((section) => section.id === 'advanced')!.fields;
    expect(fields.filter((field) => field.key.startsWith('moduleAnchor')).every((field) => !field.required)).toBe(true);
    expect(shipSpecIssues({ ...ship, moduleAnchor: ['invalid', 0] }).some((issue) => issue.path === 'moduleAnchor[0]')).toBe(true);
    for (const type of ['BALLISTIC', 'LAUNCH_BAY']) {
      const issues = shipSpecIssues({ ...ship, weaponSlots: [{ id: 'sample-slot', type }] });
      expect(issues.map((issue) => issue.path)).toEqual([
        'weaponSlots[0].size',
        'weaponSlots[0].mount',
        'weaponSlots[0].angle',
        'weaponSlots[0].arc',
        'weaponSlots[0].locations[0]',
        'weaponSlots[0].locations[1]',
      ]);
    }
  });
  it.each(specSchema('spec-ship').definitions!.slot!.nested!.find((field) => field.key === 'type')!.options!)(
    'accepts a complete game slot of type %s',
    (type) => {
      const ship = {
        ...createShipSpec('sample'),
        spriteName: 'graphics/sample.png',
        weaponSlots: [{ id: 'sample-slot', size: 'LARGE', type, mount: 'HIDDEN', angle: 0, arc: 360, locations: [0, 0, 4, 2] }],
      };
      expect(shipSpecIssues(ship)).toEqual([]);
      expect(shipSpecIssues({ ...ship, weaponSlots: [{ ...ship.weaponSlots[0], type: 'INVALID' }] }).map((issue) => issue.path)).toEqual([
        'weaponSlots[0].type',
      ]);
    },
  );
  it('requires muzzle parameters only when particles are produced', () => {
    const base = createWeaponSpec('sample', 'projectile');
    for (const particleCount of [-1, 0, 0.5]) {
      const issues = weaponSpecIssues({ ...base, muzzleFlashSpec: { particleCount } });
      expect(issues.filter((issue) => issue.path.startsWith('muzzleFlashSpec.'))).toEqual([]);
    }
    expect(
      weaponSpecIssues({ ...base, muzzleFlashSpec: { particleCount: 1 } })
        .filter((issue) => issue.path.startsWith('muzzleFlashSpec.'))
        .map((issue) => issue.path),
    ).toEqual(['length', 'spread', 'particleSizeMin', 'particleSizeRange', 'particleDuration'].map((key) => 'muzzleFlashSpec.' + key));
    expect(weaponSpecIssues({ ...base, muzzleFlashSpec: {} }).some((issue) => issue.path === 'muzzleFlashSpec.particleCount')).toBe(true);
  });
  it('requires the system AI type and inline engine styles only in their loading branches', () => {
    const system = createSystemSpec('sample');
    delete system.aiType;
    expect(systemSpecIssues(system).map((issue) => issue.path)).toContain('aiType');
    for (const id of ['spec-ship', 'spec-projectile']) {
      const inline = specSchema(id).definitions!.customEngine!.nested!.find((field) => field.key === 'styleSpec')!;
      expect(inline.requiredWhen).toEqual({ styleId: { missing: true } });
    }
    const ship = {
      ...createShipSpec('sample'),
      spriteName: 'graphics/sample.png',
      engineSlots: [{ angle: 0, width: 1, length: 1, style: 'CUSTOM', location: [0, 0] }],
    };
    expect(shipSpecIssues(ship).some((issue) => issue.path === 'engineSlots[0].styleSpec')).toBe(true);
    expect(
      shipSpecIssues({ ...ship, engineSlots: [{ ...ship.engineSlots[0], styleId: 'sample-style' }] }).some(
        (issue) => issue.path === 'engineSlots[0].styleSpec',
      ),
    ).toBe(false);
  });
  it('validates missile engines and fixed nested effects while preserving unknown content', () => {
    const missile = {
      ...createProjectileSpec('sample', 'missile'),
      sprite: 'graphics/sample.png',
      explosionSpec: { ...createSpecObject('explosionSpec'), duration: 'bad' },
      ignored: { keep: true },
    };
    const before = JSON.stringify(missile);
    expect(projectileSpecIssues(missile).some((issue) => issue.path === 'explosionSpec.duration')).toBe(true);
    expect(JSON.stringify(missile)).toBe(before);
    expect(systemSpecIssues({ ...createSystemSpec('sample'), shipAlpha: 'bad' }).some((issue) => issue.path === 'shipAlpha')).toBe(true);
  });
  it('resolves shared definitions and keeps all asset references out of the rendered definitions', () => {
    for (const id of SPEC_EDITOR_KINDS.map((kind) => 'spec-' + kind)) expect(JSON.stringify(specSchema(id))).not.toContain('"ref":');
    const custom = specSchema('spec-ship').definitions!.customEngine!.nested!.find((field) => field.key === 'styleSpec')!;
    expect(custom.nested).toHaveLength(23);
    expect(custom.partial).toBe(false);
  });
  it('checks types, limits, required values and open-object entries with one traversal', () => {
    const field = specSchema('spec-system')
      .sections!.find((section) => section.id === 'basic')!
      .fields.find((field) => field.key === 'type')!;
    expect(schemaFieldIssues(field, 'UNKNOWN')).toHaveLength(1);
    expect(schemaFieldIssues(field, 'STAT_MOD')).toEqual([]);
    const color = specSchema('spec-system')
      .sections!.find((section) => section.id === 'engine')!
      .fields.find((field) => field.key === 'engineGlowColor')!;
    expect(schemaFieldIssues(color, [0, 0, 0, 300])).toHaveLength(1);
    const texture = specSchema('spec-weapon')
      .sections!.find((section) => section.id === 'beam')!
      .fields.find((field) => field.key === 'textureType')!;
    expect(schemaFieldIssues(texture, 7)).toHaveLength(1);
    expect(schemaFieldIssues(texture, ['outer', 'core'])).toEqual([]);
  });
});
