import { TABLE_KEYS, type CsvTableKey, type ProjectInvalidation, type InvalidatedQueryScope } from '@/shared/types';
import declarations from '../../../schemas/config-field-sources.json';

export const CONFIG_FIELD_SOURCES = Object.fromEntries(
  Object.entries(declarations).map(([source, declaration]) => [source, declaration.path]),
) as Record<keyof typeof declarations, string>;

export function configFieldSection(source: keyof typeof declarations): string | null {
  return declarations[source].section;
}

export const ENTITY_FIELD_SOURCES = ['csv:projectiles.id', 'csv:variants.variantId', 'csv:factions.id'] as const;
export function isEntityFieldSource(source: string | undefined | null): boolean {
  return ENTITY_FIELD_SOURCES.some((registered) => registered === source);
}

export function isConfigFieldSource(source: string | undefined): source is keyof typeof CONFIG_FIELD_SOURCES {
  return source !== undefined && Object.hasOwn(CONFIG_FIELD_SOURCES, source);
}

export interface ParsedCsvFieldSource {
  column: string;
  table: CsvTableKey;
}

const tableKeys = new Set<string>(TABLE_KEYS);

export function parseCsvFieldSource(source: string | undefined | null): ParsedCsvFieldSource | null {
  if (!source) return null;
  const trimmed = source.startsWith('csv:') ? source.slice(4) : source;
  const separator = trimmed.indexOf('.');
  if (separator <= 0 || separator === trimmed.length - 1) return null;
  const table = trimmed.slice(0, separator);
  if (!tableKeys.has(table)) return null;
  return { table: table as CsvTableKey, column: trimmed.slice(separator + 1) };
}

export function isCsvFieldSource(source: string | undefined | null): boolean {
  return Boolean(parseCsvFieldSource(source));
}

export function matchesFieldSourceInvalidation(invalidation: ProjectInvalidation, source: string): boolean {
  return (
    invalidation.queryScopes.some((scope) => matchesSourceOptionsScope(scope, source)) ||
    (isConfigFieldSource(source) &&
      invalidation.resources.some(
        ({ relPath }) =>
          relPath === '' || relPath === CONFIG_FIELD_SOURCES[source] || CONFIG_FIELD_SOURCES[source].startsWith(relPath + '/'),
      ))
  );
}
function matchesSourceOptionsScope(scope: InvalidatedQueryScope, source: string): boolean {
  if (scope.kind !== 'csv-source-options') return false;
  if (scope.source) return scope.source === source;
  if (scope.table) return parseCsvFieldSource(source)?.table === scope.table;
  return true;
}
