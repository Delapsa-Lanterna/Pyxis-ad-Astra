import { describe, it, expect } from 'vitest';
import { weaponJointFixture } from '@/test/fixtures/joint-edit/weapon-joint-edit';
import { jointFixtureValues } from '@/test/fixtures/joint-edit/joint-record';
import { jointObject } from '@/domain/joint-edit';
import { projectWeaponPanel, weaponPreviewInputs } from './weapon-panel';
import { updateImmersiveField } from '../fields';
import { highlightedTextParts } from '../highlighted-text';

describe('weapon immersive field and display projection', () => {
  it.each([
    [1, 1, false, 'ALTERNATING', 12, '36', '12'],
    [3, 1, false, 'ALTERNATING', 12, '36 × 3', '12 × 3'],
    [1, 2, false, 'ALTERNATING', 12, '36 × 2', '12 × 2'],
    [3, 2, false, 'ALTERNATING', 12, '36 × 2 × 3', '12 × 2 × 3'],
    [3, 2, true, 'ALTERNATING', 12, '36 × 3', '12 × 3'],
    [3, 2, false, 'DUAL', 12, '36 × 4 × 3', '12 × 4 × 3'],
    [3, 2, false, 'LINKED', 0, '36 × 6 × 3', undefined],
  ] as const)(
    'projects MIRV count=%s burst=%s interruptible=%s mode=%s',
    (numShots, burst, interruptibleBurst, barrelMode, emp, damage, empText) => {
      const snapshot = weaponJointFixture(),
        values = jointFixtureValues(snapshot);
      values.spec = {
        state: 'present',
        value: { ...jointObject(values.spec), type: 'MISSILE', barrelMode, turretOffsets: [0, 0, 1, 0, 2, 0], interruptibleBurst },
      };
      values.csv = {
        state: 'present',
        value: { ...jointObject(values.csv), 'damage/shot': '11', 'burst size': String(burst), ammo: '1', emp: '0' },
      };
      snapshot.records[3]!.value = {
        state: 'present',
        value: { specClass: 'missile', missileType: 'MIRV', behaviorSpec: { damage: 36, numShots, emp } },
      };
      const panel = projectWeaponPanel(snapshot, values),
        shot = panel.primary.find((stat) => stat.id === 'damage')!;
      expect(shot.display).toBe(damage);
      expect(shot.fields).toEqual([]);
      expect(shot.formula).toContain('behaviorSpec.damage');
      expect(shot.formula).toContain('behaviorSpec.emp');
      expect(shot.formula).toContain('behaviorSpec.numShots');
      expect(shot.formula).toContain('弹体编辑器');
      expect(panel.primary.find((stat) => stat.id === 'emp')?.display).toBe(empText);
      expect(panel.primary.find((stat) => stat.id === 'emp')?.fields ?? []).toEqual([]);
      expect(panel.projectile!.fields[0]!.schema.key).toBe('projectileSpecId');
    },
  );
  it('keeps the special damage label with MIRV parameters', () => {
    const snapshot = weaponJointFixture(),
      values = jointFixtureValues(snapshot);
    values.csv = { state: 'present', value: { ...jointObject(values.csv), tags: 'damage_special' } };
    snapshot.records[3]!.value = { state: 'present', value: { missileType: 'MIRV', behaviorSpec: { damage: 36, numShots: 3, emp: 0 } } };
    expect(projectWeaponPanel(snapshot, values).primary.find((stat) => stat.id === 'damage')!.display).toBe('特殊');
  });
  it.each([
    [0.2, 0.3, 1, 5, '6.5 秒'],
    [0.1, 0.1, 0.2, 0.2, '0.6 秒'],
  ])('shows the burst beam cycle %s + %s + %s + %s', (chargeup, chargedown, burst, delay, expected) => {
    const snapshot = weaponJointFixture(),
      values = jointFixtureValues(snapshot);
    values.spec = { state: 'present', value: { ...jointObject(values.spec), specClass: 'beam' } };
    values.csv = {
      state: 'present',
      value: {
        ...jointObject(values.csv),
        'damage/second': '180',
        'energy/second': '60',
        chargeup: String(chargeup),
        chargedown: String(chargedown),
        'burst size': String(burst),
        'burst delay': String(delay),
      },
    };
    const cycle = projectWeaponPanel(snapshot, values).ancillary.find((stat) => stat.id === 'refire')!;
    expect(cycle.display).toBe(expected);
    expect(cycle.fields.map((field) => field.schema.key)).toEqual(['chargeup', 'chargedown', 'burst size', 'burst delay']);
  });
  it('tracks projectile, branch, sprite and damage references independently of range', () => {
    const snapshot = weaponJointFixture(),
      values = jointFixtureValues(snapshot);
    const baseline = weaponPreviewInputs(snapshot, values);
    const changed = structuredClone(values);
    changed.csv = { state: 'present', value: { ...jointObject(values.csv), range: '1200' } };
    expect(weaponPreviewInputs(snapshot, changed)).toEqual(baseline);
    for (const key of ['projectileSpecId', 'specClass', 'turretSprite']) {
      changed.spec = { state: 'present', value: { ...jointObject(values.spec), [key]: 'changed-reference' } };
      expect(weaponPreviewInputs(snapshot, changed)).not.toEqual(baseline);
    }
    changed.spec = values.spec!;
    changed.csv = { state: 'present', value: { ...jointObject(values.csv), type: 'changed-type' } };
    expect(weaponPreviewInputs(snapshot, changed)).not.toEqual(baseline);
    expect(weaponPreviewInputs(snapshot, values)).toEqual(baseline);
  });
  it.each(['customPrimary', 'customAncillary'] as const)('formats and highlights %s while retaining editable CSV text', (key) => {
    const snapshot = weaponJointFixture(),
      values = jointFixtureValues(snapshot);
    const text = '%s causes %s ~ %s times Effect damage.\nWith %s installed, damage increases by %s.';
    values.csv = {
      state: 'present',
      value: { ...jointObject(values.csv), [key]: text, [key + 'HL']: 'Effect | 0.4 | 0.6 | Example hullmod | 25%' },
    };
    const panel = projectWeaponPanel(snapshot, values);
    expect(panel[key]).toBe('Effect causes 0.4 ~ 0.6 times Effect damage.\nWith Example hullmod installed, damage increases by 25%.');
    expect(
      highlightedTextParts(panel[key], key === 'customPrimary' ? panel.customPrimaryHL : panel.customAncillaryHL)
        .filter((part) => part.highlight)
        .map((part) => part.text),
    ).toEqual(['Effect', '0.4', '0.6', 'Effect', 'Example hullmod', '25%']);
    expect(jointObject(values.csv)[key]).toBe(text);
  });
  it.each([
    ['%2$s then %s then %1$s', 'A | B', 'B then A then A', 'A | B'],
    ['%s damage; 100%% %n next', '25%', '25% damage; 100% \n next', '25%'],
    ['%s beams', '2 {x}', '2 × beams', '2 ×'],
    ['Literal 2 × beams', '2 {x}', 'Literal 2 × beams', '2 ×'],
    ['%s / %s', '25%', '25% / %s', '25%'],
    ['Raw %s %% %n', '', 'Raw %s %% %n', ''],
  ])('projects custom format %s', (text, highlights, expected, expectedHighlights) => {
    const snapshot = weaponJointFixture(),
      values = jointFixtureValues(snapshot);
    values.csv = { state: 'present', value: { ...jointObject(values.csv), customPrimary: text, customPrimaryHL: highlights } };
    const panel = projectWeaponPanel(snapshot, values);
    expect([panel.customPrimary, panel.customPrimaryHL]).toEqual([expected, expectedHighlights]);
    expect(jointObject(values.csv).customPrimaryHL).toBe(highlights);
  });
  it('projects mount identity, barrel ordering and loaded projectile source', () => {
    const snapshot = weaponJointFixture(),
      values = jointFixtureValues(snapshot);
    const source = (key: string) => ({
      source: 'mod' as const,
      ownerKind: 'weapon' as const,
      ownerId: 'chaingun',
      relPath: key + '.png',
      key,
    });
    snapshot.records[0]!.resourceRefs = {
      turretSprite: source('turretSprite'),
      turretGunSprite: source('turretGunSprite'),
      turretUnderSprite: source('turretUnderSprite'),
    };
    snapshot.records[3]!.resourceRefs = { sprite: source('sprite') };
    snapshot.records[3]!.value = { state: 'present', value: { specClass: 'missile', size: [12, 24], center: [6, 12] } };
    values.spec = {
      state: 'present',
      value: {
        ...jointObject(values.spec),
        visualRecoil: 1,
        renderHints: ['RENDER_BARREL_BELOW', 'RENDER_LOADED_MISSILES'],
        turretAngleOffsets: [0],
      },
    };
    const panel = projectWeaponPanel(snapshot, values);
    expect(panel.iconLayers.map((layer) => layer.resource.key)).toEqual(['turretUnderSprite', 'turretGunSprite', 'turretSprite']);
    expect(panel.mountType).toBe('BALLISTIC');
    expect(panel.mountSize).toBe('MEDIUM');
    expect(panel.loadedMissile).toMatchObject({ size: [12, 24], center: [6, 12], offsets: [10, 0], angles: [0] });
  });
  it('orders the original primary data and binds three editable records', () => {
    const snapshot = weaponJointFixture(),
      values = jointFixtureValues(snapshot),
      panel = projectWeaponPanel(snapshot, values);
    expect(panel.primary.map((stat) => stat.id)).toEqual([
      'role',
      'mount',
      'OPs',
      'range',
      'damage',
      'dps',
      'flux-second',
      'energy/shot',
      'flux-damage',
    ]);
    expect(panel.primary.find((stat) => stat.id === 'dps')!.display).toBe('500');
    expect(panel.primary.find((stat) => stat.id === 'flux-second')!.display).toBe('400');
    expect(panel.primary.find((stat) => stat.id === 'flux-damage')!.display).toBe('0.8');
    expect(panel.ancillary[0]!.fields[0]!).toMatchObject({ recordKey: 'csv', schema: { key: 'type' } });
    expect(panel.primary[1]!.fields.find((field) => field.schema.key === 'type')).toMatchObject({ recordKey: 'spec' });
    expect(panel.description.fields.map((field) => field.schema.key)).toEqual(['text1', 'text2', 'text3', 'text4', 'text5']);
    expect(panel.projectile!.fields[0]!.recordKey).toBe('spec');
    expect([panel.primarySettings.font, panel.ancillarySettings.font, panel.branch.font]).toEqual(['heading', 'heading', 'heading']);
  });
  it('uses original override text and edits the source parameters in the same popover', () => {
    const snapshot = weaponJointFixture();
    let values = jointFixtureValues(snapshot);
    const initial = projectWeaponPanel(snapshot, values);
    values = updateImmersiveField(values, snapshot.records[1]!, initial.ancillary.find((stat) => stat.id === 'accuracy')!.fields[0]!, {
      kind: 'set',
      value: 'Mod original accuracy',
    });
    const stat = projectWeaponPanel(snapshot, values).ancillary.find((stat) => stat.id === 'accuracy')!;
    expect(stat.display).toBe('Mod original accuracy');
    expect(stat.fields.map((field) => field.schema.key)).toContain('max spread');
    expect(snapshot.records[1]!.value).not.toEqual(values.csv);
    expect(jointObject(values.spec).unknown).toEqual({ retained: true });
  });
  it('keeps settings accessible when standard data and DPS are hidden', () => {
    const snapshot = weaponJointFixture(),
      values = jointFixtureValues(snapshot);
    values.csv = { state: 'present', value: { ...jointObject(values.csv), tags: 'no_standard_data', noDPSInTooltip: 'true' } };
    const panel = projectWeaponPanel(snapshot, values);
    expect(panel.primary.map((stat) => stat.id)).toEqual(['role', 'mount', 'OPs', 'energy/shot', 'flux-damage']);
    expect(panel.ancillary).toEqual([]);
    // The immersive editor shares the required bilingual name even when the weapon hides standard stats.
    expect(panel.primarySettings.fields.find((field) => field.schema.key === 'tags')?.schema.label).toBe('Tags 标签');
  });
  it('falls back to description role and uses literal highlight terms', () => {
    const snapshot = weaponJointFixture(),
      values = jointFixtureValues(snapshot);
    values.csv = { state: 'present', value: { ...jointObject(values.csv), primaryRoleStr: '' } };
    expect(projectWeaponPanel(snapshot, values).primary[0]!.display).toBe('Description role');
    expect(highlightedTextParts('<b>50%</b> damage', ' 50% |damage')).toEqual([
      { text: '<b>', highlight: false },
      { text: '50%', highlight: true },
      { text: '</b> ', highlight: false },
      { text: 'damage', highlight: true },
    ]);
  });
});
