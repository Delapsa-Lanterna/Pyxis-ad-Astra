import { associatedSpecKind } from '@/domain/csv-editor/associated-specs';
import { DESCRIPTION_KINDS } from '@/domain/csv-editor/csv-rule-context';
import { entitySchema, ENTITY_SCHEMA_KINDS } from '@/domain/schema/config-schema-registry';
import { getCsvColumnSchemas } from '@/domain/schema/csv-schema-registry';
import { parseCsvFieldSource } from '@/domain/schema/schema-source-definitions';
import { containsSchemaField, visitSchemaValue } from '@/domain/schema/schema-visit';
import type { FieldSchema } from '@/domain/schema/schema.types';
import { cell, csvIdentityColumn } from '@/shared/lib/starsector';
import {
  TABLE_KEYS,
  type CsvTableKey,
  type DeepReadonly,
  type EntityRecord,
  type EntityRecordKind,
  type EntityRecordSelection,
} from '@/shared/types';

export type EntityReferenceKind = CsvTableKey | EntityRecordKind;
export type PhysicalRecord = DeepReadonly<EntityRecord>;
export interface EntityUse {
  kind: EntityReferenceKind;
  id: string;
  path: string;
  ordinal?: number;
}

export function tableEntityKind(table: CsvTableKey) {
  return associatedSpecKind(table) ?? table;
}

function target(source?: string): EntityReferenceKind | undefined {
  if (source === 'csv:variants.variantId') return 'variant';
  if (source === 'csv:factions.id') return 'faction';
  if (source === 'csv:projectiles.id') return 'projectile';
  const parsed = parseCsvFieldSource(source);
  return parsed && parsed.column === csvIdentityColumn(parsed.table) ? tableEntityKind(parsed.table) : undefined;
}

function refers(field: FieldSchema) {
  return containsSchemaField(field, (item) => !!target(item.source));
}

function fileFields(kind: EntityRecordKind): FieldSchema[] {
  const schema = entitySchema(kind);
  const fields = schema.sections!.flatMap((section) => section.fields).filter(refers);
  if (kind === 'ship') {
    const defs = schema.definitions!;
    fields.push(defs.builtInMods!, defs.builtInWings!, { ...defs.builtInWeapons!, valueSchema: defs.builtInWeapon! });
  }
  return fields.map((field) => (kind === 'faction' ? { ...field, key: field.key.replace(/^file\./, '') } : field));
}

const files = new Map(ENTITY_SCHEMA_KINDS.map((kind) => [kind, fileFields(kind)]));
const tables = new Map(TABLE_KEYS.map((table) => [table, getCsvColumnSchemas(table).filter((field) => target(field.source))]));

export function relationSelection(core: boolean): EntityRecordSelection {
  return {
    core,
    tables: Object.fromEntries(
      [...tables].map(([table, fields]) => {
        const keys = fields.map((field) => field.key);
        if (table === 'descriptions') keys.push('type');
        if (table === 'specialItems') keys.push('plugin', 'plugin params');
        return [table, keys];
      }),
    ),
    files: Object.fromEntries([...files].map(([kind, fields]) => [kind, fields.map((field) => field.key)])),
  };
}

// A physical use is an authored reference, even when another entry subsequently overrides it.
export function entityUses(record: PhysicalRecord): EntityUse[] {
  const uses: EntityUse[] = [];
  function add(kind: EntityReferenceKind, value: unknown, path: string, ordinal?: number) {
    if (typeof value === 'string' && value.trim()) uses.push({ kind, id: value.trim(), path, ...(ordinal ? { ordinal } : {}) });
  }
  function inspect(field: FieldSchema, value: unknown, path: string) {
    const kind = target(field.source);
    if (!kind) return false;
    if (Array.isArray(value)) value.forEach((entry, index) => add(kind, entry, path + '[' + index + ']'));
    else add(kind, value, path);
    return true;
  }
  const data = record.data;
  if (record.kind === 'file') {
    for (const field of files.get(record.entityKind)!) visitSchemaValue(field, data[field.key], field.key, inspect);
  } else {
    const table = record.table;
    for (const field of tables.get(table)!) {
      const raw = data[field.key];
      const kind = table === 'simOpponents' && cell(raw).trim().endsWith('_wing') ? 'wings' : target(field.source)!;
      add(kind, raw, field.key);
    }
    if (table === 'descriptions') {
      const kind = DESCRIPTION_KINDS.get(cell(data.type))?.[0];
      if (kind && kind !== 'mission') add(kind, record.id, 'id');
    }
    if (table === 'specialItems' && data.plugin === 'com.fs.starfarer.api.campaign.impl.items.GenericSpecialItemPlugin')
      for (const [index, id] of cell(data['plugin params']).split(',').entries()) add('industries', id, 'plugin params', index + 1);
  }
  return uses;
}
