import { useProjectStore } from '@/stores/project.store';
import { createPinia, setActivePinia } from 'pinia';
import { flushPromises } from '@vue/test-utils';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  codeEditor: vi.fn(async () => []),
  connect: vi.fn(),
  spec: vi.fn(),
  openMod: vi.fn(),
  entity: vi.fn(),
  records: vi.fn(),
  text: vi.fn(),
  feedback: {
    success: vi.fn(),
    info: vi.fn(),
    warning: vi.fn(),
    error: vi.fn(),
    confirmDanger: vi.fn(),
    confirmWarning: vi.fn(),
    choose: vi.fn(async () => null),
  },
  navigation: {
    navigateToModOverview: vi.fn(),
    navigateToFileBrowser: vi.fn(),
    navigateToModTable: vi.fn(),
    navigateToModJson: vi.fn(),
    navigateToModFileHistory: vi.fn(),
    activateModTab: vi.fn(),
  },
}));
vi.mock('@/services/entity-query.service', () => ({ queryEntityRecords: mocks.records, querySessionEntity: mocks.entity }));
vi.mock('@/windows/text-editor.window', () => ({ openTextEditorWindow: mocks.text }));
vi.mock('@/services/code-editor.service', () => ({ openCodeEditor: mocks.codeEditor }));
vi.mock('@/windows/window-context.window', () => ({ listenCodeLocations: mocks.connect }));
vi.mock('@/windows/spec-editor.window', () => ({ openSpecEditorWindow: mocks.spec }));

vi.mock('@/orchestrators/workspace-opening.orchestrator', () => ({ openWorkspaceMod: mocks.openMod }));

vi.mock('@/app/composables/use-app-feedback', () => ({
  useAppFeedback: () => mocks.feedback,
}));

vi.mock('@/orchestrators/workspace-navigation.orchestrator', () => ({
  navigateToModOverview: mocks.navigation.navigateToModOverview,
  navigateToFileBrowser: mocks.navigation.navigateToFileBrowser,
  navigateToModTable: mocks.navigation.navigateToModTable,
  navigateToModJson: mocks.navigation.navigateToModJson,
  navigateToModFileHistory: mocks.navigation.navigateToModFileHistory,
  activateModTab: mocks.navigation.activateModTab,
}));

import { useWorkspaceNavigationActions } from './use-workspace-navigation-actions';
import { useDraftSessionsStore } from '@/stores/draft-sessions.store';
import { useWorkspaceStore } from '@/stores/workspace.store';
import { ref } from 'vue';
import { useCsvEditorStore } from '@/stores/csv-editor.store';
import type { ProjectManifest } from '@/shared/types';
import { TABLE_KEYS } from '@/shared/types';
import { useSaveCommandStore } from '@/stores/save-command.store';
import { useCoreAssetsStore } from '@/stores/core-assets.store';
import { gameCoreDirectoryPath } from '@/shared/lib/paths';
import { sessionUpdateFixture } from '@/test/fixtures/write-result';
import { jsonFileFixture } from '@/test/fixtures/json-file';

describe('useWorkspaceNavigationActions', () => {
  it('opens an empty project window with the captured identity while retaining the page', async () => {
    const root = 'M:/sample',
      workspace = useWorkspaceStore();
    useProjectStore().registerProjectManifest(sessionUpdateFixture('sample', root).content.manifest);
    workspace.registerMod({ modRoot: root, displayName: 'Sample', version: '', status: 'ready' });
    workspace.activateModTab(root);
    const page = workspace.currentView;
    useWorkspaceNavigationActions().openProjectCodeEditor(root);
    await flushPromises();
    expect(mocks.codeEditor).toHaveBeenCalledExactlyOnceWith({ sessionId: 'sample', modRoot: root, files: [] });
    expect(workspace.currentView).toBe(page);
  });
  beforeEach(() => {
    setActivePinia(createPinia());
    vi.clearAllMocks();
    mocks.openMod.mockResolvedValue({ type: 'mod-loaded', warnings: [] });
  });

  it('routes code locations through current records and exact spec paths and releases the listener', async () => {
    const sessionId = 'script',
      modRoot = 'M:/script';
    const manifest = sessionUpdateFixture(sessionId, modRoot).content.manifest;
    useProjectStore().registerProjectManifest(manifest);
    const workspace = useWorkspaceStore();
    const clear = vi.fn(),
      stop = vi.fn();
    mocks.connect.mockResolvedValueOnce(stop);
    const release = useWorkspaceNavigationActions().connectCodeLocations(clear);
    const receive = mocks.connect.mock.calls[0]![0];
    const owner = { sessionId, modRoot, core: false };
    const target = { kind: 'file' as const, entityKind: 'weapon' as const, id: 'light', relPath: 'data/weapons/light.wpn' };
    const request = { ...owner, target, field: 'everyFrameEffect' };
    mocks.records.mockResolvedValueOnce([{ ...target, relPath: 'data/weapons/wrong.wpn', data: {} }]);
    receive(request);
    await flushPromises();
    expect(mocks.spec).not.toHaveBeenCalled();
    expect(mocks.entity).not.toHaveBeenCalled();
    mocks.records.mockResolvedValueOnce([{ ...target, data: {} }]);
    mocks.entity.mockResolvedValueOnce({ target: { source: { path: modRoot + '/' + target.relPath } } });
    receive(request);
    await flushPromises();
    expect(mocks.spec).toHaveBeenCalledExactlyOnceWith({
      sessionId,
      modRoot,
      starsectorRoot: manifest.starsectorRoot,
      kind: 'weapon',
      field: 'everyFrameEffect',
      id: 'light',
    });
    const table = { kind: 'table' as const, table: 'hullmods' as const, id: 'item', rowKey: 'second' };
    mocks.records.mockResolvedValueOnce([
      { ...table, rowKey: 'first', data: {} },
      { ...table, data: {} },
    ]);
    receive({ ...owner, target: table, field: 'script' });
    await flushPromises();
    expect(workspace.entityLocation).toEqual({ sessionId, modRoot, ...table, field: 'script' });
    receive({ ...owner, target: { kind: 'miscConfig', file: 'settings' }, field: 'plugins["entry"]' });
    expect(workspace.entityLocation).toEqual({ sessionId, modRoot, kind: 'misc-config', id: 'settings', field: 'plugins["entry"]' });
    receive({ ...owner, target: { kind: 'modInfo' }, field: 'file.modPlugin' });
    expect(workspace.entityLocation).toEqual({ sessionId, modRoot, kind: 'mod-info', id: 'mod-info', field: 'file.modPlugin' });
    vi.spyOn(useSaveCommandStore(), 'waitForSaves').mockResolvedValueOnce(true);
    receive(request);
    useProjectStore().removeProjectManifest(modRoot);
    await flushPromises();
    expect(mocks.records).toHaveBeenCalledTimes(3);
    expect(mocks.spec).toHaveBeenCalledTimes(1);
    release();
    await flushPromises();
    expect(stop).toHaveBeenCalledOnce();
    receive(request);
    expect(clear).toHaveBeenCalledTimes(6);
    expect(mocks.feedback.error).not.toHaveBeenCalled();
  });
  it('uses registered fixed files and checks the actual mission directory before showing a descriptor', async () => {
    const sessionId = 'script',
      modRoot = 'M:/script';
    useProjectStore().registerProjectManifest(sessionUpdateFixture(sessionId, modRoot).content.manifest);
    const workspace = useWorkspaceStore();
    mocks.connect.mockResolvedValueOnce(vi.fn());
    const stop = useWorkspaceNavigationActions().connectCodeLocations(vi.fn());
    const receive = mocks.connect.mock.calls[0]![0],
      owner = { sessionId, modRoot, core: false };
    receive({ ...owner, target: { kind: 'miscConfig', file: 'strings' }, field: 'file["tag.key"]' });
    expect(workspace.entityLocation).toEqual({ sessionId, modRoot, kind: 'misc-config', id: 'strings', field: 'file["tag.key"]' });
    const request = { ...owner, target: { kind: 'mission', id: 'sample' }, field: 'descriptor.title' };
    for (const id of ['wrong', 'sample']) {
      mocks.entity.mockResolvedValueOnce({ id: 'sample', target: { source: { path: modRoot + '/data/missions/' + id } } });
      receive(request);
      await flushPromises();
      expect(workspace.entityLocation?.kind).toBe(id === 'sample' ? 'mission' : 'misc-config');
    }
    expect(workspace.entityLocation).toEqual({ sessionId, modRoot, kind: 'mission', id: 'sample', field: 'descriptor.title' });
    stop();
  });
  it('opens the requested nested spec value by original offset and discards a late read after navigation', async () => {
    const sessionId = 'w',
      modRoot = 'M:/spec';
    useProjectStore().registerProjectManifest(sessionUpdateFixture(sessionId, modRoot).content.manifest);
    const record = {
      kind: 'file' as const,
      entityKind: 'ship' as const,
      id: 'one',
      name: 'One',
      relPath: 'data/hulls/one.ship',
      data: { builtInWeapons: { A: 'gun', B: 'gun' } },
    };
    const project = { sessionId, modRoot, name: 'W', records: [record], lookup: [modRoot] };
    const path = modRoot + '/' + record.relPath;
    const document = jsonFileFixture({ hullName: '星🚀', ...record.data });
    const source = { target: { source: { path } }, document };
    mocks.entity.mockResolvedValueOnce(source);
    const nav = useWorkspaceNavigationActions();
    const location = { project, record, originalId: record.id, draft: false };
    nav.locateRecord(location, 'builtInWeapons["B"]');
    await flushPromises();
    expect(mocks.entity).toHaveBeenCalledExactlyOnceWith(sessionId, 'ship', 'one');
    expect(mocks.text).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ sessionId, modRoot, path, line: 1, column: document.source.lastIndexOf('"gun"') + 1 }),
    );
    let finish!: (value: unknown) => void;
    mocks.entity.mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    nav.locateRecord(location, 'builtInWeapons["A"]');
    nav.navigateToModTable(modRoot, 'ships');
    finish(source);
    await flushPromises();
    expect(mocks.text).toHaveBeenCalledTimes(1);
    expect(mocks.feedback.error).not.toHaveBeenCalled();
  });

  it('rebinds the same occurrence of a Core row to an opened session and rejects a changed source', async () => {
    const modRoot = gameCoreDirectoryPath('M:/game');
    useProjectStore().registerProjectManifest(sessionUpdateFixture('opened', modRoot).content.manifest);
    const record = {
      kind: 'table' as const,
      table: 'weapons' as const,
      id: 'gun',
      name: 'Second',
      rowKey: 'weapons:source:6',
      data: { OPs: '1.5' },
    };
    const records = [{ ...record, name: 'First', rowKey: 'weapons:source:4' }, record];
    const project = { sessionId: 'reader', modRoot, name: 'Core', records, lookup: [modRoot], openCore: 'M:/game' };
    const location = { project, record, originalId: 'gun', draft: false };
    const rows = records.map((row, index) => ({ ...row, rowKey: 'stable-' + index }));
    mocks.records.mockResolvedValueOnce(rows);
    const nav = useWorkspaceNavigationActions();
    nav.locateRecord(location, 'OPs');
    await flushPromises();
    expect(mocks.openMod).toHaveBeenCalledExactlyOnceWith(modRoot, 'M:/game');
    expect(mocks.records).toHaveBeenCalledExactlyOnceWith('opened', { id: 'gun', core: false, tables: { weapons: ['OPs'] }, files: {} });
    expect(useWorkspaceStore().entityLocation).toMatchObject({ sessionId: 'opened', rowKey: 'stable-1', field: 'OPs' });
    mocks.records.mockResolvedValueOnce([rows[1]]);
    nav.locateRecord(location, 'OPs');
    await flushPromises();
    expect(mocks.navigation.navigateToModTable).toHaveBeenCalledOnce();
    expect(mocks.feedback.info).toHaveBeenCalledOnce();
  });

  it('opens a saved cell at its physical offset and refuses stale or absent fields', async () => {
    const sessionId = 'saved',
      modRoot = 'M:/saved';
    const store = useProjectStore();
    store.registerProjectManifest(sessionUpdateFixture(sessionId, modRoot).content.manifest);
    const record = {
      kind: 'table' as const,
      table: 'ships' as const,
      id: 'ship',
      name: 'First',
      rowKey: 'key',
      data: { 'armor rating': '1.5' },
    };
    const project = { sessionId, modRoot, name: 'M', lookup: [modRoot], records: [record] };
    const location = { project, record, originalId: 'ship', draft: false };
    const saved = { ...record, cell: { raw: '"1.5"', line: 12, column: 33 } };
    const nav = useWorkspaceNavigationActions();
    mocks.records.mockResolvedValueOnce([saved]);
    nav.locateRecord(location, 'armor rating', true);
    await flushPromises();
    expect(mocks.records).toHaveBeenCalledExactlyOnceWith(sessionId, {
      core: false,
      id: 'ship',
      tables: { ships: ['armor rating'] },
      files: {},
      locate: { rowKey: 'key', column: 'armor rating' },
    });
    const path = store.tableWriteTargets.find((item) => item.table === 'ships')!.path;
    expect(mocks.text).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ sessionId, modRoot, path, line: 12, column: 33, contextLabel: 'armor rating' }),
    );
    for (const input of [record, { ...saved, data: { 'armor rating': '2' } }, { ...saved, rowKey: 'other' }]) {
      mocks.records.mockResolvedValueOnce([input]);
      nav.locateRecord(location, 'armor rating', true);
      await flushPromises();
    }
    expect(mocks.feedback.info).toHaveBeenCalledTimes(3);
    expect(mocks.text).toHaveBeenCalledOnce();
    let release!: (value: unknown) => void;
    mocks.records.mockReturnValueOnce(
      new Promise((resolve) => {
        release = resolve;
      }),
    );
    nav.locateRecord(location, 'armor rating', true);
    nav.navigateToModTable(modRoot, 'ships');
    release([saved]);
    await flushPromises();
    expect(mocks.text).toHaveBeenCalledOnce();
  });
  it.each(['accepted', 'superseded', 'failed'])('holds the first Core lookup through reference publication when %s', async (outcome) => {
    const modRoot = gameCoreDirectoryPath('M:/game');
    const store = useProjectStore(),
      workspace = useWorkspaceStore();
    store.registerProjectManifest(sessionUpdateFixture('opened', modRoot).content.manifest);
    workspace.referenceStatus = 'pending';
    const record = { kind: 'table' as const, table: 'weapons' as const, id: 'a', rowKey: 'before', name: '', data: { OPs: '5' } };
    const project = { modRoot, sessionId: 'owner', openCore: 'M:/game', records: [record], lookup: [modRoot], name: 'Core' };
    mocks.records.mockResolvedValue([{ ...record, rowKey: 'after' }]);
    const nav = useWorkspaceNavigationActions();
    nav.locateRecord({ project, record, originalId: 'a', draft: false }, 'OPs');
    await flushPromises();
    expect(mocks.records).not.toHaveBeenCalled();
    store.replaceProjectManifest(sessionUpdateFixture('opened', modRoot).content.manifest);
    if (outcome === 'superseded') nav.navigateToModOverview('M:/other');
    workspace.referenceStatus = outcome === 'failed' ? 'failed' : 'ready';
    await flushPromises();
    if (outcome === 'accepted') {
      expect(mocks.records).toHaveBeenCalledOnce();
      expect(workspace.entityLocation).toMatchObject({ sessionId: 'opened', rowKey: 'after', field: 'OPs' });
    } else {
      expect(mocks.records).not.toHaveBeenCalled();
      expect(workspace.entityLocation).toBeFalsy();
    }
  });
  it('opens Core before locating a duplicate id and uses its new session row key', async () => {
    const modRoot = gameCoreDirectoryPath('M:/game');
    useProjectStore().registerProjectManifest(sessionUpdateFixture('opened', modRoot).content.manifest);
    const record = {
      kind: 'table' as const,
      table: 'descriptions' as const,
      id: 'same',
      name: '',
      rowKey: 'source2',
      data: { type: 'SHIP', text1: 'two' },
    };
    const records = [{ ...record, rowKey: 'source1', data: { type: 'WEAPON', text1: 'other' } }, record];
    const project = { sessionId: 'owner', modRoot, name: 'Core', openCore: 'M:/game', lookup: [modRoot], records };
    const rows = records.map((item, index) => ({ ...item, rowKey: 'local' + index }));
    mocks.records.mockResolvedValueOnce(rows).mockResolvedValueOnce([rows[0], { ...rows[1], cell: { raw: 'two', line: 3, column: 9 } }]);
    useWorkspaceNavigationActions().locateRecord({ project, record, originalId: 'same', draft: false }, 'text1', true);
    await flushPromises();
    expect(mocks.records).toHaveBeenLastCalledWith('opened', {
      id: 'same',
      core: false,
      tables: { descriptions: ['text1', 'type'] },
      files: {},
      locate: { rowKey: 'local1', column: 'text1' },
    });
    expect(mocks.text).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ sessionId: 'opened', modRoot, line: 3, column: 9 }));
  });
  it('routes a renamed JSON draft through the original list identity and keeps its field path', () => {
    const sessionId = 'fleet',
      modRoot = 'M:/fleet';
    useProjectStore().registerProjectManifest(sessionUpdateFixture(sessionId, modRoot).content.manifest);
    const record = {
      kind: 'file' as const,
      entityKind: 'variant' as const,
      id: 'new',
      name: 'One',
      relPath: 'data/variants/old.variant',
      data: {},
    };
    const project = { sessionId, modRoot, name: 'W', records: [record], lookup: [modRoot] };
    const field = 'weaponGroups[1]["weapons"]["B"]';
    useWorkspaceNavigationActions().locateRecord({ project, record, originalId: 'old', draft: true }, field);
    expect(mocks.navigation.navigateToModJson).toHaveBeenCalledExactlyOnceWith(modRoot, 'variants');
    expect(useWorkspaceStore().entityLocation).toEqual({ sessionId, modRoot, kind: 'variant', id: 'old', field });
  });

  it('rechecks a located session after the active save finishes', async () => {
    const mod = { modRoot: 'M:/test', displayName: 'Demo', version: '1', status: 'ready' as const };
    const manifest = sessionUpdateFixture('old', mod.modRoot).content.manifest;
    useProjectStore().registerProjectManifest(manifest);
    useWorkspaceStore().registerMod(mod);
    let finish!: (ok: boolean) => void;
    vi.spyOn(useSaveCommandStore(), 'waitForSaves').mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    const navigation = useWorkspaceNavigationActions();
    const match = {
      mod,
      sessionId: 'old',
      category: '武器',
      entry: { kind: 'table' as const, table: 'weapons' as const, rowKey: 'key', id: 'one', name: 'Sample' },
    };
    navigation.locateEntity(match);
    useProjectStore().registerProjectManifest({ ...manifest, sessionId: 'new' });
    finish(true);
    await flushPromises();
    expect(mocks.navigation.navigateToModTable).not.toHaveBeenCalled();
    expect(mocks.feedback.info).toHaveBeenCalledOnce();
    navigation.locateEntity({ ...match, sessionId: 'new' });
    expect(mocks.navigation.navigateToModTable).toHaveBeenCalledWith(mod.modRoot, 'weapons');
    expect(useWorkspaceStore().entityLocation).toEqual({
      sessionId: 'new',
      modRoot: mod.modRoot,
      kind: 'table',
      table: 'weapons',
      id: 'one',
      rowKey: 'key',
    });
  });

  it('follows the effective Core root and its release', () => {
    const core = useCoreAssetsStore();
    const actions = useWorkspaceNavigationActions();
    expect(actions.coreModRoot.value).toBeNull();
    for (const root of ['D:/game', 'E:/game']) {
      core.reset(root);
      expect(actions.coreModRoot.value).toBe(gameCoreDirectoryPath(root));
    }
    core.reset(null);
    expect(actions.coreModRoot.value).toBeNull();
  });

  it.each([true, false])('uses the current project Core availability %s', (coreAvailable) => {
    const workspace = useWorkspaceStore();
    const manifest = sessionUpdateFixture('sample', 'M:/mod').content.manifest;
    Object.assign(manifest, { starsectorRoot: 'D:/game', coreAvailable });
    useProjectStore().registerProjectManifest(manifest);
    workspace.registerMod({ modRoot: manifest.modRoot, displayName: 'Sample', version: '', status: 'ready' });
    workspace.activateModTab(manifest.modRoot);
    useCoreAssetsStore().reset('D:/game');
    expect(useWorkspaceNavigationActions().coreModRoot.value).toBe(coreAvailable ? gameCoreDirectoryPath('D:/game') : null);
  });

  it.each([true, false])('opens Core through the project flow with loaded status %s', async (loaded) => {
    useCoreAssetsStore().reset('D:/game');
    const modRoot = gameCoreDirectoryPath('D:/game');
    if (loaded) useWorkspaceStore().registerMod({ modRoot, displayName: 'Core', version: '', status: 'ready' });
    useWorkspaceNavigationActions().openCore();
    await flushPromises();
    if (loaded) expect(mocks.navigation.activateModTab).toHaveBeenCalledExactlyOnceWith(modRoot);
    else expect(mocks.openMod).toHaveBeenCalledExactlyOnceWith(modRoot, 'D:/game');
  });

  it.each([true, false])('waits for save outcome %s before opening Core', async (saved) => {
    const saving = ref(true);
    let finish!: (saved: boolean) => void;
    const pending = new Promise<boolean>((resolve) => {
      finish = resolve;
    });
    useSaveCommandStore().registerSaveParticipant({ targetKey: ref('sample'), modRoot: ref('M:/mod'), saving, waitForSave: () => pending });
    useCoreAssetsStore().reset('D:/game');
    useWorkspaceNavigationActions().openCore();
    expect(mocks.openMod).not.toHaveBeenCalled();
    saving.value = false;
    finish(saved);
    await flushPromises();
    expect(mocks.openMod).toHaveBeenCalledTimes(saved ? 1 : 0);
  });

  it.each([true, false])('delivers Core opening feedback for failure %s', async (failed) => {
    useCoreAssetsStore().reset('D:/game');
    const error = new Error('sample failure');
    const warning = { userMessage: 'Sample warning', diagnostic: null };
    if (failed) mocks.openMod.mockRejectedValueOnce(error);
    else mocks.openMod.mockResolvedValueOnce({ type: 'mod-loaded', warnings: [warning] });
    useWorkspaceNavigationActions().openCore();
    await flushPromises();
    if (failed) expect(mocks.feedback.error).toHaveBeenCalledExactlyOnceWith(error, '打开原版失败');
    else expect(mocks.feedback.warning).toHaveBeenCalledExactlyOnceWith(warning);
  });

  it('navigates to a mod overview through the orchestrator', () => {
    const actions = useWorkspaceNavigationActions();
    actions.navigateToModOverview('C:/mods/alpha');
    expect(mocks.navigation.navigateToModOverview).toHaveBeenCalledWith('C:/mods/alpha');
  });

  it.each([true, false])('waits for save outcome %s and uses the latest navigation intent', async (saved) => {
    const saving = ref(true);
    let release!: (saved: boolean) => void;
    const promise = new Promise<boolean>((resolve) => {
      release = resolve;
    });
    useSaveCommandStore().registerSaveParticipant({ targetKey: ref('one'), modRoot: ref('M:/A'), saving, waitForSave: () => promise });
    const actions = useWorkspaceNavigationActions();
    actions.navigateToModTable('M:/B', 'ships');
    actions.navigateToModTable('M:/C', 'weapons');
    expect(mocks.navigation.navigateToModTable).not.toHaveBeenCalled();
    saving.value = false;
    release(saved);
    await promise;
    await flushPromises();
    if (saved) expect(mocks.navigation.navigateToModTable).toHaveBeenCalledExactlyOnceWith('M:/C', 'weapons');
    else expect(mocks.navigation.navigateToModTable).not.toHaveBeenCalled();
  });

  it('routes file browsing through the same draft transition boundary', () => {
    const workspace = useWorkspaceStore();
    workspace.registerMod({ modRoot: 'M:/A', displayName: 'A', version: '', status: 'ready' });
    workspace.activateModJson('M:/A', 'mod-info');
    useWorkspaceNavigationActions().navigateToFileBrowser('M:/A');
    expect(mocks.navigation.navigateToFileBrowser).toHaveBeenCalledWith('M:/A');
  });
  it('navigates to tables and mod tabs', () => {
    const actions = useWorkspaceNavigationActions();
    actions.navigateToModTable('C:/mods/alpha', 'ships');
    actions.activateModTab('C:/mods/alpha');
    expect(mocks.navigation.navigateToModTable).toHaveBeenCalledWith('C:/mods/alpha', 'ships');
    expect(mocks.navigation.activateModTab).toHaveBeenCalledWith('C:/mods/alpha');
  });

  it('switches JSON pages through the orchestrator', () => {
    const workspace = useWorkspaceStore();
    workspace.registerMod({ modRoot: 'C:/mods/alpha', displayName: 'Alpha', version: '', status: 'ready' });
    workspace.activateModTab('C:/mods/alpha');
    const actions = useWorkspaceNavigationActions();
    actions.navigateToModJson('C:/mods/alpha', 'factions');
    expect(mocks.navigation.navigateToModJson).toHaveBeenCalledWith('C:/mods/alpha', 'factions');
  });

  it('navigates to file history through its explicit workspace action', () => {
    const workspace = useWorkspaceStore();
    workspace.registerMod({ modRoot: 'M:/alpha', displayName: 'Alpha', version: '', status: 'ready' });
    const actions = useWorkspaceNavigationActions();
    actions.navigateToModFileHistory('M:/alpha');
    expect(mocks.navigation.navigateToModFileHistory).toHaveBeenCalledExactlyOnceWith('M:/alpha');
    workspace.activateModFileHistory('M:/alpha');
    actions.navigateToModFileHistory('M:/alpha');
    expect(mocks.navigation.navigateToModFileHistory).toHaveBeenCalledOnce();
  });

  it('skips the confirmation and orchestrator when the target JSON page is already active', () => {
    const workspace = useWorkspaceStore();
    workspace.registerMod({ modRoot: 'C:/mods/alpha', displayName: 'Alpha', version: '', status: 'ready' });
    workspace.activateModJson('C:/mods/alpha', 'factions');
    const actions = useWorkspaceNavigationActions();
    actions.navigateToModJson('C:/mods/alpha', 'factions');
    expect(mocks.navigation.navigateToModJson).not.toHaveBeenCalled();
  });

  it('skips tab activation when the requested tab is already active', () => {
    const workspace = useWorkspaceStore();
    workspace.registerMod({ modRoot: 'C:/mods/alpha', displayName: 'Alpha', version: '', status: 'ready' });
    workspace.activateModTab('C:/mods/alpha');
    const actions = useWorkspaceNavigationActions();
    actions.activateModTab('C:/mods/alpha');
    expect(mocks.navigation.activateModTab).not.toHaveBeenCalled();
  });

  it('switches to the overview/settings/about surfaces without a mod context', () => {
    const actions = useWorkspaceNavigationActions();
    actions.showOverview();
    actions.showSettings();
    actions.showAbout();
    const workspace = useWorkspaceStore();
    expect(workspace.currentView).toBe('about');
  });

  it('retains dirty drafts while navigating away from their cached pages', () => {
    const workspace = useWorkspaceStore();
    workspace.registerMod({ modRoot: 'C:/mods/alpha', displayName: 'Alpha', version: '', status: 'ready' });
    workspace.activateModTab('C:/mods/alpha');
    const draftSessions = useDraftSessionsStore();
    draftSessions.registerDraftSession(ref('C:/mods/alpha'), ref(true));
    const actions = useWorkspaceNavigationActions();
    actions.navigateToModOverview('C:/mods/alpha');
    expect(mocks.navigation.navigateToModOverview).toHaveBeenCalledWith('C:/mods/alpha');
    expect(draftSessions.hasUnsavedWorkForMod('C:/mods/alpha')).toBe(true);
    expect(mocks.feedback.confirmWarning).not.toHaveBeenCalled();
  });

  it('commits the departing table input before changing the workspace target', async () => {
    const workspace = useWorkspaceStore();
    const tables = useCsvEditorStore();
    const root = 'M:/A';
    workspace.registerMod({ modRoot: root, displayName: 'A', version: '', status: 'ready' });
    const tablesManifest: ProjectManifest = {
      modRoot: root,
      baseVersions: [],
      starsectorRoot: null,
      coreAvailable: false,
      associatedSpecTables: [],
      modInfo: {},
      tableEntitySummaries: Object.fromEntries(TABLE_KEYS.map((table) => [table, 0])) as ProjectManifest['tableEntitySummaries'],
      entitySummaries: { factions: 0, missions: 0, ships: 0, weapons: 0, projectiles: 0, variants: 0, skins: 0, systems: 0, skills: 0 },
      warnings: [],
      sessionId: 'sA',
      tableSummaries: Object.fromEntries(
        TABLE_KEYS.map((table) => [table, { path: `${table}.csv`, available: table === 'ships', header: ['id'], totalRows: 0 }]),
      ) as ProjectManifest['tableSummaries'],
    };
    tables.initializeModTables({ sessionId: 'sA', modRoot: root, manifest: tablesManifest });
    useProjectStore().registerProjectManifest(tablesManifest);
    workspace.activateModTable(root);
    const dirty = ref(true);
    tables.getTableInputs(root, 'ships').register({
      key: 'row/field',
      label: 'Field',
      dirty,
      commit: () => {
        expect(mocks.navigation.navigateToModTable).not.toHaveBeenCalled();
        dirty.value = false;
        return null;
      },
      focus: vi.fn(),
      cancel: vi.fn(),
    });
    useWorkspaceNavigationActions().navigateToModTable('M:/B', 'weapons');
    await vi.waitFor(() => expect(mocks.navigation.navigateToModTable).toHaveBeenCalledWith('M:/B', 'weapons'));
    expect(dirty.value).toBe(false);
  });
});
