import type { RowData } from '@/shared/types';
import { isRowData } from '@/shared/lib/row-data';
import { specSchema, specSections } from '@/domain/spec-editor/spec-schemas';
import { fieldLocations, engineFieldLocations, type SpecFieldLocation } from '@/domain/spec-editor/spec-fields';
import { specFieldsIssues } from '@/domain/spec-editor/spec-validation';
import { schemaDocumentIssues, schemaFieldIssues } from '@/domain/schema/schema-validation';
const schema = specSchema('spec-projectile');
export const EXPLOSION_FIELDS = schema.definitions!.explosion!.nested!;
export const MISSILE_ENGINE_FIELDS = schema.definitions!.engine!.nested!;
export const PROJECTILE_CUSTOM_ENGINE_FIELDS = schema.definitions!.customEngine!.nested!;
export function projectileSections(missile: boolean) {
  return specSections('spec-projectile', { specClass: missile ? 'missile' : 'projectile' });
}
export function projectileFieldLocations(projectile: RowData, engines: RowData[]) {
  const results: SpecFieldLocation[] = engineFieldLocations('slots', engines, MISSILE_ENGINE_FIELDS, PROJECTILE_CUSTOM_ENGINE_FIELDS);
  results.push({ section: 'explosion', path: 'explosionSpec', label: '爆炸配置' });
  if (projectile.explosionSpec) return results.concat(fieldLocations('explosion', EXPLOSION_FIELDS, 'explosionSpec.'));
  return results;
}
export function projectileSpecIssues(projectile: RowData, partial = false) {
  const engines = Array.isArray(projectile.engineSlots) ? projectile.engineSlots : [];
  return [
    ...schemaDocumentIssues(schema, projectile, partial),
    ...(isRowData(projectile.explosionSpec)
      ? specFieldsIssues(EXPLOSION_FIELDS, projectile.explosionSpec, 'explosionSpec.', partial)
      : schemaFieldIssues(
          { ...schema.definitions!.explosion!, nested: undefined },
          projectile.explosionSpec,
          'explosionSpec',
          partial,
          projectile,
        )),
    ...schemaFieldIssues(schema.definitions!.engineSlots!, projectile.engineSlots, 'engineSlots', partial, projectile),
    ...engines.flatMap((engine, index) =>
      isRowData(engine)
        ? [
            ...specFieldsIssues(MISSILE_ENGINE_FIELDS, engine, `engineSlots[${index}].`, partial),
            ...(engine.style === 'CUSTOM'
              ? specFieldsIssues(PROJECTILE_CUSTOM_ENGINE_FIELDS, engine, `engineSlots[${index}].`, partial)
              : []),
          ]
        : [],
    ),
  ];
}
