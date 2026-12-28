import type { DeepReadonly, RowData, ResourceRef, ReadonlyJsonValue } from '@/shared/types';
import {
  weaponSpriteDrawOrder,
  WEAPON_SPRITE_ORIGIN_RATIO,
  weaponOffsetsKey,
  weaponAnglesKey,
  type WeaponViewMode,
} from '@/shared/lib/starsector/weapon-sprite-fields';
import { weaponRenderOrder, rendersLoadedMissiles } from '@/shared/lib/starsector/weapon-render-order';
export interface WeaponImageLayer {
  resource: ResourceRef;
  origin: { x: number; y: number };
  phase: 'under' | 'body';
}
export interface LoadedWeaponMissile {
  resource: ResourceRef;
  size: [number, number];
  center: [number, number];
  offsets: number[];
  angles: number[];
}
export function weaponImageLayers(
  spec: DeepReadonly<RowData>,
  resources: Record<string, ResourceRef>,
  mode: WeaponViewMode,
): WeaponImageLayer[] {
  return weaponSpriteDrawOrder(spec, mode).flatMap((field): WeaponImageLayer[] =>
    resources[field]
      ? [{ resource: resources[field]!, origin: WEAPON_SPRITE_ORIGIN_RATIO[mode], phase: field.endsWith('UnderSprite') ? 'under' : 'body' }]
      : [],
  );
}
export function weaponLoadedMissile(
  spec: DeepReadonly<RowData>,
  projectile: DeepReadonly<RowData>,
  resources: Record<string, ResourceRef>,
  mode: WeaponViewMode | 'hidden',
): LoadedWeaponMissile | null {
  const visible = spec.specClass === 'projectile' && rendersLoadedMissiles(spec, mode === 'hidden');
  const pair = (value: ReadonlyJsonValue | undefined): [number, number] | null =>
    Array.isArray(value) && typeof value[0] === 'number' && typeof value[1] === 'number' ? [value[0], value[1]] : null;
  const size = pair(projectile.size),
    center = pair(projectile.center),
    source = spec[weaponOffsetsKey(mode === 'hidden' ? 'turret' : mode)],
    directions = spec[weaponAnglesKey(mode === 'hidden' ? 'turret' : mode)];
  if (!visible || !resources.sprite || !size || !center || !Array.isArray(source)) return null;
  const angles = Array.isArray(directions) ? directions.map((value) => (typeof value === 'number' ? value : 0)) : [];
  // Hidden missiles use half turret offsets and the hardpoint count. Never join axes from different points.
  const hardpoint = Array.isArray(spec.hardpointOffsets) ? spec.hardpointOffsets.length : 0;
  const count = mode === 'hidden' ? Math.min(source.length, hardpoint) : source.length;
  const offsets: number[] = [];
  const pairs = Math.floor(count / 2);
  let kept = 0;
  for (let i = 0; i < pairs; i++) {
    const x = source[2 * i],
      y = source[2 * i + 1];
    if (typeof x !== 'number' || typeof y !== 'number') continue;
    if (i < angles.length) angles[kept++] = angles[i]!;
    if (mode === 'hidden') offsets.push(Math.fround(Math.fround(x) * 0.5), Math.fround(Math.fround(y) * 0.5));
    else offsets.push(x, y);
  }
  // Compact in one pass, preserving extra angles outside the visible barrel range.
  angles.splice(kept, pairs - kept);
  return offsets.length ? { resource: resources.sprite, size, center, offsets, angles } : null;
}

export interface MountedWeaponImages {
  slot: DeepReadonly<RowData>;
  renderOrder: number;
  layers: WeaponImageLayer[];
  loadedMissile: LoadedWeaponMissile | null;
  additive: boolean;
}

export function weaponAdditiveBlend(spec: DeepReadonly<RowData>): boolean {
  return spec.specClass !== 'pulse' && Array.isArray(spec.renderHints) && spec.renderHints.includes('RENDER_ADDITIVE');
}

export function mountedWeaponImages(
  spec: DeepReadonly<RowData>,
  resources: Record<string, ResourceRef>,
  projectile: DeepReadonly<RowData>,
  projectileResources: Record<string, ResourceRef>,
  slot: DeepReadonly<RowData>,
  hullHints: readonly string[],
): MountedWeaponImages {
  const hidden = slot.mount === 'HIDDEN';
  const mode = slot.mount === 'HARDPOINT' ? 'hardpoint' : 'turret';
  return {
    slot,
    renderOrder: weaponRenderOrder(spec, slot, hullHints),
    layers: hidden ? [] : weaponImageLayers(spec, resources, mode),
    // MissileWeapon.render permits loaded missiles independently of the hidden body.
    loadedMissile: weaponLoadedMissile(spec, projectile, projectileResources, hidden ? 'hidden' : mode),
    additive: weaponAdditiveBlend(spec),
  };
}
