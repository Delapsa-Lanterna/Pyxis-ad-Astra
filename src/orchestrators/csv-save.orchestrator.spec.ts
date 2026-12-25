import type { CsvValidationRequest } from '@/shared/types';
import { csvEditorView } from '@/app/composables/csv-editor/tests/csv-editor-view';
import { savedWriteFixture } from '@/test/fixtures/write-result';
import { savedContentWorks } from '@/test/unit/project-changes';
import { replaceCsvTableDraft, markCsvTableSavedDraft } from '@/domain/csv-editor/csv-table-draft';
import { csvRows, csvTableIndex } from '@/test/fixtures/csv-row';
import { csvDraftRow } from '@/test/fixtures/csv-row';
import { entityTargetFixture } from '@/test/fixtures/entity-target';
import { flushPromises } from '@vue/test-utils';
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';

const writeCsvPatch = vi.hoisted(() => vi.fn());
const readCsvIndex = vi.hoisted(() => vi.fn());
const completeSavedWrite = vi.hoisted(() => vi.fn<(completion: unknown) => Promise<void>>(() => Promise.resolve()));

vi.mock('@/services/csv-table.service', async () => ({
  ...(await vi.importActual('@/services/csv-table.service')),
  saveCsvPatch: writeCsvPatch,
  queryTableIndex: readCsvIndex,
  queryCsvValidation: async (_session: string, request: CsvValidationRequest) => ({
    complete: true,
    entities: Object.fromEntries(request.entities.map(({ kind, id }) => [kind + ':' + id, {}])),
    sources: {},
    files: {},
    classes: {},
  }),
  prepareCsvAssociatedSpecs: vi.fn(async (_session: string, _table: string, changes: AssociatedSpecChange[]) =>
    changes.map((change) => {
      const id = change.action === 'rename' ? change.previousId : change.action === 'delete' ? change.id : change.create.id;
      const target = entityTargetFixture('ship', id);
      return {
        target,
        baseVersions: [],
        original: null,
        destination: { location: target.write, version: { path: target.write.path, fingerprint: null }, problem: 'missing' },
      };
    }),
  ),
}));
vi.mock('@/domain/schema/csv-schema-registry', () => ({
  getCsvColumnSchemas: () => [
    { key: 'id', control: 'text' },
    { key: 'name', control: 'text' },
    { key: 'hullName', control: 'text' },
  ],
}));
vi.mock('@/services/window.service', () => ({
  reserveNativeWindowTargets: vi.fn(async () => 'associated'),
  releaseNativeWindowTargets: vi.fn(async () => {}),
}));
vi.mock('@/orchestrators/project-sync.orchestrator', async (importOriginal) => {
  const { beginSavedWrite } = await import('@/test/unit/project-changes');
  return {
    ...(await importOriginal<typeof ProjectSyncOrchestratorModule>()),
    completeSavedWrite,
    beginSavedWrite: (write: (request: { id: string }) => Promise<WriteResult>, accept: (result: WriteResult) => SaveAcceptanceTask[]) =>
      beginSavedWrite(
        async (request) => {
          const result = await write(request);
          if (result.content) return result;
          const call = writeCsvPatch.mock.lastCall!;
          const patches = call[3] as CsvRowPatch[];
          const mappings = new Map(result.keyMap.map((item) => [item.previousKey, item.nextKey]));
          return {
            ...result,
            content: {
              target: { kind: 'csv' as const, table: call[2] },
              value: {
                table: call[2],
                previousVersion: call[6][0] ?? { path: 'ships.csv', fingerprint: null },
                baseVersions: result.baseVersions,
                rows: patches
                  .filter((patch) => patch.action === 'upsert')
                  .map((patch) => ({ rowKey: mappings.get(patch.rowKey) ?? patch.rowKey, data: patch.row, isComment: patch.isComment })),
              },
            },
          } as unknown as WriteResult;
        },
        accept,
        undefined,
        (result) => completeSavedWrite({ modRoot: MOD_ROOT, sessionId: SESSION_ID, label: '保存 ships CSV', result }),
      ),
  };
});

import type {
  ProjectInvalidation,
  ProjectManifest,
  WriteResult,
  AssociatedSpecChange,
  AssociatedSpecPreparation,
  AssociatedSpecWrite,
  AppFeedback,
  CsvRowPatch,
  SaveAcceptanceTask,
} from '@/shared/types';
import { TABLE_KEYS } from '@/shared/types';
import { useProjectStore } from '@/stores/project.store';
import { useCsvEditorStore } from '@/stores/csv-editor.store';
import { useWorkspaceStore } from '@/stores/workspace.store';
import { saveCsvChanges } from '@/orchestrators/csv-save.orchestrator';
import { prepareCsvAssociatedSpecs } from '@/services/csv-table.service';
import { reserveNativeWindowTargets, releaseNativeWindowTargets } from '@/services/window.service';
import { ref, effectScope, isReactive } from 'vue';
import { useSaveCommandStore } from '@/stores/save-command.store';
import { useCsvSaveParticipants } from '@/app/composables/csv-editor/use-csv-save-participants';
import { AppError } from '@/shared/lib/errors';
import { initializeSettingsStore, useSettingsStore } from '@/stores/settings.store';
import { createSettingsFixture } from '@/test/fixtures/settings';
import type { AssociatedSpecCandidate } from '@/domain/csv-editor/associated-spec-candidates';

import { useDraftSessionsStore } from '@/stores/draft-sessions.store';
import type * as ProjectSyncOrchestratorModule from '@/orchestrators/project-sync.orchestrator';

const MOD_ROOT = 'M:\\test-mod';
const SESSION_ID = 'sess-1';
const rowKey = (index: number) => 'ships:row:' + index;

function buildManifest(overrides: Partial<ProjectManifest> = {}): ProjectManifest {
  return {
    baseVersions: [],
    sessionId: SESSION_ID,
    modRoot: MOD_ROOT,
    starsectorRoot: null,
    coreAvailable: false,
    associatedSpecTables: [],
    modInfo: {},
    tableSummaries: Object.fromEntries(
      TABLE_KEYS.map((key) => [key, { path: `${key}.csv`, header: ['id', 'hullName'], available: key === 'ships', totalRows: 1 }]),
    ) as ProjectManifest['tableSummaries'],
    tableEntitySummaries: Object.fromEntries(TABLE_KEYS.map((key) => [key, 0])) as ProjectManifest['tableEntitySummaries'],
    entitySummaries: {
      factions: 0,
      missions: 0,
      ships: 0,
      weapons: 0,
      projectiles: 0,
      variants: 0,
      skins: 0,
      systems: 0,
      skills: 0,
    },
    warnings: [],
    ...overrides,
  };
}

function writeResult(overrides: Partial<WriteResult> = {}): WriteResult {
  const invalidation: ProjectInvalidation = { paths: [], tables: [], entities: [], resources: [], queryScopes: [], session: false };
  return {
    ...savedWriteFixture(),
    changes: [
      {
        beforePath: `${MOD_ROOT}\\ships.csv`,
        afterPath: `${MOD_ROOT}\\ships.csv`,
        kind: 'file',
        beforeExists: true,
        beforeBinary: false,
        beforeFiles: [],
        afterExists: true,
        afterText: '',
        afterBinary: false,
        afterFiles: [],
      },
    ],
    invalidation,
    ...overrides,
  };
}

function hydrateActiveTable() {
  const tables = useCsvEditorStore();
  const workspace = useWorkspaceStore();
  workspace.registerMod({ modRoot: MOD_ROOT, displayName: MOD_ROOT, version: '', status: 'ready' });
  workspace.activateModTable(MOD_ROOT);
  tables.initializeModTables({ sessionId: buildManifest().sessionId, modRoot: MOD_ROOT, manifest: buildManifest() });
  const state = tables.getCsvModState(MOD_ROOT);
  if (!state) throw new Error('table state missing after hydrate');
  replaceCsvTableDraft(state.documents.ships, [csvDraftRow({ id: 'npc1', hullName: 'A' }, 'ships:r1')]);
  return state;
}

describe('table-save orchestrator', () => {
  it('awaits missing validation data and retains read failures for a retry', async () => {
    const manifest = buildManifest();
    useProjectStore().manifests.set(MOD_ROOT, manifest);
    const state = hydrateActiveTable();
    const tables = useCsvEditorStore();
    const target = { sessionId: SESSION_ID, modRoot: MOD_ROOT, table: 'ships' as const };
    state.documents.ships.validationRows = null;
    tables.updateCellValue({ ...target, rowKey: 'ships:r1', column: 'hullName' }, 'Edited');
    const save = () => saveCsvChanges({ table: 'ships', manifest, selectAssociatedSpecs: async () => [] });
    readCsvIndex.mockRejectedValueOnce(new AppError('Read failed', { code: 'io.read' }));
    await expect(save()).rejects.toMatchObject({ code: 'io.read' });
    expect(writeCsvPatch).not.toHaveBeenCalled();
    expect(tables.getTableProblems(target).issues.value).toMatchObject([{ code: 'io.read' }]);
    readCsvIndex.mockResolvedValueOnce(csvTableIndex([csvDraftRow({ id: 'npc1', hullName: 'A' }, 'ships:r1')]));
    writeCsvPatch.mockResolvedValueOnce(writeResult());
    await expect(save()).resolves.toMatchObject({ status: 'saved' });
    expect(readCsvIndex).toHaveBeenCalledTimes(2);
    expect(tables.getTableProblems(target).issues.value).toEqual([]);
  });
  it.each([false, true])('blocks duplicates and preserves the failure until a successful retry: %s', async (ignore) => {
    initializeSettingsStore(createSettingsFixture({ ignoreEditorWarnings: ignore }));
    const manifest = buildManifest();
    useProjectStore().manifests.set(MOD_ROOT, manifest);
    const state = hydrateActiveTable();
    const tables = useCsvEditorStore();
    const target = { sessionId: SESSION_ID, modRoot: MOD_ROOT, table: 'ships' as const };
    replaceCsvTableDraft(state.documents.ships, [csvDraftRow({ id: 'same' }, 'one'), csvDraftRow({ id: 'other' }, 'two')]);
    tables.updateCellValue({ ...target, rowKey: 'two', column: 'id' }, 'same');
    const save = () => saveCsvChanges({ table: 'ships', manifest, selectAssociatedSpecs: async () => [] });
    await expect(save()).rejects.toMatchObject({ action: 'csv-validation' });
    expect(writeCsvPatch).not.toHaveBeenCalled();
    const problems = tables.getTableProblems(target);
    expect(problems.revealRevision.value).toBe(1);
    tables.updateCellValue({ ...target, rowKey: 'two', column: 'id' }, 'unique');
    writeCsvPatch.mockRejectedValueOnce(new AppError('Denied', { code: 'io.denied' }));
    await expect(save()).rejects.toMatchObject({ code: 'io.denied' });
    expect(problems.issues.value).toMatchObject([{ code: 'io.denied' }]);
    writeCsvPatch.mockResolvedValueOnce(writeResult());
    await expect(save()).resolves.toMatchObject({ status: 'saved' });
    expect(problems.issues.value).toEqual([]);
  });
  it.each(['cancel', 'save', 'change', 'ignore'] as const)(
    'handles wing warnings with %s and asks again for subsequent saves',
    async (choice) => {
      initializeSettingsStore(createSettingsFixture({ ignoreEditorWarnings: choice === 'ignore' }));
      const manifest = buildManifest();
      useProjectStore().manifests.set(MOD_ROOT, manifest);
      const state = hydrateActiveTable();
      const tables = useCsvEditorStore();
      const target = { sessionId: SESSION_ID, modRoot: MOD_ROOT, table: 'wings' as const };
      replaceCsvTableDraft(state.documents.wings, [csvDraftRow({ id: 'sample', name: 'Base' }, 'wing')]);
      tables.updateCellValue({ ...target, rowKey: 'wing', column: 'name' }, 'Edited');
      const choose = vi.fn<AppFeedback['choose']>().mockResolvedValue(choice === 'cancel' ? null : 'save');
      if (choice === 'change')
        choose.mockImplementationOnce(async () => {
          tables.updateCellValue({ ...target, rowKey: 'wing', column: 'id' }, 'changed');
          return 'save';
        });
      const feedback: AppFeedback = {
        choose,
        success: vi.fn(),
        info: vi.fn(),
        warning: vi.fn(),
        error: vi.fn(),
        confirmDanger: vi.fn(),
        confirmWarning: vi.fn(),
      };
      const scope = effectScope();
      onTestFinished(() => scope.stop());
      scope.run(() => useCsvSaveParticipants(feedback, async () => []));
      const commands = useSaveCommandStore();
      const participant = commands.participantsForTargets([
        { sessionId: SESSION_ID, modRoot: MOD_ROOT, path: MOD_ROOT + '/wings.csv' },
      ])[0]!;
      const save = () =>
        choice === 'ignore'
          ? participant.editing!.save()
          : saveCsvChanges({ table: 'wings', manifest, feedback, selectAssociatedSpecs: async () => [] });
      writeCsvPatch.mockResolvedValue(writeResult());
      expect((await save()).status).toBe(choice === 'cancel' ? 'cancelled' : 'saved');
      expect(writeCsvPatch).toHaveBeenCalledTimes(choice === 'cancel' ? 0 : 1);
      expect(choose).toHaveBeenCalledTimes(choice === 'ignore' ? 0 : choice === 'change' ? 2 : 1);
      if (choice !== 'cancel') {
        useSettingsStore().setIgnoreEditorWarnings(false);
        tables.updateCellValue({ ...target, rowKey: 'wing', column: 'name' }, 'Again');
        await save();
        expect(choose).toHaveBeenCalledTimes(choice === 'ignore' ? 1 : choice === 'change' ? 3 : 2);
        expect(writeCsvPatch.mock.lastCall![3][0].row.id).toBe(choice === 'change' ? 'changed' : 'sample');
      }
      writeCsvPatch.mockReset();
    },
  );
  it('ends a late preparation when its captured session is removed', async () => {
    const manifest = buildManifest({ associatedSpecTables: ['ships'] });
    useProjectStore().manifests.set(MOD_ROOT, manifest);
    const state = hydrateActiveTable();
    markCsvTableSavedDraft(state.documents.ships);
    useCsvEditorStore().updateCellValue(
      { sessionId: SESSION_ID, modRoot: MOD_ROOT, table: 'ships', rowKey: 'ships:r1', column: 'id' },
      'changed',
    );
    let finish!: (value: AssociatedSpecPreparation[]) => void;
    vi.mocked(prepareCsvAssociatedSpecs).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const select = vi.fn(async () => []);
    const writes = writeCsvPatch.mock.calls.length;
    const pending = saveCsvChanges({ table: 'ships', manifest, selectAssociatedSpecs: select });
    await flushPromises();
    useProjectStore().manifests.delete(MOD_ROOT);
    finish([]);
    expect(await pending).toMatchObject({ status: 'noop' });
    expect(select).toHaveBeenCalledTimes(0);
    expect(writeCsvPatch).toHaveBeenCalledTimes(writes);
  });
  it.each(['cancel', 'csv', 'read', 'overwrite'] as const)('prepares one batch and applies %s only once', async (choice) => {
    vi.mocked(prepareCsvAssociatedSpecs).mockClear();
    writeCsvPatch.mockClear();
    const manifest = buildManifest({ associatedSpecTables: ['ships'] });
    useProjectStore().manifests.set(MOD_ROOT, manifest);
    const state = hydrateActiveTable();
    markCsvTableSavedDraft(state.documents.ships);
    useCsvEditorStore().updateCellValue(
      { sessionId: SESSION_ID, modRoot: MOD_ROOT, table: 'ships', rowKey: 'ships:r1', column: 'id' },
      'submitted',
    );
    if (choice !== 'cancel') writeCsvPatch.mockResolvedValueOnce(writeResult());
    const select = vi.fn(async (candidates: AssociatedSpecCandidate[]) =>
      choice === 'cancel'
        ? null
        : choice === 'csv'
          ? []
          : candidates.map((candidate) => ({
              change: candidate.change,
              target: candidate.preparation!.target,
              resolution: { mode: choice, original: null, destination: candidate.preparation!.destination },
            })),
    );
    await saveCsvChanges({ table: 'ships', manifest, selectAssociatedSpecs: select });
    expect(prepareCsvAssociatedSpecs).toHaveBeenCalledTimes(1);
    expect(select).toHaveBeenCalledTimes(1);
    expect(writeCsvPatch).toHaveBeenCalledTimes(choice === 'cancel' ? 0 : 1);
    const reserved = choice === 'read' || choice === 'overwrite';
    if (reserved) await savedContentWorks.at(-1)!.content;
    expect(reserveNativeWindowTargets).toHaveBeenCalledTimes(Number(reserved));
    expect(vi.mocked(releaseNativeWindowTargets).mock.calls).toEqual(reserved ? [['associated']] : []);
    if (choice === 'csv') expect(writeCsvPatch.mock.lastCall![4]).toEqual([]);
    if (choice === 'cancel')
      expect(csvEditorView({ sessionId: SESSION_ID, modRoot: MOD_ROOT, table: 'ships' }).hasCurrentTableChanges).toBe(true);
  });
  it.each(['reserved', 'denied', 'closed', 'reopened', 'changed'] as const)('ends only its own association when %s', async (step) => {
    const manifest = buildManifest({ associatedSpecTables: ['ships'] });
    const project = useProjectStore(),
      tables = useCsvEditorStore();
    project.manifests.set(MOD_ROOT, manifest);
    const target = { sessionId: SESSION_ID, modRoot: MOD_ROOT, table: 'ships' as const };
    const state = hydrateActiveTable();
    markCsvTableSavedDraft(state.documents.ships);
    const cell = { ...target, rowKey: 'ships:r1', column: 'id' };
    tables.updateCellValue(cell, 'next');
    const error = new Error(step);
    vi.mocked(reserveNativeWindowTargets).mockImplementationOnce(async () => {
      if (step === 'denied') throw error;
      if (step === 'closed') tables.removeModState(MOD_ROOT);
      if (step === 'reopened') {
        const updated = { ...manifest, sessionId: 'reopened' };
        project.manifests.set(MOD_ROOT, updated);
        tables.initializeModTables({ sessionId: updated.sessionId, modRoot: MOD_ROOT, manifest: updated });
        tables.setSaving({ ...target, sessionId: updated.sessionId }, true);
      }
      if (step === 'changed') tables.updateCellValue(cell, 'later');
      return 'original';
    });
    if (step === 'reserved') writeCsvPatch.mockRejectedValueOnce(error);
    if (step === 'changed') writeCsvPatch.mockResolvedValueOnce(writeResult());
    const work = saveCsvChanges({
      table: 'ships',
      manifest,
      selectAssociatedSpecs: async (candidates) =>
        candidates.map((candidate) => ({
          change: candidate.change,
          target: candidate.preparation!.target,
          resolution: { mode: 'overwrite', original: null, destination: candidate.preparation!.destination },
        })),
    });
    if (step === 'denied' || step === 'reserved') await expect(work).rejects.toBe(error);
    else expect((await work).status).toBe(step === 'changed' ? 'saved' : 'noop');
    expect(vi.mocked(releaseNativeWindowTargets).mock.calls).toEqual(
      step === 'denied' ? [] : step === 'changed' ? [['associated'], ['original']] : [['original']],
    );
    expect(writeCsvPatch).toHaveBeenCalledTimes(Number(step === 'reserved' || step === 'changed'));
    if (step === 'changed') expect(writeCsvPatch.mock.lastCall![3][0].row.id).toBe('later');
    if (step !== 'closed') expect(tables.isTableSaving(MOD_ROOT, 'ships')).toBe(step === 'reopened');
  });
  beforeEach(() => {
    setActivePinia(createPinia());
    initializeSettingsStore(createSettingsFixture());
  });

  it.each(['none', 'undo', 'edit', 'create', 'delete'] as const)(
    'saves the captured order while preserving a later %s action',
    async (later) => {
      const manifest = buildManifest();
      manifest.associatedSpecTables = [];
      useProjectStore().manifests.set(MOD_ROOT, manifest);
      const state = hydrateActiveTable(),
        tables = useCsvEditorStore();
      replaceCsvTableDraft(
        state.documents.ships,
        ['a', 'b', 'c'].map((id, index) => csvDraftRow({ id }, `ships:row:${index}`)),
      );
      markCsvTableSavedDraft(state.documents.ships);
      state.documents.ships.totalRowCount = state.documents.ships.filteredRowCount = 3;
      const target = { sessionId: SESSION_ID, modRoot: MOD_ROOT, table: 'ships' as const };
      tables.moveRows(target, ['ships:row:2'], 0);
      let finish!: (result: WriteResult) => void;
      writeCsvPatch.mockImplementationOnce(
        () =>
          new Promise<WriteResult>((resolve) => {
            finish = resolve;
          }),
      );
      const saving = saveCsvChanges({ table: 'ships', manifest, selectAssociatedSpecs: async () => [] });
      await flushPromises();
      expect(writeCsvPatch.mock.lastCall![7]).toEqual([2, 0, 1].map(rowKey));
      if (later === 'undo') await tables.getTableEditor({ sessionId: SESSION_ID, modRoot: MOD_ROOT, table: 'ships' }).undo();
      if (later === 'edit') tables.updateCellValue({ ...target, rowKey: 'ships:row:1', column: 'id' }, 'edited');
      if (later === 'create') tables.addNewRow({ sessionId: SESSION_ID, modRoot: MOD_ROOT, table: 'ships' });
      if (later === 'delete') {
        tables.selectRowByKey(target, 'ships:row:0');
        tables.deleteSelectedRow({ sessionId: SESSION_ID, modRoot: MOD_ROOT, table: 'ships' });
      }
      finish(writeResult());
      await saving;
      expect(csvRows(state, true).map((row) => row?.data.id)).toEqual(['c', 'a', 'b']);
      expect(state.documents.ships.baselineRowOrder).toEqual([2, 0, 1].map(rowKey));
      if (later === 'none')
        expect(csvEditorView({ sessionId: SESSION_ID, modRoot: MOD_ROOT, table: 'ships' }).hasCurrentTableChanges).toBe(false);
      else expect(csvEditorView({ sessionId: SESSION_ID, modRoot: MOD_ROOT, table: 'ships' }).hasCurrentTableChanges).toBe(true);
      if (later === 'undo') {
        expect(state.documents.ships.rowOrder).toEqual([0, 1, 2].map(rowKey));
        await tables.getTableEditor({ sessionId: SESSION_ID, modRoot: MOD_ROOT, table: 'ships' }).redo();
        expect(csvEditorView({ sessionId: SESSION_ID, modRoot: MOD_ROOT, table: 'ships' }).hasCurrentTableChanges).toBe(false);
      }
      if (later === 'edit') expect(csvRows(state)[2]?.data.id).toBe('edited');
      if (later === 'create') expect(csvRows(state)[1]!.rowKey).toContain(':new:');
      if (later === 'delete') expect(state.documents.ships.dirty['ships:row:0']).toEqual({ action: 'delete' });
    },
  );

  it('rebases a newly saved row and its later undo without replacing its identity', async () => {
    const manifest = buildManifest();
    manifest.associatedSpecTables = [];
    useProjectStore().manifests.set(MOD_ROOT, manifest);
    const state = hydrateActiveTable(),
      tables = useCsvEditorStore();
    replaceCsvTableDraft(
      state.documents.ships,
      ['a', 'b'].map((id, index) => csvDraftRow({ id }, `ships:row:${index}`)),
    );
    markCsvTableSavedDraft(state.documents.ships);
    state.documents.ships.totalRowCount = state.documents.ships.filteredRowCount = 2;
    tables.moveRows({ sessionId: SESSION_ID, modRoot: MOD_ROOT, table: 'ships' }, ['ships:row:1'], 0);
    const added = tables.addNewRow({ sessionId: SESSION_ID, modRoot: MOD_ROOT, table: 'ships' })!;
    let finish!: (result: WriteResult) => void;
    writeCsvPatch.mockImplementationOnce(
      () =>
        new Promise<WriteResult>((resolve) => {
          finish = resolve;
        }),
    );
    const saving = saveCsvChanges({ table: 'ships', manifest, selectAssociatedSpecs: async () => [] });
    await flushPromises();
    await tables.getTableEditor({ sessionId: SESSION_ID, modRoot: MOD_ROOT, table: 'ships' }).undo();
    finish(writeResult({ keyMap: [{ previousKey: added.rowKey, nextKey: 'ships:row:2', rowIndex: 1 }] }));
    await saving;
    expect(state.documents.ships.rowOrder).toEqual([1, 0].map(rowKey));
    expect(state.documents.ships.dirty['ships:row:2']).toEqual({ action: 'delete' });
    await tables.getTableEditor({ sessionId: SESSION_ID, modRoot: MOD_ROOT, table: 'ships' }).redo();
    expect(state.documents.ships.rowOrder).toEqual([1, 2, 0].map(rowKey));
    expect(csvEditorView({ sessionId: SESSION_ID, modRoot: MOD_ROOT, table: 'ships' }).hasCurrentTableChanges).toBe(false);
  });

  it('restores a submitted deletion as a new row when its undo also reverses the submitted order', async () => {
    const manifest = buildManifest();
    manifest.associatedSpecTables = [];
    useProjectStore().manifests.set(MOD_ROOT, manifest);
    const state = hydrateActiveTable(),
      tables = useCsvEditorStore();
    replaceCsvTableDraft(
      state.documents.ships,
      ['a', 'b', 'c'].map((id, index) => csvDraftRow({ id }, `ships:row:${index}`)),
    );
    markCsvTableSavedDraft(state.documents.ships);
    state.documents.ships.totalRowCount = state.documents.ships.filteredRowCount = 3;
    const target = { sessionId: SESSION_ID, modRoot: MOD_ROOT, table: 'ships' as const };
    tables.selectRowByKey(target, 'ships:row:0');
    tables.deleteSelectedRow({ sessionId: SESSION_ID, modRoot: MOD_ROOT, table: 'ships' });
    tables.moveRows(target, ['ships:row:2'], 0);
    let finish!: (result: WriteResult) => void;
    writeCsvPatch.mockImplementationOnce(
      () =>
        new Promise<WriteResult>((resolve) => {
          finish = resolve;
        }),
    );
    const saving = saveCsvChanges({ table: 'ships', manifest, selectAssociatedSpecs: async () => [] });
    await flushPromises();
    await tables.getTableEditor({ sessionId: SESSION_ID, modRoot: MOD_ROOT, table: 'ships' }).undo();
    await tables.getTableEditor({ sessionId: SESSION_ID, modRoot: MOD_ROOT, table: 'ships' }).undo();
    finish(writeResult());
    await saving;
    const restored = csvRows(state)[0]!;
    expect(restored.rowKey).toContain(':new:');
    expect(restored).toMatchObject({ data: { id: 'a' } });
    expect(state.documents.ships.rowOrder).toEqual([restored.rowKey, rowKey(1), rowKey(2)]);
    await tables.getTableEditor({ sessionId: SESSION_ID, modRoot: MOD_ROOT, table: 'ships' }).redo();
    await tables.getTableEditor({ sessionId: SESSION_ID, modRoot: MOD_ROOT, table: 'ships' }).redo();
    expect(state.documents.ships.rowOrder).toEqual([2, 1].map(rowKey));
    expect(csvEditorView({ sessionId: SESSION_ID, modRoot: MOD_ROOT, table: 'ships' }).hasCurrentTableChanges).toBe(false);
  });

  it('keeps the insertion boundary of a later undone creation after an ordered save', async () => {
    const manifest = buildManifest();
    manifest.associatedSpecTables = [];
    useProjectStore().manifests.set(MOD_ROOT, manifest);
    const state = hydrateActiveTable(),
      tables = useCsvEditorStore();
    replaceCsvTableDraft(
      state.documents.ships,
      ['a', 'b', 'c'].map((id, index) => csvDraftRow({ id }, `ships:row:${index}`)),
    );
    markCsvTableSavedDraft(state.documents.ships);
    state.documents.ships.totalRowCount = state.documents.ships.filteredRowCount = 3;
    tables.moveRows({ sessionId: SESSION_ID, modRoot: MOD_ROOT, table: 'ships' }, ['ships:row:2'], 0);
    let finish!: (result: WriteResult) => void;
    writeCsvPatch.mockImplementationOnce(
      () =>
        new Promise<WriteResult>((resolve) => {
          finish = resolve;
        }),
    );
    const saving = saveCsvChanges({ table: 'ships', manifest, selectAssociatedSpecs: async () => [] });
    await flushPromises();
    const pending = tables.addNewRow({ sessionId: SESSION_ID, modRoot: MOD_ROOT, table: 'ships' })!;
    await tables.getTableEditor({ sessionId: SESSION_ID, modRoot: MOD_ROOT, table: 'ships' }).undo();
    finish(writeResult());
    await saving;
    await tables.getTableEditor({ sessionId: SESSION_ID, modRoot: MOD_ROOT, table: 'ships' }).redo();
    expect(state.documents.ships.rowOrder[1]).toBe(pending.rowKey);
    expect(state.documents.ships.rowOrder).toEqual([rowKey(2), pending.rowKey, rowKey(0), rowKey(1)]);
  });

  it('saves middle insertions in displayed order after earlier rows are deleted', async () => {
    const manifest = buildManifest();
    manifest.associatedSpecTables = [];
    useProjectStore().manifests.set(MOD_ROOT, manifest);
    const state = hydrateActiveTable();
    state.documents.ships.header = ['id'];
    replaceCsvTableDraft(
      state.documents.ships,
      ['first', 'second', 'third'].map((id, index) => csvDraftRow({ id }, `ships:row:${index}`)),
    );
    markCsvTableSavedDraft(state.documents.ships);
    const tables = useCsvEditorStore();
    const target = { sessionId: SESSION_ID, modRoot: MOD_ROOT, table: 'ships' as const };
    tables.selectRowByKey(target, 'ships:row:1');
    const first = tables.addNewRow({ sessionId: SESSION_ID, modRoot: MOD_ROOT, table: 'ships' })!;
    tables.selectRowByKey(target, 'ships:row:1');
    const second = tables.addNewRow({ sessionId: SESSION_ID, modRoot: MOD_ROOT, table: 'ships' })!;
    tables.updateCellValue({ ...target, rowKey: second.rowKey, column: 'id' }, 'middle-second');
    tables.selectRowByKey(target, 'ships:row:0');
    tables.deleteSelectedRow({ sessionId: SESSION_ID, modRoot: MOD_ROOT, table: 'ships' });
    writeCsvPatch.mockResolvedValueOnce(
      writeResult({
        keyMap: [
          { previousKey: second.rowKey, nextKey: 'ships:row:3', rowIndex: 1 },
          { previousKey: first.rowKey, nextKey: 'ships:row:4', rowIndex: 2 },
        ],
      }),
    );
    await saveCsvChanges({ table: 'ships', manifest, selectAssociatedSpecs: async () => [] });
    expect(writeCsvPatch.mock.lastCall![3].map((patch: { rowKey: string }) => patch.rowKey)).toEqual([
      rowKey(0),
      first.rowKey,
      second.rowKey,
    ]);
    expect(writeCsvPatch.mock.lastCall![7]).toEqual([rowKey(1), second.rowKey, first.rowKey, rowKey(2)]);
    expect(csvRows(state).map((row) => row?.rowKey)).toEqual(['ships:row:1', 'ships:row:3', 'ships:row:4', 'ships:row:2']);
    expect(state.documents.ships.baselineRowOrder).toEqual(state.documents.ships.rowOrder);
    expect(state.documents.ships.dirty).toEqual({});
  });

  it('saves a filtered insertion after its physical source row', async () => {
    const manifest = buildManifest();
    manifest.associatedSpecTables = [];
    useProjectStore().manifests.set(MOD_ROOT, manifest);
    const state = hydrateActiveTable();
    state.documents.ships.header = ['id'];
    replaceCsvTableDraft(
      state.documents.ships,
      Array.from({ length: 13 }, (_, index) => csvDraftRow({ id: 'row-' + index }, rowKey(index))),
    );
    state.documents.ships.queryRowKeys = [rowKey(7), rowKey(12)];
    markCsvTableSavedDraft(state.documents.ships);
    const tables = useCsvEditorStore();
    tables.selectRowByKey({ sessionId: SESSION_ID, modRoot: MOD_ROOT, table: 'ships' }, 'ships:row:7');
    const created = tables.addNewRow({ sessionId: SESSION_ID, modRoot: MOD_ROOT, table: 'ships' })!;
    writeCsvPatch.mockResolvedValueOnce(writeResult({ keyMap: [{ previousKey: created.rowKey, nextKey: 'ships:row:20', rowIndex: 8 }] }));
    await saveCsvChanges({ table: 'ships', manifest, selectAssociatedSpecs: async () => [] });
    expect(writeCsvPatch.mock.lastCall![7][8]).toBe(created.rowKey);
    expect(state.documents.ships.rowOrder[8]).toBe(rowKey(20));
    expect(state.documents.ships.rowOrder.indexOf(rowKey(12))).toBe(13);
  });

  it('preserves consecutive restored rows when multiple deletions are undone during saving', async () => {
    const manifest = buildManifest();
    manifest.associatedSpecTables = [];
    useProjectStore().manifests.set(MOD_ROOT, manifest);
    const state = hydrateActiveTable();
    state.documents.ships.header = ['id'];
    replaceCsvTableDraft(
      state.documents.ships,
      ['first', 'second', 'third'].map((id, index) => csvDraftRow({ id }, `ships:row:${index}`)),
    );
    markCsvTableSavedDraft(state.documents.ships);
    const tables = useCsvEditorStore();
    const target = { sessionId: SESSION_ID, modRoot: MOD_ROOT, table: 'ships' as const };
    for (const rowKey of ['ships:row:0', 'ships:row:1']) {
      tables.selectRowByKey(target, rowKey);
      tables.deleteSelectedRow({ sessionId: SESSION_ID, modRoot: MOD_ROOT, table: 'ships' });
    }
    let finish!: (result: WriteResult) => void;
    writeCsvPatch.mockImplementationOnce(
      () =>
        new Promise<WriteResult>((resolve) => {
          finish = resolve;
        }),
    );
    const saving = saveCsvChanges({ table: 'ships', manifest, selectAssociatedSpecs: async () => [] });
    await flushPromises();
    await tables.getTableEditor({ sessionId: SESSION_ID, modRoot: MOD_ROOT, table: 'ships' }).undo();
    await tables.getTableEditor({ sessionId: SESSION_ID, modRoot: MOD_ROOT, table: 'ships' }).undo();
    finish(writeResult());
    await saving;
    expect(
      csvRows(state)
        .slice(0, 2)
        .every((row) => row!.rowKey.includes(':new:')),
    ).toBe(true);
    const restored = csvRows(state).slice(0, 2);
    const restoredKeys = restored.map((row) => row!.rowKey);
    writeCsvPatch.mockResolvedValueOnce(
      writeResult({
        keyMap: restored.map((row, index) => ({ previousKey: row!.rowKey, nextKey: `ships:row:${index + 3}`, rowIndex: index })),
      }),
    );
    await saveCsvChanges({ table: 'ships', manifest, selectAssociatedSpecs: async () => [] });
    expect(writeCsvPatch.mock.lastCall![7]).toEqual([...restoredKeys, rowKey(2)]);
    expect(csvRows(state).map((row) => row?.data.id)).toEqual(['first', 'second', 'third']);
    expect(state.documents.ships.baselineRowOrder).toEqual(state.documents.ships.rowOrder);
  });

  it.each([
    [false, false],
    [false, true],
    [true, false],
    [true, true],
  ])('rebases a later insertion across saving, before: %s, undone: %s', async (before, undone) => {
    const manifest = buildManifest();
    manifest.associatedSpecTables = [];
    useProjectStore().manifests.set(MOD_ROOT, manifest);
    const state = hydrateActiveTable();
    state.documents.ships.header = ['id'];
    markCsvTableSavedDraft(state.documents.ships);
    const tables = useCsvEditorStore();
    const target = { sessionId: SESSION_ID, modRoot: MOD_ROOT, table: 'ships' as const };
    tables.selectRowByKey(target, 'ships:r1');
    const submitted = tables.addNewRow({ sessionId: SESSION_ID, modRoot: MOD_ROOT, table: 'ships' })!;
    let finish!: (result: WriteResult) => void;
    writeCsvPatch.mockImplementationOnce(
      () =>
        new Promise<WriteResult>((resolve) => {
          finish = resolve;
        }),
    );
    const saving = saveCsvChanges({ table: 'ships', manifest, selectAssociatedSpecs: async () => [] });
    await flushPromises();
    if (before) tables.selectRowByKey(target, 'ships:r1');
    const pending = tables.addNewRow({ sessionId: SESSION_ID, modRoot: MOD_ROOT, table: 'ships' })!;
    if (undone) await tables.getTableEditor({ sessionId: SESSION_ID, modRoot: MOD_ROOT, table: 'ships' }).undo();
    finish(writeResult({ keyMap: [{ previousKey: submitted.rowKey, nextKey: 'ships:row:2', rowIndex: 1 }] }));
    await saving;
    if (undone) await tables.getTableEditor({ sessionId: SESSION_ID, modRoot: MOD_ROOT, table: 'ships' }).redo();
    expect(state.documents.ships.rowOrder.indexOf(pending.rowKey)).toBe(before ? 1 : 2);
    await tables.getTableEditor({ sessionId: SESSION_ID, modRoot: MOD_ROOT, table: 'ships' }).undo();
    await tables.getTableEditor({ sessionId: SESSION_ID, modRoot: MOD_ROOT, table: 'ships' }).redo();
    expect(state.documents.ships.rowOrder.indexOf(pending.rowKey)).toBe(before ? 1 : 2);
    tables.updateCellValue({ ...target, rowKey: pending.rowKey, column: 'id' }, 'pending-unique');
    writeCsvPatch.mockResolvedValueOnce(
      writeResult({ keyMap: [{ previousKey: pending.rowKey, nextKey: 'ships:row:3', rowIndex: before ? 1 : 2 }] }),
    );
    await saveCsvChanges({ table: 'ships', manifest, selectAssociatedSpecs: async () => [] });
    expect(writeCsvPatch.mock.lastCall![7][before ? 1 : 2]).toBe(pending.rowKey);
    expect(state.documents.ships.baselineRowOrder).toEqual(state.documents.ships.rowOrder);
  });

  it('captures the parser flag with the row and retains later comment changes through save and undo', async () => {
    const project = useProjectStore();
    const manifest = buildManifest();
    project.manifests.set(MOD_ROOT, manifest);
    const state = hydrateActiveTable();
    csvRows(state)[0]!.data.id = '#quoted';
    markCsvTableSavedDraft(state.documents.ships);
    const tables = useCsvEditorStore();
    tables.updateCellValue({ sessionId: SESSION_ID, modRoot: MOD_ROOT, table: 'ships', rowKey: 'ships:r1', column: 'hullName' }, 'Written');
    let finish!: (receipt: WriteResult) => void;
    writeCsvPatch.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const saving = saveCsvChanges({ table: 'ships', manifest, selectAssociatedSpecs: async () => [] });
    await flushPromises();
    tables.updateCellValue({ sessionId: SESSION_ID, modRoot: MOD_ROOT, table: 'ships', rowKey: 'ships:r1', column: 'id' }, '#disabled');
    finish(writeResult());
    await saving;
    expect(writeCsvPatch.mock.lastCall![3][0]).toMatchObject({ row: { id: '#quoted', hullName: 'Written' }, isComment: false });
    expect(csvRows(state, true)[0]).toMatchObject({ data: { id: '#quoted', hullName: 'Written' }, isComment: false });
    expect(csvRows(state)[0]).toMatchObject({ data: { id: '#disabled' }, isComment: true });
    expect(await tables.getTableEditor({ sessionId: SESSION_ID, modRoot: MOD_ROOT, table: 'ships' }).undo()).toBeTruthy();
    expect(csvRows(state)[0]?.isComment).toBe(false);
    expect(state.documents.ships.dirty).toEqual({});
  });

  it('commits pending input before taking the CSV and history snapshot', async () => {
    const project = useProjectStore();
    const manifest = buildManifest();
    project.manifests.set(MOD_ROOT, manifest);
    const state = hydrateActiveTable();
    markCsvTableSavedDraft(state.documents.ships);
    const tables = useCsvEditorStore();
    const pendingDirty = ref(true);
    tables.getTableInputs(MOD_ROOT, 'ships').register({
      key: 'ships:r1/hullName',
      label: '舰名',
      dirty: pendingDirty,
      commit: () => {
        tables.updateCellValue(
          { sessionId: SESSION_ID, modRoot: MOD_ROOT, table: 'ships', rowKey: 'ships:r1', column: 'hullName' },
          'typed',
        );
        pendingDirty.value = false;
        return null;
      },
      focus: vi.fn(),
      cancel: vi.fn(),
    });
    expect(useDraftSessionsStore().hasUnsavedWorkForMod(MOD_ROOT)).toBe(true);
    expect(state.documents.ships.dirty).toEqual({});
    writeCsvPatch.mockResolvedValueOnce(writeResult());
    await saveCsvChanges({ table: 'ships', manifest, selectAssociatedSpecs: async () => [] });
    expect(writeCsvPatch.mock.calls.at(-1)?.[3]).toEqual([
      {
        rowKey: 'ships:r1',
        action: 'upsert',
        isComment: false,
        row: { id: 'npc1', hullName: 'typed' },
        columns: ['hullName'],
        commentChanged: false,
      },
    ]);
    expect(useDraftSessionsStore().hasUnsavedWorkForMod(MOD_ROOT)).toBe(false);
  });

  it('recaptures changed CSV content and credentials after associated selection', async () => {
    const project = useProjectStore();
    const manifest = buildManifest({ associatedSpecTables: ['ships'] });
    project.manifests.set(MOD_ROOT, manifest);
    const state = hydrateActiveTable();
    markCsvTableSavedDraft(state.documents.ships);
    state.documents.ships.baseVersions = [{ path: 'ships.csv', fingerprint: 'base' }];
    const tables = useCsvEditorStore();
    const cellTarget = { sessionId: SESSION_ID, modRoot: MOD_ROOT, table: 'ships' as const, rowKey: 'ships:r1', column: 'id' };
    tables.updateCellValue(cellTarget, 'submitted');
    let release!: (selection: AssociatedSpecWrite[]) => void;
    let candidates!: AssociatedSpecCandidate[];
    const saving = saveCsvChanges({
      table: 'ships',
      manifest,
      selectAssociatedSpecs: (choices) => {
        candidates = choices;
        return new Promise((resolve) => {
          release = resolve;
        });
      },
    });
    await flushPromises();
    expect(csvEditorView({ sessionId: SESSION_ID, modRoot: MOD_ROOT, table: 'ships' }).saving).toBe(true);
    tables.updateCellValue(cellTarget, 'later');
    state.documents.ships.baseVersions[0]!.fingerprint = 'later-version';
    await flushPromises();
    expect(candidates[0]?.change).toMatchObject({ create: { id: 'submitted' } });
    writeCsvPatch.mockResolvedValueOnce(writeResult());
    release(
      candidates.map((candidate) => ({
        change: candidate.change,
        target: candidate.preparation!.target,
        resolution: { mode: 'overwrite', original: null, destination: candidate.preparation!.destination },
      })),
    );
    await flushPromises();
    expect(candidates[0]?.change).toMatchObject({ create: { id: 'later' } });
    release(
      candidates.map((candidate) => ({
        change: candidate.change,
        target: candidate.preparation!.target,
        resolution: { mode: 'overwrite', original: null, destination: candidate.preparation!.destination },
      })),
    );
    await saving;
    const call = writeCsvPatch.mock.calls.at(-1)!;
    expect(call[3][0].row.id).toBe('later');
    expect(call[4][0].change.create.id).toBe('later');
    expect(call[6]).toEqual([{ path: 'ships.csv', fingerprint: 'later-version' }]);
    expect(csvRows(state, true)[0]?.data.id).toBe('later');
    expect(state.documents.ships.dirty).toEqual({});
    expect(csvEditorView({ sessionId: SESSION_ID, modRoot: MOD_ROOT, table: 'ships' }).saving).toBe(false);
  });

  it('retains the input and ends preparation after a rejected commit', async () => {
    const project = useProjectStore();
    const manifest = buildManifest();
    project.manifests.set(MOD_ROOT, manifest);
    hydrateActiveTable();
    const tables = useCsvEditorStore();
    const focus = vi.fn();
    tables.getTableInputs(MOD_ROOT, 'ships').register({
      key: 'ships:r1/id',
      label: 'ID',
      dirty: ref(true),
      commit: () => '未完成',
      focus,
      cancel: vi.fn(),
    });
    await expect(saveCsvChanges({ table: 'ships', manifest, selectAssociatedSpecs: async () => [] })).rejects.toMatchObject({
      action: 'commit-field-inputs',
    });
    expect(focus).toHaveBeenCalledTimes(1);
    expect(writeCsvPatch).not.toHaveBeenCalled();
    expect(csvEditorView({ sessionId: SESSION_ID, modRoot: MOD_ROOT, table: 'ships' }).saving).toBe(false);
    expect(csvEditorView({ sessionId: SESSION_ID, modRoot: MOD_ROOT, table: 'ships' }).hasCurrentTableChanges).toBe(true);
  });

  it('is a noop when nothing is dirty', async () => {
    const tables = useCsvEditorStore();
    const project = useProjectStore();
    project.manifests.set(MOD_ROOT, buildManifest());
    tables.initializeModTables({ sessionId: buildManifest().sessionId, modRoot: MOD_ROOT, manifest: buildManifest() });

    const manifest = project.getManifest(MOD_ROOT);
    expect(await saveCsvChanges({ table: 'ships', manifest, selectAssociatedSpecs: async () => [] })).toMatchObject({ status: 'noop' });
    expect(writeCsvPatch).not.toHaveBeenCalled();
    expect(completeSavedWrite).not.toHaveBeenCalled();
  });

  it('keeps the persisted baseline and receipt when post-save synchronization fails', async () => {
    const project = useProjectStore();
    const manifest = buildManifest();
    project.manifests.set(MOD_ROOT, manifest);
    const state = hydrateActiveTable();
    markCsvTableSavedDraft(state.documents.ships);
    const tables = useCsvEditorStore();
    const generation = tables.tableReadGeneration(MOD_ROOT, 'ships');
    tables.updateCellValue({ sessionId: SESSION_ID, modRoot: MOD_ROOT, table: 'ships', rowKey: 'ships:r1', column: 'hullName' }, 'Written');
    const result = writeResult({ baseVersions: [{ path: 'ships.csv', fingerprint: 'v2' }] });
    writeCsvPatch.mockResolvedValueOnce(result);
    completeSavedWrite.mockRejectedValueOnce(new Error('sync failed'));
    await expect(saveCsvChanges({ table: 'ships', manifest, selectAssociatedSpecs: async () => [] })).resolves.toMatchObject({
      status: 'saved',
    });
    await expect(savedContentWorks.at(-1)!.content).rejects.toThrow('sync failed');
    expect(csvRows(state, true)[0]?.data.hullName).toBe('Written');
    expect(state.documents.ships.baseVersions).toEqual(result.baseVersions);
    expect(state.documents.ships.dirty).toEqual({});
    expect(tables.tableReadGeneration(MOD_ROOT, 'ships')).toBeGreaterThan(generation);
    expect(csvEditorView({ sessionId: SESSION_ID, modRoot: MOD_ROOT, table: 'ships' }).saving).toBe(false);
    expect(result.keyMap).toEqual([]);
    await savedContentWorks.at(-1)!.retryContent();
    expect(writeCsvPatch).toHaveBeenCalledOnce();
    expect(completeSavedWrite).toHaveBeenCalledTimes(2);
  });

  it.each(['same', 'merged', 'later', 'ordered'] as const)(
    'associates a reusable projection with the exact saving operation: %s',
    async (outcome) => {
      const tables = useCsvEditorStore(),
        manifest = buildManifest();
      useProjectStore().manifests.set(MOD_ROOT, manifest);
      const document = hydrateActiveTable().documents.ships;
      const target = { sessionId: SESSION_ID, modRoot: MOD_ROOT, table: 'ships' as const };
      const version = (fingerprint: string) => ({ path: 'ships.csv', fingerprint });
      document.baseVersions = [version('opened')];
      replaceCsvTableDraft(document, [
        csvDraftRow({ id: 'npc1', hullName: 'A' }, 'first'),
        csvDraftRow({ id: 'npc2', hullName: 'B' }, 'second'),
      ]);
      tables.updateCellValue({ ...target, rowKey: 'second', column: 'hullName' }, 'Edited');
      if (outcome === 'ordered') tables.moveRows(target, ['second'], 0);
      writeCsvPatch.mockResolvedValueOnce(
        writeResult({
          requestId: 'current',
          baseVersions: [version(outcome === 'later' ? 'later' : 'saved')],
          content: {
            target: { kind: 'csv', table: 'ships' },
            value: {
              table: 'ships',
              previousVersion: version(outcome === 'merged' ? 'intermediate' : 'opened'),
              baseVersions: [version('saved')],
              rows: [{ rowKey: 'second', data: { id: 'npc2', hullName: 'Edited' }, isComment: false }],
            },
          },
        }),
      );
      await expect(saveCsvChanges({ table: 'ships', manifest, selectAssociatedSpecs: async () => [] })).resolves.toMatchObject({
        status: 'saved',
      });
      await savedContentWorks.at(-1)!.content;
      expect(document.pendingIndex).toEqual({ requestId: 'current', reuse: outcome === 'same' });
      expect(document.dirty).toEqual({});
      expect(writeCsvPatch).toHaveBeenCalledTimes(1);
    },
  );
  it('submits business content and accepts the saved row baseline', async () => {
    const tables = useCsvEditorStore();
    const project = useProjectStore();
    project.manifests.set(MOD_ROOT, buildManifest());
    const state = hydrateActiveTable();

    tables.updateCellValue({ sessionId: SESSION_ID, modRoot: MOD_ROOT, table: 'ships', rowKey: 'ships:r1', column: 'hullName' }, 'B');
    expect(Object.keys(state.documents.ships.dirty).length).toBe(1);

    writeCsvPatch.mockResolvedValue(writeResult());
    const manifest = project.getManifest(MOD_ROOT);
    completeSavedWrite.mockImplementationOnce(async () => {
      expect(Object.keys(state.documents.ships.dirty).length).toBe(0);
      expect(csvRows(state, true)[0]?.data.hullName).toBe('B');
    });

    expect(await saveCsvChanges({ table: 'ships', manifest, selectAssociatedSpecs: async () => [] })).toMatchObject({ status: 'saved' });
    expect(writeCsvPatch).toHaveBeenCalledWith(
      'sess-1',
      MOD_ROOT,
      'ships',
      [
        {
          rowKey: 'ships:r1',
          action: 'upsert',
          isComment: false,
          row: { id: 'npc1', hullName: 'B' },
          columns: ['hullName'],
          commentChanged: false,
        },
      ],
      [],
      { preserveStructure: true },
      [],
      null,
      expect.any(Object),
      { id: 'fixture-save' },
    );
    await savedContentWorks.at(-1)!.content;
    expect(completeSavedWrite).toHaveBeenCalledWith({
      modRoot: MOD_ROOT,
      sessionId: SESSION_ID,
      label: '保存 ships CSV',
      result: expect.objectContaining({ changes: expect.any(Array) }),
    });
    expect(Object.keys(state.documents.ships.dirty).length).toBe(0);
  });

  it('captures the independent original of each submitted row and keeps the validation projection shallow', async () => {
    const tables = useCsvEditorStore(),
      manifest = buildManifest();
    useProjectStore().manifests.set(MOD_ROOT, manifest);
    const document = hydrateActiveTable().documents.ships;
    replaceCsvTableDraft(
      document,
      Array.from({ length: 100 }, (_, index) => csvDraftRow({ id: 'ship_' + index, hullName: 'Base' }, rowKey(index))),
    );
    const target = { sessionId: SESSION_ID, modRoot: MOD_ROOT, table: 'ships' as const };
    tables.updateCellValue({ ...target, rowKey: rowKey(41), column: 'hullName' }, 'New');
    const before = document.baselineRows[rowKey(41)]!;
    writeCsvPatch.mockResolvedValueOnce(writeResult());
    await expect(saveCsvChanges({ table: 'ships', manifest, selectAssociatedSpecs: async () => [] })).resolves.toMatchObject({
      status: 'saved',
    });
    await savedContentWorks.at(-1)!.content;
    const captured = writeCsvPatch.mock.lastCall![8];
    expect(captured).toEqual({ [rowKey(41)]: before });
    expect(captured[rowKey(41)]).not.toBe(before);
    expect(document.baselineRows[rowKey(41)]!.data.hullName).toBe('New');
    expect(document.validationRows![41]!.data.hullName).toBe('New');
    expect(isReactive(document.validationRows)).toBe(false);
    expect(isReactive(document.validationRows![41])).toBe(false);
  });
  it('submits a delete patch for dirty deletion rows', async () => {
    const project = useProjectStore();
    project.manifests.set(MOD_ROOT, buildManifest());
    const state = hydrateActiveTable();

    replaceCsvTableDraft(state.documents.ships, [csvDraftRow({ id: 'npc1', hullName: 'A' }, 'ships:r1')]);
    state.documents.ships.dirty['ships:r1'] = { action: 'delete' };

    writeCsvPatch.mockResolvedValue(writeResult());
    completeSavedWrite.mockResolvedValue(undefined);
    const manifest = project.getManifest(MOD_ROOT);

    expect(await saveCsvChanges({ table: 'ships', manifest, selectAssociatedSpecs: async () => [] })).toMatchObject({ status: 'saved' });
    expect(writeCsvPatch).toHaveBeenCalledWith(
      'sess-1',
      MOD_ROOT,
      'ships',
      [{ rowKey: 'ships:r1', action: 'delete', isComment: false, row: {}, columns: [], commentChanged: false }],
      [],
      {
        preserveStructure: true,
      },
      [],
      null,
      expect.any(Object),
      { id: 'fixture-save' },
    );
  });

  it('is a noop when the session changed since capture', async () => {
    const tables = useCsvEditorStore();
    const project = useProjectStore();
    project.manifests.set(MOD_ROOT, buildManifest());
    const state = hydrateActiveTable();

    tables.updateCellValue({ sessionId: SESSION_ID, modRoot: MOD_ROOT, table: 'ships', rowKey: 'ships:r1', column: 'hullName' }, 'B');
    const manifest = project.getManifest(MOD_ROOT);
    project.manifests.set(MOD_ROOT, { ...buildManifest(), sessionId: 'sess-2' });

    expect(await saveCsvChanges({ table: 'ships', manifest, selectAssociatedSpecs: async () => [] })).toMatchObject({ status: 'noop' });
    expect(writeCsvPatch).not.toHaveBeenCalled();
    expect(state.documents.ships.dirty['ships:r1']).toBeDefined();
    expect(tables.isTableSaving(MOD_ROOT, 'ships')).toBe(false);
  });

  it('keeps edits made during writing dirty against the persisted snapshot', async () => {
    const project = useProjectStore();
    project.manifests.set(MOD_ROOT, buildManifest());
    const state = hydrateActiveTable();
    markCsvTableSavedDraft(state.documents.ships);
    const tables = useCsvEditorStore();
    tables.updateCellValue({ sessionId: SESSION_ID, modRoot: MOD_ROOT, table: 'ships', rowKey: 'ships:r1', column: 'hullName' }, 'B');
    let resolveWrite!: (result: WriteResult) => void;
    writeCsvPatch.mockImplementationOnce(() => new Promise<WriteResult>((resolve) => (resolveWrite = resolve)));
    const pending = saveCsvChanges({ table: 'ships', manifest: project.getManifest(MOD_ROOT), selectAssociatedSpecs: async () => [] });
    await flushPromises();
    tables.updateCellValue({ sessionId: SESSION_ID, modRoot: MOD_ROOT, table: 'ships', rowKey: 'ships:r1', column: 'hullName' }, 'C');
    resolveWrite(writeResult());
    await pending;
    expect(csvRows(state, true)[0]?.data.hullName).toBe('B');
    expect(csvRows(state)[0]?.data.hullName).toBe('C');
    expect(state.documents.ships.dirty['ships:r1']).toEqual({ action: 'upsert', cells: { hullName: 'C' } });
    expect(await tables.getTableEditor({ sessionId: SESSION_ID, modRoot: MOD_ROOT, table: 'ships' }).undo()).toBeTruthy();
    expect(csvRows(state)[0]?.data.hullName).toBe('B');
    expect(state.documents.ships.dirty['ships:r1']).toBeUndefined();
    expect(useCsvEditorStore().getTableEditor({ sessionId: SESSION_ID, modRoot: MOD_ROOT, table: 'ships' }).canUndo.value).toBe(false);
  });

  it('keeps a return to the old baseline dirty when the submitted version was written', async () => {
    const project = useProjectStore();
    project.manifests.set(MOD_ROOT, buildManifest());
    const state = hydrateActiveTable();
    markCsvTableSavedDraft(state.documents.ships);
    const tables = useCsvEditorStore();
    tables.updateCellValue({ sessionId: SESSION_ID, modRoot: MOD_ROOT, table: 'ships', rowKey: 'ships:r1', column: 'hullName' }, 'B');
    completeSavedWrite.mockImplementationOnce(async () =>
      tables.updateCellValue({ sessionId: SESSION_ID, modRoot: MOD_ROOT, table: 'ships', rowKey: 'ships:r1', column: 'hullName' }, 'A'),
    );
    writeCsvPatch.mockResolvedValueOnce(writeResult());
    await saveCsvChanges({ table: 'ships', manifest: project.getManifest(MOD_ROOT), selectAssociatedSpecs: async () => [] });
    await savedContentWorks.at(-1)!.content;
    expect(csvRows(state, true)[0]?.data.hullName).toBe('B');
    expect(state.documents.ships.dirty['ships:r1']).toEqual({ action: 'upsert', cells: { hullName: 'A' } });
  });

  it('maps a newly saved row and keeps its later deletion replayable', async () => {
    const project = useProjectStore();
    project.manifests.set(MOD_ROOT, buildManifest());
    const state = hydrateActiveTable();
    state.documents.ships.header = ['id', 'hullName'];
    const tables = useCsvEditorStore();
    const created = tables.addNewRow({ sessionId: SESSION_ID, modRoot: MOD_ROOT, table: 'ships' })!;
    let resolveWrite!: (result: WriteResult) => void;
    writeCsvPatch.mockImplementationOnce(() => new Promise<WriteResult>((resolve) => (resolveWrite = resolve)));
    const pending = saveCsvChanges({ table: 'ships', manifest: project.getManifest(MOD_ROOT), selectAssociatedSpecs: async () => [] });
    await flushPromises();
    tables.deleteSelectedRow({ sessionId: SESSION_ID, modRoot: MOD_ROOT, table: 'ships' });
    resolveWrite(
      writeResult({
        identityChanges: [],
        keyMap: [
          {
            rowIndex: 0,
            previousKey: created.rowKey,
            nextKey: 'ships:row:2',
          },
        ],
      }),
    );
    await pending;
    expect(state.documents.ships.dirty['ships:row:2']).toEqual({ action: 'delete' });
    expect(useCsvEditorStore().getTableEditor({ sessionId: SESSION_ID, modRoot: MOD_ROOT, table: 'ships' }).canUndo.value).toBe(true);
    await tables.getTableEditor({ sessionId: SESSION_ID, modRoot: MOD_ROOT, table: 'ships' }).undo();
    expect(csvRows(state).some((row) => row?.rowKey === 'ships:row:2')).toBe(true);
    expect(state.documents.ships.dirty['ships:row:2']).toBeUndefined();
  });

  it('accepts the persisted baseline when the backend reports an unchanged file', async () => {
    const project = useProjectStore();
    project.manifests.set(MOD_ROOT, buildManifest());
    const state = hydrateActiveTable();
    const tables = useCsvEditorStore();
    tables.updateCellValue({ sessionId: SESSION_ID, modRoot: MOD_ROOT, table: 'ships', rowKey: 'ships:r1', column: 'hullName' }, 'B');
    writeCsvPatch.mockResolvedValueOnce(writeResult({ changes: [] }));
    await saveCsvChanges({ table: 'ships', manifest: project.getManifest(MOD_ROOT), selectAssociatedSpecs: async () => [] });
    expect(state.documents.ships.dirty['ships:r1']).toBeUndefined();
    expect(csvRows(state, true)[0]?.data.hullName).toBe('B');
    expect(useCsvEditorStore().getTableEditor({ sessionId: SESSION_ID, modRoot: MOD_ROOT, table: 'ships' }).canUndo.value).toBe(false);
  });

  it('rebases a deletion undone during saving into an insert at the original position', async () => {
    const project = useProjectStore();
    project.manifests.set(MOD_ROOT, buildManifest());
    const state = hydrateActiveTable();
    replaceCsvTableDraft(state.documents.ships, [csvDraftRow({ id: 'first' }, 'ships:r1'), csvDraftRow({ id: 'second' }, 'ships:r2')]);
    markCsvTableSavedDraft(state.documents.ships);
    const tables = useCsvEditorStore();
    tables.selectRowByKey({ sessionId: SESSION_ID, modRoot: MOD_ROOT, table: 'ships' }, 'ships:r1');
    tables.deleteSelectedRow({ sessionId: SESSION_ID, modRoot: MOD_ROOT, table: 'ships' });
    let release!: (result: WriteResult) => void;
    writeCsvPatch.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = resolve;
        }),
    );
    const saving = saveCsvChanges({ table: 'ships', manifest: project.getManifest(MOD_ROOT), selectAssociatedSpecs: async () => [] });
    await flushPromises();
    await tables.getTableEditor({ sessionId: SESSION_ID, modRoot: MOD_ROOT, table: 'ships' }).undo();
    release(writeResult());
    await saving;
    const restoredKey = csvRows(state)[0]!.rowKey;
    expect(restoredKey).toMatch(/^ships:new:/);
    expect(state.documents.ships.rowOrder[0]).toBe(restoredKey);
    expect(state.documents.ships.dirty[restoredKey]?.action).toBe('upsert');
    writeCsvPatch.mockResolvedValueOnce(writeResult({ keyMap: [{ previousKey: restoredKey, nextKey: 'ships:row:3', rowIndex: 0 }] }));
    await saveCsvChanges({ table: 'ships', manifest: project.getManifest(MOD_ROOT), selectAssociatedSpecs: async () => [] });
    expect(writeCsvPatch.mock.calls.at(-1)?.[3]).toEqual([
      { rowKey: restoredKey, action: 'upsert', isComment: false, row: { id: 'first' }, columns: ['id'], commentChanged: true },
    ]);
    expect(csvRows(state).map((row) => row?.data.id)).toEqual(['first', 'second']);
    expect(state.documents.ships.baselineRowOrder).toEqual(state.documents.ships.rowOrder);
    expect(state.documents.ships.dirty).toEqual({});
  });
});
