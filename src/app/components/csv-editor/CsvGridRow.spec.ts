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
      row: csvDraftRow({ col: value }, 'key-0'),
      activity: { active: true, index: 0, hidden: false },
      columns: [{ column, gridColumn: 2, offsetPx: 16 }],
      sourceIndex: createCsvSourceIndex([source], new Map([['csv:weapons.id', options]])),
      selected: false,
      isDirty: () => false,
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
