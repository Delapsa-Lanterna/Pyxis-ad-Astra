import { describe, expect, it } from 'vitest';
import { CSV_COLUMN_CONTROLS, FIELD_TYPE_SET, type FieldSchema, type FileSchema } from './schema.types';
import { getSchema } from './config-schema-registry';
import { getCsvColumnSchemas } from './csv-schema-registry';
import { parseCsvValue } from './csv-value-validation';
import { TABLE_KEYS } from '@/shared/types';

const CONFIG_SCHEMA_IDS = Object.keys(import.meta.glob('../../../schemas/*.schema.json')).map((path) =>
  path.slice(path.lastIndexOf('/') + 1, -'.schema.json'.length),
);

describe('schema asset registries', () => {
  it('identifies only declared script fields in specifications, settings and CSV columns', () => {
    const paths: string[] = [];
    function walk(id: string, field: FieldSchema) {
      if (field.script) paths.push(id + '.' + field.key);
      for (const child of [...(field.nested ?? []), field.item, field.valueSchema]) if (child) walk(id, child);
    }
    for (const id of CONFIG_SCHEMA_IDS) {
      const schema = getSchema(id)!;
      if (schema.root) walk(id, schema.root);
      for (const section of schema.sections ?? []) for (const field of section.fields) walk(id, field);
    }
    expect(paths.sort()).toEqual([
      'game-settings.className',
      'mod-info.file.modPlugin',
      'skill.script',
      'spec-projectile.onFireEffect',
      'spec-projectile.onHitEffect',
      'spec-system.aiScript',
      'spec-system.statsScript',
      'spec-weapon.beamEffect',
      'spec-weapon.everyFrameEffect',
    ]);
    expect(
      TABLE_KEYS.flatMap((table) =>
        getCsvColumnSchemas(table)
          .filter((column) => column.script)
          .map((column) => table + '.' + column.key),
      ).sort(),
    ).toEqual([
      'abilities.ai',
      'abilities.plugin',
      'hullmods.script',
      'industries.plugin',
      'marketConditions.script',
      'specialItems.plugin',
      'submarkets.script',
    ]);
  });
  it('offers only game weapon group modes in variant editing', () => {
    const weaponGroups = getSchema('variant')!
      .sections!.flatMap((section) => section.fields)
      .find((field) => field.key === 'weaponGroups')!;
    expect(weaponGroups.item!.nested!.find((field) => field.key === 'mode')!.options).toEqual(['LINKED', 'ALTERNATING']);
  });
  it('offers only game fighter formations in wing editing', () => {
    const wings = getCsvColumnSchemas('wings').find((column) => column.key === 'formation');
    expect(wings?.options).toEqual(['CLAW', 'V', 'BOX', 'DIAMOND']);
  });
  it('offers every game weapon slot type in skin editing', () => {
    const weaponSlotChanges = getSchema('skin')!
      .sections!.flatMap((section) => section.fields)
      .find((field) => field.key === 'weaponSlotChanges')!;
    expect(weaponSlotChanges.valueSchema!.nested!.find((field) => field.key === 'type')!.options).toEqual([
      'BALLISTIC',
      'ENERGY',
      'MISSILE',
      'HYBRID',
      'UNIVERSAL',
      'SYNERGY',
      'COMPOSITE',
      'BUILT_IN',
      'DECORATIVE',
      'SYSTEM',
      'STATION_MODULE',
      'LAUNCH_BAY',
    ]);
  });
  it('models skin engine-slot removals as non-negative indices', () => {
    const removeEngineSlots = getSchema('skin')!
      .sections!.flatMap((section) => section.fields)
      .find((field) => field.key === 'removeEngineSlots')!;
    expect(removeEngineSlots.type).toBe('array');
    expect(removeEngineSlots.item).toMatchObject({ type: 'integer', min: 0 });
  });
  it('loads every bundled config schema in the unified field-schema/v1 shape', () => {
    for (const id of CONFIG_SCHEMA_IDS) {
      const schema = getSchema(id);
      expect(schema, id).not.toBeNull();
      expect(schema?.$schema).toBe('pyxis-ad-astra/field-schema/v1');
      expect(schema?.id).toBe(id);
      expect(Boolean(schema?.root) || Boolean(schema?.sections?.length)).toBe(true);
      for (const section of schema?.sections ?? []) {
        expect(section.id.length).toBeGreaterThan(0);
        expect(section.label.length).toBeGreaterThan(0);
        expect(Array.isArray(section.fields)).toBe(true);
      }
    }
  });

  it('preserves sources only on schemas that declare them', () => {
    expect(getSchema('mod-info')?.sources?.length).toBeGreaterThan(0);
    expect(getSchema('faction')?.sources?.length).toBeGreaterThan(0);
    expect(getSchema('mission')?.sources?.length).toBe(3);
    expect(getSchema('variant')?.sources).toBeUndefined();
    expect(getSchema('skin')?.sources).toBeUndefined();
  });

  it('keeps every field inside the closed field type set', () => {
    for (const id of CONFIG_SCHEMA_IDS) {
      const schema: FileSchema | null = getSchema(id);
      for (const section of schema?.sections ?? []) {
        for (const field of section.fields) {
          expect(FIELD_TYPE_SET.has(field.type), `${id} ${field.key}`).toBe(true);
          expect(field.key.length).toBeGreaterThan(0);
          expect(field.label.length).toBeGreaterThan(0);
        }
      }
    }
  });

  it('returns null for unknown schema ids', () => {
    expect(getSchema('does-not-exist')).toBeNull();
    for (const id of ['constructor', '__proto__', 'toString']) expect(getSchema(id)).toBeNull();
  });

  // Product requirement: "Tags 标签" and "Hints 提示" are fixed, case-sensitive field names.
  // Do not shorten, translate, or derive these expectations from the schemas under test.
  it('keeps the exact bilingual names in every CSV table, including both hint columns', () => {
    const tags: string[] = [];
    const hints: string[] = [];
    for (const table of TABLE_KEYS) {
      for (const column of getCsvColumnSchemas(table)) {
        if (column.key === 'tags') {
          tags.push(table);
          expect.soft(column.label, table + '.tags').toBe('Tags 标签');
        }
        if (column.key === 'hints') {
          hints.push(table);
          expect.soft(column.label, table + '.hints').toBe('Hints 提示');
        }
      }
    }
    expect(tags.sort()).toEqual([
      'abilities',
      'commodities',
      'hullmods',
      'industries',
      'marketConditions',
      'shipSystems',
      'ships',
      'skills',
      'specialItems',
      'weapons',
      'wings',
    ]);
    expect(hints.sort()).toEqual(['ships', 'weapons']);
  });

  // The same fixed names apply to nested faction fields and skin changes. Their descriptions carry the context.
  it('protects Tags and Hints in configuration fields and skin operations', () => {
    const fields: string[] = [];
    const labels = new Map([
      ['tags', 'Tags 标签'],
      ['hints', 'Hints 提示'],
      ['addHints', '添加 Hints 提示'],
      ['removeHints', '移除 Hints 提示'],
    ]);
    function visit(parent: string, field: FieldSchema) {
      const path = parent + '.' + field.key;
      const label = labels.get(field.key);
      if (label) {
        fields.push(path);
        expect.soft(field.label, path).toBe(label);
      }
      for (const child of [...(field.nested ?? []), ...(field.variants ?? []), field.keySchema, field.valueSchema, field.item])
        if (child) visit(path, child);
    }
    for (const id of CONFIG_SCHEMA_IDS) {
      const schema = getSchema(id)!;
      for (const field of [
        schema.root,
        ...Object.values(schema.definitions ?? {}),
        ...(schema.sections ?? []).flatMap((section) => section.fields),
      ])
        if (field) visit(id, field);
    }
    // A missing field would skip its label assertion. Keep the complete path list independent of the registry.
    expect(fields.sort()).toEqual([
      'faction.file.hullFrequency.tags',
      'faction.file.knownFighters.tags',
      'faction.file.knownHullMods.tags',
      'faction.file.knownShips.tags',
      'faction.file.knownWeapons.tags',
      'faction.file.priorityFighters.tags',
      'faction.file.priorityShips.tags',
      'faction.file.priorityWeapons.tags',
      'faction.file.shipsWhenImporting.tags',
      'skin.addHints',
      'skin.removeHints',
      'skin.tags',
    ]);
  });

  it('loads column schemas for every registered csv table with valid controls', () => {
    expect(TABLE_KEYS.length).toBeGreaterThan(0);
    for (const table of TABLE_KEYS) {
      for (const column of getCsvColumnSchemas(table)) {
        expect(column.key.length).toBeGreaterThan(0);
        expect(CSV_COLUMN_CONTROLS).toContain(column.control);
      }
    }
    expect(getCsvColumnSchemas('ships').length).toBeGreaterThan(0);
  });

  it('preserves every authoritative CSV column key and its declared position', () => {
    const assets = import.meta.glob<{ columns: Array<{ key: string }> }>('../../../schemas/csv/*.schema.json', {
      eager: true,
      import: 'default',
    });
    expect(
      Object.keys(assets)
        .map((path) => path.slice(path.lastIndexOf('/') + 1, -'.schema.json'.length))
        .sort(),
    ).toEqual([...TABLE_KEYS].sort());
    for (const table of TABLE_KEYS) {
      const declared = assets['../../../schemas/csv/' + table + '.schema.json']!.columns.map(({ key }) => key);
      expect(getCsvColumnSchemas(table).map(({ key }) => key)).toEqual(declared);
    }
  });

  it('keeps fixed CSV value sets distinct from dynamic references and open tag fields', () => {
    for (const table of TABLE_KEYS)
      for (const column of getCsvColumnSchemas(table)) {
        if (column.control === 'enum') expect(column.options?.length, `${table}.${column.key}`).toBeGreaterThan(0);
        if (column.control === 'reference') expect(column.source, `${table}.${column.key}`).toBeTruthy();
        if (column.control === 'tags' && !column.options) expect(column.source, `${table}.${column.key}`).toBeTruthy();
      }
  });
  it.each([
    ['ships', 'parts/dmod', '7', '7.5'],
    ['ships', 'salary', '450', '450.5'],
    ['ships', 'salMult', '0.375', 'unfinished'],
    ['commodities', 'sell price mult', '0.025', 'unfinished'],
  ] as const)('validates %s.%s through its declared numeric rule', (table, key, valid, invalid) => {
    const column = getCsvColumnSchemas(table).find((column) => column.key === key)!;
    expect(parseCsvValue(column, valid)).toMatchObject({ kind: 'value', value: Number(valid) });
    expect(parseCsvValue(column, invalid).kind).toBe('error');
    expect(parseCsvValue(column, '').kind).toBe('empty');
  });
});
