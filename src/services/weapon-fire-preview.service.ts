import { querySessionEntity } from '@/services/entity-query.service';
import { requireRowData } from '@/shared/lib/row-data';
import { shallowReadonly } from 'vue';
import { composeJson } from '@/domain/json-composition';
import { queryWeaponSpecData } from '@/services/weapon-data.service';
import { querySessionDraftResources } from '@/services/resource-reference.service';
import { weaponAnimationFrameCount } from '@/domain/weapon-fire-preview/preview-definition';
import { cloneQuerySnapshot } from '@/shared/lib/query-snapshot';
import { AppError } from '@/shared/lib/errors';
import type { DeepReadonly, JsonComposition, RowData, WeaponFirePreviewSource, WeaponFirePreviewData } from '@/shared/types';
export async function queryWeaponFirePreviewData(
  sessionId: string,
  id: string,
  source: DeepReadonly<WeaponFirePreviewSource>,
  signal?: AbortSignal,
): Promise<WeaponFirePreviewData> {
  const data = await queryWeaponSpecData(
    sessionId,
    id,
    source.kind === 'draft' ? cloneQuerySnapshot<RowData>(source.weapon) : undefined,
    signal,
  );
  // Both editors supply an effective draft. Composing that snapshot again would append inherited arrays twice.
  const weapon = source.kind === 'saved' ? composeJson(data.weapon, data.composition) : data.weapon;
  let projectileSpec: RowData | null = null;
  const baseVersions = [...data.baseVersions],
    resources: WeaponFirePreviewData['resources'] = {
      weapon: Object.fromEntries(data.resourceRefs.map((resource) => [resource.key, resource])),
      projectile: {},
    };
  if (source.kind === 'saved' && data.composition) for (const layer of data.composition.layers) baseVersions.push(layer.version);
  if (weaponAnimationFrameCount(weapon) > 1) {
    const framesInput = { ...weapon };
    for (const field of ['turretSprite', 'hardpointSprite']) {
      if (framesInput[field] === undefined && resources.weapon[field]) framesInput[field] = resources.weapon[field].relPath;
    }
    const frames = await querySessionDraftResources(sessionId, 'weapon', id, framesInput, signal, { weaponAnimationFrames: true });
    resources.weapon = { ...resources.weapon, ...frames };
  }
  if (weapon.specClass !== 'beam') {
    const id = typeof weapon.projectileSpecId === 'string' ? weapon.projectileSpecId : '';
    const projectile = id ? await querySessionEntity(sessionId, 'projectile', id, signal) : null;
    if (!projectile) throw new AppError('找不到预览弹体 ' + id + '。', { action: 'query-weapon-fire-preview' });
    for (const version of projectile.baseVersions) baseVersions.push(version);
    resources.projectile = projectile.resourceRefs;
    const composition = projectile.composition ? cloneQuerySnapshot<JsonComposition>(projectile.composition) : undefined;
    if (composition) for (const layer of composition.layers) baseVersions.push(layer.version);
    projectileSpec = composeJson(cloneQuerySnapshot<RowData>(requireRowData(projectile.data, '弹体 ' + id + ' 数据无效')), composition);
  }
  return shallowReadonly({
    sessionId,
    baseVersions,
    weapon,
    weaponCsvRow: data.weaponCsvRow,
    projectile: projectileSpec,
    resources,
  });
}
