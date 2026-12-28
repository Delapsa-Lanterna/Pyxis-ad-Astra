import type { RowData } from '@/shared/types';
import type { Point, CanvasModifiers, WeaponOperationPreview } from '@/domain/editors/editor-types';
import { pointAngleScreen } from '@/domain/editors/lib/geometry';
import { snapToStep } from '@/domain/editors/lib/editor-constants';
import { findMirrorBarrelIndex, mirrorLateral, mirrorAngleDeg, MIRROR_EPSILON } from '@/domain/editors/lib/mirror';
import { weaponOffsetsKey, weaponAnglesKey, type WeaponViewMode } from '@/shared/lib/starsector/weapon-sprite-fields';

export function projectWeaponBarrels(weapon: RowData, mode: WeaponViewMode) {
  return { offsets: weapon[weaponOffsetsKey(mode)] as number[], angles: weapon[weaponAnglesKey(mode)] as number[] };
}
export type WeaponOperationKind = 'add' | 'offset' | 'angle';
export function weaponOperationKind(m: CanvasModifiers, selected: number | null): WeaponOperationKind {
  return m.shiftKey ? 'add' : m.ctrlKey && selected !== null ? 'angle' : 'offset';
}
export function previewWeaponOperation(
  weapon: RowData,
  mode: WeaponViewMode,
  selected: number | null,
  m: CanvasModifiers,
  point: Point,
): WeaponOperationPreview {
  const kind = weaponOperationKind(m, selected);
  if (kind === 'add') return { kind, coord: { x: snapToStep(point.x), y: snapToStep(point.y) } };
  if (kind === 'angle') return { kind, angle: weaponBarrelAngle(projectWeaponBarrels(weapon, mode).offsets, selected!, point) };
  return null;
}
export function weaponBarrelAngle(offsets: number[], i: number, point: Point) {
  return pointAngleScreen({ x: offsets[i * 2] || 0, y: offsets[i * 2 + 1] || 0 }, point);
}
export function addWeaponBarrel(weapon: RowData, mode: WeaponViewMode, point: Point, mirror: boolean) {
  const { offsets, angles } = projectWeaponBarrels(weapon, mode),
    i = Math.floor(offsets.length / 2);
  offsets.splice(i * 2, 0, point.x, point.y);
  angles.splice(i, 0, 0);
  const paired = mirror && Math.abs(point.y) > MIRROR_EPSILON;
  if (paired) {
    offsets.splice((i + 1) * 2, 0, point.x, mirrorLateral(point.y));
    angles.splice(i + 1, 0, 0);
  }
  return { i, pair: paired ? i + 1 : null };
}
export function weaponBarrelMove(weapon: RowData, mode: WeaponViewMode, i: number, mirror: boolean) {
  const { offsets } = projectWeaponBarrels(weapon, mode);
  const pair = mirror ? findMirrorBarrelIndex(offsets, i) : null;
  const x = offsets[i * 2]!,
    y = offsets[i * 2 + 1]!;
  return (dx: number, dy: number) => moveBarrel(offsets, i, pair, x + dx, y + dy);
}
function moveBarrel(offsets: number[], i: number, pair: number | null, x: number, y: number) {
  offsets.splice(i * 2, 2, x, y);
  if (pair !== null) offsets.splice(pair * 2, 2, x, mirrorLateral(y));
}
export function updateWeaponBarrel(
  weapon: RowData,
  mode: WeaponViewMode,
  i: number,
  pair: number | null,
  kind: 'offset' | 'angle',
  point: Point,
) {
  const { offsets, angles } = projectWeaponBarrels(weapon, mode);
  if (kind === 'angle') {
    angles[i] = weaponBarrelAngle(offsets, i, point);
    if (pair !== null) angles[pair] = mirrorAngleDeg(angles[i]!);
  } else {
    const x = snapToStep(point.x),
      y = snapToStep(point.y);
    moveBarrel(offsets, i, pair, x, y);
  }
}
export function deleteWeaponBarrel(weapon: RowData, mode: WeaponViewMode, i: number, mirror: boolean) {
  const { offsets, angles } = projectWeaponBarrels(weapon, mode),
    pair = mirror ? findMirrorBarrelIndex(offsets, i) : null;
  const indexes = (pair === null ? [i] : [i, pair]).sort((a, b) => b - a);
  for (const index of indexes) {
    offsets.splice(index * 2, 2);
    angles.splice(index, 1);
  }
  return indexes;
}
