import { fixtureLocation } from '@/test/fixtures/joint-edit/joint-record';
import { entityTargetFixture } from '@/test/fixtures/entity-target';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { EntityData, ResourceRef, RowData } from '@/shared/types';

const mocks = vi.hoisted(() => ({
  querySessionEntity: vi.fn(),
  querySessionDraftResources: vi.fn(async () => ({})),
  queryResourceDataUrls: vi.fn(async () => [] as (string | null)[]),
}));

vi.mock('@/services/entity-query.service', () => ({
  querySessionEntity: mocks.querySessionEntity,
}));
vi.mock('@/services/resource-reference.service', () => ({
  querySessionDraftResources: mocks.querySessionDraftResources,
}));

vi.mock('@/services/resource-media.service', () => ({
  queryResourceDataUrls: mocks.queryResourceDataUrls,
}));

import { queryWeaponFirePreviewData } from './weapon-fire-preview.service';

function entity(data: RowData, refs: Record<string, ResourceRef> = {}): EntityData {
  return {
    target: entityTargetFixture('ship', 'loaded'),
    baseVersions: [],
    kind: 'ship',
    id: String(data.id ?? ''),
    data,
    document: null,
    composition: null,
    resourceRefs: refs,
  };
}

describe('weapon fire preview queries', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.querySessionDraftResources.mockResolvedValue({});
  });
  it.each(['saved', 'draft'] as const)('requests numbered frames only for the accepted %s weapon', async (kind) => {
    const weapon = { id: 'fixture', specClass: 'beam', numFrames: 4, turretSprite: 'graphics/anim00.png' },
      changed = { ...weapon, turretSprite: 'graphics/new00.png' },
      sprite = kind === 'saved' ? weapon.turretSprite : changed.turretSprite,
      base = { source: 'mod', ownerId: 'fixture', ownerKind: 'weapon', key: 'turretSprite', relPath: sprite } as const,
      frame = { ...base, key: 'turretSprite[1]', relPath: sprite.replace('00.png', '01.png') };
    mocks.querySessionEntity.mockResolvedValue(entity({ spec: weapon, csvRow: {} }, { turretSprite: base }));
    mocks.querySessionDraftResources.mockImplementation(async (...args: unknown[]) =>
      args[5] ? { 'turretSprite[1]': frame } : { turretSprite: base },
    );
    const result = await queryWeaponFirePreviewData('s1', 'fixture', kind === 'saved' ? { kind } : { kind, weapon: changed });
    expect(result.resources.weapon).toEqual({ turretSprite: base, 'turretSprite[1]': frame });
    expect(mocks.querySessionDraftResources).toHaveBeenLastCalledWith(
      's1',
      'weapon',
      'fixture',
      { ...weapon, turretSprite: sprite },
      undefined,
      { weaponAnimationFrames: true },
    );
    expect(mocks.querySessionDraftResources).toHaveBeenCalledTimes(kind === 'saved' ? 1 : 2);
  });
  it('loads preview dependencies from the current draft weapon reference', async () => {
    mocks.querySessionEntity.mockImplementation(async (_sessionId: string, kind: string, id: string) => {
      if (kind === 'weapon') {
        return entity(
          { id, spec: { id, projectileSpecId: 'proj_a', turretSprite: 'graphics/a.png' }, csvRow: { id } },
          {
            turretSprite: { source: 'mod', relPath: 'graphics/saved.png', ownerKind: 'weapon', ownerId: id, key: 'turretSprite' },
          },
        );
      }
      if (kind === 'projectile' && id === 'proj_b') return entity({ id, specClass: 'projectile', length: 42 }, {});
      if (kind === 'projectile' && id === 'proj_a') return entity({ id, specClass: 'projectile', length: 10 }, {});
      return null;
    });
    mocks.queryResourceDataUrls.mockResolvedValue(['data:image/png;base64,DRAFT']);
    mocks.querySessionDraftResources.mockResolvedValue({
      turretSprite: { source: 'mod', relPath: 'graphics/draft.png', ownerKind: 'weapon', ownerId: 'railgun', key: 'turretSprite' },
    });

    const bundle = await queryWeaponFirePreviewData('s1', 'railgun', {
      kind: 'draft',
      weapon: {
        id: 'railgun',
        projectileSpecId: 'proj_b',
        turretSprite: 'graphics/draft.png',
      },
    });

    expect(bundle.weapon.projectileSpecId).toBe('proj_b');
    expect(bundle.projectile).toEqual({ id: 'proj_b', specClass: 'projectile', length: 42 });
    expect(bundle.resources.weapon.turretSprite?.relPath).toBe('graphics/draft.png');
    expect(mocks.querySessionEntity.mock.calls).toEqual([
      ['s1', 'weapon', 'railgun', undefined],
      ['s1', 'projectile', 'proj_b', undefined],
    ]);
    expect(mocks.querySessionDraftResources).toHaveBeenCalledExactlyOnceWith(
      's1',
      'weapon',
      'railgun',
      {
        id: 'railgun',
        projectileSpecId: 'proj_b',
        turretSprite: 'graphics/draft.png',
      },
      undefined,
    );
    expect(mocks.queryResourceDataUrls).toHaveBeenCalledTimes(0);
  });

  it('follows saved and draft references independently on consecutive reads', async () => {
    mocks.querySessionEntity.mockImplementation(async (_session: string, kind: string, id: string) =>
      kind === 'weapon'
        ? entity({ id, spec: { id, projectileSpecId: 'saved' }, csvRow: { id } })
        : entity({ id, specClass: 'projectile', length: id === 'saved' ? 10 : 42 }),
    );
    const source = { kind: 'draft' as const, weapon: { id: 'railgun', projectileSpecId: 'draft' } };
    const draft = await queryWeaponFirePreviewData('s1', 'railgun', source);
    const saved = await queryWeaponFirePreviewData('s1', 'railgun', { kind: 'saved' });
    expect(draft.projectile).toEqual({ id: 'draft', specClass: 'projectile', length: 42 });
    expect(saved.projectile).toEqual({ id: 'saved', specClass: 'projectile', length: 10 });
    expect(source.weapon.projectileSpecId).toBe('draft');
    expect(mocks.querySessionEntity.mock.calls).toEqual([
      ['s1', 'weapon', 'railgun', undefined],
      ['s1', 'projectile', 'draft', undefined],
      ['s1', 'weapon', 'railgun', undefined],
      ['s1', 'projectile', 'saved', undefined],
    ]);
    expect(mocks.querySessionDraftResources).toHaveBeenCalledTimes(1);
  });

  it.each(['saved', 'draft'] as const)('loads %s beam previews with an empty projectile dependency', async (kind) => {
    const weapon = { id: 'laser', specClass: 'beam', projectileSpecId: 'unused' };
    mocks.querySessionEntity.mockResolvedValue(entity({ id: 'laser', spec: weapon, csvRow: { id: 'laser' } }));
    const source = kind === 'draft' ? { kind, weapon } : { kind };
    const result = await queryWeaponFirePreviewData('s1', 'laser', source);
    expect(result.weapon).toEqual(weapon);
    expect(result.projectile).toBeNull();
    expect(mocks.querySessionEntity).toHaveBeenCalledExactlyOnceWith('s1', 'weapon', 'laser', undefined);
  });

  it.each(['saved', 'draft'] as const)('composes saved source layers once for a %s shot', async (kind) => {
    const layer = (file: string, data: RowData) => {
      const source = fixtureLocation('G:/core', file);
      return { source: { ...source, source: 'core' as const }, version: { path: source.path, fingerprint: 'core' }, replace: false, data };
    };
    const base = layer('data/weapons/rail.wpn', { id: 'rail', specClass: 'projectile', turretOffsets: [1, 2], projectileSpecId: 'shot' });
    const shot = layer('data/weapons/proj/shot.proj', { id: 'shot', size: [10, 20], behaviorSpec: { damage: 25, numShots: 3 } });
    const weapon = entity({ spec: { size: 'SMALL' }, csvRow: { id: 'rail' } }),
      projectile = entity({ behaviorSpec: { damage: 30 } });
    weapon.composition = { replace: false, excluded: [], layers: [base] };
    projectile.composition = { replace: false, excluded: [], layers: [shot] };
    mocks.querySessionEntity.mockResolvedValueOnce(weapon).mockResolvedValueOnce(projectile);
    const result = await queryWeaponFirePreviewData(
      's1',
      'rail',
      kind === 'saved' ? { kind } : { kind, weapon: { ...base.data, size: 'MEDIUM' } },
    );
    expect(result.weapon).toEqual({ ...base.data, size: kind === 'saved' ? 'SMALL' : 'MEDIUM' });
    expect(result.projectile).toEqual({ id: 'shot', size: [10, 20], behaviorSpec: { damage: 30, numShots: 3 } });
    expect(result.baseVersions).toEqual(kind === 'saved' ? [base.version, shot.version] : [shot.version]);
    expect(mocks.querySessionEntity).toHaveBeenNthCalledWith(2, 's1', 'projectile', 'shot', undefined);
    expect(projectile.data).toEqual({ behaviorSpec: { damage: 30 } });
    expect(weapon.data).toEqual({ spec: { size: 'SMALL' }, csvRow: { id: 'rail' } });
  });
  it('reports a missing draft projectile as a preview query error', async () => {
    mocks.querySessionEntity.mockImplementation(async (_sessionId: string, kind: string, id: string) =>
      kind === 'weapon' ? entity({ id, spec: { id, projectileSpecId: 'saved' }, csvRow: { id } }) : null,
    );
    await expect(
      queryWeaponFirePreviewData('s1', 'railgun', { kind: 'draft', weapon: { id: 'railgun', projectileSpecId: 'missing' } }),
    ).rejects.toThrow('找不到预览弹体 missing');
  });
});
