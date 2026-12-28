import { describe, expect, it } from 'vitest';
import { adjustCsvNumbers } from './csv-number-adjustment';
import type { CsvColumnSchema } from '@/domain/schema/schema.types';

const input = { factor: '1', offset: '0', multiple: '', minimum: '', maximum: '' };
const number: CsvColumnSchema = { key: 'power', control: 'number' };
const integer: CsvColumnSchema = { key: 'mass', control: 'number', valueType: 'integer' };

describe('CSV numeric selection', () => {
  it('preserves blank and equivalent spellings and measures the original values', () => {
    const rows = [{ id: 'row', cells: ['0x1p4', '2e0', ''] }];
    const preview = adjustCsvNumbers(rows, [number, integer, number], input);
    expect(preview).toMatchObject({ count: 2, min: 2, max: 16, sum: 18, changed: 0, values: [['0x1p4', '2e0', '']] });
    expect(preview.values![0]).not.toBe(rows[0]!.cells);
  });
  it('scales then offsets, rounds to a multiple and clamps once per existing numeric cell', () => {
    const rows = ['50', '100', '200', '500', '', '0x1p8'].map((value, index) => ({ id: String(index), cells: [value] }));
    const preview = adjustCsvNumbers(rows, [integer], { factor: '1.1', offset: '5', multiple: '25', minimum: '100', maximum: '260' });
    expect(preview.values).toEqual([['100'], ['125'], ['225'], ['260'], [''], ['260']]);
    expect(preview.changed).toBe(5);
    expect(rows[0]!.cells).toEqual(['50']);
  });
  it('rounds a decimal midpoint to the next multiple', () => {
    const preview = adjustCsvNumbers([{ id: 'one', cells: ['1.005'] }], [number], { ...input, multiple: '0.01' });
    expect(preview.values).toEqual([['1.01']]);
  });
  it('normalizes decimal arithmetic with the column format and limits examples', () => {
    const rows = Array.from({ length: 80 }, (_, i) => ({ id: String(i), cells: ['0.1'] }));
    const preview = adjustCsvNumbers(rows, [number], { ...input, offset: '0.2' });
    expect(preview.values?.[0]).toEqual(['0.3']);
    expect(preview.examples).toHaveLength(5);
    expect(preview.changed).toBe(80);
  });
  it.each([
    [{ minimum: 'bad' }, /下限.*数字/],
    [{ maximum: 'bad' }, /上限.*数字/],
    [{ maximum: '10', minimum: '11' }, /下限不能大于上限/],
    [{ factor: '1e' }, /倍数.*数字/],
    [{ offset: '2x' }, /增减值.*数字/],
  ])('points to the adjustment that needs correcting (%j)', (options, reason) => {
    const result = adjustCsvNumbers([{ id: 'row', cells: ['5'] }], [integer], { ...input, ...options });
    expect(result.error).toMatch(reason);
    expect(result.values).toBeUndefined();
  });
  it.each([
    ['invalid', input],
    ['1', { ...input, factor: '0.5' }],
    ['1', { ...input, factor: '...' }],
    ['2147483647', { ...input, offset: '1' }],
    ['1', { ...input, multiple: '0' }],
    ['1', { ...input, minimum: '3', maximum: '2' }],
    ['', input],
  ] as const)('rejects an invalid adjustment before any edit (%s, %j)', (raw, options) => {
    const result = adjustCsvNumbers([{ id: 'one', cells: [raw] }], [integer], options);
    expect(result.error).toBeTruthy();
    expect(result.values).toBeUndefined();
  });
});
