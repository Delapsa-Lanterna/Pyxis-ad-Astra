import { describe, it, expect } from 'vitest';
import cases from '@/test/fixtures/json-composition.json';
import {
  composeJson,
  projectJsonLayers,
  compositionOrigin,
  compositionPosition,
  compositionPath,
  editComposedJson,
  hasRestorableCompositionValue,
  setCompositionValue,
  compositionForDraft,
} from './json-composition';
import type { JsonComposition, RowData } from '@/shared/types';
import { requireRowData } from '@/shared/lib/row-data';

function sources(base: RowData): JsonComposition {
  return {
    excluded: [],
    replace: false,
    layers: [
      {
        source: { source: 'reference', root: 'M:/base', path: 'M:/base/a.json', relPath: 'a.json' },
        version: { path: 'M:/base/a.json', fingerprint: 'saved' },
        data: base,
        replace: false,
      },
    ],
  };
}
describe('game JSON composition', () => {
  it('tracks an upstream whole-file override instead of a coincidentally present local field', () => {
    const composition = sources({ code: 'a', onlyHere: true });
    const middle = sources({ code: 'b', list: [{ id: 1 }] }).layers[0]!;
    middle.source.root = 'M:/middle';
    middle.replace = true;
    composition.layers.push(middle, sources({ code: 'c' }).layers[0]!);
    const local = { code: 'd', list: ['core_clearArray', { id: 4 }] };
    expect(composeJson(local, composition)).toEqual(middle.data);
    for (const path of [['code'], ['list', '0', 'id']]) {
      expect(compositionOrigin(local, composition, path)).toBe('middle');
      expect(hasRestorableCompositionValue(local, composition, path)).toBe(false);
    }
    expect(compositionOrigin(local, composition, ['onlyHere'])).toBeNull();
    expect(compositionOrigin(local, { ...composition, replace: true }, ['code'])).toBeNull();
  });
  it('resolves excluded paths at the first layer, preserves array entry fields, and stops at a scalar ancestor', () => {
    const composition = sources({ nested: { fps: 60 }, other: { n: 1 }, list: [{ fps: 60 }] });
    composition.layers[0]!.source.source = 'core';
    const next = sources({ nested: { fps: 75 }, other: null, list: [{ fps: 75 }] }).layers[0]!;
    composition.layers.push(next);
    composition.excluded = ['fps'];
    const local = { nested: { fps: 120 }, list: [{ fps: 120 }] };
    expect(composeJson(local, composition)).toEqual({ nested: { fps: 60 }, other: null, list: [{ fps: 60 }, { fps: 75 }, { fps: 120 }] });
    expect(compositionOrigin(local, composition, ['nested', 'fps'])).toBe('原版');
    expect(hasRestorableCompositionValue(local, composition, ['nested', 'fps'])).toBe(false);
    expect(compositionOrigin(local, composition, ['other', 'n'])).toBeNull();
    expect(compositionOrigin(local, composition, ['list', '0', 'fps'])).toBe('原版');
    expect(compositionOrigin(local, composition, ['list', '1', 'fps'])).toBe('base');
    expect(compositionOrigin(local, composition, ['list', '2', 'fps'])).toBeNull();
    expect(compositionOrigin(local, composition, ['list', '0', 'absent'])).toBeNull();
    expect(hasRestorableCompositionValue(local, composition, ['list', '0', 'fps'])).toBe(false);
    expect(hasRestorableCompositionValue(local, composition, ['list'])).toBe(true);
  });
  it('never reads unrelated siblings to resolve a local override, including a numeric object key', () => {
    const local = {
      weights: { '0': false },
      get unrelated(): string {
        throw new Error('unrelated branch');
      },
    };
    const composition = sources({ weights: { '0': null } });
    expect(compositionOrigin(local, composition, ['weights', '0'])).toBeNull();
    expect(hasRestorableCompositionValue(local, composition, ['weights', '0'])).toBe(true);
  });
  it('locates nested rows by the source array offset after clears and color replacement', () => {
    const composition = sources({ items: [{ a: 'first' }], buttonColor: [1, 2, 3, 4] });
    const next = sources({ items: ['core_clearArray', { a: 'after' }], buttonColor: [0, 0, 0] }).layers[0]!;
    next.source.root = 'M:/after';
    composition.layers.push(next);
    const local = { items: [{ a: 'own' }] };
    expect(composeJson(local, composition)).toEqual({ items: [{ a: 'after' }, { a: 'own' }], buttonColor: [0, 0, 0] });
    expect(compositionOrigin(local, composition, ['items', '0', 'a'])).toBe('after');
    expect(compositionOrigin(local, composition, ['items', '1', 'a'])).toBeNull();
    expect(compositionOrigin(local, composition, ['buttonColor', '0'])).toBe('after');
    expect(compositionOrigin(local, composition, ['buttonColor', '3'])).toBeNull();
    expect(hasRestorableCompositionValue(local, composition, ['items', '0', 'a'])).toBe(false);
  });
  it('locates a wide inherited array and its first local addition', () => {
    const composition = sources({ items: Array<string>(150000).fill('inherited') });
    const local = { items: ['local'] };
    expect(compositionOrigin(local, composition, ['items', '149999'])).toBe('base');
    expect(compositionOrigin(local, composition, ['items', '150000'])).toBe(null);
  });
  it.each(cases)('$name matches the game result', (sample) => {
    const composition = { ...sources(requireRowData(sample.base, 'base')), excluded: sample.excluded ?? [] };
    if (sample.error) expect(() => composeJson(requireRowData(sample.local, 'local'), composition)).toThrow();
    else expect(composeJson(requireRowData(sample.local, 'local'), composition)).toEqual(sample.expected);
  });
  it('tracks merged row origins across a clear and writes edits to the supplemental source', () => {
    const composition = sources({ list: ['initial', 'inherited'] });
    const second = sources({ list: ['core_clearArray', 'retained'] }).layers[0]!;
    second.source.root = 'M:/next';
    composition.layers.push(second);
    const local = { list: ['added'] };
    const before = composeJson(local, composition);
    expect(before).toEqual({ list: ['retained', 'added'] });
    expect(compositionOrigin(local, composition, ['list', '0'])).toBe('next');
    expect(compositionOrigin(local, composition, ['list', '1'])).toBeNull();
    expect(editComposedJson(local, before, { list: ['retained', 'updated'] }, composition).value).toEqual({ list: ['updated'] });
    expect(second.data.list).toEqual(['core_clearArray', 'retained']);
  });
  it('preserves a clear marker only in its own source through list edits and emptying', () => {
    const composition = sources({ list: ['inherited'] });
    const local = { list: ['core_clearArray', 'added'] };
    const before = composeJson(local, composition);
    for (const list of [[], ['updated'], ['added', 'next']]) {
      const edit = editComposedJson(local, before, { list }, composition);
      expect(edit).toEqual({ value: { list: ['core_clearArray', ...list] }, notice: null, rejected: false });
      expect(composeJson(edit.value, composition)).toEqual({ list });
    }
    expect(composeJson(local, { ...composition, layers: [] })).toEqual(local);
    expect(composeJson(local, { ...composition, replace: true })).toEqual(local);
    expect(local.list).toEqual(['core_clearArray', 'added']);
  });
  it('keeps local edits sparse while inherited fields, arrays, false and zero remain visible', () => {
    const composition = sources({ id: 'other', name: 'base', weights: { A: 10 }, ships: ['A', 'B'], enabled: true });
    const local = { ships: ['C'] },
      before = composeJson(local, composition);
    expect(compositionOrigin(local, composition, ['weights', 'A'])).toBe('base');
    expect(compositionOrigin(local, composition, ['ships', '0'])).toBe('base');
    expect(compositionOrigin(local, composition, ['ships', '2'])).toBe(null);
    const draft = editComposedJson(local, before, { ...before, weights: { A: 0 }, enabled: false }, composition).value;
    expect(draft).toEqual({ ships: ['C'], weights: { A: 0 }, enabled: false });
    const restored = setCompositionValue(draft, ['weights', 'A'], undefined);
    expect(composeJson(restored, composition).weights).toEqual({ A: 10 });
    expect(editComposedJson(local, before, { ...before, ships: [...(before.ships as string[]), 'D'] }, composition).value).toEqual({
      ships: ['C', 'D'],
    });
    expect(compositionPath('file.shipRoles["combat.small"]["A"]')).toEqual(['file', 'shipRoles', 'combat.small', 'A']);
  });
  it('keeps supplemental JSON scalar types and only restores an existing inherited value', () => {
    const composition = sources({ amount: 3, enabled: false, empty: null, nested: { rank: 4 } });
    const local = { amount: 5, enabled: true, empty: 'local', nested: { rank: 6 }, localOnly: 'value' };
    expect(composeJson(local, composition)).toEqual({ amount: 5, enabled: true, empty: 'local', nested: { rank: 6 }, localOnly: 'value' });
    expect(hasRestorableCompositionValue(local, composition, ['amount'])).toBe(true);
    expect(hasRestorableCompositionValue(local, composition, ['enabled'])).toBe(true);
    expect(hasRestorableCompositionValue(local, composition, ['empty'])).toBe(true);
    expect(hasRestorableCompositionValue(local, composition, ['nested', 'rank'])).toBe(true);
    expect(hasRestorableCompositionValue(local, composition, ['localOnly'])).toBe(false);
    expect(hasRestorableCompositionValue(local, { ...composition, layers: [] }, ['amount'])).toBe(false);
    expect(hasRestorableCompositionValue(local, { ...composition, replace: true }, ['amount'])).toBe(false);
  });
  it('replaces the whole file when inherited array items change and leaves replacement through undo', () => {
    const composition = sources({ turretOffsets: [10, -3, 10, 3], name: 'base' });
    const local = { range: 500 },
      before = composeJson(local, composition);
    expect(before.turretOffsets).toEqual([10, -3, 10, 3]);
    const moved = { ...before, turretOffsets: [12, -3, 10, 3] };
    const edit = editComposedJson(local, before, moved, composition);
    expect(edit.notice).toContain('replace');
    expect(edit.rejected).toBe(false);
    expect(JSON.stringify(edit.value)).not.toContain('core_clearArray');
    const effective = compositionForDraft(composition, edit.replacement)!;
    expect(composeJson(edit.value, effective)).toEqual(moved);
    expect(compositionOrigin(edit.value, effective, ['turretOffsets', '0'])).toBe(null);
    expect(edit.value).toEqual(moved);
    expect(edit.replacement).toEqual(local);
    const restored = editComposedJson(edit.value, moved, before, effective, { replacement: edit.replacement });
    expect(restored.value).toEqual(local);
    expect(restored.replacement).toBeUndefined();
  });
  it('replaces the whole file when a single inherited object entry must replace its merged object', () => {
    const composition = sources({ combatSmall: { fallback: { combatMedium: 0.5 } } });
    const local = {},
      before = composeJson(local, composition),
      after = { combatSmall: { fallback: { combatMedium: 0.5, combatSmall: 11 } } };
    const edit = editComposedJson(local, before, after, composition, { replaceInheritedPaths: [['combatSmall', 'fallback']] });
    expect(edit.notice).toContain('replace');
    expect(edit.rejected).toBe(false);
    const expected = { combatSmall: { fallback: { combatSmall: 11 } } };
    expect(composeJson(edit.value, compositionForDraft(composition, edit.replacement))).toEqual(expected);
    expect(edit).toMatchObject({ value: expected, replacement: local });
  });
  it('retains every explicit member of a replaced inherited object and keeps editing existing locals', () => {
    const composition = sources({ roles: { fallback: { extra: 5 } } });
    const paths = [['roles', 'fallback']];
    const before = composeJson({}, composition);
    const edit = editComposedJson({}, before, { roles: { fallback: { extra: 5, A: 4, B: 7 } } }, composition, {
      replaceInheritedPaths: paths,
    });
    expect(edit).toMatchObject({ replacement: {}, value: { roles: { fallback: { A: 4, B: 7 } } } });
    const local = { roles: { fallback: { A: 4 } } };
    const next = editComposedJson(local, composeJson(local, composition), { roles: { fallback: { extra: 5, A: 6 } } }, composition, {
      replaceInheritedPaths: paths,
    });
    expect(next.value).toEqual({ roles: { fallback: { A: 6 } } });
  });
  it('remembers only the sparse file of a nested source root', () => {
    const composition = sources({ file: { combatSmall: { fallback: { combatMedium: 0.5 } } } });
    const local = { file: {} },
      before = composeJson(local, composition),
      after = { file: { combatSmall: { fallback: { combatMedium: 0.5, combatSmall: 11 } } } };
    const edit = editComposedJson(local, before, after, composition, {
      root: ['file'],
      replaceInheritedPaths: [['file', 'combatSmall', 'fallback']],
    });
    const expected = { file: { combatSmall: { fallback: { combatSmall: 11 } } } };
    expect(composeJson(edit.value, compositionForDraft(composition, edit.replacement))).toEqual(expected);
  });
  it('drops an unchanged inherited prefix and rejects replacement of excluded settings files', () => {
    const composition = sources({ ships: ['A', 'B'] });
    const before = composeJson({}, composition);
    expect(editComposedJson({}, before, { ships: ['A', 'B'] }, composition).value).toEqual({});
    const settings = { ...composition, excluded: ['devMode'] };
    const rejected = editComposedJson({}, before, { ships: ['B'] }, settings);
    expect(rejected).toMatchObject({ value: {}, rejected: true });
  });
  it('keeps extension names and dictionary keys out of the replacement protocol', () => {
    const composition = sources({ list: [1], nested: { inherited: true } });
    const local: RowData = {
      __replaceBase: { author: 'custom' },
      nested: { __replaceBase: false },
      ['__proto__']: { constructor: 'custom' },
    };
    const before = composeJson(local, composition);
    expect(before).toEqual({ ...local, nested: { inherited: true, __replaceBase: false }, list: [1] });
    const next = setCompositionValue(before, ['new', '__proto__', 'constructor'], true);
    const edit = editComposedJson(local, before, next, composition);
    expect(edit.replacement).toBeUndefined();
    expect(edit.value).toEqual({ ...local, new: { ['__proto__']: { constructor: true } } });
    expect(Object.getPrototypeOf(edit.value.new)).toBeNull();
    const replaced = editComposedJson(local, before, { ...before, list: [] }, composition);
    expect(replaced.replacement).toEqual(local);
    expect(replaced.value.__replaceBase).toEqual(local.__replaceBase);
    const changed = editComposedJson(replaced.value, replaced.value, { ...replaced.value, name: 'later' }, composition, {
      replacement: replaced.replacement,
    });
    expect(changed.replacement).toEqual(local);
    expect(changed.value).toEqual({ ...before, list: [], name: 'later' });
  });
  it('applies full replacement and retains explicit empty strings', () => {
    const composition = sources({ name: 'base' });
    expect(composeJson({ name: '' }, composition).name).toBe('');
    expect(composeJson({}, { ...composition, replace: true })).toEqual({});
    composition.layers[0]!.replace = true;
    expect(composeJson({ name: 'own' }, composition)).toEqual({ name: 'base' });
  });
});

it('preserves numeric dictionary-key origins before inspecting nested arrays', () => {
  const composition = sources({ changes: { '0': { angle: 10, offsets: [1, 2] } } });
  const local = { changes: { '1': { angle: 20 } } };
  expect(compositionOrigin(local, composition, ['changes', '0'])).toBe('base');
  expect(compositionOrigin(local, composition, ['changes', '1'])).toBeNull();
  expect(compositionOrigin(local, composition, ['changes', '0', 'offsets', '1'])).toBe('base');
});

describe('read-only field projections', () => {
  const group = (name: string) => ({ effects: [{ script: name }] });
  const path = (index: number) => ['groups', String(index), 'effects', '0', 'script'];
  it('maps a displayed array entry to the exact source object, including clear instructions', () => {
    const base = { data: { groups: [group('a')], plugins: { '0': 'same' } }, replace: false };
    const mid = { data: { groups: ['core_clearArray', group('b')], plugins: { '0': 'same' } }, replace: false };
    const local = { data: { groups: [group('c')] }, replace: false };
    const result = projectJsonLayers([base, mid, local]);
    expect(result.data).toEqual({ groups: [group('b'), group('c')], plugins: { '0': 'same' } });
    expect(result.origin(path(0))).toEqual({ layer: mid, path: path(1) });
    expect(result.origin(path(1))).toEqual({ layer: local, path: path(0) });
    expect(result.origin(path(2))).toBeNull();
    expect(result.origin(['plugins', '0'])?.layer).toBe(mid);
    expect(projectJsonLayers([base, mid], ['0']).origin(['plugins', '0'])?.layer).toBe(base);
    expect(projectJsonLayers([base, mid], ['groups']).origin(path(0))?.layer).toBe(base);
  });
  it('keeps the last replacement through a supplemental layer and a local replacement', () => {
    const make = (id: string, replace = false) => ({ replace, data: { entries: [{ id }] } });
    const layers = [make('a'), make('b', true), make('c')];
    expect(projectJsonLayers(layers).origin(['entries', '0', 'id'])?.layer).toBe(layers[1]);
    layers.push(make('d', true));
    expect(projectJsonLayers(layers).origin(['entries', '0', 'id'])?.layer).toBe(layers[3]);
    expect(projectJsonLayers([]).origin(['entries'])).toBeNull();
  });
});

describe('physical coordinates of displayed JSON fields', () => {
  const at = (i: number) => ['list', String(i), 'v'];
  it('maps both sides of an append and preserves the offset of a local clear directive', () => {
    const lower = sources({ list: [{ v: 1 }, { v: 2 }] });
    const local = { list: [{ v: 3 }] };
    expect(compositionPosition(local, lower, at(0))).toEqual({ source: lower.layers[0]!.source, path: at(0) });
    expect(compositionPosition(local, lower, at(2))).toEqual({ source: null, path: at(0) });
    const clearing = { list: ['core_clearArray', { v: 4 }] };
    expect(compositionPosition(clearing, lower, at(0))).toEqual({ source: null, path: at(1) });
    expect(compositionPosition(clearing, lower, at(1))).toBeNull();
    expect(compositionPosition(clearing, { ...lower, replace: true }, at(1))).toEqual({ source: null, path: at(1) });
    expect(compositionPosition(clearing, undefined, at(0))).toBeNull();
  });
  it('resolves exclusions and upstream replacements without inspecting unrelated data', () => {
    const lower = sources({ a: null }),
      local = { a: false, b: 0 };
    Object.defineProperty(local, 'unused', {
      enumerable: true,
      get() {
        throw new Error('unrelated');
      },
    });
    lower.excluded = ['a', 'b'];
    expect(compositionPosition(local, lower, ['a'])?.source).toBe(lower.layers[0]!.source);
    expect(compositionPosition(local, lower, ['b'])).toBeNull();
    lower.excluded = [];
    expect(compositionPosition(local, lower, ['a'])).toEqual({ source: null, path: ['a'] });
    expect(compositionPosition(local, lower, ['b'])).toEqual({ source: null, path: ['b'] });
    lower.layers[0]!.replace = true;
    expect(compositionPosition(local, lower, ['a'])?.source).toBe(lower.layers[0]!.source);
    expect(compositionPosition(local, lower, ['b'])).toBeNull();
  });
});
