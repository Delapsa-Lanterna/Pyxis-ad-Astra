import type { CsvValidationRequest } from '@/shared/types';
import type * as CsvTableServiceModule from '@/services/csv-table.service';
import type * as SourceCatalogServiceModule from '@/services/source-catalog.service';
import { useWorkspaceCsvEditorHost } from '@/app/composables/use-workspace-csv-editor-host';
import { useCsvEditorModel } from './use-csv-editor-model';
import { csvEditorView } from '@/app/composables/csv-editor/tests/csv-editor-view';
import type { AppFeedback } from '@/shared/types';
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { afterEach, beforeEach, describe, expect, it, vi, onTestFinished } from 'vitest';
import { useCsvTableViewModel } from './use-csv-table-view-model';
import { useCsvEditorStore } from '@/stores/csv-editor.store';
import { useWorkspaceStore } from '@/stores/workspace.store';
import { useProjectStore } from '@/stores/project.store';
import { initializeSettingsStore } from '@/stores/settings.store';
import { createSettingsFixture } from '@/test/fixtures/settings';
import { sessionUpdateFixture, savedWriteFixture } from '@/test/fixtures/write-result';
import { dispatchProjectChangeFixture, committedChangeFixture, closeProjectChangeFixture } from '@/test/unit/project-changes';
import { csvDraftRow, csvTableIndex } from '@/test/fixtures/csv-row';
import { deepClone } from '@/shared/lib/starsector';
import { ref } from 'vue';
import { pauseQueryReads } from '@/app/composables/use-query-read-owner';
import type { CsvDraftRow, CsvTableIndex, CsvTableRowsRead } from '@/shared/types';
const mocks = vi.hoisted(() => ({
  index: vi.fn<typeof CsvTableServiceModule.queryTableIndex>(),
  locate: vi.fn<(key: string) => void>(),
  rows: vi.fn<typeof CsvTableServiceModule.queryTableRows>(),
  error: vi.fn(),
  choose: vi.fn<AppFeedback['choose']>(),
  sources: vi.fn<typeof SourceCatalogServiceModule.querySourceOptionCatalog>(),
  sourceAffected: vi.fn(() => false),
  preview: vi.fn(async () => 'preview'),
  affected: vi.fn(() => false),
  validation: vi.fn<typeof CsvTableServiceModule.queryCsvValidation>(),
}));
vi.mock('@/services/csv-table.service', async (importOriginal) => ({
  ...(await importOriginal<typeof CsvTableServiceModule>()),
  queryTableIndex: mocks.index,
  queryCsvValidation: mocks.validation,
  queryTableRows: mocks.rows,
  queryTableRowPreviewDataUrl: mocks.preview,
  hasTableInvalidation: mocks.affected,
}));
vi.mock('@/orchestrators/project-sync.orchestrator', () => import('@/test/unit/project-changes'));
vi.mock('@/windows/current.window', () => ({ currentWindowLabel: () => 'peer' }));
vi.mock('@/services/source-catalog.service', () => ({
  querySourceOptionCatalog: mocks.sources,
  hasSourceInvalidation: mocks.sourceAffected,
}));
vi.mock('@/app/composables/use-app-feedback', () => ({ useAppFeedback: () => ({ error: mocks.error, choose: mocks.choose }) }));
const target = { sessionId: 'session', modRoot: 'M:/mod', table: 'ships' as const };
let wrapper: VueWrapper, rows: CsvDraftRow[];
const versions = [{ path: 'ships.csv', fingerprint: 'base' }];
function readRows(keys: string[]): CsvTableRowsRead {
  return { table: 'ships', baseVersions: versions, rows: keys.map((key) => rows[Number(key.slice(4))]!) };
}
function harness() {
  let vm!: ReturnType<typeof useCsvTableViewModel>;
  wrapper = mount({
    setup() {
      const host = useWorkspaceCsvEditorHost(() => null);
      vm = useCsvTableViewModel(useCsvEditorModel(host.target), host, mocks.locate);
      return () => null;
    },
  });
  return vm;
}
beforeEach(() => {
  vi.clearAllMocks();
  mocks.locate.mockImplementation((key) => useCsvEditorStore().selectRowByKey(target, key));
  mocks.sources.mockResolvedValue([]);
  mocks.sourceAffected.mockReturnValue(false);
  mocks.validation.mockImplementation(async (_session: string, request: CsvValidationRequest) => ({
    complete: false,
    entities: Object.fromEntries(request.entities.map(({ kind, id }) => [kind + ':' + id, {}])),
    sources: Object.fromEntries(request.sources.map((source) => [source, []])),
    files: {},
    classes: {},
  }));
  setActivePinia(createPinia());
  initializeSettingsStore(createSettingsFixture({ editMode: 'plain' }));
  const manifest = sessionUpdateFixture(target.sessionId, target.modRoot).content.manifest;
  manifest.tableSummaries.ships.header = ['id', 'name'];
  manifest.tableSummaries.ships.totalRows = 1000;
  useWorkspaceStore().registerMod({ modRoot: target.modRoot, displayName: 'Sample', version: '', status: 'ready' });
  useProjectStore().registerProjectManifest(manifest);
  useCsvEditorStore().initializeModTables({ ...target, manifest });
  useWorkspaceStore().activateModTable(target.modRoot);
  rows = Array.from({ length: 1000 }, (_, index) => csvDraftRow({ id: 'id-' + index, name: 'Name ' + index }, 'key-' + index));
  mocks.index.mockImplementation(async (_session: string, _table: string, count: number, search: string | null) => {
    const result = search ? rows.filter((row) => String(row.data.id).includes(search)) : rows;
    return csvTableIndex(result.slice(0, count), {
      totalRows: rows.length,
      validationRows: rows.map((row) => ({ rowKey: row.rowKey, isComment: row.isComment, data: { id: row.data.id! } })),
      rowKeys: result.map((row) => row.rowKey),
      header: ['id', 'name'],
      baseVersions: versions,
    });
  });
  mocks.rows.mockImplementation(async (_session: string, _table: string, keys: string[]) => readRows(keys));
});
afterEach(() => wrapper?.unmount());
describe('CSV index and keyed content owner', () => {
  it('shows the resumed index read after a cancelled window close', async () => {
    const releases: Array<() => void> = [];
    mocks.index.mockImplementation(
      () =>
        new Promise((resolve) => {
          releases.push(() => resolve(csvTableIndex(rows.slice(0, 2))));
        }),
    );
    const vm = harness();
    const resume = pauseQueryReads();
    onTestFinished(async () => {
      await resume();
      wrapper.unmount();
      releases.forEach((release) => release());
      await flushPromises();
    });
    await flushPromises();
    expect(vm.reading.value).toBe(false);
    await resume();
    await flushPromises();
    expect(releases).toHaveLength(2);
    expect(vm.reading.value).toBe(true);
    releases.forEach((release) => release());
    await flushPromises();
    expect(vm.reading.value).toBe(false);
  });
  it('exposes initial reading and ends it after failure and retry', async () => {
    let fail!: (error: Error) => void;
    mocks.index.mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          fail = reject;
        }),
    );
    const vm = harness();
    onTestFinished(async () => {
      wrapper.unmount();
      fail(new Error('Released read'));
      await flushPromises();
    });
    expect(vm.reading.value).toBe(true);
    fail(new Error('Index fixture'));
    await flushPromises();
    expect(vm.reading.value).toBe(false);
    expect(vm.readError.value).toContain('Index fixture');
    await vm.retryRead();
    expect(vm.readError.value).toBe('');
    expect(vm.gridModel.value.rowKeys).toHaveLength(1000);
    expect(mocks.index).toHaveBeenCalledTimes(2);
    expect(mocks.rows).not.toHaveBeenCalled();
  });
  it('preserves drafts and raw inputs while a failed viewport is retried', async () => {
    const vm = harness();
    await flushPromises();
    const tables = useCsvEditorStore(),
      inputs = tables.getTableInputs(target.modRoot, target.table);
    tables.updateCellValue({ ...target, rowKey: 'key-0', column: 'name' }, 'Local draft');
    const cancel = vi.fn(),
      commit = vi.fn(),
      dirty = ref(true);
    const release = inputs.register({ key: 'key-0/name', label: 'Name', dirty, cancel, commit, focus: vi.fn() });
    onTestFinished(() => {
      release();
    });
    const history = deepClone(tables.getCsvModState(target.modRoot)!.documents.ships.history);
    mocks.rows.mockRejectedValueOnce(new Error('Viewport fixture'));
    await vm.loadTableWindow(600, 20);
    expect(vm.readError.value).toContain('Viewport fixture');
    await vm.loadTableWindow(700, 20);
    let finish!: (value: CsvTableRowsRead) => void;
    mocks.rows.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const work = vm.retryRead();
    onTestFinished(async () => {
      wrapper.unmount();
      finish?.(readRows([]));
      await work;
    });
    await flushPromises();
    expect(vm.reading.value).toBe(true);
    expect(vm.model.view.rowsByKey['key-0']!.data.name).toBe('Local draft');
    finish(readRows(rows.slice(600, 620).map((row) => row.rowKey)));
    await work;
    expect(vm.reading.value).toBe(false);
    expect(vm.readError.value).toBe('');
    expect(vm.model.view.rowsByKey['key-600']).toBeDefined();
    expect(vm.model.view.rowsByKey['key-0']!.data.name).toBe('Local draft');
    expect(tables.getCsvModState(target.modRoot)!.documents.ships.history).toEqual(history);
    expect(dirty.value).toBe(true);
    expect(cancel).not.toHaveBeenCalled();
    expect(commit).not.toHaveBeenCalled();
  });
  it('reloads an own-table token catalog only when its column values change', async () => {
    mocks.index.mockResolvedValue(
      csvTableIndex([csvDraftRow({ id: 'one', name: 'First', tags: 'token' }, 'key-0')], { header: ['id', 'name', 'tags'] }),
    );
    mocks.sources.mockResolvedValue([
      { origin: 'mod', options: [{ label: 'Token', value: 'token', description: null, resourceRef: null, origin: 'mod' }] },
    ]);
    harness();
    await flushPromises();
    const calls = mocks.sources.mock.calls.length;
    const event = committedChangeFixture(savedWriteFixture(), target.sessionId, target.modRoot);
    event.result.sessionUpdates[0]!.content.invalidation.resources = [{ source: 'mod', relPath: 'ships.csv' }];
    mocks.affected.mockReturnValue(true);
    mocks.sourceAffected.mockReturnValue(true);
    mocks.index.mockResolvedValue(
      csvTableIndex([csvDraftRow({ id: 'one', name: 'Changed', tags: 'token' }, 'key-0')], {
        header: ['id', 'name', 'tags'],
        baseVersions: [{ path: 'ships.csv', fingerprint: 'second' }],
      }),
    );
    await dispatchProjectChangeFixture({ ...event, reason: 'refresh' });
    expect(mocks.sources).toHaveBeenCalledTimes(calls);
    mocks.index.mockResolvedValue(
      csvTableIndex([csvDraftRow({ id: 'one', name: 'Changed', tags: 'new-token' }, 'key-0')], {
        header: ['id', 'name', 'tags'],
        baseVersions: [{ path: 'ships.csv', fingerprint: 'third' }],
      }),
    );
    await dispatchProjectChangeFixture({ ...event, reason: 'refresh' });
    expect(mocks.sources.mock.calls.length).toBeGreaterThan(calls);
  });
  it.each(['', 'loadout'])('refreshes a variant label once per ship rename with codex ID "%s"', async (value) => {
    const source = 'csv:variants.variantId';
    let name = 'First';
    mocks.index.mockImplementation(async () =>
      csvTableIndex([csvDraftRow({ id: 'one', name, tags: 'token', 'codex variant id': value }, 'key-0')], {
        baseVersions: [{ path: 'ships.csv', fingerprint: name }],
      }),
    );
    mocks.sources.mockImplementation(async (_session, key) =>
      key === source
        ? [
            {
              origin: 'mod',
              options: [{ label: name + ' (Scout)', value: 'loadout', description: null, resourceRef: null, origin: 'mod' }],
            },
          ]
        : [],
    );
    const vm = harness();
    await flushPromises();
    const label = () => vm.sourceIndex.value.valueIndexBySource.get(source)?.get('loadout')?.option.label;
    expect(label()).toBe('First (Scout)');
    const event = committedChangeFixture(savedWriteFixture(), target.sessionId, target.modRoot);
    event.result.sessionUpdates[0]!.content.invalidation.resources = [{ source: 'mod', relPath: 'ships.csv' }];
    mocks.affected.mockReturnValue(true);
    mocks.sourceAffected.mockReturnValue(true);
    for (const next of ['Second', 'First']) {
      mocks.index.mockClear();
      mocks.sources.mockClear();
      name = next;
      await dispatchProjectChangeFixture({ ...event, reason: 'refresh' });
      expect(mocks.index).toHaveBeenCalledTimes(1);
      expect(mocks.sources).toHaveBeenCalledExactlyOnceWith('session', source, expect.any(AbortSignal));
      expect(label()).toBe(next + ' (Scout)');
      expect(vm.model.view.rowsByKey['key-0']?.data).toMatchObject({ name: next, tags: 'token', 'codex variant id': value });
    }
  });
  it('retains the column and source index when a refreshed catalog has equal options', async () => {
    mocks.index.mockResolvedValue(csvTableIndex([csvDraftRow({ 'system id': 'sample' }, 'key-0')], { header: ['system id'] }));
    mocks.sources.mockResolvedValue([
      { origin: 'mod', options: [{ label: 'Sample', value: 'sample', description: null, resourceRef: null, origin: 'mod' }] },
    ]);
    const vm = harness();
    await flushPromises();
    const columns = vm.effectiveColumns.value,
      source = vm.sourceIndex.value;
    mocks.sourceAffected.mockReturnValue(true);
    await dispatchProjectChangeFixture({
      ...committedChangeFixture(savedWriteFixture(), target.sessionId, target.modRoot),
      reason: 'refresh',
    });
    expect(mocks.sources).toHaveBeenCalledTimes(2);
    expect(vm.effectiveColumns.value).toBe(columns);
    expect(vm.sourceIndex.value).toBe(source);
  });
  it('reuses validation for metadata and CSV value updates and reloads it once for a spec dependency', async () => {
    rows = rows.slice(0, 2);
    harness();
    await flushPromises();
    expect(mocks.validation).toHaveBeenCalledTimes(1);
    const event = committedChangeFixture(savedWriteFixture(), target.sessionId, target.modRoot);
    await dispatchProjectChangeFixture({ ...event, reason: 'refresh' });
    expect(mocks.validation).toHaveBeenCalledTimes(1);
    rows[0]!.data.name = 'External';
    mocks.index.mockResolvedValueOnce(
      csvTableIndex(rows, { header: ['id', 'name'], baseVersions: [{ path: 'ships.csv', fingerprint: 'updated' }] }),
    );
    mocks.affected.mockReturnValueOnce(true);
    await dispatchProjectChangeFixture({ ...event, reason: 'refresh' });
    await flushPromises();
    expect(useCsvEditorStore().getCsvModState(target.modRoot)?.documents.ships.rows['key-0']?.data.name).toBe('External');
    expect(mocks.validation).toHaveBeenCalledTimes(1);
    event.result.sessionUpdates[0]!.content.invalidation.entities = [{ kind: 'ship', id: 'id-0' }];
    event.result.sessionUpdates[0]!.content.invalidation.resources = [{ source: 'mod', relPath: 'data/hulls/sample.ship' }];
    await dispatchProjectChangeFixture({ ...event, reason: 'refresh' });
    expect(mocks.validation).toHaveBeenCalledTimes(2);
  });
  it('accepts a clean external baseline and releases the prior redo history', async () => {
    harness();
    await flushPromises();
    const tables = useCsvEditorStore(),
      state = tables.getCsvModState(target.modRoot)!,
      document = state.documents.ships;
    tables.updateCellValue({ ...target, rowKey: 'key-0', column: 'name' }, 'Local');
    tables.getTableEditor(target);
    await tables.getTableEditor(target).undo();
    expect(document.history.redoStack).toHaveLength(1);
    mocks.index.mockResolvedValueOnce(
      csvTableIndex([csvDraftRow({ id: 'changed', name: 'External' }, 'key-0')], {
        baseVersions: [{ path: 'ships.csv', fingerprint: 'external' }],
      }),
    );
    mocks.affected.mockReturnValueOnce(true);
    const event = committedChangeFixture(savedWriteFixture(), target.sessionId, target.modRoot);
    await dispatchProjectChangeFixture({ ...event, reason: 'refresh' });
    expect(document.rows['key-0']?.data.name).toBe('External');
    expect(document.baseVersions[0]?.fingerprint).toBe('external');
    expect(document.history.redoStack).toEqual([]);
    expect(document.externalUpdatePending).toBe(false);
  });
  it.each(['refresh', 'save'] as const)('stages a foreign %s while retaining row order, baseline and history', async (reason) => {
    rows = rows.slice(0, 2);
    harness();
    await flushPromises();
    const tables = useCsvEditorStore(),
      document = tables.getCsvModState(target.modRoot)!.documents.ships;
    tables.moveRows(target, ['key-1'], 0);
    const history = deepClone(document.history);
    rows.push(csvDraftRow({ id: 'added', name: 'Added' }, 'key-2'));
    mocks.index.mockResolvedValueOnce(csvTableIndex(rows, { baseVersions: [{ path: 'ships.csv', fingerprint: 'external' }] }));
    mocks.affected.mockReturnValueOnce(true);
    const event = committedChangeFixture(savedWriteFixture(), target.sessionId, target.modRoot);
    await dispatchProjectChangeFixture({ ...event, reason, originWindowLabel: 'external' });
    expect(document.baselineRowOrder).toEqual(['key-0', 'key-1']);
    expect(document.rowOrder).toEqual(['key-1', 'key-0']);
    expect(document.baseVersions).toEqual(versions);
    expect(document.dirty).toEqual({});
    expect(document.history).toEqual(history);
    expect(document.externalUpdatePending).toBe(true);
  });
  it('stages an external version while preserving an unfinished raw input', async () => {
    harness();
    await flushPromises();
    const tables = useCsvEditorStore(),
      document = tables.getCsvModState(target.modRoot)!.documents.ships;
    const dirty = ref(true),
      cancel = vi.fn();
    const release = tables
      .getTableInputs(target.modRoot, target.table)
      .register({ key: 'key-0/name', label: 'Name', dirty, cancel, commit: () => null, focus: vi.fn() });
    try {
      mocks.index.mockResolvedValueOnce(
        csvTableIndex(rows.slice(0, 2), { baseVersions: [{ path: 'ships.csv', fingerprint: 'external' }] }),
      );
      mocks.affected.mockReturnValueOnce(true);
      const event = committedChangeFixture(savedWriteFixture(), target.sessionId, target.modRoot);
      await dispatchProjectChangeFixture({ ...event, reason: 'refresh' });
      expect(document.externalUpdatePending).toBe(true);
      expect(document.baseVersions).toEqual(versions);
      expect(dirty.value).toBe(true);
      expect(cancel).not.toHaveBeenCalled();
    } finally {
      release();
    }
  });
  it.each(['resolve', 'reject'] as const)('ends an external index %s when the view is released', async (completion) => {
    harness();
    await flushPromises();
    let finish!: (index: CsvTableIndex) => void, fail!: (error: Error) => void;
    mocks.index.mockImplementationOnce(
      () =>
        new Promise((resolve, reject) => {
          finish = resolve;
          fail = reject;
        }),
    );
    mocks.affected.mockReturnValueOnce(true);
    const event = committedChangeFixture(savedWriteFixture(), target.sessionId, target.modRoot);
    const delivered = dispatchProjectChangeFixture({ ...event, reason: 'refresh' });
    await flushPromises();
    wrapper.unmount();
    await delivered;
    if (completion === 'resolve') finish(csvTableIndex([], { baseVersions: [{ path: 'ships.csv', fingerprint: 'late' }] }));
    else fail(new Error('Late refresh'));
    await flushPromises();
    expect(useCsvEditorStore().getCsvModState(target.modRoot)!.documents.ships.baseVersions).toEqual(versions);
    expect(mocks.error).not.toHaveBeenCalled();
  });
  it.each(['key-900/name', 'key-900'])('locates the hidden unloaded target %s and preserves drafts', async (path) => {
    const vm = harness();
    await flushPromises();
    useCsvEditorStore().updateCellValue({ ...target, rowKey: 'key-0', column: 'name' }, 'Local');
    await vm.setSearchText('id-0');
    await flushPromises();
    expect(await vm.locateProblem({ code: 'csv.relation', severity: 'warning', path, message: 'Sample' })).toEqual({
      rowKey: 'key-900',
      column: path.endsWith('/name') ? 'name' : undefined,
    });
    await flushPromises();
    expect(vm.model.view.searchText).toBe('');
    expect(vm.model.view.rowsByKey['key-900']!.data.id).toBe('id-900');
    expect(vm.model.view.rowsByKey['key-0']!.data.name).toBe('Local');
  });
  it('searches sparse drafts including added, removed and moved rows without saving', async () => {
    const vm = harness();
    await flushPromises();
    const tables = useCsvEditorStore(),
      document = tables.getCsvModState(target.modRoot)!.documents.ships;
    tables.updateCellValue({ ...target, rowKey: 'key-0', column: 'id' }, 'local');
    tables.updateCellValue({ ...target, rowKey: 'key-1', column: 'id' }, 'local');
    tables.deleteRows(target, ['key-2']);
    const created = tables.addNewRow(target)!.rowKey;
    tables.updateCellValue({ ...target, rowKey: created, column: 'id' }, 'local');
    tables.moveRows(target, [created], 0);
    const order = [...document.rowOrder],
      dirty = deepClone(document.dirty);
    mocks.index.mockClear();
    mocks.rows.mockClear();
    await vm.setSearchText('local');
    await flushPromises();
    expect(vm.gridModel.value.rowKeys).toEqual([created, 'key-0', 'key-1']);
    expect(document.rowOrder).toEqual(order);
    expect(document.dirty).toEqual(dirty);
    expect(mocks.choose).not.toHaveBeenCalled();
    expect(mocks.index).toHaveBeenCalledExactlyOnceWith(
      'session',
      'ships',
      0,
      'local',
      'id-name',
      expect.any(AbortSignal),
      expect.objectContaining({ validationRows: document.validationRows }),
    );
    expect(mocks.rows).not.toHaveBeenCalled();
    await vm.setSearchText('id-');
    await flushPromises();
    expect(vm.gridModel.value.rowKeys).not.toContain('key-0');
    expect(vm.gridModel.value.rowKeys).not.toContain('key-2');
    await vm.setSearchText('');
    await flushPromises();
    expect(vm.gridModel.value.rowKeys).toEqual(order);
    expect(document.dirty).toEqual(dirty);
  });
  it('keeps the selected rows after edits, save acceptance and returning to the page', async () => {
    let vm = harness();
    await flushPromises();
    await vm.setSearchText('id-0');
    await flushPromises();
    const tables = useCsvEditorStore();
    mocks.index.mockClear();
    tables.updateCellValue({ ...target, rowKey: 'key-0', column: 'id' }, 'edited');
    tables.updateCellValue({ ...target, rowKey: 'key-1', column: 'id' }, 'id-0');
    await flushPromises();
    expect(vm.gridModel.value.rowKeys).toEqual(['key-0']);
    expect(mocks.index).not.toHaveBeenCalled();
    rows[0]!.data.id = 'edited';
    mocks.affected.mockReturnValueOnce(true);
    await dispatchProjectChangeFixture(committedChangeFixture(savedWriteFixture(), target.sessionId, target.modRoot));
    expect(vm.gridModel.value.rowKeys).toEqual(['key-0']);
    wrapper.unmount();
    vm = harness();
    await flushPromises();
    expect(vm.gridModel.value.rowKeys).toEqual(['key-0']);
    await vm.setSearchText('id-0');
    await flushPromises();
    expect(vm.gridModel.value.rowKeys).toEqual(['key-1']);
  });
  it('accepts added and removed identities if the table changed during a filtered read', async () => {
    const vm = harness();
    await flushPromises();
    const document = useCsvEditorStore().getCsvModState(target.modRoot)!.documents.ships;
    const added = csvDraftRow({ id: 'new-match' }, 'new');
    mocks.index.mockResolvedValueOnce(
      csvTableIndex([], {
        header: ['id', 'name'],
        rowKeys: ['new'],
        totalRows: 2,
        validationRows: [rows[1]!, added],
        baseVersions: [{ path: 'ships.csv', fingerprint: 'updated' }],
      }),
    );
    await vm.setSearchText('match');
    await flushPromises();
    expect(document.queryRowKeys).toEqual(['new']);
    expect(document.rowOrder).toEqual(['key-1', 'new']);
    expect(document.baselineRowOrder).toEqual(document.rowOrder);
    expect(document.rows['key-0']).toBeUndefined();
    expect(document.totalRowCount).toBe(2);
  });
  it('binds search membership to the draft captured before its query completes', async () => {
    const vm = harness();
    await flushPromises();
    let finish!: (value: CsvTableIndex) => void;
    mocks.index.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    await vm.setSearchText('id-0');
    await flushPromises();
    useCsvEditorStore().updateCellValue({ ...target, rowKey: 'key-0', column: 'id' }, 'later');
    finish(csvTableIndex([], { rowKeys: ['key-0'], validationRows: rows, header: ['id', 'name'], baseVersions: versions }));
    await flushPromises();
    expect(vm.gridModel.value.rowKeys).toEqual(['key-0']);
    expect(vm.gridModel.value.rowsByKey['key-0']!.data.id).toBe('later');
  });
  it.each(['own', 'other', 'foreign', 'merged', 'filtered', 'undo'] as const)(
    'lends the validation projection only to the owning unfiltered save: %s',
    async (kind) => {
      const vm = harness();
      await flushPromises();
      if (kind === 'filtered') {
        await vm.setSearchText('id-0');
        await flushPromises();
      }
      const document = useCsvEditorStore().getCsvModState(target.modRoot)!.documents.ships;
      const previous = document.validationRows;
      document.pendingIndex = { requestId: 'local', reuse: kind !== 'merged' };
      mocks.affected.mockReturnValueOnce(true);
      mocks.index.mockClear();
      const event = committedChangeFixture(savedWriteFixture(), target.sessionId, target.modRoot);
      event.result.requestId = kind === 'other' ? 'other' : 'local';
      if (kind === 'foreign') event.originWindowLabel = 'another';
      if (kind === 'undo') event.reason = 'undo';
      await dispatchProjectChangeFixture(event);
      expect(mocks.index).toHaveBeenCalledTimes(1);
      const origin = mocks.index.mock.calls[0]![6];
      if (kind === 'own') {
        expect(origin).toMatchObject({ baseVersions: versions, header: ['id', 'name'] });
        expect(origin && 'validationRows' in origin && origin.validationRows).toBe(previous);
      } else expect(origin).toBeUndefined();
      expect(document.pendingIndex).toBeNull();
    },
  );
  it('refreshes only protected off-screen records when a queued save was merged onto another version', async () => {
    const vm = harness();
    await flushPromises();
    await vm.loadTableWindow(0, 2);
    const store = useCsvEditorStore(),
      state = store.getCsvModState(target.modRoot)!,
      document = state.documents.ships;
    const update = (index: number, value: string) => store.updateCellValue({ ...target, rowKey: 'key-' + index, column: 'name' }, value);
    update(171, 'Typing');
    update(172, 'Redo');
    const editor = store.getTableEditor(target);
    await editor.undo();
    store.selectRowByKey(target, 'key-173');
    store.setActiveCell({ ...target, rowKey: 'key-174', column: 'name' }, target.modRoot);
    for (let i = 170; i <= 174; i++) rows[i]!.data.custom = 'peer-' + i;
    document.pendingIndex = { requestId: 'merged', reuse: false };
    const event = committedChangeFixture(savedWriteFixture(), target.sessionId, target.modRoot);
    event.result.requestId = 'merged';
    mocks.affected.mockReturnValueOnce(true);
    mocks.rows.mockClear();
    await dispatchProjectChangeFixture(event);
    expect(mocks.rows.mock.calls.map((call) => call[2])).toEqual([['key-171', 'key-172', 'key-173', 'key-174']]);
    expect(document.rows['key-170']).toBeUndefined();
    expect(document.baselineRows['key-170']).toBeUndefined();
    expect(document.rows['key-171']!.data).toMatchObject({ name: 'Typing', custom: 'peer-171' });
    expect(document.baselineRows['key-171']!.data).toMatchObject({ name: 'Name 171', custom: 'peer-171' });
    expect(document.dirty).toEqual({ 'key-171': { action: 'upsert', cells: { name: 'Typing' } } });
    expect(document.rows['key-173']!.data.custom).toBe('peer-173');
    expect(document.rows['key-174']!.data.custom).toBe('peer-174');
    expect(state.selectedRowKey).toBe('key-173');
    expect(state.editing?.rowKey).toBe('key-174');
    await editor.redo();
    expect(document.rows['key-172']!.data).toMatchObject({ name: 'Redo', custom: 'peer-172' });
    await vm.loadTableWindow(170, 5);
    expect(mocks.rows.mock.calls[1]![2]).toEqual(['key-170']);
    expect(document.rows['key-170']!.data.custom).toBe('peer-170');
  });
  it('keeps the current input and prior baseline if an off-screen read sees a still newer version', async () => {
    const vm = harness();
    await flushPromises();
    await vm.loadTableWindow(0, 2);
    const store = useCsvEditorStore(),
      document = store.getCsvModState(target.modRoot)!.documents.ships;
    store.updateCellValue({ ...target, rowKey: 'key-99', column: 'name' }, 'Typing');
    const original = document.validationRows;
    const event = committedChangeFixture(savedWriteFixture(), target.sessionId, target.modRoot);
    document.pendingIndex = { requestId: 'merged', reuse: false };
    mocks.affected.mockReturnValueOnce(true);
    mocks.rows.mockResolvedValueOnce({ ...readRows(['key-99']), baseVersions: [{ path: 'ships.csv', fingerprint: 'next' }] });
    await expect(dispatchProjectChangeFixture(event)).rejects.toMatchObject({ code: 'csv.external_update' });
    expect(document.validationRows).toBe(original);
    expect(document.baselineRows['key-99']!.data.name).toBe('Name 99');
    expect(document.rows['key-99']!.data.name).toBe('Typing');
    expect(document.pendingIndex).toEqual({ requestId: 'merged', reuse: false });
  });
  it('includes a second off-screen edit made while protected rows are loading', async () => {
    const vm = harness();
    await flushPromises();
    await vm.loadTableWindow(0, 2);
    const store = useCsvEditorStore(),
      document = store.getCsvModState(target.modRoot)!.documents.ships;
    store.updateCellValue({ ...target, rowKey: 'key-80', column: 'name' }, 'First');
    document.pendingIndex = { requestId: 'merged', reuse: false };
    mocks.affected.mockReturnValueOnce(true);
    mocks.rows.mockClear();
    mocks.rows.mockImplementationOnce(async (_session, _table, keys) => {
      store.updateCellValue({ ...target, rowKey: 'key-81', column: 'name' }, 'Second');
      rows[81]!.data.custom = 'another';
      return readRows(keys);
    });
    await dispatchProjectChangeFixture(committedChangeFixture(savedWriteFixture(), target.sessionId, target.modRoot));
    expect(mocks.rows.mock.calls.map((call) => call[2])).toEqual([['key-80'], ['key-81']]);
    expect(document.rows['key-80']!.data.name).toBe('First');
    expect(document.rows['key-81']!.data).toMatchObject({ name: 'Second', custom: 'another' });
    expect(document.baselineRows['key-81']!.data).toMatchObject({ name: 'Name 81', custom: 'another' });
  });
  it('accepts its saved index once and completes saving without a second viewport read', async () => {
    const vm = harness();
    await flushPromises();
    const store = useCsvEditorStore();
    store.setSaving(target, true);
    mocks.index.mockClear();
    mocks.rows.mockClear();
    mocks.affected.mockReturnValueOnce(true);
    await dispatchProjectChangeFixture(committedChangeFixture(savedWriteFixture(), target.sessionId, target.modRoot));
    store.setSaving(target, false);
    await flushPromises();
    expect(mocks.index).toHaveBeenCalledTimes(1);
    expect(mocks.rows).toHaveBeenCalledTimes(0);
    expect(vm.gridModel.value.rowKeys).toHaveLength(1000);
  });
  it('repeats grid location even when the target row is already selected', async () => {
    harness();
    await flushPromises();
    const workspace = useWorkspaceStore();
    for (let count = 1; count <= 2; count++) {
      workspace.entityLocation = { ...target, kind: 'table', id: 'id-0', rowKey: 'key-0' };
      await flushPromises();
      expect(mocks.locate).toHaveBeenCalledTimes(count);
      expect(mocks.locate).toHaveBeenLastCalledWith('key-0');
      expect(workspace.entityLocation).toBeNull();
    }
    expect(mocks.rows).not.toHaveBeenCalled();
  });
  it('preserves the column when a reference points into an unloaded row', async () => {
    harness();
    await flushPromises();
    useWorkspaceStore().entityLocation = { ...target, kind: 'table', id: 'id-900', rowKey: 'key-900', field: 'name' };
    await flushPromises();
    expect(mocks.locate).toHaveBeenCalledExactlyOnceWith('key-900', 'name');
    expect(useWorkspaceStore().entityLocation).toBeNull();
  });
  it('locates an unloaded exact row and keeps an existing draft', async () => {
    harness();
    await flushPromises();
    useCsvEditorStore().updateCellValue({ ...target, rowKey: 'key-0', column: 'name' }, 'Local');
    useWorkspaceStore().entityLocation = { ...target, kind: 'table', id: 'id-900', rowKey: 'key-900' };
    await flushPromises();
    expect(mocks.rows).toHaveBeenCalledWith('session', 'ships', ['key-900'], expect.any(AbortSignal));
    expect(csvEditorView(target).selectedRowKey).toBe('key-900');
    expect(csvEditorView(target).rowsByKey['key-900']?.data.id).toBe('id-900');
    expect(csvEditorView(target).rowsByKey['key-0']?.data.name).toBe('Local');
    expect(useWorkspaceStore().entityLocation).toBeNull();
  });
  it.each(['selection', 'table', 'newer'] as const)('invalidates a late location after %s changes', async (reason) => {
    harness();
    await flushPromises();
    let finish!: (value: CsvTableRowsRead) => void;
    mocks.rows.mockImplementationOnce(
      () =>
        new Promise<CsvTableRowsRead>((resolve) => {
          finish = resolve;
        }),
    );
    const workspace = useWorkspaceStore();
    workspace.entityLocation = { ...target, kind: 'table', id: 'id-900', rowKey: 'key-900' };
    await flushPromises();
    if (reason === 'selection') useCsvEditorStore().selectRowByKey(target, 'key-10');
    else if (reason === 'table') useCsvEditorStore().switchTab(target.modRoot, 'wings');
    else workspace.entityLocation = { ...target, kind: 'table', id: 'id-800', rowKey: 'key-800' };
    await flushPromises();
    finish(readRows(['key-900']));
    await flushPromises();
    expect(csvEditorView(target).selectedRowKey).toBe(reason === 'selection' ? 'key-10' : reason === 'newer' ? 'key-800' : null);
    expect(workspace.entityLocation).toBeNull();
  });
  it('reports a location read error through table feedback', async () => {
    harness();
    await flushPromises();
    mocks.rows.mockRejectedValueOnce(new Error('Unreadable target'));
    useWorkspaceStore().entityLocation = { ...target, kind: 'table', id: 'id-900', rowKey: 'key-900' };
    await flushPromises();
    expect(mocks.error).toHaveBeenCalledWith(expect.objectContaining({ message: 'Unreadable target' }), '无法读取要跳转的行');
    expect(csvEditorView(target).selectedRowKey).toBeNull();
  });
  it.each(['system id', 'defense id', 'travel drive'])('loads ship-system options when %s is the only column', async (key) => {
    mocks.index.mockResolvedValue(csvTableIndex([csvDraftRow({ [key]: '' }, 'key-0')], { header: [key] }));
    mocks.sources.mockResolvedValue([
      { origin: 'mod', options: [{ label: 'Sample system', value: 'sample-system', description: null, resourceRef: null, origin: 'mod' }] },
    ]);
    const vm = harness();
    await flushPromises();
    expect(mocks.sources).toHaveBeenCalledExactlyOnceWith('session', 'csv:shipSystems.id', expect.any(AbortSignal));
    expect(vm.effectiveColumns.value[0]?.schema).toMatchObject({ control: 'reference', source: 'csv:shipSystems.id' });
    expect(vm.sourceIndex.value.optionsBySource.get('csv:shipSystems.id')?.[0]?.children).toEqual([
      expect.objectContaining({ label: 'Sample system', value: 'sample-system' }),
    ]);
  });
  it.each(['resolve', 'reject', 'filter'] as const)(
    'retains the opening batch when a reference refresh overtakes the initial index: %s',
    async (completion) => {
      let finish!: (index: CsvTableIndex) => void, fail!: (error: Error) => void;
      mocks.index.mockImplementationOnce(
        () =>
          new Promise((resolve, reject) => {
            finish = resolve;
            fail = reject;
          }),
      );
      const tables = useCsvEditorStore();
      if (completion === 'filter') tables.setSearchText(target, 'id-99');
      const vm = harness();
      onTestFinished(async () => {
        wrapper.unmount();
        finish(csvTableIndex([]));
        await flushPromises();
      });
      await vm.loadTableWindow(0, 0);
      if (completion !== 'filter') useWorkspaceStore().entityLocation = { ...target, kind: 'table', id: 'id-2', rowKey: 'key-2' };
      mocks.affected.mockReturnValueOnce(true);
      const event = committedChangeFixture(savedWriteFixture(), target.sessionId, target.modRoot);
      event.result.sessionUpdates[0]!.content.invalidation.session = true;
      await dispatchProjectChangeFixture({ ...event, reason: 'refresh' });
      await flushPromises();
      expect(mocks.index.mock.calls[0]![5]!.aborted).toBe(true);
      const opened = [
        [240, null],
        [240, null],
      ];
      expect(mocks.index.mock.calls.map((call) => [call[2], call[3]])).toEqual(
        completion === 'filter' ? [...opened, [0, 'id-99']] : opened,
      );
      const document = tables.getCsvModState(target.modRoot)!.documents.ships;
      expect(document.rowOrder).toHaveLength(1000);
      expect(Object.keys(document.rows)).toHaveLength(240);
      if (completion === 'filter') expect(vm.gridModel.value.rowKeys).toEqual(['key-99', ...rows.slice(990).map((r) => r.rowKey)]);
      else {
        expect(mocks.locate).toHaveBeenCalledExactlyOnceWith('key-2');
        await vm.loadTableWindow(0, 62);
      }
      expect(mocks.rows).not.toHaveBeenCalled();
      const columns = vm.effectiveColumns.value;
      if (completion === 'reject') fail(new Error('Late opening index'));
      else finish(csvTableIndex([csvDraftRow({ id: 'stale' }, 'late')]));
      await flushPromises();
      expect(document.rows['key-0']!.data.name).toBe('Name 0');
      expect(document.rows.late).toBeUndefined();
      expect(vm.effectiveColumns.value).toBe(columns);
      expect(vm.reading.value).toBe(false);
      expect(mocks.error).not.toHaveBeenCalled();
      const next = rows.slice(500, 562).map((row) => row.rowKey);
      expect(await vm.ensureTableRows(next)).toBe(true);
      expect(mocks.rows).toHaveBeenCalledExactlyOnceWith(target.sessionId, target.table, next, expect.any(AbortSignal));
    },
  );
  it('takes a first row sample when an empty document receives its first external contents', async () => {
    mocks.index.mockResolvedValueOnce(csvTableIndex([], { header: ['id', 'name'], baseVersions: versions }));
    const vm = harness();
    await flushPromises();
    await vm.loadTableWindow(0, 0);
    mocks.affected.mockReturnValueOnce(true);
    const event = committedChangeFixture(savedWriteFixture(), target.sessionId, target.modRoot);
    await dispatchProjectChangeFixture({ ...event, reason: 'refresh' });
    await vm.loadTableWindow(0, 62);
    expect(mocks.index.mock.calls.map((call) => call[2])).toEqual([240, 240]);
    expect(mocks.rows).not.toHaveBeenCalled();
    await vm.loadTableWindow(400, 60);
    expect(mocks.rows).toHaveBeenCalledExactlyOnceWith(
      target.sessionId,
      target.table,
      rows.slice(400, 460).map((row) => row.rowKey),
      expect.any(AbortSignal),
    );
  });
  it('accepts the complete index and first batch together and keeps the column model independent of row edits', async () => {
    const vm = harness();
    await flushPromises();
    const tables = useCsvEditorStore();
    expect(mocks.index).toHaveBeenCalledExactlyOnceWith('session', 'ships', 240, null, 'id-name', expect.any(AbortSignal), undefined);
    expect(vm.gridModel.value.rowKeys).toHaveLength(1000);
    expect(Object.keys(vm.gridModel.value.rowsByKey)).toHaveLength(240);
    const columns = vm.effectiveColumns.value,
      sources = vm.sourceIndex.value;
    tables.updateCellValue({ ...target, rowKey: 'key-0', column: 'name' }, 'Edited');
    expect(vm.effectiveColumns.value).toBe(columns);
    expect(vm.sourceIndex.value).toBe(sources);
    expect(vm.gridModel.value.rowsByKey['key-0']?.data.name).toBe('Edited');
  });
  it.each([16, 51200])('sizes missing demand from %i-character rows and shares overlapping requests', async (length) => {
    for (const row of rows) row.data.name = 'x'.repeat(length);
    const releases: Array<() => void> = [];
    mocks.rows.mockImplementation(
      (_session: string, _table: string, keys: string[]) =>
        new Promise<CsvTableRowsRead>((resolve) => {
          releases.push(() => {
            resolve(readRows(keys));
          });
        }),
    );
    const vm = harness();
    await flushPromises();
    const loading = vm.ensureTableRows(rows.slice(240).map((row) => row.rowKey));
    await flushPromises();
    expect(mocks.rows).toHaveBeenCalledTimes(length === 16 ? 1 : 2);
    const duplicate = vm.loadTableWindow(240, 160);
    const range = vm.ensureTableRows(['key-240', 'key-399']);
    expect(mocks.rows).toHaveBeenCalledTimes(length === 16 ? 1 : 2);
    while (releases.length) {
      releases.shift()!();
      await flushPromises();
    }
    await loading;
    await duplicate;
    expect(await range).toBe(true);
    expect(mocks.rows.mock.calls.flatMap((call) => call[2])).toEqual(rows.slice(240).map((row) => row.rowKey));
    expect(Object.keys(vm.gridModel.value.rowsByKey)).toHaveLength(1000);
  });
  it('loads the actual identities after moving an unloaded target into the viewport', async () => {
    const vm = harness();
    await flushPromises();
    useCsvEditorStore().moveRows(target, ['key-900'], 0);
    await vm.loadTableWindow(0, 40);
    expect(mocks.rows).toHaveBeenLastCalledWith('session', 'ships', ['key-900'], expect.any(AbortSignal));
    expect(csvEditorView(target).rows[0]?.rowKey).toBe('key-900');
  });
  it.each(['finish', 'release', 'unmount'])('prioritizes the latest viewport and preserves selection demand until %s', async (ending) => {
    const requests: Array<{ keys: string[]; finish: () => void }> = [];
    const works: Promise<unknown>[] = [];
    mocks.rows.mockImplementation(
      (_session, _table, keys) => new Promise((resolve) => requests.push({ keys, finish: () => resolve(readRows(keys)) })),
    );
    const vm = harness();
    onTestFinished(async () => {
      wrapper.unmount();
      requests.forEach((request) => request.finish());
      await Promise.allSettled(works);
    });
    await flushPromises();
    works.push(vm.loadTableWindow(240, 10), vm.loadTableWindow(300, 10));
    works.push(vm.loadTableWindow(400, 10));
    const selection = vm.ensureTableRows(['key-400']);
    works.push(selection);
    const obsolete = vm.loadTableWindow(500, 10);
    works.push(obsolete, vm.loadTableWindow(600, 10));
    await obsolete;
    expect(vm.gridModel.value.rowsByKey['key-500']).toBeUndefined();
    expect(requests.map((request) => request.keys)).toEqual([
      rows.slice(240, 250).map((row) => row.rowKey),
      rows.slice(300, 310).map((row) => row.rowKey),
    ]);
    if (ending === 'finish') {
      requests[0]!.finish();
      await flushPromises();
      expect(requests[2]!.keys).toEqual(rows.slice(600, 610).map((row) => row.rowKey));
      requests[1]!.finish();
      await flushPromises();
      expect(requests[3]!.keys).toEqual(rows.slice(400, 410).map((row) => row.rowKey));
      requests.slice(2).forEach((request) => request.finish());
      await Promise.all(works);
      expect(await selection).toBe(true);
      expect(vm.gridModel.value.rowsByKey['key-600']).toBeDefined();
      const retry = vm.loadTableWindow(500, 10);
      works.push(retry);
      requests[4]!.finish();
      await retry;
      expect(vm.gridModel.value.rowsByKey['key-500']).toBeDefined();
    } else {
      if (ending === 'release') closeProjectChangeFixture(target.sessionId);
      else wrapper.unmount();
      await Promise.all(works);
      requests.forEach((request) => request.finish());
      await flushPromises();
      expect(await selection).toBe(false);
      expect(requests).toHaveLength(2);
      expect(vm.gridModel.value.rowsByKey['key-240']).toBeUndefined();
    }
    expect(mocks.error).not.toHaveBeenCalled();
  });
  it('reuses loaded range contents without another row, index or source read', async () => {
    const vm = harness();
    await flushPromises();
    mocks.index.mockClear();
    mocks.sources.mockClear();
    mocks.rows.mockClear();
    expect(await vm.ensureTableRows(['key-1', 'key-239'])).toBe(true);
    expect(mocks.rows).not.toHaveBeenCalled();
    expect(await vm.ensureTableRows(['key-240', 'key-399'])).toBe(true);
    expect(mocks.rows).toHaveBeenCalledExactlyOnceWith(target.sessionId, target.table, ['key-240', 'key-399'], expect.any(AbortSignal));
    expect(await vm.ensureTableRows(['key-240', 'key-399'])).toBe(true);
    expect(mocks.rows).toHaveBeenCalledTimes(1);
    expect(mocks.index).not.toHaveBeenCalled();
    expect(mocks.sources).not.toHaveBeenCalled();
  });
  it('accepts later content while a local field edit remains dirty against the same baseline', async () => {
    let finish!: (value: CsvTableRowsRead) => void;
    mocks.rows.mockImplementationOnce(
      () =>
        new Promise<CsvTableRowsRead>((resolve) => {
          finish = resolve;
        }),
    );
    const vm = harness();
    await flushPromises();
    const loading = vm.loadTableWindow(600, 30);
    useCsvEditorStore().updateCellValue({ ...target, rowKey: 'key-0', column: 'name' }, 'Local');
    finish(readRows(Array.from({ length: 30 }, (_, index) => 'key-' + (600 + index))));
    await loading;
    expect(vm.gridModel.value.rowsByKey['key-600']?.rowKey).toBe('key-600');
    expect(vm.gridModel.value.rowsByKey['key-0']?.data.name).toBe('Local');
    expect(csvEditorView(target).hasCurrentTableExternalUpdate).toBe(false);
  });
  it('releases failed row requests for a later retry', async () => {
    const vm = harness();
    await flushPromises();
    mocks.rows.mockRejectedValueOnce(new Error('Unavailable'));
    await vm.loadTableWindow(600, 20);
    expect(mocks.error).toHaveBeenCalledWith(expect.any(Error), '加载表格内容失败');
    await vm.loadTableWindow(600, 20);
    expect(mocks.rows).toHaveBeenCalledTimes(2);
    expect(vm.gridModel.value.rowsByKey['key-600']).toBeDefined();
  });
  it.each(['resolve', 'reject'] as const)('revokes an earlier index %s when the baseline owner changes', async (completion) => {
    let finish!: (value: CsvTableIndex) => void, fail!: (error: Error) => void;
    mocks.index.mockImplementationOnce(
      () =>
        new Promise<CsvTableIndex>((resolve, reject) => {
          finish = resolve;
          fail = reject;
        }),
    );
    harness();
    useCsvEditorStore().replaceTableForMod(target.modRoot, 'ships', [csvDraftRow({ id: 'local' }, 'local')]);
    if (completion === 'resolve') finish(csvTableIndex(rows.slice(0, 2)));
    else fail(new Error('Old index'));
    await flushPromises();
    expect(csvEditorView(target).rows[0]?.data.id).toBe('local');
    expect(mocks.error).not.toHaveBeenCalled();
  });
  it.each(['index', 'rows'] as const)('ends a late %s read after its Mod runtime is removed', async (kind) => {
    let finishIndex!: (value: CsvTableIndex) => void;
    let finishRows!: (value: CsvTableRowsRead) => void;
    if (kind === 'index')
      mocks.index.mockImplementationOnce(
        () =>
          new Promise<CsvTableIndex>((resolve) => {
            finishIndex = resolve;
          }),
      );
    else
      mocks.rows.mockImplementationOnce(
        () =>
          new Promise<CsvTableRowsRead>((resolve) => {
            finishRows = resolve;
          }),
      );
    const vm = harness();
    await flushPromises();
    const loading = kind === 'rows' ? vm.loadTableWindow(600, 20) : Promise.resolve();
    if (kind === 'rows') await flushPromises();
    useCsvEditorStore().removeModState(target.modRoot);
    if (kind === 'index') finishIndex(csvTableIndex(rows.slice(0, 2)));
    else finishRows(readRows(Array.from({ length: 20 }, (_, index) => 'key-' + (600 + index))));
    await loading;
    await flushPromises();
    expect(mocks.error).not.toHaveBeenCalled();
    expect(useCsvEditorStore().getCsvModState(target.modRoot)).toBeUndefined();
  });
  it('filters identities while retaining loaded content and column widths', async () => {
    const vm = harness();
    await flushPromises();
    const first = csvEditorView(target).rows[0],
      columns = vm.effectiveColumns.value;
    await vm.setSearchText('id-99');
    await flushPromises();
    expect(mocks.index).toHaveBeenLastCalledWith(
      'session',
      'ships',
      0,
      'id-99',
      'id-name',
      expect.any(AbortSignal),
      expect.objectContaining({ baseVersions: versions }),
    );
    expect(vm.gridModel.value.rowKeys).toContain('key-990');
    await vm.setSearchText('');
    await flushPromises();
    expect(csvEditorView(target).rows[0]).toBe(first);
    expect(vm.effectiveColumns.value).toBe(columns);
  });
  it('persists independent column overrides and delegates row preview reads', async () => {
    const vm = harness();
    await flushPromises();
    vm.setColumnWidth('name', 180);
    expect(vm.effectiveColumns.value.find((column) => column.key === 'name')?.widthPx).toBe(180);
    expect(useWorkspaceStore().getColumnWidths(target.modRoot, 'ships')?.name).toBe(180);
    useWorkspaceStore().setColumnWidths(target.modRoot, 'ships', { name: 220 });
    expect(vm.effectiveColumns.value.find((column) => column.key === 'name')?.widthPx).toBe(220);
    await expect(vm.querySelectedRowPreview({ sessionId: 'session', table: 'ships', rowKey: 'key-0' })).resolves.toBe('preview');
  });
});
