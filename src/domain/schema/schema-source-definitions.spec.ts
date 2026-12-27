import { describe, expect, it } from 'vitest';
import entityDefinitions from '../../../src-tauri/src/services/project/definitions/entity_definitions.rs?raw';
import { getCsvColumnSchemas } from './csv-schema-registry';
import { TABLE_KEYS } from '@/shared/types';
import {
  CONFIG_FIELD_SOURCES,
  configFieldSection,
  ENTITY_FIELD_SOURCES,
  parseCsvFieldSource,
  isCsvFieldSource,
  isEntityFieldSource,
  isConfigFieldSource,
} from './schema-source-definitions';

function registeredSources(definitions: string) {
  const constants = new Map([...definitions.matchAll(/^\s*const (\w+): &str = "([^"]+)";/gm)].map((item) => [item[1]!, item[2]!]));
  return [...definitions.matchAll(/^\s*source_options:\s*&\[([^\]]*)\]/gm)].flatMap((match) =>
    [...match[1]!.matchAll(/"([^"]+)"|(\w+)/g)].map((item) => item[1] ?? constants.get(item[2]!)),
  );
}

describe('field source definitions', () => {
  it('counts only constants referenced by entity source options', () => {
    const definitions = [
      'const ACTIVE: &str = "active.id";',
      'const UNUSED: &str = "unused.id";',
      'source_options: &["direct.id", ACTIVE],',
      'source_options: &[],',
    ].join('\n');
    expect(registeredSources(definitions)).toEqual(['direct.id', 'active.id']);
  });
  it('resolves every bundled source against the frontend and backend registries', () => {
    const assets = import.meta.glob('../../../schemas/**/*.schema.json', { eager: true, import: 'default' });
    const registered = registeredSources(entityDefinitions);
    function visit(value: unknown) {
      if (!value || typeof value !== 'object') return;
      const source = (value as { source?: unknown }).source;
      if (typeof source === 'string' && source.startsWith('csv:')) {
        const csv = parseCsvFieldSource(source);
        if (csv)
          expect(
            getCsvColumnSchemas(csv.table).some((column) => column.key === csv.column),
            source,
          ).toBe(true);
        else {
          expect(isEntityFieldSource(source), source).toBe(true);
          expect(registered, source).toContain(source.slice(4));
        }
      }
      if (typeof source === 'string' && source.startsWith('config:')) expect(isConfigFieldSource(source), source).toBe(true);
      Object.values(value).forEach(visit);
    }
    Object.values(assets).forEach(visit);
  });
  it.each(TABLE_KEYS)('resolves the registered %s table with both source spellings', (table) => {
    for (const source of [table + '.id', 'csv:' + table + '.id']) {
      expect(parseCsvFieldSource(source)).toEqual({ table, column: 'id' });
      expect(isCsvFieldSource(source)).toBe(true);
    }
  });
  it.each([null, undefined, '', 'ships', '.id', 'ships.', 'csv:unknown.id'])(
    'rejects incomplete or unregistered table source %s',
    (source) => {
      expect(parseCsvFieldSource(source)).toBeNull();
      expect(isCsvFieldSource(source)).toBe(false);
    },
  );
  it.each(ENTITY_FIELD_SOURCES)('recognizes entity catalog %s', (source) => {
    expect(isEntityFieldSource(source)).toBe(true);
    expect(isCsvFieldSource(source)).toBe(false);
  });
  it('uses the declared paths and object sections for every configuration source', () => {
    expect(Object.keys(CONFIG_FIELD_SOURCES)).toHaveLength(5);
    expect(CONFIG_FIELD_SOURCES['config:designTypes']).toBe('data/config/settings.json');
    expect(configFieldSection('config:designTypes')).toBe('designTypeColors');
    expect(configFieldSection('config:sounds')).toBeNull();
    for (const source of Object.keys(CONFIG_FIELD_SOURCES)) expect(isConfigFieldSource(source)).toBe(true);
    expect(isConfigFieldSource('config:unknown')).toBe(false);
    expect(isEntityFieldSource('csv:ships.id')).toBe(false);
  });
});
