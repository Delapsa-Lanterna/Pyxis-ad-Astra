import { describe, expect, it } from 'vitest';
import { renameVariantModules, setVariantModule, variantModuleEntries, variantModuleSlots } from './variant-modules';
import type { JsonValue } from '@/shared/types';

describe('variant module identity', () => {
  it('uses the first game key in multi-key array items regardless of physical order', () => {
    for (const item of [
      { port: 'left', starboard: 'right' },
      { starboard: 'right', port: 'left' },
    ]) {
      expect(variantModuleEntries([item])).toEqual([['starboard', 'right']]);
      expect(variantModuleSlots(item)).toEqual([
        ['starboard', 'right'],
        ['port', 'left'],
      ]);
      expect(renameVariantModules({ modules: [item] }, 'left', 'new').modules).toEqual([{ port: 'new', starboard: 'right' }]);
    }
  });
  it('edits only the active key of each array item', () => {
    const source = { modules: [{ port: 'hidden', starboard: 'active' }] };
    expect(setVariantModule(source, 'port', 'new').modules).toEqual([...source.modules, { port: 'new' }]);
    expect(setVariantModule(source, 'port', '').modules).toEqual(source.modules);
    expect(setVariantModule(source, 'starboard', 'new').modules).toEqual([{ port: 'hidden', starboard: 'new' }]);
  });
  it('follows the JDK tree bucket root and insertion order for colliding names', () => {
    const keys = Array.from({ length: 16 }, (_, i) => i.toString(2).padStart(4, '0').replaceAll('0', 'Aa').replaceAll('1', 'BB'));
    const map = Object.fromEntries(keys.map((key, i) => [key, String(i)]));
    expect(variantModuleSlots(map).map(([, id]) => Number(id))).toEqual([3, 0, 1, 2, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15]);
  });
  it.each([
    [4, [4, 2, 3, 1]],
    [6, [6, 4, 5, 2, 3, 1]],
    [13, [8, 9, 6, 7, 4, 5, 2, 13, 3, 11, 1, 12, 10]],
  ] as const)('matches the object-slot enumeration for %i keys without reordering the source', (count, order) => {
    const slots = Array.from({ length: count }, (_, i) => ['WS ' + String(i + 1).padStart(3, '0'), String(i + 1)] as const);
    const object = Object.fromEntries(slots);
    expect(variantModuleSlots(object).map(([, id]) => Number(id))).toEqual(order);
    expect(Object.entries(object)).toEqual(slots);
    expect(variantModuleSlots(slots.map(([key, id]) => ({ [key]: id })))).toEqual(slots);
  });
  it('uses the last ID at the first slot position and preserves physical entries on changes', () => {
    const modules: JsonValue[] = [{ B: 'first' }, { A: 'second' }, { B: 'last' }];
    const source = { modules, extra: 'kept' };
    expect(variantModuleEntries(source.modules)).toEqual([
      ['B', 'last'],
      ['A', 'second'],
    ]);
    expect(setVariantModule(source, 'B', 'next').modules).toEqual([{ B: 'first' }, { A: 'second' }, { B: 'next' }]);
    expect(setVariantModule(source, 'B', '').modules).toEqual([{ A: 'second' }]);
    expect(renameVariantModules(source, 'first', 'old').modules).toEqual([{ B: 'old' }, { A: 'second' }, { B: 'last' }]);
    expect(source.modules[0]).toEqual({ B: 'first' });
  });
  it('preserves source instructions and unknown content across a module identity change', () => {
    const modules: JsonValue[] = ['core_clearArray', { A: 'old' }, { B: 'old' }];
    const source = { modules };
    expect(renameVariantModules(source, 'old', 'new').modules).toEqual(['core_clearArray', { A: 'new' }, { B: 'new' }]);
    expect(setVariantModule(source, 'N', 'more').modules).toEqual([...source.modules, { N: 'more' }]);
  });
  it.each([false, true])('preserves module order and unknown content during identity changes', (array) => {
    const modules: JsonValue = array ? [{ B: 'old' }, { A: 'other' }] : { B: 'old', A: 'other' };
    const source = { variantId: 'root', modules, custom: { value: 3 } };
    const renamed = renameVariantModules(source, 'old', 'new');
    expect(variantModuleEntries(renamed.modules)).toEqual([
      ['B', 'new'],
      ['A', 'other'],
    ]);
    expect(renamed.custom).toEqual({ value: 3 });
    expect(Array.isArray(renamed.modules)).toBe(Array.isArray(modules));
    expect(variantModuleEntries(setVariantModule(renamed, 'B', '').modules)).toEqual([['A', 'other']]);
    expect(variantModuleEntries(source.modules)).toEqual([
      ['B', 'old'],
      ['A', 'other'],
    ]);
  });
});
