import { describe, expect, it } from 'vitest';
import { getSchema, entitySchema, ENTITY_SCHEMA_KINDS } from './config-schema-registry';
import { containsSchemaField, visitSchemaValue } from './schema-visit';
import type { FieldSchema } from './schema.types';

describe('authored schema paths', () => {
  it('matches each physical entity with the registered file schema', () => {
    expect(Object.fromEntries(ENTITY_SCHEMA_KINDS.map((kind) => [kind, entitySchema(kind).id]))).toEqual({
      variant: 'variant',
      skin: 'skin',
      faction: 'faction',
      ship: 'spec-ship',
      weapon: 'spec-weapon',
      system: 'spec-system',
      projectile: 'spec-projectile',
      skill: 'skill',
    });
    for (const kind of ENTITY_SCHEMA_KINDS) expect(entitySchema(kind).sections?.length, kind).toBeGreaterThan(0);
  });
  const script = (field: FieldSchema) => !!field.script;
  function read(field: FieldSchema, source: unknown) {
    const result: unknown[] = [];
    visitSchemaValue(field, source, field.key, (item, value, path) => {
      if (!script(item)) return false;
      result.push([path, value]);
      return true;
    });
    return result;
  }
  it('selects only declared script leaves even next to extra properties', () => {
    const [effectGroups] = getSchema('skill')!
      .sections!.flatMap((section) => section.fields)
      .filter((field) => containsSchemaField(field, script));
    expect(
      read(effectGroups!, [
        { effects: [{ script: 'a.Outer$Inner', ignored: 'a.Outer$Inner' }], script: 'wrong' },
        { effects: [{}, { script: 'second' }] },
      ]),
    ).toEqual([
      ['effectGroups[0]["effects"][0]["script"]', 'a.Outer$Inner'],
      ['effectGroups[1]["effects"][1]["script"]', 'second'],
    ]);
  });
  it('selects the active variant before walking an image pair', () => {
    const texture = entitySchema('weapon')
      .sections!.flatMap((section) => section.fields)
      .find((field) => field.key === 'textureType')!;
    expect(containsSchemaField(texture, (item) => item.type === 'path-image')).toBe(true);
    const types: string[] = [];
    for (const value of ['SMOOTH', ['a', 'b'], false])
      visitSchemaValue(texture, value, texture.key, (field, _v, path) => {
        types.push(field.type + ' ' + path);
        return false;
      });
    expect(types).toEqual([
      'enum textureType',
      'array textureType',
      'path-image textureType[0]',
      'path-image textureType[1]',
      'json textureType',
    ]);
  });
  it('escapes dictionary keys and respects lookalike fields', () => {
    const root = getSchema('game-settings')!.root!;
    expect(containsSchemaField(root, script)).toBe(true);
    expect(read(root, { plugins: { '0': 'zero', 'x.y["]': 'one' }, extra: { plugins: { '0': 'wrong' } } })).toEqual([
      ['file["plugins"]["0"]', 'zero'],
      ['file["plugins"][' + JSON.stringify('x.y["]') + ']', 'one'],
    ]);
  });
  it('visits dynamic keys and values in entry arrays and stops at reserved fields', () => {
    const leaf: FieldSchema = { type: 'string', key: 'class', label: 'class', script: true };
    const field: FieldSchema = {
      type: 'array',
      key: 'items',
      label: 'items',
      format: 'array-of-entries',
      keySchema: leaf,
      valueSchema: leaf,
      reservedKeys: ['id'],
    };
    expect(read(field, [{ id: 'fixed', a: 'b' }, null, {}, [], { c: 'd' }])).toEqual([
      ['items[0]["a"]', 'a'],
      ['items[0]["a"]', 'b'],
      ['items[4]["c"]', 'c'],
      ['items[4]["c"]', 'd'],
    ]);
  });
});
