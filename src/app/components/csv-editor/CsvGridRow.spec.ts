import { mountCsvInputHost } from '@/test/unit/csv-input-host';
import { createPinia, setActivePinia } from 'pinia';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { initializeSettingsStore, useSettingsStore } from '@/stores/settings.store';
import { createSettingsFixture } from '@/test/fixtures/settings';
import { createCsvSourceIndex } from '@/domain/field-editor/csv-source-options';
import { csvDraftRow } from '@/test/fixtures/csv-row';
import type { CsvColumnControl } from '@/domain/schema/schema.types';
import type { CsvGridColumn } from '@/domain/csv-editor/csv-grid-model';
import type { ResourceRef } from '@/shared/types';
import { computed, nextTick, shallowReactive, shallowRef } from 'vue';
import type { CsvGridRowContext } from '@/app/composables/csv-editor/csv-editor-context';
import CsvGridBody from './CsvGridBody.vue';
import CsvGridRow from './CsvGridRow.vue';
import { editorUiStubs } from '@/test/unit/ui-stubs';
import type { VueWrapper } from '@vue/test-utils';

vi.mock('@/services/resource-media.service', () => ({
  resourceMediaDataUrl: vi.fn(() => 'data:image/png;base64,x'),
  subscribeResourceInvalidations: vi.fn(() => () => {}),
}));

vi.mock('@/app/composables/use-app-feedback', () => ({ useAppFeedback: () => ({ choose: vi.fn(), error: vi.fn() }) }));

let wrapper: VueWrapper | null = null;

afterEach(() => {
  wrapper?.unmount();
  wrapper = null;
});

const spriteRef: ResourceRef = { key: 'icon', source: 'mod', relPath: 'graphics/icon.png', ownerKind: 'weapon', ownerId: 'railgun' };

function mountRow(control: CsvColumnControl, value: string, source?: string) {
  const options = [{ label: 'Railgun', value: 'railgun', resourceRef: spriteRef, description: 'Kinetic' }];
  const column: CsvGridColumn = {
    className: `schema-col-${control}`,
    enumOptions: [],
    key: 'col',
    schema: control === 'text' ? null : { key: 'col', control, source },
    widthPx: 100,
  };
  const fixture = mountCsvInputHost(
    CsvGridRow,
    { global: { stubs: editorUiStubs } },
    {
      activity: { key: 'item:key-0', kind: 'item', item: csvDraftRow({ col: value }, 'key-0'), active: true, index: 0, hidden: false },
      grid: {
        columns: [{ column, gridColumn: 2, offsetPx: 16 }],
        sourceIndex: createCsvSourceIndex([source], new Map([['csv:weapons.id', options]])),
        selectedRows: new Set<string>(),
        selectedRowKey: null,
        isDirty: () => false,
      },
    },
  );
  wrapper = fixture.host;
  return fixture.surface;
}

describe('CsvGridRow', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    initializeSettingsStore(createSettingsFixture());
  });

  it('resolves only arriving rows and keeps retained cells tied to the live row and selection', async () => {
    const entry = (id: string, index: number) =>
      shallowReactive({ kind: 'item' as const, key: 'item:' + id, item: csvDraftRow({ col: id }, id), index, active: true, hidden: false });
    const first = entry('first', 0),
      second = entry('second', 1);
    const items = shallowRef([first]);
    const range = shallowRef(-1);
    const rangeForRow = vi.fn((index: number) => (range.value === index ? '0:0' : ''));
    const isDirty = vi.fn(() => false);
    const grid: CsvGridRowContext = {
      columns: [{ column: { className: '', enumOptions: [], key: 'col', schema: null, widthPx: 100 }, gridColumn: 2, offsetPx: 16 }],
      sourceIndex: createCsvSourceIndex([], new Map()),
      selectedRowKey: null,
      selectedRows: new Set(),
      rangeForRow,
      isDirty,
    };
    const entries = computed(() => items.value);
    const fixture = mountCsvInputHost(CsvGridBody, {}, { ...grid }, undefined, () => ({ entries }));
    wrapper = fixture.host;
    const cell = () => fixture.surface.get('[data-row-key="first"] [data-column-key="col"]');
    const anchor = cell().element;
    expect(rangeForRow.mock.calls).toEqual([[0]]);
    items.value = [first, second];
    await nextTick();
    expect(rangeForRow.mock.calls).toEqual([[0], [1]]);
    expect(isDirty).toHaveBeenCalledTimes(2);
    expect(cell().element).toBe(anchor);
    first.item = csvDraftRow({ col: 'updated' }, 'first');
    fixture.props.value.selectedRowKey = 'first';
    fixture.props.value.selectedColumn = 'col';
    await nextTick();
    expect(cell().text()).toBe('updated');
    expect(cell().classes()).toContain('csv-cell-selected');
    fixture.props.value.selectedRowKey = null;
    fixture.props.value.selectedRows = new Set(['second']);
    range.value = 1;
    await nextTick();
    expect(cell().attributes('aria-selected')).toBe('false');
    expect(fixture.surface.get('[data-row-key="second"]').classes()).toContain('selected');
    first.index = 1;
    second.index = 0;
    items.value = [second, first];
    await nextTick();
    expect(cell().element).toBe(anchor);
    expect(cell().classes()).toContain('csv-cell-in-range');
    expect(cell().attributes('aria-selected')).toBe('true');
    await cell().trigger('click');
    expect(fixture.surface.emitted('activate-cell')).toMatchObject([
      [{ rowKey: 'first', data: { col: 'updated' } }, { key: 'col' }, { type: 'click' }],
    ]);
  });

  it('renders the raw value in plain edit mode', () => {
    initializeSettingsStore(createSettingsFixture({ editMode: 'plain' }));
    const row = mountRow('text', 'railgun');
    expect(row.get('.csv-cell-value').text()).toBe('railgun');
    expect(row.find('.csv-cell-caret').exists()).toBe(false);
  });

  it('renders list controls as tags', () => {
    const row = mountRow('tags', 'a, b');
    const tags = row.findAll('.csv-cell-tag').map((node) => node.text());
    expect(tags).toEqual(['a', 'b']);
  });

  it('renders reference cells with the option label, caret and sprite', () => {
    const row = mountRow('reference', 'railgun', 'csv:weapons.id');
    expect(row.get('.csv-cell-value').text()).toBe('Railgun');
    expect(row.find('.csv-cell-caret').exists()).toBe(true);
    expect(row.find('.csv-cell-thumb').exists()).toBe(true);
  });

  it('renders the raw value with a caret for enum controls', () => {
    const row = mountRow('enum', 'SMALL');
    expect(row.get('.csv-cell-value').text()).toBe('SMALL');
    expect(row.find('.csv-cell-caret').exists()).toBe(true);
  });

  it('switches a mounted reference between the source preview and raw input', async () => {
    const row = mountRow('reference', 'railgun', 'csv:weapons.id');
    const anchor = row.get('[data-column-key="col"]').element;
    useSettingsStore().setEditMode('plain');
    await row.vm.$nextTick();
    expect(row.get('.csv-cell-value').text()).toBe('railgun');
    expect(row.find('[data-csv-picker]').exists()).toBe(false);
    expect(row.find('.csv-cell-thumb').exists()).toBe(false);
    useSettingsStore().setEditMode('smart');
    await row.vm.$nextTick();
    expect(row.get('[data-column-key="col"]').element).toBe(anchor);
    expect(row.get('.csv-cell-value').text()).toBe('Railgun');
    expect(row.get('.csv-cell-thumb').attributes('alt')).toBe('Railgun');
    expect(row.get('.csv-cell-thumb').attributes('src')).toBe('data:image/png;base64,x');
    await row.get('[data-csv-picker]').trigger('click');
    expect(row.emitted('activate-cell')).toMatchObject([[{ rowKey: 'key-0' }, { key: 'col' }, { type: 'click' }]]);
  });

  it('shows descriptions on matched list tags and retains the source text in plain mode', async () => {
    const row = mountRow('multi', 'railgun, other', 'csv:weapons.id');
    const tags = row.findAll('.csv-cell-tag');
    expect(tags.map((tag) => tag.text())).toEqual(['railgun', 'other']);
    expect(tags.map((tag) => tag.attributes('title'))).toEqual(['Kinetic', undefined]);
    useSettingsStore().setEditMode('plain');
    await row.vm.$nextTick();
    expect(row.get('.csv-cell-value').text()).toBe('railgun, other');
    expect(row.find('.csv-cell-tag').exists()).toBe(false);
  });
});
