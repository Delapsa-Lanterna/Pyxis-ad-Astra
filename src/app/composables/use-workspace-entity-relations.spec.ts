import { createPinia, setActivePinia } from 'pinia';
import { enableAutoUnmount, flushPromises } from '@vue/test-utils';
import { ref, shallowRef } from 'vue';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { useWorkspaceEntityRelations } from './use-workspace-entity-relations';
import { useWorkspaceStore } from '@/stores/workspace.store';
import { useProjectStore } from '@/stores/project.store';
import { useCsvEditorStore } from '@/stores/csv-editor.store';
import { useJsonEditorStore } from '@/stores/json-editor.store';
import { sessionUpdateFixture } from '@/test/fixtures/write-result';
import { entityTargetFixture } from '@/test/fixtures/entity-target';
import { csvDraftRow, csvTableIndex } from '@/test/fixtures/csv-row';
import { mountSetup } from '@/test/unit/mount-setup';
import { invalidateQueryCacheByProject, invalidateQueryCacheForSession } from '@/services/query-cache.service';
import type { EntityRecord, RowData } from '@/shared/types';

const api = vi.hoisted(() => ({ read: vi.fn(), error: vi.fn() }));
vi.mock('@tauri-apps/api/core', () => ({ invoke: api.read }));
vi.mock('@/app/composables/use-app-feedback', () => ({ useAppFeedback: () => ({ error: api.error }) }));
enableAutoUnmount(afterEach);

const ship = { kind: 'table' as const, table: 'ships' as const, id: 'one', name: 'First', rowKey: 'row' };
const entry = { sessionId: 'own', entry: ship };
const records: EntityRecord[] = [
  { ...ship, data: { 'system id': 'drive' } },
  { kind: 'file', entityKind: 'variant', id: 'v', name: '', relPath: 'data/variants/v.variant', data: { hullId: 'one' } },
];
function register(sessionId = 'own', modRoot = 'M:/own', core = false) {
  const manifest = sessionUpdateFixture(sessionId, modRoot).content.manifest;
  if (core) {
    manifest.coreAvailable = true;
    manifest.starsectorRoot = 'M:/game';
  }
  useWorkspaceStore().registerMod({ modRoot, displayName: sessionId, version: '1', status: 'ready' });
  useProjectStore().registerProjectManifest(manifest);
  useCsvEditorStore().initializeModTables({ sessionId, modRoot, manifest });
  return { sessionId, modRoot, table: 'ships' as const };
}

beforeEach(() => {
  setActivePinia(createPinia());
  vi.resetAllMocks();
  api.read.mockResolvedValue(records);
});
afterEach(() => {
  for (const id of ['own', 'core', 'second']) invalidateQueryCacheForSession(id);
});

it('tracks table and file drafts through a rename, replacement and release without fetching again', async () => {
  const current = register();
  const tables = useCsvEditorStore();
  tables.applyTableIndex(current, csvTableIndex([csvDraftRow({ id: 'one', name: 'First', 'system id': 'drive' }, 'row')]));
  const {
    value: { result },
  } = mountSetup(() => useWorkspaceEntityRelations(() => entry));
  await flushPromises();
  expect(result.value!.links.map((link) => link.use?.id)).toEqual(['drive', 'one']);
  tables.updateCellValue({ ...current, rowKey: 'row', column: 'id' }, 'new');
  expect(result.value!.links.at(-1)).toMatchObject({ previous: true });
  const json = useJsonEditorStore();
  const identity = {
    modRoot: current.modRoot,
    sessionId: current.sessionId,
    id: 'v',
    kind: 'variant' as const,
    entity: entityTargetFixture('variant', 'v'),
  };
  const target = shallowRef(identity);
  const draftValue = shallowRef<RowData>({ variantId: 'v', hullId: 'new' });
  json.retainDocument('v', 'own', current.modRoot, () => ({
    dispose: vi.fn(),
    value: {
      session: {
        binding: Symbol(),
        reclaimable: ref(false),
        target,
        sourceTarget: target,
        sourceMissing: ref(false),
        dirty: ref(true),
        draftValue,
        record: shallowRef({ target: identity, value: records[1]!.data, baseVersions: [], resources: {}, document: null }),
      },
    },
  }));
  expect(result.value!.links.at(-1)).toMatchObject({ previous: false, location: { draft: true }, use: { id: 'new' } });
  draftValue.value = { variantId: 'v', hullId: 'elsewhere' };
  expect(result.value!.links).toHaveLength(1);
  json.releaseEntity('own', 'variant', 'v');
  expect(result.value!.links.at(-1)).toMatchObject({ previous: true, location: { draft: false } });
  tables.deleteRows(current, ['row']);
  expect(result.value).toBeNull();
  invalidateQueryCacheForSession('own');
  await flushPromises();
  expect(result.value).toBeNull();
  expect(api.read.mock.calls.filter(([cmd]) => cmd === 'query_entity_records')).toHaveLength(1);
});

it('loads Core only once and switches to the matching open project tab without duplicate users', async () => {
  register('own', 'M:/own', true);
  const core = { kind: 'table', table: 'shipSystems', rowKey: 'core-row', name: '', id: 'drive', data: {} };
  api.read.mockImplementation(async (_cmd, { payload }) => (payload.core || payload.sessionId === 'core' ? [core] : records));
  const {
    value: { projects, result },
  } = mountSetup(() => useWorkspaceEntityRelations(() => entry));
  await flushPromises();
  expect(projects.value).toHaveLength(2);
  expect(result.value!.links[0]!.location.project.openCore).toBe('M:/game');
  expect(api.read.mock.calls.map(([, args]) => [args.payload.sessionId, args.payload.core])).toEqual([
    ['own', false],
    ['own', true],
  ]);
  register('core', 'M:/game/starsector-core', true);
  await flushPromises();
  expect(projects.value).toHaveLength(2);
  expect(result.value!.links[0]!.location.project).toMatchObject({ sessionId: 'core', modRoot: 'M:/game/starsector-core' });
  expect(api.read.mock.calls.filter(([cmd]) => cmd === 'query_entity_records')).toHaveLength(3);
});

it('drops expired reads and recovers after a visible failure using the new session', async () => {
  const own = register();
  let release!: (value: EntityRecord[]) => void;
  api.read
    .mockReturnValueOnce(
      new Promise((resolve) => {
        release = resolve;
      }),
    )
    .mockRejectedValueOnce(new Error('fixture'));
  const id = ref('own');
  const { value: viewer } = mountSetup(() => useWorkspaceEntityRelations(() => ({ ...entry, sessionId: id.value })));
  await flushPromises();
  try {
    expect(viewer.status.value).toContain('正在查找关联和使用位置');
    expect(viewer.failed.value).toBe(false);
    const project = useProjectStore();
    project.removeProjectManifest(own.modRoot);
    project.registerProjectManifest(sessionUpdateFixture('second', own.modRoot).content.manifest);
    id.value = 'second';
    await flushPromises();
    expect(api.error).toHaveBeenCalledOnce();
    expect(viewer.failed.value).toBe(true);
    expect(viewer.status.value).toMatch(/查找.*使用位置.*失败/);
    viewer.retry();
    await flushPromises();
    expect(viewer.result.value!.current.project.sessionId).toBe('second');
    expect(viewer.status.value).toBe('');
    expect(viewer.failed.value).toBe(false);
    release([]);
    await flushPromises();
    expect(viewer.result.value!.links).toHaveLength(2);
    api.read.mockResolvedValue([records[0]]);
    invalidateQueryCacheByProject('second', {
      tables: ['weapons'],
      entities: [],
      queryScopes: [],
      paths: [],
      resources: [],
      session: false,
    });
    await flushPromises();
    expect(viewer.result.value!.links).toHaveLength(1);
    expect(api.read).toHaveBeenCalledTimes(4);
  } finally {
    release([]);
  }
});
