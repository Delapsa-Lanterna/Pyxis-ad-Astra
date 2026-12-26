import { referenceKind } from '@/domain/schema/entity-uses';
import { compositionPath } from '@/domain/json-composition';
import { entitySchema, schemaForSource } from '@/domain/schema/config-schema-registry';
import { schemaFieldVariant, schemaFieldVisible } from '@/domain/schema/schema-values';
import type { FieldSchema, FileSchema } from '@/domain/schema/schema.types';
import type { EntityRecordKind, RowData } from '@/shared/types';

const suffixes = new Map<string, EntityRecordKind>([
  ['ship', 'ship'],
  ['wpn', 'weapon'],
  ['proj', 'projectile'],
  ['system', 'system'],
  ['skill', 'skill'],
  ['variant', 'variant'],
  ['skin', 'skin'],
  ['faction', 'faction'],
]);

export interface CodeSchema {
  schema: FileSchema;
  kind?: EntityRecordKind;
  prefix: string;
  root: FieldSchema;
  visible: (field: FieldSchema) => boolean;
}

function extraFields(schema: FileSchema, kind?: EntityRecordKind) {
  const defs = schema.definitions;
  if (!defs) return [];
  const engines = () => ({
    ...defs.engineSlots!,
    item: { ...defs.engineSlots!.item!, nested: [...defs.engine!.nested!, ...defs.customEngine!.nested!] },
  });
  switch (kind) {
    case 'ship':
      return [
        defs.bounds!,
        engines(),
        { ...defs.weaponSlots!, item: { ...defs.weaponSlots!.item!, nested: defs.slot!.nested } },
        { ...defs.builtInWeapons!, valueSchema: defs.builtInWeapon! },
        defs.builtInMods!,
        defs.builtInWings!,
      ];
    case 'weapon':
      return [defs.muzzleFlashSpec!, defs.smokeSpec!, ...defs.save!.nested!.slice(1)];
    case 'projectile':
      return [defs.explosion!, engines()];
    default:
      return [];
  }
}

// Sections use flattened paths such as engineSpec.maxSpeed and center[0]. Keep the schema immutable.
export function codeSchema(relative: string, data: RowData): CodeSchema | undefined {
  const kind = suffixes.get(relative.match(/\.([^./\\]+)$/)?.[1]?.toLowerCase() ?? '');
  const schema = kind ? entitySchema(kind) : schemaForSource(relative);
  if (!schema) return;
  const prefix = kind === 'faction' || schema.id === 'mod-info' || schema.root?.key === 'file' ? 'file.' : '';
  const content = prefix ? { file: data } : data;
  const root: FieldSchema = schema.root ?? { key: '', label: schema.displayName ?? schema.id, type: 'object', nested: [] };
  const hidden = new Set<FieldSchema>();
  if (!schema.root) {
    const seen = new Set<string>();
    function append(item: FieldSchema, show: boolean) {
      const raw = prefix && item.key.startsWith(prefix) ? item.key.slice(prefix.length) : item.key;
      if (seen.has(raw)) return;
      seen.add(raw);
      const keys = compositionPath(raw);
      if (!keys.length) return;
      const key = keys[0]!;
      if (keys.length === 1) {
        let field: FieldSchema = key === item.key ? item : { ...item, key };
        if (((kind === 'skin' || kind === 'ship') && key === 'builtInWeapons') || (kind === 'skin' && key === 'weaponSlotChanges')) {
          field = { ...field, keySchema: { type: 'enum', label: '船体槽位', key: 'slotId', source: 'hull:allSlots' } };
        } else if (kind === 'skin' && key === 'removeWeaponSlots') field = { ...field, source: 'hull:allSlots' };
        root.nested!.push(field);
        if (!show) hidden.add(field);
        return;
      }
      const array = /^\d+$/.test(keys[1]!);
      let parent = root.nested!.find((field) => field.key === key);
      if (!parent) {
        parent = { key, label: key, type: array ? 'array' : 'object', nested: [] };
        root.nested!.push(parent);
        if (!show) hidden.add(parent);
      }
      if (show) hidden.delete(parent);
      parent.nested!.push(array ? item : { ...item, key: keys[1]! });
    }
    for (const section of schema.sections ?? []) {
      const show = schemaFieldVisible(section.visibleWhen, content);
      for (const item of section.fields) append(item, show);
    }
    for (const extra of extraFields(schema, kind)) append(extra, true);
  }
  return { schema, kind, prefix, root, visible: (field) => !hidden.has(field) && schemaFieldVisible(field.visibleWhen, content) };
}

export function childSchema(parent: FieldSchema | undefined, key: string, value: unknown, array: boolean) {
  if (!parent) return;
  let field: FieldSchema | undefined;
  if (array) {
    if (parent.format === 'array-of-entries') return parent;
    if (parent.type === 'string-array' || parent.type === 'tag-select') return { ...parent, type: 'string' as const };
    field = parent.item ?? parent.nested?.[Number(key)];
  } else {
    field = parent.nested?.find((item) => item.key === key);
    if (!field && !parent.reservedKeys?.includes(key)) field = parent.valueSchema;
  }
  return field?.variants ? schemaFieldVariant(field, value) : field;
}

export function fieldGameTarget(field?: FieldSchema) {
  return field?.type === 'path-image' ? 'texture' : referenceKind(field?.source);
}
