import type { CsvDraftRow, CsvTableKey, CsvValidationRequest, EntityKind, ProjectInvalidation } from '@/shared/types';
import { pathBelongsToRoot } from '@/shared/lib/paths';
import { getCsvColumnSchemas } from '@/domain/schema/csv-schema-registry';
import { matchesFieldSourceInvalidation } from '@/domain/schema/schema-source-definitions';
import { csvIdentityColumn, cell } from '@/shared/lib/starsector';

export const CSV_SPEC_KINDS: Partial<Record<CsvTableKey, EntityKind>> = {
  ships: 'ship',
  weapons: 'weapon',
  shipSystems: 'system',
  skills: 'skill',
};
export const DESCRIPTION_KINDS = new Map<string, readonly EntityKind[]>([
  ['SHIP', ['ship', 'skin']],
  ['WEAPON', ['weapon']],
  ['SHIP_SYSTEM', ['system']],
  ['FACTION', ['faction']],
]);
export function isCsvBusinessRow(row: CsvDraftRow, table: CsvTableKey): boolean {
  const id = cell(row.data[csvIdentityColumn(table)]);
  return !row.isComment && id !== '' && (table !== 'skills' || !id.startsWith('#'));
}
export function hasCsvValidationInvalidation(invalidation: ProjectInvalidation, request: CsvValidationRequest): boolean {
  if (invalidation.session || request.sources.some((source) => matchesFieldSourceInvalidation(invalidation, source))) return true;
  const affects = (path: string) =>
    invalidation.resources.some(({ relPath }) => pathBelongsToRoot(path, relPath) || pathBelongsToRoot(relPath, path));
  if (request.files.some(affects)) return true;
  if (
    request.classes.length &&
    (affects('mod_info.json') ||
      request.classes.some((name) => {
        const compiled = name.replaceAll('.', '/');
        const source = compiled.split('$')[0]!;
        return [source + '.java', 'src/' + source + '.java', compiled + '.class'].some(affects);
      }) ||
      invalidation.resources.some(({ relPath }) => relPath.endsWith('.jar') || pathBelongsToRoot('jars', relPath)))
  )
    return true;
  if (affects('data/characters/skills') && request.entities.some(({ kind }) => kind === 'skill')) return true;
  if (
    !invalidation.entities.length ||
    !invalidation.resources.some(({ relPath }) => !relPath.endsWith('.csv') || relPath === 'data/world/factions/factions.csv')
  )
    return false;
  const changed = new Map<EntityKind, Set<string | null>>();
  for (const { kind, id } of invalidation.entities) {
    const ids = changed.get(kind);
    if (ids) ids.add(id);
    else changed.set(kind, new Set([id]));
  }
  // External layers compose by relative path. Only local direct references are fully identified by their requested ID.
  const layered = invalidation.resources.some(({ source }) => source !== 'mod');
  return request.entities.some(({ kind, id }) => {
    if (kind === 'variant' && changed.has('skin')) return true;
    if ((kind === 'variant' || kind === 'skin') && changed.has('ship')) return true;
    if (kind === 'weapon' && changed.has('projectile')) return true;
    const ids = changed.get(kind);
    return !!ids && (layered || ids.has(null) || ids.has(id));
  });
}
export function csvValidationRequest(table: CsvTableKey, rows: readonly CsvDraftRow[]): CsvValidationRequest {
  const columns = getCsvColumnSchemas(table).filter(
    (column) => column.control === 'reference' || column.control === 'path-image' || column.script,
  );
  const entities = new Map<string, CsvValidationRequest['entities'][number]>(),
    sources = new Set<string>(),
    files = new Set<string>(),
    classes = new Set<string>();
  const entity = (kind: CsvValidationRequest['entities'][number]['kind'], id: string) => {
    if (id) entities.set(`${kind}:${id}`, { kind, id });
  };
  for (const row of rows) {
    if (!isCsvBusinessRow(row, table)) continue;
    const { data } = row;
    const id = cell(data.id);
    const ownKind = CSV_SPEC_KINDS[table];
    if (ownKind) entity(ownKind, id);
    for (const column of columns) {
      const value = cell(data[column.key]);
      if (!value) continue;
      if (column.control === 'reference' && column.source && column.source !== 'csv:variants.variantId') sources.add(column.source);
      if (column.control === 'path-image') files.add(value);
      if (column.script) classes.add(value);
    }
    if (table === 'wings') entity('variant', cell(data.variant));
    if (table === 'simOpponents') {
      const value = cell(data['variant id']);
      if (value.endsWith('_wing')) sources.add('csv:wings.id');
      else entity('variant', value);
    }
    if (table === 'ships') entity('variant', cell(data['codex variant id']));
    if (table === 'descriptions') {
      for (const kind of DESCRIPTION_KINDS.get(cell(data.type)) ?? []) entity(kind, id);
    }
    if (table === 'specialItems' && cell(data.plugin) === 'com.fs.starfarer.api.campaign.impl.items.GenericSpecialItemPlugin')
      sources.add('csv:industries.id');
    if (table === 'specialItems' && cell(data.plugin) === 'com.fs.starfarer.api.campaign.impl.items.MultiBlueprintItemPlugin')
      for (const source of ['csv:ships.tags', 'csv:weapons.tags', 'csv:wings.tags']) sources.add(source);
  }
  return {
    entities: [...entities.keys()].sort((a, b) => a.localeCompare(b)).map((key) => entities.get(key)!),
    sources: [...sources].sort(),
    files: [...files].sort(),
    classes: [...classes].sort(),
  };
}
