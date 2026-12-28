import { describe, expect, it } from 'vitest';
import { variantJointFixture } from '@/test/fixtures/joint-edit/variant-joint-edit';
import { fixtureCsvRecord, fixtureSpecRecord } from '@/test/fixtures/joint-edit/joint-record';
import { projectVariantPanel, variantOpSegments, variantPreviewInputs, variantWingAt } from './variant-panel';
import { immersiveSnapshotScene } from '../hull-scene';
import { variantEditableRecords, immersiveDisplayValues } from '../source-records';
import { jointObject } from '@/domain/joint-edit';
import { equipVariantWing, setVariantHullmod } from './variant-actions';
import type { RowData, FileValue } from '@/shared/types';
import { floatBits } from '@/domain/schema/game-number';

describe('variant base configuration projection', () => {
  it('reports SYSTEM installs and conflicting built-in assignments from the actual weapon groups', () => {
    const snapshot = variantJointFixture();
    const hull = snapshot.hull!;
    const variant = jointObject(snapshot.records.find((record) => record.key === 'variant')!.value);
    hull.slots = hull.slots.map((slot) => ({ ...(slot as RowData), type: 'SYSTEM' }));
    hull.slots.push({ id: 'EMPTY', type: 'SYSTEM', size: 'SMALL', locations: [0, 0] });
    hull.weapons.WS1 = 'second_conflict';
    expect(projectVariantPanel(snapshot, {}).variants[0]!.weapons[0]).toMatchObject({ id: 'chaingun', builtin: true });
    const equipped = (weapons: RowData) =>
      projectVariantPanel(snapshot, {
        variant: { state: 'present', value: { ...variant, weaponGroups: [{ weapons }, { weapons: { WS1: 'second_conflict' } }] } },
      }).variants[0]!.diagnostics.filter((issue) =>
        ['variant.system_slot_equipped', 'variant.builtin_weapon_conflict'].includes(issue.code),
      );
    expect(equipped({ WS1: 'chaingun', WS2: 'chaingun', EMPTY: '' })).toMatchObject([
      { severity: 'warning', code: 'variant.system_slot_equipped', path: 'weaponGroups[0].weapons["WS2"]' },
      {
        severity: 'error',
        code: 'variant.builtin_weapon_conflict',
        path: 'weaponGroups[1].weapons["WS1"]',
        message: expect.stringContaining('second_conflict'),
      },
    ]);
    expect(equipped({ WS1: 'public_fixture_weapon' })).toMatchObject([
      { severity: 'error', path: 'weaponGroups[0].weapons["WS1"]' },
      { severity: 'error', path: 'weaponGroups[1].weapons["WS1"]' },
    ]);
  });
  it('counts each final assignment even after a mount is removed and keeps the physical group paths', () => {
    const snapshot = variantJointFixture();
    const variant = snapshot.records.find((record) => record.key === 'variant')!;
    const data: RowData = {
      ...jointObject(variant.value),
      weaponGroups: [{ weapons: { WS2: 'earlier' }, extra: 'keep' }, { weapons: { WS2: 'chaingun', ABSENT: 'aux' } }],
      wings: [],
      fluxCapacitors: 0,
      hullMods: [],
    };
    variant.value = { state: 'present', value: data };
    const cost = fixtureCsvRecord('extra', 'weapons', { id: 'aux' }, { id: 'aux', OPs: '21' });
    snapshot.records.push(fixtureSpecRecord('extra-spec', 'weapon', { id: 'aux' }), cost);
    const original = structuredClone(data);
    const panel = projectVariantPanel(snapshot, {}).variants[0]!;
    expect(panel.opUsed).toBe(31);
    expect(panel.weapons.map((weapon) => weapon.slot.id)).toEqual(['WS1', 'WS2']);
    expect(panel.diagnostics).toMatchObject([
      {
        severity: 'warning',
        code: 'variant.weapon_slot_duplicate',
        path: 'weaponGroups[0].weapons["WS2"]',
        message: expect.stringContaining('第 2 组'),
      },
      {
        severity: 'warning',
        code: 'variant.weapon_slot_missing',
        path: 'weaponGroups[1].weapons["ABSENT"]',
        message: expect.stringContaining('21 点'),
      },
    ]);
    cost.value = { state: 'present', value: { id: 'aux', OPs: '21.5' } };
    const invalid = projectVariantPanel(snapshot, {}).variants[0]!;
    expect(invalid.opUsed).toBe(31);
    expect(invalid.diagnostics.at(-1)).toMatchObject({
      code: 'variant.weapon_op_invalid',
      path: 'weaponGroups[1].weapons["ABSENT"]',
      message: expect.stringContaining('"21.5"'),
    });
    cost.value = { state: 'missing' };
    const missing = projectVariantPanel(snapshot, {}).variants[0]!;
    expect(missing.opUsed).toBeNaN();
    expect(missing.diagnostics.find((issue) => issue.code === 'variant.weapon_slot_missing')?.message).toContain('武器表中找不到 aux');
    expect(data).toEqual(original);
  });
  it('distinguishes an explicitly empty weapon ID from an unassigned mount', () => {
    const snapshot = variantJointFixture();
    const variant = snapshot.records.find((r) => r.key === 'variant')!;
    const groups = [{ weapons: { WS2: '' } }];
    snapshot.hull!.weapons.WS2 = '';
    const panel = projectVariantPanel(snapshot, {
      variant: { state: 'present', value: { ...jointObject(variant.value), weaponGroups: groups } },
    }).variants[0]!;
    expect(panel.opUsed).toBeNaN();
    expect(panel.diagnostics).toContainEqual(
      expect.objectContaining({
        code: 'variant.weapon_id_empty',
        severity: 'warning',
        path: 'weaponGroups[0].weapons["WS2"]',
      }),
    );
    expect(groups[0]!.weapons.WS2).toBe('');
  });
  it('charges colliding index keys in their physical order through a weapon edit', () => {
    const snapshot = variantJointFixture(),
      hull = snapshot.hull!,
      record = snapshot.records.find((r) => r.key === 'variant')!;
    const order = ['23', '12', '1'];
    hull.builtInWeapons = {};
    hull.slots = order.map((id) => ({ id, type: 'BALLISTIC', size: 'MEDIUM', mount: 'TURRET', locations: [0, 0] }));
    hull.weapons = { '23': 'large', '12': 'chaingun', '1': 'chaingun' };
    snapshot.records.push(
      fixtureSpecRecord('large-spec', 'weapon', { id: 'large', type: 'BALLISTIC', size: 'MEDIUM' }),
      fixtureCsvRecord('large-cost', 'weapons', { id: 'large' }, { id: 'large', OPs: '16777216' }),
    );
    record.value = { state: 'present', value: { variantId: 'aurora_refit', hullId: 'aurora', weaponGroups: [{ weapons: hull.weapons }] } };
    record.document!.content = {
      kind: 'object',
      value: [
        [
          'weaponGroups',
          {
            kind: 'array',
            value: [
              {
                kind: 'object',
                value: [['weapons', { kind: 'object', value: order.map((slot) => [slot, { kind: 'text', value: hull.weapons[slot]! }]) }]],
              },
            ],
          },
        ],
      ],
    };
    expect(Object.keys(hull.weapons)).toEqual(['1', '12', '23']);
    const panel = () => projectVariantPanel(snapshot, { 'weapon-csv': { state: 'present', value: { OPs: '1' } } }).variants[0]!;
    expect(panel().opUsed).toBe(16777216);
    hull.weapons['12'] = 'large';
    expect(panel().opUsed).toBe(33554432);
  });

  it.each(['inherited replacement', 'local replacement', 'deleted predecessor'])('keeps numeric slot identity after %s', (scenario) => {
    const snapshot = variantJointFixture();
    const record = snapshot.records.find((item) => item.key === 'variant')!;
    const modules = [{ '23': 'active', '1': 'shadow' }];
    const file = {
      kind: 'object' as const,
      value: [
        ['23', { kind: 'text', value: 'active' }],
        ['1', { kind: 'text', value: 'shadow' }],
      ],
    } satisfies FileValue;
    record.value = { state: 'present', value: { ...jointObject(record.value), modules } };
    if (scenario !== 'deleted predecessor') {
      const local = scenario === 'local replacement';
      const inherited = local ? { ...file, value: file.value.toReversed() } : file;
      record.document!.content = local
        ? { kind: 'object', value: [['modules', { kind: 'array', value: [file] }]] }
        : { kind: 'object', value: [] };
      record.variantLayers = { 0: { kind: 'object', value: [['modules', { kind: 'array', value: [inherited] }]] } };
      record.composition = {
        replace: true,
        excluded: [],
        layers: [
          {
            data: { modules },
            source: { ...record.source!, source: 'core' },
            version: record.sourceVersion!,
            replace: false,
          },
        ],
      };
    } else {
      record.document!.content = {
        kind: 'object',
        value: [['modules', { kind: 'array', value: [{ kind: 'object', value: [['A', { kind: 'text', value: 'gone' }]] }, file] }]],
      };
    }
    snapshot.records.push(fixtureSpecRecord('child', 'variant', { variantId: 'active', hullId: 'aurora' }));
    expect(variantEditableRecords(snapshot)).toEqual(['variant', 'child']);
  });

  it('keeps both module identities after deleting a predecessor of colliding slot sets', () => {
    const snapshot = variantJointFixture();
    const record = snapshot.records.find((item) => item.key === 'variant')!;
    const module = (...pairs: [string, string][]): FileValue => ({
      kind: 'object',
      value: pairs.map(([slot, id]) => [slot, { kind: 'text', value: id }]),
    });
    const source = [
      module(['A', 'removed']),
      module(['23', 'first'], ['1', 'hidden-first']),
      module(['1', 'second'], ['23', 'hidden-second']),
    ];
    record.document!.content = { kind: 'object', value: [['modules', { kind: 'array', value: source }]] };
    const modules = [
      { '23': 'edited', '1': 'hidden-first' },
      { '1': 'second', '23': 'hidden-second' },
    ];
    record.value = { state: 'present', value: { ...jointObject(record.value), modules } };
    snapshot.records.push(
      fixtureSpecRecord('first', 'variant', { variantId: 'edited', hullId: 'aurora' }),
      fixtureSpecRecord('second', 'variant', { variantId: 'second', hullId: 'aurora' }),
    );
    expect(variantEditableRecords(snapshot)).toEqual(['variant', 'first', 'second']);
  });

  it('projects the active numeric module and marks only its shadowed sibling', () => {
    const snapshot = variantJointFixture(),
      record = snapshot.records.find((r) => r.key === 'variant')!;
    const hull = snapshot.hull!;
    hull.slots.push({ id: '23', type: 'STATION_MODULE' });
    hull.modules.push({ slotId: '23', variantKey: 'child' });
    snapshot.variants.child = { ...hull, modules: [], variantKey: 'child' };
    snapshot.records.push(fixtureSpecRecord('child', 'variant', { variantId: 'a', hullId: 'aurora' }));
    const modules = [{ '23': 'a', '1': 'b' }];
    record.value = { state: 'present', value: { ...jointObject(record.value), modules } };
    record.document!.content = {
      kind: 'object',
      value: [
        [
          'modules',
          {
            kind: 'array',
            value: [
              {
                kind: 'object',
                value: [
                  ['23', { kind: 'text', value: 'a' }],
                  ['1', { kind: 'text', value: 'b' }],
                ],
              },
            ],
          },
        ],
      ],
    };
    const panel = projectVariantPanel(snapshot, {});
    expect(variantEditableRecords(snapshot)).toEqual(['variant', 'child']);
    expect(panel.variants[0]!.modules[0]?.variant.id).toBe('a');
    expect(panel.variants[0]!.diagnostics.filter((issue) => issue.code === 'variant.module_ignored')).toMatchObject([
      { path: 'modules[0]["1"]', message: expect.stringContaining('只使用槽位 23，忽略槽位 1') },
    ]);
  });
  it.each([
    ['A', 16777216],
    ['C', 16777218],
  ] as const)('accumulates weapon prices in game order when %s has the largest cost', (slot, total) => {
    const snapshot = variantJointFixture(),
      hull = snapshot.hull!;
    const ids = ['C', 'B', 'A'];
    hull.builtInWeapons = {};
    hull.slots = ids.map((id) => ({ id, type: 'BALLISTIC', size: 'MEDIUM', mount: 'TURRET', locations: [0, 0] }));
    hull.weapons = Object.fromEntries(ids.map((id) => [id, id === slot ? 'large' : 'chaingun']));
    snapshot.records.push(
      fixtureSpecRecord('large-spec', 'weapon', { id: 'large', type: 'BALLISTIC', size: 'MEDIUM' }),
      fixtureCsvRecord('large-cost', 'weapons', { id: 'large' }, { id: 'large', OPs: '16777216' }),
    );
    const panel = projectVariantPanel(snapshot, {
      variant: { state: 'present', value: { variantId: 'fixture', hullId: 'aurora', weaponGroups: [{ weapons: hull.weapons }] } },
      'weapon-csv': { state: 'present', value: { OPs: '1' } },
    }).variants[0]!;
    expect(panel.opUsed).toBe(total);
    expect(panel.weapons.map((weapon) => weapon.slot.id)).toEqual(ids);
  });
  it.each([
    ['FIGHTER', 5],
    ['FRIGATE', 10],
    ['DESTROYER', 20],
    ['CRUISER', 30],
    ['CAPITAL_SHIP', 50],
  ])('projects the %s allocation limit as %s', (hullSize, limit) => {
    const snapshot = variantJointFixture();
    const values = {
      spec: {
        state: 'present' as const,
        value: { ...jointObject(snapshot.records.find((record) => record.key === 'spec')!.value), hullSize },
      },
    };
    expect(projectVariantPanel(snapshot, values).variants[0]!.fluxLimit).toBe(limit);
  });
  it.each([
    ['DEFAULT', 2],
    ['FIGHTER', 2],
    ['FRIGATE', 5],
    ['DESTROYER', 10],
    ['CRUISER', 15],
    ['CAPITAL_SHIP', 25],
  ] as const)('charges the game cost for a %s hull and rounds the wing cost', (hullSize, cost) => {
    const snapshot = variantJointFixture();
    const spec = jointObject(snapshot.records.find((record) => record.key === 'spec')!.value);
    const wing = jointObject(snapshot.records.find((record) => record.key === 'wing')!.value);
    const panel = projectVariantPanel(snapshot, {
      spec: { state: 'present', value: { ...spec, hullSize } },
      mod: { state: 'present', value: { cost_frigate: '5', cost_dest: '0x1.4p3', cost_cruiser: '15', cost_capital: '25' } },
      wing: { state: 'present', value: { ...wing, 'op cost': '0x1.9p3' } },
    }).variants[0]!;
    expect(panel.mods[0]!.cost).toBe(cost);
    expect(panel.wings[0]!.cost).toBe(13);
    expect(panel.opUsed).toBe(27 + cost);
  });
  it.each([
    ['1.5', 1, 27],
    ['-0.5', 0, 26],
    ['-2.9', -2, 24],
    ['2147483648', 2147483647, -2147483623],
    ['-2147483649', -2147483648, -2147483622],
    ['NaN', 0, 26],
    ['bad', NaN, NaN],
  ] as const)('charges the installed hullmod using the loaded cost %s', (raw, cost, total) => {
    const snapshot = variantJointFixture();
    const mod = { cost_cruiser: raw };
    const panel = projectVariantPanel(snapshot, { mod: { state: 'present', value: mod } }).variants[0]!;
    expect(panel.mods[0]!.cost).toBe(cost);
    expect(panel.opUsed).toBe(total);
    expect(panel.diagnostics.find((issue) => issue.code === 'variant.hullmod_op_invalid')?.message).toContain(JSON.stringify(raw));
    expect(panel.diagnostics.some((issue) => issue.code === 'variant.op_overflow')).toBe(raw === '2147483648' || raw === '-2147483649');
    expect(panel.diagnostics.some((issue) => issue.code === 'variant.op_budget')).toBe(raw === '2147483648' || raw === '-2147483649');
    expect(mod.cost_cruiser).toBe(raw);
  });
  it.each([
    [1.5, 1],
    ['1.5', 1],
    [2147483648, -2147483648],
    ['2147483648', 2147483647],
    [1e25, 2147483647],
  ] as const)('uses the JSON number kind for an allocation of %j', (raw, count) => {
    const snapshot = variantJointFixture();
    const variant = snapshot.records.find((r) => r.key === 'variant')!;
    const source = { ...jointObject(variant.value), fluxVents: raw, fluxCapacitors: 2.8 };
    const panel = projectVariantPanel(snapshot, { variant: { state: 'present', value: source } }).variants[0]!;
    expect(panel.vents).toBe(count);
    expect(panel.capacitors).toBe(2);
    expect(panel.opUsed).toBe(count === 2147483647 ? -2147483580 : 69 + count);
    expect(source.fluxVents).toBe(raw);
  });
  it('uses saturating conversion for an integral double from the accepted JSON source', () => {
    const snapshot = variantJointFixture();
    const variant = snapshot.records.find((r) => r.key === 'variant')!;
    const value = 2147483648;
    variant.value = { state: 'present', value: { ...jointObject(variant.value), fluxVents: value } };
    variant.document!.content = { kind: 'object', value: [['fluxVents', { kind: 'float', value: floatBits(value) }]] };
    expect(projectVariantPanel(snapshot, {}).variants[0]!.vents).toBe(2147483647);
    const edited = { state: 'present' as const, value: { ...jointObject(variant.value), fluxVents: 2147483649 } };
    expect(projectVariantPanel(snapshot, { variant: edited }).variants[0]!.vents).toBe(-2147483647);
  });
  it('keeps the original long integer low bits until a draft replaces that value', () => {
    const snapshot = variantJointFixture();
    const variant = snapshot.records.find((r) => r.key === 'variant')!;
    const data = { ...jointObject(variant.value), fluxVents: Number('9223372036854775807') };
    variant.value = { state: 'present', value: data };
    variant.document!.content = { kind: 'object', value: [['fluxVents', { kind: 'integer', value: '9223372036854775807' }]] };
    expect(projectVariantPanel(snapshot, {}).variants[0]!.vents).toBe(-1);
    expect(projectVariantPanel(snapshot, {}).variants[0]!.fields[3]!.display).toBe('9223372036854775807');
    const draft = { state: 'present' as const, value: { ...data, fluxVents: 5 } };
    expect(projectVariantPanel(snapshot, { variant: draft }).variants[0]!.vents).toBe(5);
    expect(projectVariantPanel(snapshot, { variant: draft }).variants[0]!.fields[3]!.display).toBe('5');
    expect(data.fluxVents).toBe(Number('9223372036854775807'));
  });
  it('reads each installed cost through the original loader and keeps the editable source unchanged', () => {
    const snapshot = variantJointFixture();
    const base = jointObject(snapshot.records.find((r) => r.key === 'variant')!.value);
    const values = {
      variant: { state: 'present' as const, value: { ...base, fluxCapacitors: 0, hullMods: [] } },
      'weapon-csv': { state: 'present' as const, value: { OPs: '1.5' } },
      wing: { state: 'present' as const, value: { 'op cost': '12.5' } },
    };
    const original = structuredClone(values);
    const panel = projectVariantPanel(snapshot, values).variants[0]!;
    expect(panel.weapons.map((w) => w.cost)).toEqual([0, 1]);
    expect(panel.weapons[1]!.diagnostic).toContain('原文 "1.5"');
    expect(panel.wings[0]!.cost).toBe(13);
    expect(panel.opUsed).toBe(14);
    expect(values).toEqual(original);
  });
  it.each([
    ['DECORATIVE', 'ENERGY', '800'],
    ['ENERGY', 'DECORATIVE', '803'],
  ])('sums flux by weapon type %s in slot type %s', (type, slotType, expected) => {
    const snapshot = variantJointFixture(),
      hull = snapshot.hull!;
    snapshot.records.push(
      fixtureSpecRecord('aux-spec', 'weapon', { id: 'fixture_aux', specClass: type === 'DECORATIVE' ? 'beam' : 'projectile', type }),
      fixtureCsvRecord(
        'aux-csv',
        'weapons',
        { id: 'fixture_aux' },
        { id: 'fixture_aux', name: 'Auxiliary', 'damage/shot': '36', 'energy/shot': '6.5', chargedown: '2' },
      ),
    );
    hull.slots.push({ id: 'AUX', type: slotType, size: 'SMALL', mount: 'TURRET', locations: [0, 0] });
    hull.weapons.AUX = 'fixture_aux';
    hull.builtInWeapons.AUX = 'fixture_aux';
    const panel = projectVariantPanel(snapshot, {}).variants[0]!,
      flux = panel.stats.at(-1)!;
    expect(flux.display).toBe(expected);
    expect(flux.formula!.includes('Auxiliary')).toBe(type !== 'DECORATIVE');
    expect(panel.weapons.map((weapon) => weapon.id)).toEqual(['chaingun', 'chaingun', 'fixture_aux']);
  });
  it('uses the same inherited weapon and missile for statistics and both mounted images', () => {
    const snapshot = variantJointFixture();
    const spec = snapshot.records.find((r) => r.key === 'weapon-spec')!,
      shot = snapshot.records.find((r) => r.key === 'weapon-projectile')!;
    spec.composition = {
      replace: false,
      excluded: [],
      layers: [
        {
          source: { ...spec.source!, source: 'core' },
          version: spec.sourceVersion!,
          data: { ...jointObject(spec.value), renderHints: ['RENDER_LOADED_MISSILES'], turretAngleOffsets: [0] },
          replace: false,
        },
      ],
    };
    spec.value = { state: 'present', value: { id: 'chaingun' } };
    shot.composition = {
      replace: false,
      excluded: [],
      layers: [
        {
          source: { ...shot.source!, source: 'core' },
          version: shot.sourceVersion!,
          data: { size: [20, 40], center: [10, 20] },
          replace: false,
        },
      ],
    };
    shot.resourceRefs.sprite = {
      ownerId: 'chaingun_shot',
      ownerKind: 'weapon',
      source: 'core',
      key: 'sprite',
      relPath: 'graphics/shot.png',
    };
    const values = immersiveDisplayValues(snapshot);
    const panel = projectVariantPanel(snapshot, values).variants[0]!;
    const scene = immersiveSnapshotScene(snapshot, values)!;
    expect(panel.weapons.map((w) => w.type)).toEqual(['BALLISTIC', 'BALLISTIC']);
    expect(panel.weapons.map((w) => w.diagnostic)).toEqual(['', '']);
    for (const mounted of [panel.weapons, scene.weapons])
      expect(mounted.map((w) => w.loadedMissile?.size)).toEqual([
        [20, 40],
        [20, 40],
      ]);
    expect(jointObject(spec.value)).toEqual({ id: 'chaingun' });
  });
  it('normalizes equipment ordering while retaining referenced content changes', () => {
    const snapshot = variantJointFixture();
    const data = {
      hullId: 'hull',
      modules: { A: 'module' },
      weaponGroups: [{ weapons: { B: 'two', A: 'one' } }],
      wings: ['wing'],
      hullMods: ['z', 'a'],
      permaMods: ['a'],
    };
    const values = { variant: { state: 'present' as const, value: data } };
    const baseline = variantPreviewInputs(snapshot, values);
    const reordered = { ...data, weaponGroups: [{ weapons: { A: 'one', B: 'two' } }], hullMods: ['a', 'z'] };
    expect(variantPreviewInputs(snapshot, { variant: { state: 'present', value: reordered } })).toEqual(baseline);
    expect(variantPreviewInputs(snapshot, { variant: { state: 'present', value: { ...data, fluxVents: 10 } } })).toEqual(baseline);
    const updates: RowData[] = [
      { hullId: 'other' },
      { modules: { A: 'other' } },
      { weaponGroups: [{ weapons: { A: 'other' } }] },
      { wings: ['other'] },
      { sMods: ['other'] },
    ];
    for (const update of updates) {
      expect(variantPreviewInputs(snapshot, { variant: { state: 'present', value: { ...data, ...update } } })).not.toEqual(baseline);
    }
    expect(variantPreviewInputs(snapshot, values)).toEqual(baseline);
  });
  it('shares effective hull and mounted weapon data with the lightweight scene projection', () => {
    const snapshot = variantJointFixture();
    const values = Object.fromEntries(snapshot.records.map((record) => [record.key, record.value]));
    values.spec = { state: 'present', value: { ...jointObject(values.spec), center: [98, 176] } };
    const panel = projectVariantPanel(snapshot, values).variants[0]!;
    const scene = immersiveSnapshotScene(snapshot, values)!;
    expect(scene.key).toBe(panel.key);
    expect(scene.spec.center).toEqual([98, 176]);
    expect(scene.hull).toBe(panel.hull);
    expect(scene.weapons.map((weapon) => [weapon.id, weapon.builtin, weapon.layers, weapon.loadedMissile])).toEqual(
      panel.weapons.map((weapon) => [weapon.id, weapon.builtin, weapon.layers, weapon.loadedMissile]),
    );
    expect(jointObject(snapshot.records.find((record) => record.key === 'spec')!.value).center).toEqual([100, 180]);
  });
  it.each([
    [0, 165, 0, 0],
    [65, 165, 65 / 165, 0],
    [165, 165, 1, 0],
    [200, 165, 0.825, 0.175],
    [330, 165, 0.5, 0.5],
    [10, 0, 0, 1],
    [-8, 160, 0, 0],
    [0, -2, 0, 0],
    [10, -2, 0, 1],
    [-1, -2, 0, 0],
    [0, 0, 0, 0],
    [NaN, 165, 0, 0],
  ])('projects the original OP bar segments for %s/%s', (used, total, within, overflow) => {
    expect(variantOpSegments(used, total)).toEqual({ within, overflow });
  });
  it('matches Aurora base values and counts built-ins without OP', () => {
    const snapshot = variantJointFixture(),
      values = { variant: snapshot.records.find((record) => record.key === 'variant')!.value };
    const variant = projectVariantPanel(snapshot, values).variants[0]!;
    expect(variant).toMatchObject({ opTotal: 165, opUsed: 71, capacity: 11800, dissipation: 800, capacitors: 4, vents: 0, fluxLimit: 30 });
    expect(variant.stats.slice(0, 3).map((stat) => stat.display)).toEqual(['80', '800', '8000']);
    expect(variant.weapons.map((weapon) => weapon.cost)).toEqual([0, 10]);
    expect(variant.stats.at(-1)!.display).toBe('800');
    expect(variantEditableRecords(snapshot)).toEqual(['variant']);
  });
  it.each([
    [2147483647, 4, 200, 2147484416],
    [1, 30, 0.23, 7.900000095367432],
    [11000, 30, 0.23, 11006.900390625],
    [800, 16777217, 10, 167772960],
    [0, 2147483647, 10, 21474836480],
    [800, -2147483648, -1.25, 2684355328],
  ] as const)('applies flat flux bonuses with game precision for %i plus %i times %f', (base, count, increment, expected) => {
    const snapshot = variantJointFixture();
    const variant = jointObject(snapshot.records.find((r) => r.key === 'variant')!.value);
    const csv = jointObject(snapshot.records.find((r) => r.key === 'csv')!.value);
    snapshot.referenceSettings.values = { fluxPerCapacitor: increment, dissipationPerVent: increment };
    const panel = projectVariantPanel(snapshot, {
      variant: { state: 'present', value: { ...variant, fluxCapacitors: count, fluxVents: count } },
      csv: { state: 'present', value: { ...csv, 'max flux': String(base), 'flux dissipation': String(base) } },
    }).variants[0]!;
    expect(panel).toMatchObject({ capacity: expected, dissipation: expected, vents: count, capacitors: count });
  });
  it('keeps zero plugin effects and uses configured flux increments', () => {
    const snapshot = variantJointFixture();
    const data = setVariantHullmod(jointObject(snapshot.records.find((record) => record.key === 'variant')!.value), 'rangefinder', 's');
    snapshot.referenceSettings.values = { fluxPerCapacitor: 300, dissipationPerVent: 15 };
    const variant = projectVariantPanel(snapshot, { variant: { state: 'present', value: { ...data, fluxVents: 10 } } }).variants[0]!;
    expect(variant).toMatchObject({ opUsed: 36, capacity: 12200, dissipation: 950 });
    expect(variant.mods[0]!).toMatchObject({ category: 's', cost: 0 });
    expect(variant.stats[0]!.display).toBe('80');
  });
  it.each([
    [{ state: 'present', value: {} }, 0, 61, null],
    [{ state: 'present', value: { OPs: '1.5' } }, 1, 62, 'variant.weapon_op_invalid'],
    [{ state: 'present', value: { OPs: 'bad' } }, 0, 61, 'variant.weapon_op_invalid'],
    [{ state: 'missing' }, undefined, NaN, 'variant.weapon_compatibility'],
  ] as const)('distinguishes blank, invalid and missing weapon costs for %o', (value, cost, budget, code) => {
    const snapshot = variantJointFixture();
    snapshot.records.find((record) => record.key === 'weapon-csv')!.value = value;
    const variant = projectVariantPanel(snapshot, {}).variants[0]!;
    expect(variant.weapons[1]!.cost).toBe(cost);
    expect(variant.opUsed).toBe(budget);
    expect(variant.diagnostics.filter((issue) => issue.path === 'weaponSlots["WS2"]').map((issue) => issue.code)).toEqual(
      code ? [code] : [],
    );
  });
  it('keeps unfilled bays implicit even at the largest valid fighter bay count', () => {
    const snapshot = variantJointFixture();
    const csv = jointObject(snapshot.records.find((record) => record.key === 'csv')!.value);
    const raw = jointObject(snapshot.records.find((record) => record.key === 'variant')!.value);
    for (const count of [10000, 2147483647]) {
      const variant = projectVariantPanel(snapshot, {
        csv: { state: 'present', value: { ...csv, 'fighter bays': String(count) } },
      }).variants[0]!;
      expect(variant.bayCount).toBe(count);
      expect(variant.wings).toHaveLength(1);
      expect(variantWingAt(variant, count - 1)).toMatchObject({ index: count - 1, id: '', cost: 0, builtin: false });
      expect(variant.opUsed).toBe(71);
      expect(raw.wings).toEqual(['sarissa_wing']);
    }
  });
  it('charges every installed wing beyond the viewport and preserves built-ins and vacant positions', () => {
    const snapshot = variantJointFixture();
    snapshot.hull!.builtInWings = ['sarissa_wing'];
    const data = equipVariantWing(jointObject(snapshot.records.find((record) => record.key === 'variant')!.value), 99, 'sarissa_wing');
    const variant = projectVariantPanel(snapshot, { variant: { state: 'present', value: data } }).variants[0]!;
    expect(variant.bayCount).toBe(100);
    expect(variantWingAt(variant, 0)).toMatchObject({ id: 'sarissa_wing', cost: 0, builtin: true });
    expect(variantWingAt(variant, 98)).toMatchObject({ index: 98, id: '', cost: 0 });
    expect(variantWingAt(variant, 99)).toMatchObject({ index: 99, id: 'sarissa_wing', cost: 12, builtin: false });
    expect(variant.opUsed).toBe(71);
    const missing = equipVariantWing(data, 99, 'missing');
    const changed = projectVariantPanel(snapshot, { variant: { state: 'present', value: missing } }).variants[0]!;
    expect(changed.diagnostics).toContainEqual(expect.objectContaining({ code: 'variant.wing_missing', path: 'wings[99]' }));
    expect(changed.opUsed).toBeNaN();
  });
  it('retains excess bays and reports unknown costs and flux limits', () => {
    const snapshot = variantJointFixture();
    const data = equipVariantWing(jointObject(snapshot.records.find((record) => record.key === 'variant')!.value), 2, 'missing');
    const variant = projectVariantPanel(snapshot, { variant: { state: 'present', value: { ...data, fluxCapacitors: 31 } } }).variants[0]!;
    expect(variant.wings.map((wing) => wing.id)).toEqual(['sarissa_wing', '', 'missing']);
    expect(variant.opUsed).toBeNaN();
    expect(variant.diagnostics).toContainEqual(
      expect.objectContaining({ code: 'variant.flux_limit', message: '幅能寄存器数量超过该舰级的上限 30' }),
    );
  });
});
