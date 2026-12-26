import { compositionPath, projectJsonLayers, jsonReplacementPaths } from '@/domain/json-composition';
import { ENTITY_SCHEMA_KINDS, entitySchema, getSchema } from '@/domain/schema/config-schema-registry';
import { getCsvColumnSchemas } from '@/domain/schema/csv-schema-registry';
import { containsSchemaField, visitSchemaValue } from '@/domain/schema/schema-visit';
import type { FieldSchema } from '@/domain/schema/schema.types';
import { normalizeFsPath } from '@/shared/lib/paths';
import { errorDiagnosticOf } from '@/shared/lib/errors';
import {
  TABLE_KEYS,
  type CodeDestination,
  type CodeFileRoot,
  type CodeEditorSources,
  type EntityRecordSelection,
  type RowData,
} from '@/shared/types';
import settingsExclusions from '../../../../schemas/settings-exclusions.json';

const marksScript = (field: FieldSchema) => field.script === true;
const scripts = (field: FieldSchema) => containsSchemaField(field, marksScript);
const files = new Map(
  ENTITY_SCHEMA_KINDS.map((kind) => [
    kind,
    entitySchema(kind)
      .sections!.flatMap((section) => section.fields)
      .filter(scripts),
  ]),
);
const columns = new Map(
  TABLE_KEYS.map((table) => [
    table,
    getCsvColumnSchemas(table)
      .filter((column) => column.script)
      .map((column) => column.key),
  ]),
);
const manifestFields = getSchema('mod-info')!
  .sections!.flatMap((section) => section.fields)
  .filter(scripts);
const settingsFields = getSchema('game-settings')!.root!.nested!.filter(scripts);
export const settingsPath = getSchema('game-settings')!.sources![0]!.path;
export const manifestPath = getSchema('mod-info')!.fileType!;

export function scriptSelection(core: boolean): EntityRecordSelection {
  return {
    core,
    tables: Object.fromEntries([...columns].filter(([, values]) => values.length)),
    files: Object.fromEntries(
      [...files].filter(([, fields]) => fields.length).map(([kind, fields]) => [kind, fields.map((field) => field.key)]),
    ),
  };
}

export interface CodeRecord {
  source: CodeFileRoot;
  target: Exclude<CodeDestination, { kind: 'mission' }>;
  name: string;
  relative: string;
  data: RowData;
  draft?: { file: string; range: (field: string) => { start: number; end: number } | undefined };
}
export interface ScriptUse {
  record: CodeRecord;
  field: string;
  state: 'active' | 'hidden' | 'external' | 'duplicate' | 'unknown';
}
function jsonFields(target: CodeRecord['target']) {
  if (target.kind === 'file') return files.get(target.entityKind)!;
  return target.kind === 'miscConfig' ? settingsFields : manifestFields;
}
function inspectFields(record: CodeRecord, data: RowData, consume: (path: string, name: string) => void) {
  const target = record.target;
  function visit(field: FieldSchema, value: unknown, path: string) {
    if (!field.script) return false;
    if (typeof value === 'string' && value.trim()) consume(path, value.trim());
    return true;
  }
  if (target.kind === 'table') {
    for (const field of columns.get(target.table)!) {
      const name = data[field];
      if (typeof name === 'string' && name.trim()) consume(field, name.trim());
    }
    return;
  }
  for (const field of jsonFields(target)) {
    const key = field.key.replace(/^file\./, '');
    visitSchemaValue(field, data[key], key, visit);
  }
}
function pathKey(path: string[]) {
  return JSON.stringify(path);
}

// Lookup selects a physical path by ID. Only the lower layers for that path and the current project compose it.
export function indexScriptUses(sources: CodeEditorSources, records: CodeRecord[]) {
  const byName = new Map<string, ScriptUse[]>(),
    problems: string[] = [];
  const order = new Map(sources.compositionRoots.map((path, index) => [normalizeFsPath(path), index]));
  const replacement = new Map<CodeFileRoot, Set<string>>();
  const groups = new Map<string, CodeRecord[]>();
  const active = new Map<CodeRecord, Set<string>>();
  const states = new Map<CodeRecord, ScriptUse['state']>();
  for (const record of records) {
    const { target, source } = record;
    if (target.kind === 'modInfo') {
      replacement.set(source, jsonReplacementPaths(record.data));
      states.set(record, 'active');
      continue;
    }
    const key =
      target.kind === 'table' ? target.table + ':' + target.id : target.kind === 'file' ? target.entityKind + ':' + target.id : 'settings';
    const group = groups.get(key);
    if (group) group.push(record);
    else groups.set(key, [record]);
  }
  for (const group of groups.values()) {
    const first = group[0]!;
    if (first.target.kind === 'table') {
      const matching = group.filter((row) => row.source === first.source);
      for (const row of matching) states.set(row, matching.length > 1 ? 'duplicate' : 'active');
      continue;
    }
    const path = normalizeFsPath(first.relative);
    const layers = group
      .flatMap((record) => {
        if (normalizeFsPath(record.relative) !== path) return [];
        const { source, relative, data } = record;
        const rank = source.readOnly ? order.get(normalizeFsPath(source.modRoot)) : order.size;
        if (rank === undefined) {
          states.set(record, 'external');
          return [];
        }
        return [{ record, data, rank, replace: !!replacement.get(source)?.has(relative) }];
      })
      .sort((a, b) => a.rank - b.rank);
    if (!layers.length) continue;
    if (layers.length === 1) {
      states.set(layers[0]!.record, 'active');
      continue;
    }
    try {
      const projected = projectJsonLayers(layers, first.target.kind === 'miscConfig' ? settingsExclusions : []);
      inspectFields(first, projected.data, (path) => {
        const origin = projected.origin(compositionPath(path));
        if (!origin) return;
        const record = origin.layer.record;
        let fields = active.get(record);
        if (!fields) active.set(record, (fields = new Set()));
        fields.add(pathKey(origin.path));
      });
    } catch (error) {
      for (const { record } of layers) states.set(record, 'unknown');
      problems.push(first.relative + ' · ' + errorDiagnosticOf(error).message);
    }
  }
  for (const record of records) {
    inspectFields(record, record.data, (path, name) => {
      const state = states.get(record) ?? (active.get(record)?.has(pathKey(compositionPath(path))) ? 'active' : 'hidden');
      const field = record.target.kind === 'modInfo' || record.target.kind === 'miscConfig' ? 'file.' + path : path;
      const use = { record, field, state };
      const uses = byName.get(name);
      if (uses) uses.push(use);
      else byName.set(name, [use]);
    });
  }
  return { byName, problems };
}
