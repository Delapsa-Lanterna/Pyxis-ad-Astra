import type { RowData } from '@/shared/types';
import { isRowData } from '@/shared/lib/row-data';
import { specSchema, specSections } from '@/domain/spec-editor/spec-schemas';
import { fieldLocations, type SpecFieldLocation } from '@/domain/spec-editor/spec-fields';
import { weaponAnglesKey, weaponOffsetsKey } from '@/shared/lib/starsector/weapon-sprite-fields';
import { projectWeaponBarrels } from './spec-weapon-editing';
import { schemaDocumentIssues, schemaFieldIssues, schemaFieldsIssues } from '@/domain/schema/schema-validation';
const schema = specSchema('spec-weapon');
export const WEAPON_OBJECT_FIELDS = {
  muzzleFlashSpec: schema.definitions!.muzzleFlashSpec!.nested!,
  smokeSpec: schema.definitions!.smokeSpec!.nested!,
};
export function weaponSections(weapon: RowData) {
  return specSections('spec-weapon', weapon);
}
export function weaponFieldLocations(weapon: RowData) {
  const results: SpecFieldLocation[] = [];
  for (const mode of ['turret', 'hardpoint'] as const) {
    const section = mode + 'Barrels';
    const { offsets } = projectWeaponBarrels(weapon, mode);
    if (offsets.length % 2) results.push({ section, path: weaponOffsetsKey(mode), label: '发射点 · 补齐 Y 坐标' });
    for (let index = 0; index < Math.floor(offsets.length / 2); index++) {
      const label = '发射点 ' + (index + 1);
      for (const [i, axis] of ['X', 'Y'].entries())
        results.push({ section, path: weaponOffsetsKey(mode) + '[' + (index * 2 + i) + ']', label: label + ' 位置 ' + axis });
      results.push({ section, path: weaponAnglesKey(mode) + '[' + index + ']', label: label + ' 角度偏移' });
    }
  }
  for (const [key, fields] of Object.entries(WEAPON_OBJECT_FIELDS)) {
    const label = key === 'muzzleFlashSpec' ? '闪光配置' : '烟雾配置';
    results.push({ section: 'muzzle', path: key, label });
    if (weapon[key]) for (const field of fieldLocations('muzzle', fields, key + '.', label + ' · ')) results.push(field);
  }
  return results;
}
export function weaponSpecIssues(weapon: RowData, partial = false) {
  return [
    ...schemaDocumentIssues(schema, weapon, partial),
    ...schema
      .definitions!.save!.nested!.slice(1)
      .flatMap((field) => schemaFieldIssues(field, weapon[field.key], field.key, partial, weapon)),
    ...Object.entries(WEAPON_OBJECT_FIELDS).flatMap(([key, fields]) =>
      isRowData(weapon[key])
        ? schemaFieldsIssues(fields, weapon[key], `${key}.`, partial)
        : schemaFieldIssues({ ...schema.definitions![key]!, nested: undefined }, weapon[key], key, partial, weapon),
    ),
  ];
}
