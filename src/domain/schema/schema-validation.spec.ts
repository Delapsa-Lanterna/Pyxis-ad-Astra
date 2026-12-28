import { describe, expect, it } from 'vitest';
import { schemaDocumentIssues } from './schema-validation';
import type { FileSchema } from './schema.types';
import type { RowData } from '@/shared/types';
import { getSchema } from './config-schema-registry';
import { getCsvColumnSchemas } from './csv-schema-registry';
import { csvValueError, parseCsvValue, prepareCsvValue } from './csv-value-validation';
import { schemaFieldIssues } from './schema-validation';

const schema: FileSchema = {
  $schema: 'pyxis-ad-astra/field-schema/v1',
  id: 'validation-fixture',
  sections: [
    {
      id: 'main',
      label: 'Main',
      fields: [
        { key: 'file.name', label: 'Name', type: 'string', required: true },
        {
          key: 'file.groups',
          label: 'Groups',
          type: 'array',
          item: {
            key: 'group',
            label: 'Group',
            type: 'object',
            nested: [
              { key: 'count', label: 'Count', type: 'integer', required: true },
              { key: 'value', label: 'Value', type: 'float' },
            ],
          },
        },
      ],
    },
  ],
};

describe('document schema problems', () => {
  it.each([true, false])('keeps each physical module path when partial is %s', (partial) => {
    const paths = (modules: RowData['modules']) =>
      schemaDocumentIssues(getSchema('variant')!, { variantId: 'base', hullId: 'ship', weaponGroups: [], modules }, partial).map(
        (issue) => issue.path,
      );
    expect(paths([{ L: 'first' }, { L: 'last' }])).toEqual([]);
    expect(paths({ L: 7 })).toEqual(['modules["L"]']);
    expect(paths([{ L: 7 }, { L: 'last' }])).toEqual(['modules[0]["L"]']);
    expect(paths([{ L: 'first' }, { L: 7 }])).toEqual(['modules[1]["L"]']);
    expect(paths([{ L: 7 }, { L: 'last' }, {}, { L: 'ok', R: 'child' }, { R: false }])).toEqual([
      'modules[0]["L"]',
      'modules[2]',
      'modules[3]',
      'modules[4]["R"]',
    ]);
  });
  it('delivers resolved references to every schema consumer', () => {
    const type = getSchema('spec-weapon')!
      .sections!.flatMap((section) => section.fields)
      .find((field) => field.key === 'type')!;
    expect(type.ref).toBeUndefined();
    expect(schemaFieldIssues(type, 'UNREGISTERED')).toHaveLength(1);
    expect(type.options).toContain('BALLISTIC');
  });
  it('collects object cardinality, exclusive-key, dictionary-key and supplied null errors', () => {
    const root: FileSchema = {
      id: 'objects',
      root: {
        key: 'file',
        label: 'File',
        type: 'object',
        allowExtraFields: true,
        keySchema: { key: 'index', label: 'Index', type: 'integer', min: 0 },
        valueSchema: { key: 'value', label: 'Value', type: 'object', minEntries: 1, maxEntries: 1, exclusiveKeys: ['a', 'b'] },
      },
    };
    const issues = schemaDocumentIssues(root, { file: { '-1': {}, '2': { a: 1, b: 2 } } });
    expect(issues.map((issue) => issue.path).sort()).toEqual(['file["-1"]', 'file["-1"]', 'file["-1"]', 'file["2"]', 'file["2"]'].sort());
    expect(schemaFieldIssues({ key: 'count', label: 'Count', type: 'integer' }, null)).toHaveLength(1);
  });
  it('keeps omitted nested array fields partial and rejects supplied wrong types', () => {
    expect(schemaDocumentIssues(schema, { file: { groups: [{}] } }, true)).toEqual([]);
    expect(schemaDocumentIssues(schema, { file: { groups: [{ count: false }] } }, true).map((issue) => issue.path)).toEqual([
      'file.groups[0]["count"]',
    ]);
  });
  it.each([
    ['2e2', 200],
    ['2f', 2],
    ['-1', -1],
    ['2147483647', 2147483647],
  ])('preserves CSV OP original %s and shares its numeric meaning %s', (raw, value) => {
    const column = getCsvColumnSchemas('weapons').find((column) => column.key === 'OPs')!;
    expect(parseCsvValue(column, String(raw))).toEqual({ kind: 'value', raw: String(raw), value });
    expect(csvValueError(column, String(raw))).toBeNull();
  });
  it.each(['1.5', '2147483648', 'Infinity', '1e'])('rejects CSV integer input %s through the same rule', (raw) => {
    const column = getCsvColumnSchemas('weapons').find((column) => column.key === 'OPs')!;
    expect(parseCsvValue(column, raw).kind).toBe('error');
    expect(csvValueError(column, raw)).not.toBeNull();
  });
  it.each(['cost_frigate', 'cost_dest', 'cost_cruiser', 'cost_capital'])('keeps %s strict for editing and saving', (key) => {
    const column = getCsvColumnSchemas('hullmods').find((field) => field.key === key)!;
    for (const input of ['1.5', '-2.9', '2147483648', '-2147483649', 'NaN', 'Infinity', '0x1.cp1', '1e400', 'invalid', '']) {
      expect(parseCsvValue(column, input).kind).toBe('error');
      expect(() => prepareCsvValue(column, input)).toThrow();
    }
    for (const value of ['1', '2', '-2147483648', '2147483647']) expect(prepareCsvValue(column, value)).toBe(value);
  });
  it('checks unmounted nested fields and preserves source values', () => {
    const content: RowData = { file: { name: 'Fixture', groups: [{ count: 'bad', value: '2.5f' }, {}] } };
    const before = JSON.stringify(content);
    expect(schemaDocumentIssues(schema, content).map((issue) => issue.path)).toEqual([
      'file.groups[0]["count"]',
      'file.groups[1]["count"]',
    ]);
    expect(JSON.stringify(content)).toBe(before);
  });
  it('allows omitted partial fields while checking every provided value', () => {
    expect(schemaDocumentIssues(schema, { file: {} }, true)).toEqual([]);
    expect(schemaDocumentIssues(schema, { file: { name: 8 } }, true).map((issue) => issue.path)).toEqual(['file.name']);
    expect(schemaDocumentIssues(schema, { file: {} }).map((issue) => issue.path)).toEqual(['file.name']);
  });
  it('checks a root collection and keeps dictionary keys distinct from path separators', () => {
    const root: FileSchema = {
      $schema: schema.$schema,
      id: 'root-fixture',
      root: {
        key: 'file',
        label: 'File',
        type: 'object',
        allowExtraFields: true,
        valueSchema: { key: 'value', label: 'Value', type: 'integer' },
      },
    };
    expect(schemaDocumentIssues(root, { file: { 'group.a/b': 'invalid' } }).map((issue) => issue.path)).toEqual(['file["group.a/b"]']);
  });
  it.each([
    ['skin', 'parts/dmod'],
    ['skin', 'salary'],
    ['faction', 'file.secondarySegments'],
  ])('keeps %s.%s inside the game integer range', (id, key) => {
    const field = getSchema(id)!
      .sections!.flatMap((section) => section.fields)
      .find((field) => field.key === key)!;
    for (const value of [-2147483648, 0, 2147483647]) {
      expect(schemaFieldIssues(field, value)).toEqual([]);
      expect(schemaFieldIssues(field, String(value))).toEqual([]);
    }
    for (const value of [-2147483649, 2147483648, 1.5]) {
      expect(schemaFieldIssues(field, value)).toHaveLength(1);
      expect(schemaFieldIssues(field, String(value))).toHaveLength(1);
    }
    expect(schemaFieldIssues(field, undefined)).toEqual([]);
  });
});

it('distinguishes a required string key from a nonempty string value', () => {
  const field = { key: 'file', label: 'File', type: 'path' as const, required: true, allowEmptyString: true };
  expect(schemaFieldIssues(field, undefined)).toHaveLength(1);
  expect(schemaFieldIssues(field, '')).toEqual([]);
  expect(schemaFieldIssues(field, undefined, 'file', true)).toEqual([]);
  expect(schemaFieldIssues({ ...field, allowEmptyString: false }, '')).toHaveLength(1);
});
it.each(['object', 'array'] as const)('checks complete %s cardinality while allowing empty local supplements', (type) => {
  const root = { key: 'file', label: 'File', type, minEntriesWhenComplete: 1 };
  const empty = type === 'object' ? {} : [];
  expect(schemaFieldIssues(root, empty)).toHaveLength(1);
  expect(schemaFieldIssues(root, empty, 'file', true)).toEqual([]);
  expect(schemaFieldIssues(root, type === 'object' ? { sample: [] } : [1])).toEqual([]);
});
it('accepts an omitted faction doctrine and requires the six game-read integers when supplied', () => {
  const field = getSchema('faction')!
    .sections!.flatMap((section) => section.fields)
    .find((field) => field.key === 'file.factionDoctrine')!;
  expect(schemaFieldIssues(field, undefined)).toEqual([]);
  const required = ['warships', 'carriers', 'phaseShips', 'officerQuality', 'shipQuality', 'numShips'];
  const doctrine = Object.fromEntries(required.map((key) => [key, 1]));
  expect(schemaFieldIssues(field, doctrine)).toEqual([]);
  for (const missing of required) {
    const values = { ...doctrine };
    delete values[missing];
    expect(schemaFieldIssues(field, values).map((issue) => issue.path)).toEqual([field.key + '[' + JSON.stringify(missing) + ']']);
  }
  expect(Object.fromEntries(field.nested!.map((child) => [child.key, child.default]))).toMatchObject({
    shipSize: 3,
    aggression: 3,
    fleets: 3,
    strictComposition: false,
    autofitRandomizeProbability: 0.25,
    officerSkillsShuffleProbability: 0,
    commanderSkillsShuffleProbability: 0,
  });
});
it('checks game-read keys and empty collections in complete bundled definitions', () => {
  const faction = getSchema('faction')!.sections!.flatMap((section) => section.fields);
  for (const key of ['file.shipRoles', 'file.fleetCompositions']) {
    const field = faction.find((field) => field.key === key)!;
    expect(schemaFieldIssues(field, {})).toHaveLength(1);
    expect(schemaFieldIssues(field, undefined)).toEqual([]);
  }
  const voices = faction.find((field) => field.key === 'file.voices')!;
  expect(schemaFieldIssues(voices, {})).toHaveLength(3);
  expect(schemaFieldIssues(voices, { LOW: {}, MEDIUM: {}, HIGH: {} })).toEqual([]);
  const track = getSchema('sounds')!.root!.nested![0]!.valueSchema!.item!;
  const both = schemaFieldIssues(track, { source: 'sounds/music', file: 'a.ogg', files: ['b.ogg'] });
  expect(both.map((issue) => issue.message)).toEqual([expect.stringMatching(/file、files.*一项/)]);
  const empty = schemaFieldIssues(track, { source: 'sounds/music', files: [] });
  expect(empty).toHaveLength(1);
  expect(empty[0]!.message).toMatch(/至少.*1.*当前.*0/);
  expect(schemaFieldIssues(track, { source: 'sounds/music', files: ['sample.ogg'] })).toEqual([]);
});
