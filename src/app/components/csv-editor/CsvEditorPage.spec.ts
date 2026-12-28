import type { CsvValidationRequest } from '@/shared/types';
import { csvEditorView } from '@/app/composables/csv-editor/tests/csv-editor-view';
import { csvTableIndex } from '@/test/fixtures/csv-row';
import { enableAutoUnmount, flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { defineComponent, h, onScopeDispose, ref, type Component } from 'vue';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import CsvEditorPage from './CsvEditorPage.vue';
import { NInput } from 'naive-ui/es/input';
import { NDropdown } from 'naive-ui/es/dropdown';
import { useWorkspaceCsvEditorHost } from '@/app/composables/use-workspace-csv-editor-host';
import { useCsvEditorStore } from '@/stores/csv-editor.store';
import { useProjectStore } from '@/stores/project.store';
import { useWorkspaceStore } from '@/stores/workspace.store';
import { navigateToModTable } from '@/orchestrators/workspace-navigation.orchestrator';
import { initializeSettingsStore } from '@/stores/settings.store';
import { createSettingsFixture } from '@/test/fixtures/settings';
import { sessionUpdateFixture } from '@/test/fixtures/write-result';
import { editorUiStubs } from '@/test/unit/ui-stubs';
import type { CsvTableIndex } from '@/shared/types';

enableAutoUnmount(afterEach);

const mocks = vi.hoisted(() => ({ query: vi.fn(), error: vi.fn(), history: vi.fn(), confirm: vi.fn() }));
vi.mock('@/services/file-history.service', () => ({ loadFileHistory: mocks.history }));
vi.mock('@/services/csv-table.service', () => ({
  queryTableIndex: mocks.query,
  queryCsvValidation: async (_session: string, request: CsvValidationRequest) => ({
    complete: false,
    entities: Object.fromEntries(request.entities.map(({ kind, id }) => [kind + ':' + id, {}])),
    sources: Object.fromEntries(request.sources.map((source) => [source, []])),
    files: {},
    classes: {},
  }),
  queryTableRows: vi.fn(),
  queryTableRowPreviewDataUrl: async () => '',
}));
vi.mock('@/services/source-catalog.service', () => ({ querySourceOptionCatalog: async () => [] }));
vi.mock('@/app/composables/use-app-feedback', () => ({
  useAppFeedback: () => ({ error: mocks.error, confirmWarning: mocks.confirm }),
}));
vi.mock('@/app/composables/use-workspace-shell-actions', () => ({ useWorkspaceShellActions: () => ({}) }));

let wrapper: VueWrapper;
const target = { sessionId: 'search-session', modRoot: 'M:/search', table: 'ships' as const };
function record(header = ['id', 'name', 'tags']): CsvTableIndex {
  return csvTableIndex([{ rowKey: 'row', isComment: false, data: { id: 'Alpha', name: '银河', tags: 'demo_bp' } }], {
    table: 'ships',
    header,
    totalRows: 1,
    baseVersions: [],
  });
}
beforeEach(() => {
  setActivePinia(createPinia());
  vi.clearAllMocks();
  initializeSettingsStore(createSettingsFixture({ editMode: 'plain' }));
  const update = sessionUpdateFixture(target.sessionId, target.modRoot);
  update.content.manifest.tableSummaries.ships.header = record().header;
  useWorkspaceStore().registerMod({ modRoot: target.modRoot, displayName: 'Search', version: '', status: 'ready' });
  useProjectStore().registerProjectManifest(update.content.manifest);
  useCsvEditorStore().initializeModTables({ ...target, manifest: update.content.manifest });
  navigateToModTable(target.modRoot, target.table);
  mocks.query.mockResolvedValue(record());
});
afterEach(() => wrapper?.unmount());
async function mountWorkspace(transitions = false, details: Component | boolean = true, editor: Component | boolean = true) {
  wrapper = mount(
    defineComponent({
      setup() {
        const host = useWorkspaceCsvEditorHost(() => null);
        return () =>
          host.target.value ? h(CsvEditorPage, { key: JSON.stringify(host.target.value), target: host.target.value, host }) : null;
      },
    }),
    {
      attachTo: document.body,
      global: {
        stubs: {
          ...editorUiStubs,
          'n-modal': { template: '<div><slot /></div>' },
          transition: !transitions,
          'n-input': NInput,
          CsvTableEditor: editor,
          CsvRowDetails: details,
        },
      },
    },
  );
  await flushPromises();
}
function stubScrollIntoView() {
  const previous = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollIntoView');
  Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', { value: vi.fn(), configurable: true });
  return () => {
    if (previous) Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', previous);
    else Reflect.deleteProperty(HTMLElement.prototype, 'scrollIntoView');
  };
}
describe('table workspace controls', () => {
  it('opens the requested physical field from a grid cell or row details only for the current business row', async () => {
    const editor = defineComponent({
      name: 'CsvTableEditor',
      emits: ['explain'],
      setup(_, { expose }) {
        expose({ selectedColumn: () => 'tags' });
        return () => h('div');
      },
    });
    await mountWorkspace(false, true, editor);
    const tables = useCsvEditorStore();
    tables.selectRowByKey(target, 'row');
    await flushPromises();
    const grid = wrapper.getComponent(editor);
    const page = wrapper.getComponent(CsvEditorPage);
    grid.vm.$emit('explain', 'name');
    await flushPromises();
    wrapper.getComponent({ name: 'CsvRowDetails' }).vm.$emit('explain');
    await flushPromises();
    const selection = {
      sessionId: target.sessionId,
      entry: { kind: 'table', rowKey: 'row', table: 'ships', id: 'Alpha', name: '银河' },
      columns: ['name', 'id', 'tags'],
    };
    expect(page.emitted('explain')).toEqual([[{ ...selection, column: 'name' }], [{ ...selection, column: 'tags' }]]);
    tables.selectRowByKey(target, null);
    await flushPromises();
    grid.vm.$emit('explain', 'name');
    await flushPromises();
    expect(page.emitted('explain')).toHaveLength(2);
  });
  it('cycles toolbar, grid and details including a collapsed detail panel and a rejected edit', async () => {
    const active = ref<HTMLInputElement>(),
      clearActiveCell = vi.fn();
    const table = defineComponent({
      setup(_, { expose }) {
        expose({
          clearActiveCell,
          focusGrid: () => {
            active.value!.focus();
            return true;
          },
        });
        return () => h('input', { ref: active });
      },
    });
    await mountWorkspace(false, true, table);
    const search = wrapper.get<HTMLInputElement>('.top-search-input input').element;
    const toggle = wrapper.get<HTMLButtonElement>('.csv-details-toggle').element;
    const details = wrapper.get('#csv-detail-panel').element;
    async function cycle(reverse = false) {
      document.activeElement!.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'F6', shiftKey: reverse, bubbles: true, cancelable: true }),
      );
      await flushPromises();
      return document.activeElement;
    }
    search.focus();
    expect(await cycle()).toBe(active.value);
    const dirty = ref(true),
      focus = vi.fn();
    const inputs = useCsvEditorStore().getTableInputs(target.modRoot, target.table);
    const remove = inputs.register({ key: 'cell', label: 'Name', dirty, commit: () => '请检查名称', cancel: vi.fn(), focus });
    expect(await cycle()).toBe(active.value);
    expect(clearActiveCell).not.toHaveBeenCalled();
    expect(focus).toHaveBeenCalledOnce();
    expect(mocks.error).toHaveBeenCalledOnce();
    remove();
    expect(await cycle()).toBe(details);
    expect(await cycle()).toBe(search);
    expect(await cycle(true)).toBe(details);
    expect(await cycle(true)).toBe(active.value);
    expect(await cycle(true)).toBe(search);
    toggle.click();
    await flushPromises();
    expect(await cycle(true)).toBe(toggle);
    expect(await cycle(true)).toBe(active.value);
    expect(await cycle()).toBe(toggle);
  });
  it('shows the origin of warnings without hiding a blocking column error', async () => {
    await mountWorkspace();
    const tables = useCsvEditorStore();
    tables.updateCellValue({ ...target, rowKey: 'row', column: 'name' }, '');
    await flushPromises();
    expect(wrapper.get('.editor-problem.error').text()).toContain('无法保存');
    expect(wrapper.get('.editor-problem.warning').text()).toContain('本次修改 · 第 1 行 / name');
    expect(mocks.error).not.toHaveBeenCalled();
  });
  // The change review must display and find the exact fixed names "Tags 标签" and "Hints 提示".
  // Keep the CSV keys separate so a label change can never rename columns in the saved file.
  it('reviews tag and hint edits by bilingual name and reveals the original CSV key', async () => {
    const data = { id: 'Alpha', name: '银河', tags: 'demo_bp', hints: 'CARRIER' };
    mocks.query.mockResolvedValue(csvTableIndex([{ rowKey: 'row', data, isComment: false }]));
    const restore = stubScrollIntoView();
    try {
      await mountWorkspace();
      const tables = useCsvEditorStore();
      const edits = [
        ['tags', 'Tags 标签', 'demo_bp', 'new_bp'],
        ['hints', 'Hints 提示', 'CARRIER', 'MODULE'],
      ] as const;
      for (const [column, , , value] of edits) tables.updateCellValue({ ...target, rowKey: 'row', column }, value);
      await flushPromises();
      await wrapper
        .findAll('button')
        .find((button) => button.text() === '查看修改')!
        .trigger('click');
      await flushPromises();
      const search = wrapper.get('[aria-label="查找表格修改"]');
      for (const [key, label, before, after] of edits) {
        await search.setValue(label);
        await flushPromises();
        const matches = wrapper.findAll('[role="option"]');
        expect(matches).toHaveLength(1);
        const parts = matches[0]!
          .text()
          .split('·')
          .map((part) => part.trim());
        expect(parts.slice(-2)).toEqual([label, before + ' → ' + after]);
        expect(wrapper.get('.dialog-text').text().split('\n')[0]).toBe(key);
      }
      expect(mocks.error).not.toHaveBeenCalled();
    } finally {
      restore();
    }
  });
  it('reviews pending input, finds the previous value and closes without changing history', async () => {
    await mountWorkspace();
    const tables = useCsvEditorStore(),
      pending = ref(false);
    const commit = vi.fn(() => {
      tables.updateCellValue({ ...target, rowKey: 'row', column: 'name' }, 'New name');
      pending.value = false;
      return null;
    });
    const release = tables
      .getTableInputs(target.modRoot, target.table)
      .register({ key: 'row/name', label: 'Name', dirty: pending, commit, cancel: vi.fn(), focus: vi.fn() });
    const restore = stubScrollIntoView();
    try {
      const review = wrapper.findAll('button').find((button) => button.text() === '查看修改')!;
      expect(review.element.disabled).toBe(true);
      pending.value = true;
      await wrapper.vm.$nextTick();
      expect(review.element.disabled).toBe(false);
      await review.trigger('click');
      await flushPromises();
      expect(commit).toHaveBeenCalledOnce();
      expect(wrapper.get('[role="option"]').text()).toContain('银河 → New name');
      const input = wrapper.get('[aria-label="查找表格修改"]');
      await input.setValue('银河 name');
      expect(wrapper.findAll('[role="option"]')).toHaveLength(1);
      await input.setValue('unknown');
      expect(wrapper.findAll('[role="option"]')).toHaveLength(0);
      await input.setValue('');
      await wrapper
        .findAll('button')
        .find((button) => button.text() === '新增')!
        .trigger('click');
      expect(wrapper.findAll('[role="option"]')).toHaveLength(0);
      wrapper.getComponent({ name: 'LocationDialog' }).vm.$emit('close');
      await flushPromises();
      expect(wrapper.find('[aria-label="查找表格修改"]').exists()).toBe(false);
      expect(tables.getCsvModState(target.modRoot)!.documents.ships.history.undoStack).toHaveLength(1);
      expect(mocks.error).not.toHaveBeenCalled();
    } finally {
      release();
      restore();
    }
  });
  it('describes the next history operation, its direction and the save scope', async () => {
    await mountWorkspace();
    const tables = useCsvEditorStore();
    const hint = (text: string) =>
      wrapper
        .findAll('button')
        .find((node) => node.text() === text)!
        .attributes('title');
    expect(hint('保存')).toContain('保存当前舰船表格 (Ctrl+S)');
    tables.updateCellValue({ ...target, rowKey: 'row', column: 'name' }, 'Next');
    await flushPromises();
    expect(hint('撤销')).toContain('Next → 银河');
    await tables.getTableEditor(target).undo();
    await flushPromises();
    expect(hint('重做')).toContain('银河 → Next');
    tables.updateRange(target, ['row'], ['name'], [['updated'], ['created']]);
    await flushPromises();
    expect(hint('撤销')).toBe('撤销新增 1 行，修改 2 个单元格');
    expect(hint('重做')).toBe('重做当前表格的编辑');
    tables.deleteRows(target, tables.getCsvModState(target.modRoot)!.documents.ships.rowOrder);
    await flushPromises();
    expect(hint('撤销')).toBe('撤销删除 2 行');
  });
  it('keeps focus on press and saves once per completed button activation', async () => {
    await mountWorkspace();
    const tables = useCsvEditorStore();
    const save = vi.spyOn(tables.getTableEditor(target), 'save').mockResolvedValue({ status: 'cancelled' });
    tables.addNewRow(target);
    await flushPromises();
    const button = wrapper.findAll('button').find((item) => item.text() === '保存')!;
    const input = wrapper.get<HTMLInputElement>('input').element;
    input.focus();
    for (const key of [2, 1, 0]) {
      const down = new PointerEvent('pointerdown', { button: key, bubbles: true, cancelable: true });
      button.element.dispatchEvent(down);
      expect(down.defaultPrevented).toBe(key === 0);
      button.element.dispatchEvent(new PointerEvent(key === 0 ? 'pointercancel' : 'pointerup', { button: key, bubbles: true }));
    }
    expect(document.activeElement).toBe(input);
    expect(save).not.toHaveBeenCalled();
    button.element.click();
    expect(save).toHaveBeenCalledOnce();
    await button.trigger('pointerdown');
    await button.trigger('pointerup');
    expect(save).toHaveBeenCalledOnce();
    await button.trigger('click');
    expect(save).toHaveBeenCalledTimes(2);
  });

  it.each(['undo', 'redo'] as const)(
    'continues selection %s into file history only after draft history is exhausted',
    async (direction) => {
      await mountWorkspace();
      const replay = vi.spyOn(useCsvEditorStore().getTableEditor(target), direction).mockResolvedValue(true);
      const table = wrapper.getComponent({ name: 'CsvTableEditor' });
      table.vm.$emit(direction);
      await flushPromises();
      expect(replay).toHaveBeenCalledOnce();
      expect(mocks.history).not.toHaveBeenCalled();
      expect(mocks.confirm).not.toHaveBeenCalled();

      replay.mockResolvedValueOnce(null);
      const entry = { id: 1, timestamp: 1, label: 'Save table', paths: [target.modRoot + '/data/hulls/ship_data.csv'] };
      mocks.history.mockResolvedValue({
        revision: 1,
        undoStack: direction === 'undo' ? [entry] : [],
        redoStack: direction === 'redo' ? [entry] : [],
      });
      table.vm.$emit(direction);
      await flushPromises();
      expect(replay).toHaveBeenCalledTimes(2);
      expect(mocks.history).toHaveBeenCalledExactlyOnceWith(target.sessionId, target.modRoot);
      expect(mocks.confirm).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ title: direction === 'undo' ? '撤销这次文件操作？' : '重做这次文件操作？' }),
      );
      expect(mocks.error).not.toHaveBeenCalled();
    },
  );

  it('retains registered raw input, selection and scroll when a detail transition is reversed', async () => {
    const commit = vi.fn(() => null),
      cancel = vi.fn();
    const details = defineComponent({
      setup() {
        const raw = ref('Pending input');
        onScopeDispose(
          useCsvEditorStore()
            .getTableInputs(target.modRoot, target.table)
            .register({
              key: 'row/name',
              label: 'Name',
              dirty: ref(true),
              commit,
              cancel,
              focus: vi.fn(),
            }),
        );
        return () =>
          h('input', {
            value: raw.value,
            onInput: (event: Event) => {
              raw.value = (event.target as HTMLInputElement).value;
            },
          });
      },
    });
    await mountWorkspace(true, details);
    const pane = wrapper.get('#csv-detail-panel'),
      field = pane.get<HTMLInputElement>('input');
    const tables = useCsvEditorStore();
    tables.selectRowByKey(target, 'row');
    pane.element.scrollTop = 73;
    field.element.focus();
    field.element.setSelectionRange(2, 7);
    const toggle = wrapper.get('[aria-controls="csv-detail-panel"]');
    await toggle.trigger('click');
    await toggle.trigger('click');
    await flushPromises();
    expect(wrapper.get('#csv-detail-panel').element).toBe(pane.element);
    expect(wrapper.get('#csv-detail-panel input').element).toBe(field.element);
    expect(field.element.value).toBe('Pending input');
    expect([field.element.selectionStart, field.element.selectionEnd]).toEqual([2, 7]);
    expect(document.activeElement).toBe(field.element);
    expect(pane.element.scrollTop).toBe(73);
    expect(csvEditorView(target).selectedRowKey).toBe('row');
    expect(tables.getTableInputs(target.modRoot, target.table).dirty.value).toBe(true);
    expect(commit).not.toHaveBeenCalled();
    expect(cancel).not.toHaveBeenCalled();
  });
  it('retains collapsed details during edits and opens them for a save rejection', async () => {
    await mountWorkspace();
    await wrapper.get('[aria-controls]').trigger('click');
    const problems = useCsvEditorStore().getTableProblems(target);
    problems.recordFailure(new Error('Save failure'));
    await flushPromises();
    expect(wrapper.get('[aria-controls]').attributes('aria-expanded')).toBe('false');
    problems.reveal();
    await flushPromises();
    expect(wrapper.get('[aria-controls]').attributes('aria-expanded')).toBe('true');
    expect(wrapper.get('[role="alert"]').text()).toContain('Save failure');
  });
  it('toggles the detail pane without replacing the table, selection or mounted detail pane', async () => {
    await mountWorkspace();
    const table = wrapper.getComponent({ name: 'CsvTableEditor' }).element;
    const pane = wrapper.getComponent({ name: 'CsvRowDetails' }).element;
    const tables = useCsvEditorStore();
    tables.selectRowByKey(target, 'row');
    await wrapper.get('[aria-controls="csv-detail-panel"]').trigger('click');
    expect(wrapper.get('[aria-controls]').attributes('aria-expanded')).toBe('false');
    expect(wrapper.getComponent({ name: 'CsvRowDetails' }).isVisible()).toBe(false);
    expect(wrapper.getComponent({ name: 'CsvTableEditor' }).element).toBe(table);
    expect(csvEditorView(target).selectedRowKey).toBe('row');
    await wrapper.get('[aria-controls]').trigger('click');
    expect(wrapper.get('[aria-controls]').attributes('aria-expanded')).toBe('true');
    expect(wrapper.getComponent({ name: 'CsvRowDetails' }).element).toBe(pane);
    expect(wrapper.getComponent({ name: 'CsvRowDetails' }).isVisible()).toBe(true);
  });

  it('retains the window-owned detail pane choice when the table page is reopened', async () => {
    const expanded = ref(true),
      shown = ref(true);
    wrapper = mount(
      defineComponent({
        setup() {
          const host = useWorkspaceCsvEditorHost(() => null);
          return () =>
            shown.value && host.target.value
              ? h(CsvEditorPage, {
                  target: host.target.value,
                  host,
                  key: JSON.stringify(host.target.value),
                  detailPaneExpanded: expanded.value,
                  'onUpdate:detailPaneExpanded': (value: boolean) => {
                    expanded.value = value;
                  },
                })
              : null;
        },
      }),
      { global: { stubs: { ...editorUiStubs, CsvTableEditor: true, CsvRowDetails: true } } },
    );
    await flushPromises();
    await wrapper.get('[aria-controls]').trigger('click');
    expect(expanded.value).toBe(false);
    shown.value = false;
    await flushPromises();
    shown.value = true;
    await flushPromises();
    expect(wrapper.get('[aria-controls]').attributes('aria-expanded')).toBe('false');
    await wrapper.get('[aria-controls]').trigger('click');
    expect(expanded.value).toBe(true);
  });

  // The fixed Tags label is visible in both the menu and the prompt. The actual search key stays lowercase.
  it('shows the declared fields and changes the search prompt while retaining the keyword', async () => {
    await mountWorkspace();
    const menu = wrapper.getComponent(NDropdown);
    expect(menu.props('options')!.map((option) => option.label)).toEqual(['ID/名称', 'ID', '名称', 'Tags 标签']);
    expect(menu.props('value')).toBe('id-name');
    await wrapper.get('input').setValue('Alpha');
    await flushPromises();
    for (const [field, label] of [
      ['id', 'ID'],
      ['name', '名称'],
      ['tags', 'Tags 标签'],
    ] as const) {
      menu.vm.$emit('select', field);
      await flushPromises();
      expect(csvEditorView(target).searchField).toBe(field);
      expect(csvEditorView(target).searchText).toBe('Alpha');
      expect(wrapper.getComponent(NInput).props('placeholder')).toBe(`搜索 ${label}`);
      expect(mocks.query).toHaveBeenLastCalledWith(
        target.sessionId,
        'ships',
        0,
        'Alpha',
        field,
        expect.any(AbortSignal),
        expect.objectContaining({ validationRows: expect.any(Array) }),
      );
    }
  });
  it('offers options from the authoritative header as it loads', async () => {
    const tables = useCsvEditorStore();
    tables.getCsvModState(target.modRoot)!.documents.ships.header = [];
    mocks.query.mockResolvedValue(record(['id']));
    await mountWorkspace();
    expect(
      wrapper
        .getComponent(NDropdown)
        .props('options')!
        .map((option) => option.label),
    ).toEqual(['ID/名称', 'ID']);
    expect(csvEditorView(target).currentHeader).toEqual(['id']);
  });
  it('binds input and search-field locking to the current editing target', async () => {
    await mountWorkspace();
    useCsvEditorStore().lockTable(target, 'identity-handoff');
    await flushPromises();
    expect((wrapper.get('input').element as HTMLInputElement).disabled).toBe(true);
    expect(wrapper.get('[aria-label="选择搜索项"]').attributes('disabled')).toBeDefined();
    expect(
      wrapper
        .getComponent(NDropdown)
        .props('options')!
        .every((option) => option.disabled),
    ).toBe(true);
    useCsvEditorStore().releaseTableLock('identity-handoff');
    await flushPromises();
    expect((wrapper.get('input').element as HTMLInputElement).disabled).toBe(false);
    expect(wrapper.get('[aria-label="选择搜索项"]').attributes('disabled')).toBeUndefined();
  });
  it('opens a checked menu, clears the keyword and releases the old menu when switching tables', async () => {
    await mountWorkspace();
    await wrapper.get('input').setValue('Alpha');
    await flushPromises();
    await wrapper.get('[aria-label="选择搜索项"]').trigger('click');
    await flushPromises();
    expect(document.querySelectorAll('.n-dropdown-menu .ui-control-icon')).toHaveLength(1);
    await wrapper.get('input').trigger('focus');
    await wrapper.get('.n-base-clear__clear').trigger('click');
    await flushPromises();
    expect(csvEditorView(target).searchText).toBe('');
    expect(csvEditorView(target).searchField).toBe('id-name');
    await wrapper.get('[aria-label="选择搜索项"]').trigger('click');
    await flushPromises();
    navigateToModTable(target.modRoot, 'weapons');
    await flushPromises();
    expect(document.querySelector('.n-dropdown-menu')).toBeNull();
  });
  it('keeps the keyword and focus when clearing cannot submit a table input', async () => {
    await mountWorkspace();
    await wrapper.get('input').setValue('Alpha');
    await flushPromises();
    const focus = vi.fn();
    useCsvEditorStore()
      .getTableInputs(target.modRoot, target.table)
      .register({ key: 'row/name', label: 'Name', dirty: ref(true), focus, cancel: vi.fn(), commit: () => 'Invalid' });
    await wrapper.get('input').trigger('focus');
    await wrapper.get('.n-base-clear__clear').trigger('click');
    await flushPromises();
    expect(csvEditorView(target).searchText).toBe('Alpha');
    expect(focus).toHaveBeenCalledOnce();
    expect(mocks.error).toHaveBeenCalledOnce();
  });
});
