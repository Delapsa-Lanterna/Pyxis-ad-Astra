import { it, expect, vi } from 'vitest';
import { jsonFileFixture } from '@/test/fixtures/json-file';
import { codeJsonFields } from './code-json-fields';
import { readCodeSlots, codeSlotIssues, codeSchemaIssues, slotOptions } from './code-field-sources';
import type { RowData } from '@/shared/types';

function parse(file: string, value: RowData) {
  const doc = jsonFileFixture(value);
  return codeJsonFields(doc, doc.source, file);
}
const options = (...keys: string[]) =>
  keys.map((value) => ({ value, label: value, origin: 'mod' as const, description: null, resourceRef: null }));
const layout = { all: options('A', 'B', 'C', 'D'), weapons: options('A'), modules: options('B'), builtIn: options('C') };
it('checks the physical assignment against the actual hull once and marks overridden positions', async () => {
  const fields = parse('sample.variant', {
    hullId: 'test',
    weaponGroups: [{ weapons: { A: 'one', C: 'builtIn', D: 'invalid' } }, { weapons: { A: 'two', MISSING: 'gun' } }],
    modules: [{ A: 'bad' }, { B: 'ok' }],
  });
  const load = vi.fn(async () => layout);
  const signal = new AbortController().signal;
  const result = await readCodeSlots(fields, 'owner', signal, load);
  expect(load).toHaveBeenCalledExactlyOnceWith('owner', 'test', signal);
  const points = fields.references().slots;
  expect(slotOptions(points[0]?.field, result)).toEqual(layout.weapons);
  expect(slotOptions(points.at(-1)?.field, result)).toEqual(layout.modules);
  const issues = codeSlotIssues(points, result);
  expect(issues.map((x) => x.message)).toEqual([
    '此处无法安装武器 · D',
    '武器槽重复指定 · A，以最后一组为准',
    '找不到船体槽位 · MISSING',
    '此处无法安装模块 · A',
  ]);
  expect(issues[1]!.range).toEqual(points[0]!.range);
  expect(codeSlotIssues(points).map((x) => x.message)).toEqual(['武器槽重复指定 · A，以最后一组为准']);
});
it('checks skin removals, inherited built-ins and slot changes against separate collections', async () => {
  const fields = parse('sample.skin', {
    baseHullId: 'base',
    builtInWeapons: { A: 'one' },
    removeWeaponSlots: ['B', 'D'],
    removeBuiltInWeapons: ['C', 'A'],
    weaponSlotChanges: { D: { size: 'LARGE' }, X: { type: 'ENERGY' } },
  });
  const load = vi.fn(async () => layout);
  const result = await readCodeSlots(fields, 'owner', new AbortController().signal, load);
  expect(load).toHaveBeenCalledWith('owner', 'base', expect.any(AbortSignal));
  const points = fields.references().slots;
  expect(points.map((x) => x.value)).toEqual(['A', 'B', 'D', 'C', 'A', 'D', 'X']);
  expect(codeSlotIssues(points, result).map((x) => x.message)).toEqual(['找不到内置武器 · A', '找不到船体槽位 · X']);
});
it('uses authored slots of this ship and restricts schema warnings to fields actually present', async () => {
  const fields = parse('a.ship', {
    weaponSlots: [{ id: 'A', type: 'DECORATIVE' }],
    builtInWeapons: { A: 'gun', X: 'other' },
    center: ['wrong', 1],
  });
  const load = vi.fn();
  const result = await readCodeSlots(fields, 'owner', new AbortController().signal, load);
  expect(load).not.toHaveBeenCalled();
  expect(result?.all).toEqual([{ value: 'A', label: 'A · DECORATIVE' }]);
  expect(codeSlotIssues(fields.references().slots, result).map((x) => x.message)).toEqual(['找不到船体槽位 · X']);
  const issues = codeSchemaIssues(fields);
  expect(issues.map((x) => x.range)).toEqual([fields.positions.field(['center', '0'])]);
  expect(codeSchemaIssues(parse('a.wpn', {}))).toEqual([]);
});
it('distinguishes a missing layout from an empty set of valid choices', async () => {
  const load = vi.fn();
  const signal = new AbortController().signal;
  expect(slotOptions(undefined, layout)).toBeUndefined();
  expect(await readCodeSlots(parse('a.variant', {}), 'owner', signal, load)).toBeUndefined();
  expect(load).not.toHaveBeenCalled();
  expect(slotOptions({ source: 'hull:moduleSlots', type: 'enum', key: 'id', label: '模块' }, { ...layout, modules: [] })).toEqual([]);
});
