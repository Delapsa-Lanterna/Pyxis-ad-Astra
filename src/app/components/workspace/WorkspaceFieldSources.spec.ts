import { createPinia, setActivePinia } from 'pinia';
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import WorkspaceFieldSources from './WorkspaceFieldSources.vue';
import { useWorkspaceStore } from '@/stores/workspace.store';
import { useProjectStore } from '@/stores/project.store';
import { useCsvEditorStore } from '@/stores/csv-editor.store';
import { initializeSettingsStore } from '@/stores/settings.store';
import { createSettingsFixture } from '@/test/fixtures/settings';
import { sessionUpdateFixture } from '@/test/fixtures/write-result';
import { csvDraftRow, csvTableIndex } from '@/test/fixtures/csv-row';
import { editorUiStubs } from '@/test/unit/ui-stubs';
import { navigateToModTable } from '@/orchestrators/workspace-navigation.orchestrator';
import { invalidateQueryCacheForSession } from '@/services/query-cache.service';

const api = vi.hoisted(() => ({ read: vi.fn(), error: vi.fn() }));
vi.mock('@tauri-apps/api/core', () => ({ invoke: api.read }));
vi.mock('@/app/composables/use-app-feedback', () => ({ useAppFeedback: () => ({ error: api.error }) }));
enableAutoUnmount(afterEach);
const target = { modRoot: 'M:/own', sessionId: 'own', table: 'ships' as const };
const entry = { kind: 'table' as const, table: target.table, id: 'a', name: 'A', rowKey: 'row' };
const armor = 'armor rating';
const subject = { sessionId: target.sessionId, entry, column: armor, columns: [armor, 'hitpoints'] };
const saved = { id: entry.id, name: entry.name, [armor]: '700', hitpoints: '900' };
const address = { ...target, rowKey: entry.rowKey, column: armor };

beforeEach(() => {
  vi.resetAllMocks();
  setActivePinia(createPinia());
  initializeSettingsStore(createSettingsFixture({ editMode: 'plain' }));
  const manifest = sessionUpdateFixture(target.sessionId, target.modRoot).content.manifest;
  manifest.coreAvailable = true;
  manifest.starsectorRoot = 'M:/game';
  const index = csvTableIndex([csvDraftRow(saved, 'row'), csvDraftRow({ ...saved, id: 'b' }, 'another')]);
  manifest.tableSummaries.ships = {
    path: target.modRoot + '/data/hulls/ship_data.csv',
    header: index.header,
    available: true,
    totalRows: 2,
  };
  useWorkspaceStore().registerMod({ modRoot: target.modRoot, displayName: 'Own', version: '1', status: 'ready' });
  useProjectStore().registerProjectManifest(manifest);
  const tables = useCsvEditorStore();
  tables.initializeModTables({ ...target, manifest });
  navigateToModTable(target.modRoot, target.table);
  tables.applyTableIndex(target, index);
  tables.selectRowByKey(target, 'row');
  api.read.mockImplementation(async (_cmd, { payload }) => [
    { ...entry, data: payload.core ? { ...saved, [armor]: '500', hitpoints: '800' } : saved },
  ]);
});
afterEach(() => invalidateQueryCacheForSession(target.sessionId));

async function setup() {
  const tables = useCsvEditorStore();
  tables.updateCellValue(address, '750.5');
  const wrapper = mount(WorkspaceFieldSources, {
    props: { subject },
    global: { stubs: { ...editorUiStubs, 'n-modal': { template: '<div><slot /></div>' } } },
  });
  await flushPromises();
  const button = (text: string) => wrapper.findAll('button').find((item) => item.text() === text);
  const doc = tables.getCsvModState(target.modRoot)!.documents.ships;
  return { tables, wrapper, button, doc };
}

it('explains current input, disk and Core separately and navigates to the selected physical field', async () => {
  const { wrapper, button } = await setup();
  expect(wrapper.text()).toContain('当前草稿');
  expect(wrapper.text()).toContain('"750.5"');
  expect(wrapper.text()).toContain('原版读取 750');
  expect(wrapper.get('[role="alert"]').text()).toContain('整数');
  expect(wrapper.text()).toContain('"700"');
  expect(wrapper.text()).toContain('读取 500');
  expect(wrapper.text()).toContain('比当前 -250');
  await button('查看原文')!.trigger('click');
  await wrapper.get('section:last-of-type').findAll('button').at(-1)!.trigger('click');
  expect(wrapper.emitted('locate')).toMatchObject([
    [{ draft: false, project: { modRoot: target.modRoot } }, armor, true],
    [{ draft: false, project: { openCore: 'M:/game' } }, armor, true],
  ]);
  await button('关联与使用位置')!.trigger('click');
  expect(wrapper.emitted('inspect')).toEqual([[subject]]);
  await button('移除本地覆盖…')!.trigger('click');
  await wrapper.get('select').setValue(JSON.stringify('hitpoints'));
  await flushPromises();
  expect(wrapper.text()).toContain('读取 800');
  expect(button('确认移除整行')).toBeUndefined();
  expect(api.error).not.toHaveBeenCalled();
});

it('invalidates an earlier confirmation when contents, selection or availability change', async () => {
  const { tables, button, doc } = await setup();
  const ask = async () => {
    await flushPromises();
    await button('移除本地覆盖…')!.trigger('click');
    expect(button('确认移除整行')).toBeDefined();
  };
  const reset = async (disabled = true) => {
    await flushPromises();
    expect(button('确认移除整行')).toBeUndefined();
    expect(button('移除本地覆盖…')!.element.disabled).toBe(disabled);
    expect(doc.rows.row!.data[armor]).toBe('750.5');
  };
  await ask();
  tables.lockTable(target, 'owner');
  await reset();
  tables.releaseTableLock('owner');
  await ask();
  tables.selectRowByKey(target, 'another');
  await reset();
  tables.selectRowByKey(target, 'row');
  await ask();
  tables.setSaving(target, true);
  await reset();
  tables.setSaving(target, false);
  await ask();
  doc.externalUpdatePending = true;
  await reset();
  doc.externalUpdatePending = false;
  await ask();
  tables.updateCellValue({ ...address, column: 'hitpoints' }, '950');
  await reset(false);
  await ask();
  tables.updateCellValue(address, '800');
  await flushPromises();
  expect(button('确认移除整行')).toBeUndefined();
  expect(doc.rows.row!.data[armor]).toBe('800');
});

it('only deletes the whole local draft after confirmation and undoes to the exact prior row', async () => {
  const { tables, wrapper, button, doc } = await setup();
  await button('移除本地覆盖…')!.trigger('click');
  await button('取消')!.trigger('click');
  expect(doc.rows.row!.data[armor]).toBe('750.5');
  await button('移除本地覆盖…')!.trigger('click');
  expect(wrapper.text()).toContain('其他列也会改用下一来源');
  await button('确认移除整行')!.trigger('click');
  expect(wrapper.emitted('close')).toHaveLength(1);
  expect(doc.rows.row).toBeUndefined();
  expect(doc.rows.another!.data.id).toBe('b');
  expect(doc.baselineRows.row!.data).toEqual(saved);
  expect(await tables.getTableEditor(target).undo()).toBe(true);
  expect(doc.rows.row!.data).toEqual({ ...saved, [armor]: '750.5' });
  expect(api.error).not.toHaveBeenCalled();
});
