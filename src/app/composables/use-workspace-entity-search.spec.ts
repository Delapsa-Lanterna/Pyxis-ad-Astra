import { createPinia, setActivePinia } from 'pinia';
import { enableAutoUnmount, flushPromises } from '@vue/test-utils';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { useWorkspaceEntitySearch } from './use-workspace-entity-search';
import { useWorkspaceStore } from '@/stores/workspace.store';
import { useProjectStore } from '@/stores/project.store';
import { useCsvEditorStore } from '@/stores/csv-editor.store';
import { sessionUpdateFixture } from '@/test/fixtures/write-result';
import { csvDraftRow, csvTableIndex } from '@/test/fixtures/csv-row';
import { mountSetup } from '@/test/unit/mount-setup';
import type { queryEntityLocations } from '@/services/entity-query.service';
import type { EntityLocationEntry } from '@/shared/types';

const api = vi.hoisted(() => ({ query: vi.fn<typeof queryEntityLocations>(), error: vi.fn() }));
vi.mock('@/services/entity-query.service', () => ({ queryEntityLocations: api.query }));
vi.mock('@/app/composables/use-app-feedback', () => ({ useAppFeedback: () => ({ error: api.error }) }));
enableAutoUnmount(afterEach);

function register(sessionId: string, modRoot: string) {
  const manifest = sessionUpdateFixture(sessionId, modRoot).content.manifest;
  useWorkspaceStore().registerMod({ modRoot, displayName: sessionId, version: '1', status: 'ready' });
  useProjectStore().registerProjectManifest(manifest);
  useCsvEditorStore().initializeModTables({ sessionId, modRoot, manifest });
  return { sessionId, modRoot, table: 'ships' as const };
}
const entries: EntityLocationEntry[] = [{ kind: 'table', table: 'ships', id: 'one', name: 'Sample', rowKey: 'row' }];
beforeEach(() => {
  setActivePinia(createPinia());
  vi.resetAllMocks();
  api.query.mockResolvedValue(entries);
});

it('retains the selected project first and incorporates new, renamed and deleted rows without another read', async () => {
  register('first', 'M:/first');
  const current = register('second', 'M:/second');
  useWorkspaceStore().activateModTable(current.modRoot);
  const tables = useCsvEditorStore();
  tables.applyTableIndex(current, csvTableIndex([csvDraftRow({ id: 'one', name: 'Sample' }, 'row')]));
  const { value: search } = mountSetup(useWorkspaceEntitySearch);
  await flushPromises();
  expect(search.matches.value.map((item) => item.sessionId)).toEqual(['second', 'first']);
  tables.updateCellValue({ ...current, rowKey: 'row', column: 'id' }, 'edited');
  search.search.value = 'edited';
  expect(search.matches.value[0]?.entry).toMatchObject({ id: 'edited', rowKey: 'row' });
  tables.deleteRows(current, ['row']);
  expect(search.matches.value).toEqual([]);
  const created = tables.addNewRow(current)!;
  tables.updateCellValue({ ...current, rowKey: created.rowKey, column: 'name' }, 'edited');
  expect(search.matches.value[0]?.entry).toMatchObject({ name: 'edited', rowKey: created.rowKey });
  expect(api.query).toHaveBeenCalledTimes(2);
  expect(entries[0]!.id).toBe('one');
});

it('releases the prior session and retries just the failing catalog', async () => {
  const own = register('first', 'M:/first');
  register('peer', 'M:/second');
  let resolve!: (value: EntityLocationEntry[]) => void;
  api.query
    .mockReturnValueOnce(
      new Promise((done) => {
        resolve = done;
      }),
    )
    .mockRejectedValueOnce(new Error('catalog'));
  const { value: search } = mountSetup(useWorkspaceEntitySearch);
  try {
    await flushPromises();
    expect([...search.failed]).toEqual(['peer']);
    useProjectStore().removeProjectManifest(own.modRoot);
    await flushPromises();
    expect(api.query.mock.calls[0]![1]?.aborted).toBe(true);
    search.retry();
    resolve(entries);
    await flushPromises();
    expect(api.query.mock.calls.map(([session]) => session)).toEqual(['first', 'peer', 'peer']);
    expect(search.matches.value.map((match) => match.sessionId)).toEqual(['peer']);
    expect(search.pending.size).toBe(0);
    expect(search.failed.size).toBe(0);
  } finally {
    resolve(entries);
  }
});
