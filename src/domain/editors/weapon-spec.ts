import defaults from '../../../schemas/spec-defaults.json';
import type { RowData, WeaponSpecClass } from '@/shared/types';
import { cell, deepClone } from '@/shared/lib/starsector';

export function normalizeWeaponSpec(weapon: RowData): RowData {
  const normalized = deepClone(weapon);
  for (const key of ['turretOffsets', 'hardpointOffsets', 'turretAngleOffsets', 'hardpointAngleOffsets']) {
    normalized[key] = Array.isArray(normalized[key]) ? normalized[key] : [];
  }
  return normalized;
}

export function inferWeaponSpecClass(row: RowData): WeaponSpecClass {
  const score = (fields: readonly string[]) => fields.filter((key) => cell(row[key]).trim() !== '').length;
  const { beam, projectile } = defaults.weaponScoreFields;
  return score(beam) > score(projectile) ? 'beam' : 'projectile';
}
