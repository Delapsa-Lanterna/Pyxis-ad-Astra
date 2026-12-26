import { entitySchema, ENTITY_SCHEMA_KINDS } from '@/domain/schema/config-schema-registry';
import { getCsvColumnSchemas } from '@/domain/schema/csv-schema-registry';
import { entityUses, relationSelection } from '@/domain/schema/entity-uses';
import { containsSchemaField, visitSchemaValue } from '@/domain/schema/schema-visit';
import type { FieldSchema } from '@/domain/schema/schema.types';
import { normalizeFsPath } from '@/shared/lib/paths';
import { TABLE_KEYS, type EntityRecordSelection, type JavaGameArgument, type CodeEditorSources } from '@/shared/types';
import type { CodeRecord } from './code-script-uses';
import { gameRecordFile, type ScanHost } from './use-code-scan';
import { collectCodeRecords } from './code-configuration';

const image = (item: FieldSchema) => item.type === 'path-image';
const images = new Map(
  ENTITY_SCHEMA_KINDS.map((kind) => [
    kind,
    entitySchema(kind)
      .sections!.flatMap((section) => section.fields)
      .filter((field) => containsSchemaField(field, image))
      .map((field) => ({ ...field, key: field.key.replace(/^file\./, '') })),
  ]),
);
const columns = new Map(
  TABLE_KEYS.map((table) => [
    table,
    getCsvColumnSchemas(table)
      .filter((item) => item.control === 'path-image')
      .map((item) => item.key),
  ]),
);
export function textureSelection(core: boolean): EntityRecordSelection {
  return {
    core,
    files: Object.fromEntries(
      [...images].filter(([, fields]) => fields.length).map(([kind, fields]) => [kind, fields.map((field) => field.key)]),
    ),
    tables: Object.fromEntries([...columns].filter(([, fields]) => fields.length)),
  };
}

export type GameLocation = { record: CodeRecord; field: string };
export function gameUses(rows: CodeRecord[], { value, target }: Pick<JavaGameArgument, 'value' | 'target'>) {
  const matches: GameLocation[] = [];
  if (!value) return matches;
  const path = target === 'texture' ? normalizeFsPath(value) : '';
  for (const record of rows) {
    const { target: owner, data, name } = record;
    if (owner.kind !== 'table' && owner.kind !== 'file') continue;
    if (target !== 'texture') {
      const uses = entityUses({ ...owner, name, data });
      for (const use of uses) if (use.kind === target && use.id === value) matches.push({ record, field: use.path });
      continue;
    }
    function match(raw: unknown, field: string) {
      if (typeof raw === 'string' && normalizeFsPath(raw) === path) matches.push({ record, field });
    }
    if (owner.kind === 'table') {
      for (const field of columns.get(owner.table)!) match(data[field], field);
    } else {
      for (const item of images.get(owner.entityKind)!)
        visitSchemaValue(item, data[item.key], item.key, (field, raw, key) => {
          if (!image(field)) return false;
          match(raw, key);
          return true;
        });
    }
  }
  return matches;
}

export async function collectGameUses(host: ScanHost, sources: CodeEditorSources, signal: AbortSignal, argument: JavaGameArgument) {
  if (!argument.value) return { matches: [], problems: [] };
  const select = argument.target === 'texture' ? textureSelection : relationSelection;
  const { records, problems } = await collectCodeRecords(host, sources, signal, gameRecordFile, select);
  return { matches: gameUses(records, argument), problems };
}
