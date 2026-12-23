import { describe, expect, it } from 'vitest';
import {
  hullmodColumns,
  hullmodListHeight,
  hullmodDescription,
  hullmodDesign,
  hullmodFilterOptions,
  hullmodMatches,
  hullmodRowState,
  sortHullmods,
  toggleHullmodFilter,
  visibleHullmod,
} from './variant-hullmods';
import type { JointVariantEntry, RowData } from '@/shared/types';
import type { VariantHullmod } from './variant-panel';
const source = { source: 'mod' as const, root: 'M:/mod', path: 'M:/mod/hull_mods.csv', relPath: 'hull_mods.csv' };
const entry = (id: string, data: RowData): JointVariantEntry => ({
  id,
  label: id,
  data,
  source,
  sourceVersion: { path: source.path, fingerprint: 'v' },
  resourceRefs: {},
  spec: null,
  specSource: null,
  specVersion: null,
  preview: null,
  projectile: null,
  primaryRole: null,
});
describe('original hullmod selector projection', () => {
  it('keeps whole rows while auxiliary controls change the available height', () => {
    expect(hullmodListHeight(708, 88, 55)).toBe(506);
    expect(hullmodListHeight(628, 116, 55)).toBe(398);
    expect(hullmodListHeight(708, 88, 140)).toBe(398);
  });
  it.each([
    [729, [300, 200, 100, 120]],
    [867, [353, 251, 117, 137]],
    [547, [238, 120, 60, 120]],
    [459, [150, 120, 60, 120]],
    [417, [148, 108, 60, 92]],
    [1187, [473, 371, 157, 177]],
  ])('distributes the original four columns in %s pixels', (width, expected) => {
    expect(hullmodColumns(width as number)).toEqual(expected);
    expect(hullmodColumns(width as number).reduce((sum, value) => sum + value, 9)).toBe(width);
  });
  it('normalizes original Common design, static hidden flags and deduplicated filter counts', () => {
    const rows = [
      entry('a', { uiTags: 'Flux, Flux, Weapons' }),
      entry('b', { 'tech/manufacturer': 'High Tech', uiTags: 'Flux' }),
      entry('c', { hidden: 'TRUE' }),
      entry('d', { hiddenEverywhere: 'true' }),
      entry('', {}),
    ];
    expect(rows.filter(visibleHullmod).map((value) => value.id)).toEqual(['a', 'b']);
    expect(hullmodDesign(rows[0]!)).toBe('Common');
    expect(hullmodFilterOptions(rows.slice(0, 2), 'tags')).toEqual([
      { value: 'Flux', label: 'Flux', count: 2 },
      { value: 'Weapons', label: 'Weapons', count: 1 },
    ]);
    expect(hullmodFilterOptions(rows.slice(0, 2), 'design').map((value) => value.value)).toEqual(['Common', 'High Tech']);
  });
  it('applies ordinary, modifier and whole-group selection including last item reset', () => {
    const options = ['Common', 'High Tech', 'Low Tech'].map((value) => ({ value, label: value, count: 1 }));
    expect(toggleHullmodFilter(null, options, 'High Tech', false)).toEqual(['High Tech']);
    expect(toggleHullmodFilter(['High Tech'], options, 'Common', true)).toEqual(['High Tech', 'Common']);
    expect(toggleHullmodFilter(['High Tech', 'Common'], options, 'High Tech', true)).toEqual(['Common']);
    expect(toggleHullmodFilter(['Common'], options, 'Common', true)).toBeNull();
    expect(toggleHullmodFilter(null, options, null, false)).toEqual([]);
    expect(toggleHullmodFilter([], options, null, false)).toBeNull();
    expect(hullmodMatches(entry('a', { uiTags: 'Flux,Weapons' }), ['Common'], ['Flux'])).toBe(true);
    expect(hullmodMatches(entry('a', { uiTags: 'Flux' }), ['High Tech'], null)).toBe(false);
    expect(hullmodMatches(entry('a', { uiTags: 'Flux' }), null, [])).toBe(false);
  });
  it('sorts current hull cost descending with stable equal costs and missing source at the end', () => {
    const rows = [
      entry('a', { cost_cruiser: '5' }),
      entry('b', { cost_cruiser: '20' }),
      entry('c', { cost_cruiser: '10' }),
      entry('d', { cost_cruiser: '20' }),
      entry('e', {}),
    ];
    expect(sortHullmods([...rows], 'cost', false, 'CRUISER', () => undefined).map((value) => value.id)).toEqual(['b', 'd', 'c', 'a', 'e']);
    expect(sortHullmods([...rows], 'cost', true, 'CRUISER', () => undefined).map((value) => value.id)).toEqual(['a', 'c', 'b', 'd', 'e']);
    expect(sortHullmods([...rows], 'name', false, 'CRUISER', () => undefined).map((value) => value.id)).toEqual(['e', 'd', 'c', 'b', 'a']);
  });
  it('reads the selected sort field once per entry and keeps installed ties stable', () => {
    const reads: string[] = [];
    const rows = ['first', 'second', 'third', 'fourth'].map((id) =>
      entry(id, {
        get cost_frigate() {
          reads.push(id);
          return id === 'third' ? '17' : '8';
        },
      }),
    );
    const sorted = sortHullmods([...rows], 'cost', false, 'FRIGATE', () => undefined);
    expect(sorted.map((entry) => entry.id)).toEqual(['third', 'first', 'second', 'fourth']);
    expect(reads).toEqual(['first', 'second', 'third', 'fourth']);
    reads.length = 0;
    const byStatus = sortHullmods([...rows], 'installed', false, 'FRIGATE', (id) => {
      reads.push(id);
      return id === 'fourth' ? { id, name: id, design: 'Common', cost: 0, category: 'normal', strengthened: false, icon: null } : undefined;
    });
    expect(byStatus.map((entry) => entry.id)).toEqual(['fourth', 'first', 'second', 'third']);
    expect(reads).toEqual(['first', 'second', 'third', 'fourth']);
  });
  it.each([
    ['DEFAULT', 2],
    ['FIGHTER', 2],
    ['FRIGATE', 5],
    ['DESTROYER', 10],
    ['CRUISER', 15],
    ['CAPITAL_SHIP', 25],
  ] as const)('orders and presents %s costs like the game', (size, cost) => {
    const row = entry('selection', { cost_frigate: '5', cost_dest: '0x1.4p3', cost_cruiser: '15', cost_capital: '25' });
    const other = entry('low', { cost_frigate: '1', cost_dest: '1', cost_cruiser: '1', cost_capital: '1' });
    expect(hullmodRowState(row, undefined, size, cost)).toMatchObject({ costText: String(cost), diagnostic: '' });
    expect(sortHullmods([other, row], 'cost', false, size, () => undefined)).toEqual(cost === 2 ? [other, row] : [row, other]);
  });
  it.each([
    ['1.5', 1],
    ['-1.9', -1],
    ['-.3', 0],
    ['2147483648', 2147483647],
    ['-2147483649', -2147483648],
    ['0x1.cp1', 3],
    ['1.5f', 1],
    ['NaN', 0],
    ['+Infinity', 2147483647],
    ['-Infinity', -2147483648],
    ['1e400', 2147483647],
    ['-0x1p9000', -2147483648],
    ['\t2.5 ', 2],
  ] as const)('shows the game integer for %s without normalizing the source', (raw, expected) => {
    const data = { cost_dest: raw };
    const row = entry('sample', data);
    const state = hullmodRowState(row, undefined, 'DESTROYER', expected);
    expect(state.costText).toBe(String(expected));
    expect(state.diagnostic).toContain(JSON.stringify(raw));
    expect(state.diagnostic).toContain('原版按 ' + expected + ' 点计算');
    expect(hullmodRowState(row, undefined, 'DESTROYER', expected - 1).diagnostic).toContain('超预算');
    expect(data.cost_dest).toBe(raw);
  });
  it.each(['', '1x', 'Inf', 'NaNf', '0xff', '\u00a01.5'])('keeps unreadable cost %s distinct from a free hullmod', (raw) => {
    const row = entry('invalid', { cost_frigate: raw });
    expect(hullmodRowState(row, undefined, 'FRIGATE', 10)).toMatchObject({ costText: '—', diagnostic: expect.stringContaining('invalid') });
  });
  it('uses the displayed integer for stable cost ordering', () => {
    const rows = ['1.1', '1.9', '2.2', '0.9', 'bad'].map((cost_dest) => entry(cost_dest, { cost_dest }));
    expect(sortHullmods(rows, 'cost', false, 'DESTROYER', () => undefined).map((row) => row.id)).toEqual([
      '2.2',
      '1.1',
      '1.9',
      '0.9',
      'bad',
    ]);
  });
  it('projects typed installation status, zero-cost membership and editable budget diagnostics', () => {
    const row = entry('a', { cost_cruiser: '20' });
    const mod: VariantHullmod = { id: 'a', name: 'a', design: 'Common', cost: 0, category: 's', strengthened: false, icon: null };
    expect(hullmodRowState(row, mod, 'CRUISER', 10)).toMatchObject({
      iconKey: 'checkmark_unlocked',
      color: '#cc99ff',
      costText: '—',
      diagnostic: '',
    });
    expect(hullmodRowState(row, { ...mod, category: 'builtin' }, 'CRUISER', 10)).toMatchObject({
      iconKey: 'checkmark_locked',
      iconColor: '#afafaf',
    });
    expect(hullmodRowState(row, undefined, 'CRUISER', 10)).toMatchObject({
      costColor: '#ff6400',
      costText: '20',
      diagnostic: expect.stringContaining('超预算'),
    });
    expect(hullmodRowState(entry('missing', {}), undefined, 'CRUISER', 10).diagnostic).toContain('missing');
  });
  it('retains static text, escaped percent, indexed script parameters and paragraph sequence', () => {
    const result = hullmodDescription('Boost %s then %s and %% plus %1$s');
    expect(result.runs.map((value) => value.text).join('')).toBe('Boost [脚本参数 1] then [脚本参数 2] and % plus [脚本参数 1]');
    expect(result.parameters).toBe(3);
    expect(
      hullmodDescription('%2$s then %s')
        .runs.map((value) => value.text)
        .join(''),
    ).toBe('[脚本参数 2] then [脚本参数 1]');
    expect(
      hullmodDescription('Next %s', 2)
        .runs.map((value) => value.text)
        .join(''),
    ).toBe('Next [脚本参数 3]');
    expect(hullmodDescription('<b>plain</b>').runs).toEqual([{ text: '<b>plain</b>' }]);
  });
});
