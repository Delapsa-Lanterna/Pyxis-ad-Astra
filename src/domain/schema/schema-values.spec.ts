import { describe, expect, it } from 'vitest';
import {
  applySchemaFieldUpdate,
  convertSchemaScalarInput,
  getNestedValue,
  parseSchemaPlainNumber,
  schemaArrayStringValues,
  schemaFieldRequired,
  schemaJsonInputShape,
  schemaKeyValueOutput,
  schemaTagValues,
  setNestedValue,
} from './schema-values';
import { deepClone } from '@/shared/lib/starsector';

describe('whole-value plain numbers', () => {
  it.each(['12foo', '1.5', '9007199254740992', '0x10'])('preserves integer input %s', (raw) => {
    expect(parseSchemaPlainNumber(raw, true)).toBe(raw);
  });
  it.each([
    ['+12', 12],
    ['-12', -12],
    [' 12 ', 12],
  ] as const)('parses complete integer %s', (raw, expected) => {
    expect(parseSchemaPlainNumber(raw, true)).toBe(expected);
  });
  it('accepts finite decimal floating values and preserves incomplete ones', () => {
    expect(parseSchemaPlainNumber('1e3', false)).toBe(1000);
    expect(parseSchemaPlainNumber('12foo', false)).toBe('12foo');
    expect(parseSchemaPlainNumber('Infinity', false)).toBe('Infinity');
  });
});

describe('schema scalar commit contract', () => {
  it('shares equality and numeric loading conditions', () => {
    const field = { key: 'length', label: 'Length', type: 'float' as const, requiredWhen: { particleCount: { min: 1 } } };
    for (const count of [-1, 0, 0.5, 1, 2]) expect(schemaFieldRequired(field, () => count)).toBe(count >= 1);
    expect(schemaFieldRequired({ ...field, requiredWhen: { mode: 'PARTICLES' } }, () => 'PARTICLES')).toBe(true);
    expect(schemaFieldRequired({ ...field, requiredWhen: { mode: 'PARTICLES' } }, () => 'NONE')).toBe(false);
    expect(schemaFieldRequired({ ...field, requiredWhen: { styleId: { missing: true } } }, () => undefined)).toBe(true);
    expect(schemaFieldRequired({ ...field, requiredWhen: { styleId: { missing: true } } }, () => '')).toBe(false);
  });
  it('projects object items in string and tag arrays through the scalar text contract', () => {
    const values = deepClone([{ unknown: 1 }, 'tag', null]);
    expect(schemaArrayStringValues(values)).toEqual(['{"unknown":1}', 'tag', '']);
    expect(schemaTagValues(values)).toEqual(['{"unknown":1}', 'tag', '']);
    expect(schemaTagValues({ tags: values })).toEqual(['{"unknown":1}', 'tag', '']);
    expect(values).toEqual([{ unknown: 1 }, 'tag', null]);
  });
  it('keeps prototype-named nested fields and key-value entries as ordinary business keys', () => {
    const source = JSON.parse('{"nested":{"__proto__":{"value":1},"keep":2}}');
    const updated = setNestedValue(source, 'nested.__proto__.value', 3);
    expect(JSON.stringify(updated)).toBe('{"nested":{"__proto__":{"value":3},"keep":2}}');
    expect(JSON.stringify(source)).toBe('{"nested":{"__proto__":{"value":1},"keep":2}}');
    expect(getNestedValue({}, 'constructor')).toBeUndefined();
    expect(getNestedValue(updated, 'nested.__proto__.value')).toBe(3);
    expect(JSON.stringify(setNestedValue({}, '__proto__.value', 3))).toBe('{"__proto__":{"value":3}}');
    const removed = applySchemaFieldUpdate(updated, 'nested.__proto__.value', { kind: 'remove' });
    expect(JSON.stringify(removed)).toBe('{"nested":{"__proto__":{},"keep":2}}');
    expect(schemaKeyValueOutput([{ key: '__proto__', val: 'business' }], undefined)).toEqual(JSON.parse('{"__proto__":"business"}'));
  });
  it.each([
    ['integer', '1.5', '请输入有效整数'],
    ['float', '1e', '请输入完整的数字'],
    ['boolean', 'true1', '请输入 true 或 false'],
  ] as const)('names the expected %s input', (type, raw, message) => {
    expect(convertSchemaScalarInput(raw, { key: 'field', label: 'Field', type })).toEqual({ kind: 'error', message });
  });
  it('returns an explicit error for incomplete and unsafe numeric input', () => {
    const field = { key: 'count', label: '数量', type: 'integer' as const };
    expect(convertSchemaScalarInput('-', field)).toMatchObject({ kind: 'error' });
    expect(convertSchemaScalarInput('9007199254740992', field)).toMatchObject({ kind: 'error' });
    expect(convertSchemaScalarInput('12', field)).toEqual({ kind: 'set', value: 12 });
  });

  it('uses declared boolean spellings and range constraints', () => {
    expect(convertSchemaScalarInput('true', { key: 'enabled', label: '启用', type: 'boolean' })).toEqual({ kind: 'set', value: true });
    expect(convertSchemaScalarInput('yes', { key: 'enabled', label: '启用', type: 'boolean' })).toMatchObject({ kind: 'error' });
    expect(convertSchemaScalarInput('perhaps', { key: 'enabled', label: '启用', type: 'boolean' })).toMatchObject({ kind: 'error' });
    expect(convertSchemaScalarInput('5', { key: 'count', label: '数量', type: 'integer', max: 4 })).toMatchObject({ kind: 'error' });
  });

  it('removes optional keys, rejects required emptiness and keeps siblings', () => {
    const field = { key: 'count', label: '数量', type: 'integer' as const };
    expect(convertSchemaScalarInput('', field)).toEqual({ kind: 'remove' });
    expect(convertSchemaScalarInput('', { ...field, required: true })).toMatchObject({ kind: 'error' });
    const source = { nested: { count: 1, name: 'keep' }, other: 2 };
    expect(applySchemaFieldUpdate(source, 'nested.count', { kind: 'remove' })).toEqual({ nested: { name: 'keep' }, other: 2 });
    expect(source.nested.count).toBe(1);
  });
  it('commits optional string emptiness and removes an omitted identity', () => {
    const field = { key: 'name', label: 'Name', type: 'string' as const };
    expect(convertSchemaScalarInput('', field)).toEqual({ kind: 'set', value: '' });
    expect(convertSchemaScalarInput('', { ...field, required: true })).toMatchObject({ kind: 'error' });
    expect(convertSchemaScalarInput('', { ...field, required: true, identity: true })).toEqual({ kind: 'remove' });
  });
});

describe('declared JSON input shape', () => {
  it('follows both declared representations of a module dictionary', () => {
    const field = { type: 'object', format: 'array-of-entries' } as const;
    expect(schemaJsonInputShape(field, {})).toBe('object');
    expect(schemaJsonInputShape(field, [])).toBe('array');
  });
  it.each([
    [{ type: 'object' as const }, 'object'],
    [{ type: 'array' as const }, 'array'],
    [{ type: 'object' as const, format: 'array-of-entries' as const }, 'array'],
  ])('uses the field declaration instead of the current value', (field, shape) => {
    expect(schemaJsonInputShape(field)).toBe(shape);
  });
});
