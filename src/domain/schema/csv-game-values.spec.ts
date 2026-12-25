import { describe, expect, it } from 'vitest';
import { TABLE_KEYS } from '@/shared/types';
import { readCsvGameValue as read } from './csv-game-values';
import { getCsvColumnSchemas } from './csv-schema-registry';
import { csvValueError } from './csv-value-validation';
import { readGameDouble } from './game-number';

describe('game CSV column readers', () => {
  it('distinguishes unresolved spreadsheet columns from loader inputs', () => {
    const unresolved = TABLE_KEYS.flatMap((table) =>
      getCsvColumnSchemas(table)
        .filter((c) => c.control === 'number' && read(table, c.key, '5').status === 'unknown')
        .map((c) => table + '.' + c.key),
    );
    expect(unresolved).toEqual([
      'ships.range',
      'ships.c/s',
      'ships.c/f',
      'ships.f/s',
      'ships.f/f',
      'ships.crew/s',
      'ships.crew/f',
      'ships.number',
      'weapons.number',
      'wings.number',
      'commodities.eU * base value',
    ]);
    for (const key of ['__proto__', 'constructor', 'unknown'])
      expect(read('weapons', key, '4')).toMatchObject({ status: 'unknown', value: null });
  });
  it.each([
    ['ships', 'armor rating', '1.75', 1],
    ['ships', 'armor rating', '-12', 1],
    ['ships', 'armor rating', 'Infinity', 2147483648],
    ['ships', 'ordnance points', 'Infinity', 2147483647],
    ['ships', 'hitpoints', '1e-4', 0],
    ['ships', 'hitpoints', '0x1p2', 4],
    ['ships', 'min crew', '1.1', Math.fround(1.1)],
    ['ships', 'parts/dmod', '-6', 1],
    ['ships', 'parts/dmod', '+１２', 12],
    ['shipSystems', 'max uses', '+NaN', 0],
    ['skills', 'order', '-0x0p1', -0],
    ['skills', 'tier', '1.5', 1],
    ['specialItems', 'stack size', '-1.5', -1],
    ['submarkets', 'order', '1.5', 1.5],
    ['hullmods', 'cost_capital', '2147483648', 2147483647],
  ] as const)('loads %s.%s from %s', (table, key, raw, value) => {
    expect(read(table, key, raw)).toMatchObject({ status: 'loaded', value });
  });
  it('keeps the sign of zero through the double conversion', () => {
    expect(readGameDouble('-0x1p-1200')).toBe(-0);
    expect(readGameDouble('-0x0.00p+1')).toBe(-0);
  });
  it.each([
    ['ships', 'armor rating', 1],
    ['ships', 'max speed', 10],
    ['ships', 'CR to deploy', 25],
    ['ships', 'peak CR sec', 9999999],
    ['weapons', 'ammo', 2147483647],
    ['weapons', 'range', 250],
    ['wings', 'attackRunRange', 4000],
    ['shipSystems', 'flux/use', 0],
    ['abilities', 'sortOrder', 0],
    ['industries', 'order', 10000],
    ['commodities', 'econUnit', 500],
    ['marketConditions', 'order', 20],
    ['hullmods', 'base value', 1000],
  ] as const)('reports the loader default for %s.%s', (table, key, value) => {
    for (const raw of ['', '-', 'no']) expect(read(table, key, raw)).toMatchObject({ status: 'default', value });
  });
  it('preserves invalid input for required reads and distinguishes optional fields', () => {
    for (const raw of [' 5', '123.0', '2147483648', '1e1', '0x3p1', '\u00a0'])
      expect(read('ships', 'parts/dmod', raw)).toMatchObject({ status: 'invalid', value: null });
    for (const key of ['parts/dmod', 'salary']) expect(read('ships', key, ' \t')).toMatchObject({ status: 'conditional', value: null });
    expect(read('ships', 'mass', '').status).toBe('invalid');
    expect(read('wings', 'num', 'abc').status).toBe('invalid');
    expect(read('hullmods', 'cost_dest', '').status).toBe('invalid');
    expect(read('commodities', 'sell price mult', ' ').status).toBe('unused');
    expect(read('specialItems', 'base price', '').status).toBe('unused');
    expect(read('commodities', 'base price', ' ').status).toBe('invalid');
    expect(read('commodities', 'export value', '').value).toBe(0);
    expect(read('commodities', 'export value', 'bad').status).toBe('invalid');
  });
  it('takes ship size and the weapon specification into account', () => {
    expect(read('ships', 'cr %/day', '').status).toBe('conditional');
    expect(read('ships', 'cr %/day', '4.5').value).toBe(4.5);
    expect(read('ships', 'cr %/day', '', { hullSize: 'FRIGATE' }).value).toBe(20);
    expect(read('ships', 'cr %/day', 'bad', { hullSize: 'CAPITAL_SHIP' }).value).toBe(5);
    expect(read('weapons', 'burst size', '2.5')).toMatchObject({
      status: 'conditional',
      value: null,
      rule: expect.stringContaining('光束读作 2.5，弹体读作 2'),
    });
    expect(read('weapons', 'burst size', '2.5', { specClass: 'beam' }).value).toBe(2.5);
    expect(read('weapons', 'burst size', '2.5', { specClass: 'projectile' }).value).toBe(2);
    expect(read('weapons', 'beam speed', '', { specClass: 'beam' }).value).toBe(1400);
    expect(read('weapons', 'damage/shot', '200', { specClass: 'beam' }).status).toBe('unused');
    expect(read('weapons', 'beam speed', '200', { specClass: 'projectile' }).status).toBe('unused');
  });
  it('explains a loaded value and its point cost without relaxing the integer check', () => {
    const column = getCsvColumnSchemas('weapons').find((c) => c.key === 'OPs')!;
    expect(csvValueError(column, '1.5')).toBeTruthy();
    expect(read('weapons', 'OPs', '1.5')).toMatchObject({ value: 1, op: 1 });
    expect(read('wings', 'op cost', '12.5')).toMatchObject({ value: 12.5, op: 13 });
    expect(read('wings', 'op cost', '-2')).toMatchObject({ value: -2, op: 0 });
    expect(read('hullmods', 'cost_frigate', '2147483648')).toMatchObject({ value: 2147483647, op: 2147483647 });
  });
});
