import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { flushPromises } from '@vue/test-utils';
const requestClose = vi.fn(async (scope: CloseScope) => ({
  status: 'closed' as const,
  destroyedWindows: [],
  releasedSessions: scope.kind === 'sessions' ? scope.sessionIds : [],
  diagnostic: null,
}));
import { createPinia, setActivePinia } from 'pinia';
import { openWorkspaceDirectory, openWorkspaceMod, openCreatedWorkspaceMod } from '@/orchestrators/workspace-opening.orchestrator';
import {
  captureWorkspaceCloseTarget,
  closeWorkspaceRuntime,
  removeLoadedModRuntime,
} from '@/orchestrators/workspace-lifecycle.orchestrator';
import { restorePersistedWorkspace } from '@/orchestrators/workspace-persistence.orchestrator';
import { useWorkspaceStore } from '@/stores/workspace.store';
import { useProjectStore } from '@/stores/project.store';
import { useWriteRecoveryStore } from '@/stores/write-recovery.store';
import type { ProjectManifest, CloseScope, WriteRecoveryStatus } from '@/shared/types';

const mocks = vi.hoisted(() => ({
  invoke: vi.fn<(command: string, args: object) => Promise<WriteRecoveryStatus>>(async () => ({ pending: false })),
  openProject: vi.fn(),
  closeProjectSession: vi.fn(async () => {}),
  initializeModTables: vi.fn(),
  loadPersistedWorkspace: vi.fn(),
  scanDirectoryGameOverview: vi.fn(),
  detectDirectoryTarget: vi.fn(),
}));

vi.mock('@/shared/runtime/command.runtime', () => ({ invokeCommand: mocks.invoke }));
vi.mock('@/services/project-sync.service', () => ({ closeProjectSession: mocks.closeProjectSession }));
vi.mock('@/services/project-session.service', () => ({
  openProject: mocks.openProject,
}));
vi.mock('@/services/directory.service', () => ({
  detectDirectoryTarget: mocks.detectDirectoryTarget,
  scanDirectoryGameOverview: mocks.scanDirectoryGameOverview,
}));
vi.mock('@/services/core-assets.service', () => ({
  invalidateCoreCacheForRoot: vi.fn(async () => {}),
}));
vi.mock('@/services/workspace-state.service', () => ({
  loadPersistedWorkspace: mocks.loadPersistedWorkspace,
  savePersistedWorkspace: vi.fn(async () => {}),
}));
vi.mock('@/stores/csv-editor.store', () => ({
  useCsvEditorStore: () => ({ initializeModTables: mocks.initializeModTables, removeModState: vi.fn(), acceptTableSummaries: vi.fn() }),
}));
vi.mock('@/services/app-log.service', () => ({ recordLogBestEffort: vi.fn() }));

const modRoot = 'D:/game/mods/demo';
const interrupted = {
  pending: true,
  reviewId: 'pending',
  transactionId: null,
  operation: 'damaged',
  startedAtMs: null,
  summary: { total: 0, before: 0, after: 0, unchanged: 0, changed: 0, intermediate: 0, unknown: 0 },
  offset: 0,
  nextOffset: null,
  files: [],
} satisfies WriteRecoveryStatus;

function manifest(sessionId: string): ProjectManifest {
  return {
    baseVersions: [],
    sessionId,
    modRoot,
    starsectorRoot: null,
    coreAvailable: false,
    associatedSpecTables: [],
    modInfo: { name: 'Demo' },
    tableSummaries: {} as ProjectManifest['tableSummaries'],
    tableEntitySummaries: {} as ProjectManifest['tableEntitySummaries'],
    entitySummaries: { factions: 0, missions: 0, ships: 0, weapons: 0, projectiles: 0, variants: 0, skins: 0, systems: 0, skills: 0 },
    warnings: [],
  };
}

function pendingOpen() {
  let resolve!: (loaded: ProjectManifest) => void;
  let reject!: (error: Error) => void;
  mocks.openProject.mockReturnValueOnce(
    new Promise<ProjectManifest>((onResolve, onReject) => {
      resolve = onResolve;
      reject = onReject;
    }),
  );
  return { resolve, reject };
}

beforeEach(() => {
  setActivePinia(createPinia());
  vi.resetAllMocks();
});

describe('workspace opening lifecycle', () => {
  it('checks only unreadable Mod roots from a scan, one at a time, without holding the overview or another Mod open', async () => {
    const starsectorRoot = 'D:/game',
      damaged = 'D:/game/mods/broken',
      omitted = 'D:/game/mods/omitted';
    const overview = {
      starsectorRoot,
      modsDir: starsectorRoot + '/mods',
      coreAvailable: true,
      mods: [{ modRoot }],
      warnings: [
        { code: 'scan.mod_info_missing', path: omitted, editTarget: null },
        { code: 'parse.json', path: damaged + '/mod_info.json', editTarget: { modRoot: damaged, path: damaged + '/mod_info.json' } },
        { code: 'scan.mod_info_missing', path: omitted.toUpperCase(), editTarget: null },
        { code: 'scan.mod_id_duplicate', path: modRoot, editTarget: { modRoot, path: modRoot + '/mod_info.json' } },
        { code: 'scan.core_missing', path: starsectorRoot + '/starsector-core', editTarget: null },
      ],
    };
    let finish!: (value: WriteRecoveryStatus) => void;
    const first = new Promise<WriteRecoveryStatus>((resolve) => {
      finish = resolve;
    });
    onTestFinished(async () => {
      finish(interrupted);
      await flushPromises();
    });
    mocks.invoke.mockReturnValueOnce(first).mockRejectedValueOnce({ code: 'path.link_rejected', message: 'invalid' });
    mocks.detectDirectoryTarget.mockResolvedValueOnce({ kind: 'game-root', overview, warnings: overview.warnings });
    const opened = openWorkspaceDirectory(starsectorRoot, null);
    await flushPromises();
    expect(useWorkspaceStore().gameOverview).toEqual(overview);
    expect(mocks.invoke).toHaveBeenCalledExactlyOnceWith('recovery_status', { modRoot: omitted, input: {} });
    mocks.openProject.mockResolvedValueOnce(manifest('manual'));
    const loading = openWorkspaceMod(modRoot, starsectorRoot);
    await flushPromises();
    expect(useProjectStore().getSessionId(modRoot)).toBe('manual');
    expect(mocks.invoke).toHaveBeenCalledOnce();
    finish(interrupted);
    await expect(opened).resolves.toMatchObject({ type: 'game-overview' });
    await expect(loading).resolves.toMatchObject({ type: 'mod-loaded' });
    await flushPromises();
    expect(mocks.invoke.mock.calls.map(([, args]) => args)).toEqual([
      { modRoot: omitted, input: {} },
      { modRoot: damaged, input: {} },
      { modRoot, input: {} },
    ]);
    expect(Array.from(useWriteRecoveryStore().notices.values())).toMatchObject([{ modRoot: omitted, reviewId: 'pending' }]);
  });

  it('cancels queued checks and discards a late result after closing a workspace', async () => {
    let finish!: (value: WriteRecoveryStatus) => void;
    const slow = new Promise<WriteRecoveryStatus>((resolve) => {
      finish = resolve;
    });
    onTestFinished(async () => {
      finish(interrupted);
      await flushPromises();
    });
    mocks.invoke.mockReturnValueOnce(slow);
    const other = 'D:/game/mods/other';
    mocks.openProject.mockResolvedValueOnce(manifest('first')).mockResolvedValueOnce({ ...manifest('second'), modRoot: other });
    const tasks = Promise.all([openWorkspaceMod(modRoot), openWorkspaceMod(other)]);
    await flushPromises();
    expect(useProjectStore().getSessionId(other)).toBe('second');
    expect(mocks.invoke).toHaveBeenCalledOnce();
    await closeWorkspaceRuntime(captureWorkspaceCloseTarget(), requestClose);
    finish(interrupted);
    await tasks;
    await flushPromises();
    expect(mocks.invoke).toHaveBeenCalledOnce();
    expect(useWriteRecoveryStore().notices.size).toBe(0);
  });

  it('checks the selected root even when a missing descriptor prevents directory recognition', async () => {
    mocks.invoke.mockResolvedValueOnce(interrupted);
    mocks.detectDirectoryTarget.mockResolvedValueOnce({ kind: 'unknown', modRoot: null, warnings: [{ message: '缺少描述文件' }] });
    await expect(openWorkspaceDirectory(modRoot, null)).resolves.toEqual({ type: 'unknown', message: '缺少描述文件' });
    expect(Array.from(useWriteRecoveryStore().notices.values())).toMatchObject([{ modRoot, reviewId: 'pending' }]);
    await closeWorkspaceRuntime(captureWorkspaceCloseTarget(), requestClose);
    expect(useWriteRecoveryStore().notices.size).toBe(0);
    expect(mocks.openProject).not.toHaveBeenCalled();
    expect(mocks.invoke).toHaveBeenCalledExactlyOnceWith('recovery_status', { modRoot, input: {} });
  });

  it('keeps a detection failure visible while checking for an interrupted descriptor write', async () => {
    mocks.invoke.mockRejectedValueOnce({ code: 'path.not_directory', message: 'root removed' });
    const failure = new Error('mod_info.json unreadable');
    mocks.detectDirectoryTarget.mockRejectedValueOnce(failure);
    await expect(openWorkspaceDirectory(modRoot, null)).rejects.toBe(failure);
    expect(useWriteRecoveryStore().notices.size).toBe(0);
    expect(mocks.invoke).toHaveBeenCalledExactlyOnceWith('recovery_status', { modRoot, input: {} });
  });

  it('starts one review before parsing a manually opened Mod without blocking reads', async () => {
    mocks.detectDirectoryTarget.mockResolvedValueOnce({ kind: 'external-mod', modRoot, warnings: [] });
    mocks.invoke.mockResolvedValueOnce(interrupted);
    mocks.openProject.mockResolvedValueOnce(manifest('manual'));
    await expect(openWorkspaceDirectory(modRoot, null)).resolves.toMatchObject({ type: 'mod-loaded' });
    expect(mocks.invoke).toHaveBeenCalledExactlyOnceWith('recovery_status', { modRoot, input: {} });
    expect(mocks.invoke).toHaveBeenCalledBefore(mocks.openProject);
    expect(useProjectStore().getSessionId(modRoot)).toBe('manual');
    expect(useWriteRecoveryStore().notices.size).toBe(1);
    await removeLoadedModRuntime(modRoot, requestClose);
    expect(useWriteRecoveryStore().notices.size).toBe(0);
  });

  it('checks a restored root even when parsing its descriptor fails', async () => {
    mocks.loadPersistedWorkspace.mockResolvedValue({
      mods: [{ modRoot, displayName: 'Demo', version: '' }],
      starsectorRoot: null,
      columnWidths: {},
    });
    mocks.invoke.mockResolvedValueOnce(interrupted);
    const failure = new Error('mod_info.json truncated');
    mocks.openProject.mockRejectedValueOnce(failure);
    const onModRestoreError = vi.fn();
    await restorePersistedWorkspace({ onModRestoreError });
    expect(onModRestoreError).toHaveBeenCalledWith(modRoot, 'Demo', failure);
    expect(Array.from(useWriteRecoveryStore().notices.values())).toMatchObject([{ modRoot, reviewId: 'pending' }]);
    expect(mocks.invoke).toHaveBeenCalledExactlyOnceWith('recovery_status', { modRoot, input: {} });
    expect(mocks.invoke).toHaveBeenCalledBefore(mocks.openProject);
  });
  it('keeps a manual review available after cleanup of an unreadable manifest', async () => {
    mocks.invoke.mockResolvedValueOnce(interrupted);
    mocks.openProject.mockRejectedValueOnce({ code: 'parse.json', message: 'bad descriptor', location: null });
    await expect(openWorkspaceMod(modRoot)).rejects.toMatchObject({ code: 'parse.json' });
    expect(useWorkspaceStore().hasLoadedMods).toBe(false);
    expect(Array.from(useWriteRecoveryStore().notices.values())).toMatchObject([{ modRoot, reviewId: 'pending' }]);
  });

  it('keeps reading available on interruption storage failure and offers a fresh status check', async () => {
    mocks.invoke.mockRejectedValueOnce({ code: 'recovery.storage', message: 'unavailable' });
    mocks.openProject.mockResolvedValueOnce(manifest('read-only'));
    await expect(openWorkspaceMod(modRoot)).resolves.toMatchObject({ type: 'mod-loaded' });
    expect(useProjectStore().getSessionId(modRoot)).toBe('read-only');
    expect(Array.from(useWriteRecoveryStore().notices.values())).toMatchObject([
      { modRoot, reviewId: null, problem: expect.stringContaining('中断记录') },
    ]);
  });

  it('releases a late Core session when its last isolated Mod closes', async () => {
    const external = 'A:/detached/demo',
      core = 'B:/game/starsector-core';
    const workspace = useWorkspaceStore();
    workspace.registerMod({ modRoot: external, displayName: 'External', version: '', status: 'ready' });
    useProjectStore().registerProjectManifest({ ...manifest('external'), modRoot: external });
    const pending = pendingOpen(),
      opening = openWorkspaceMod(core, 'B:/game');
    await removeLoadedModRuntime(external, requestClose);
    expect(workspace.hasWorkspaceContext).toBe(false);
    pending.resolve({ ...manifest('late-core'), modRoot: core, starsectorRoot: 'B:/game' });
    await expect(opening).resolves.toEqual({ type: 'cancelled', modRoot: core });
    expect(mocks.closeProjectSession).toHaveBeenCalledExactlyOnceWith('late-core');
    expect(useProjectStore().manifests.size).toBe(0);
  });
  it('closes a late session after its loading Mod is removed', async () => {
    const pending = pendingOpen();
    const opening = openWorkspaceMod(modRoot);
    await removeLoadedModRuntime(modRoot, requestClose);
    pending.resolve(manifest('stale'));
    await expect(opening).resolves.toEqual({ type: 'cancelled', modRoot });
    expect(mocks.closeProjectSession).toHaveBeenCalledWith('stale');
    expect(useProjectStore().getManifest(modRoot)).toBeNull();
    expect(useWorkspaceStore().isModImported(modRoot)).toBe(false);
    expect(mocks.initializeModTables).not.toHaveBeenCalled();
  });

  it('cancels a directory detection that finishes after workspace close', async () => {
    let resolveDetection!: (result: unknown) => void;
    mocks.detectDirectoryTarget.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveDetection = resolve;
      }),
    );
    const opening = openWorkspaceDirectory(modRoot, null);
    await closeWorkspaceRuntime(captureWorkspaceCloseTarget(), requestClose);
    resolveDetection({ kind: 'unknown', modRoot: null, starsectorRoot: null, overview: null, warnings: [] });
    await expect(opening).resolves.toEqual({ type: 'cancelled', modRoot });
  });

  it('keeps the new opening when the previous request succeeds later', async () => {
    const pending = pendingOpen();
    const oldOpening = openWorkspaceMod(modRoot);
    await removeLoadedModRuntime(modRoot, requestClose);
    mocks.openProject.mockResolvedValueOnce(manifest('current'));
    await openWorkspaceMod(modRoot);
    pending.resolve(manifest('stale'));
    await oldOpening;
    expect(useProjectStore().getSessionId(modRoot)).toBe('current');
    expect(useWorkspaceStore().mods.get(modRoot)?.status).toBe('ready');
    expect(mocks.closeProjectSession).toHaveBeenCalledExactlyOnceWith('stale');
    expect(mocks.initializeModTables).toHaveBeenCalledTimes(1);
  });

  it('keeps the new opening when the previous request fails later', async () => {
    const pending = pendingOpen();
    const oldOpening = openWorkspaceMod(modRoot);
    await removeLoadedModRuntime(modRoot, requestClose);
    mocks.openProject.mockResolvedValueOnce(manifest('current'));
    await openWorkspaceMod(modRoot);
    pending.reject(new Error('old opening failed'));
    await expect(oldOpening).resolves.toEqual({ type: 'cancelled', modRoot });
    expect(useProjectStore().getSessionId(modRoot)).toBe('current');
    expect(useWorkspaceStore().hasModOpeningFailures).toBe(false);
  });

  it('closes every late session after the captured workspace is closed', async () => {
    const pending = pendingOpen();
    const opening = openWorkspaceMod(modRoot);
    await closeWorkspaceRuntime(captureWorkspaceCloseTarget(), requestClose);
    pending.resolve(manifest('stale'));
    await opening;
    expect(useWorkspaceStore().hasLoadedMods).toBe(false);
    expect(useProjectStore().manifests.size).toBe(0);
    expect(mocks.closeProjectSession).toHaveBeenCalledWith('stale');
  });

  it('cancels restored targets removed before their session responses arrive', async () => {
    mocks.loadPersistedWorkspace.mockResolvedValue({
      mods: [
        { modRoot, displayName: 'Demo', version: '' },
        { modRoot: 'D:/game/mods/queued', displayName: 'Queued', version: '' },
      ],
      starsectorRoot: null,
      columnWidths: {},
    });
    const pending = pendingOpen();
    const restoring = restorePersistedWorkspace({ onModRestoreError: vi.fn() });
    await vi.waitFor(() => expect(mocks.openProject).toHaveBeenCalledTimes(1));
    await closeWorkspaceRuntime(captureWorkspaceCloseTarget(), requestClose);
    pending.resolve(manifest('restored-stale'));
    await restoring;
    expect(useProjectStore().manifests.size).toBe(0);
    expect(mocks.initializeModTables).not.toHaveBeenCalled();
    expect(mocks.closeProjectSession).toHaveBeenCalledWith('restored-stale');
    expect(mocks.openProject).toHaveBeenCalledTimes(1);
    expect(useWorkspaceStore().loadedModCount).toBe(0);
  });

  it('keeps the game overview closed when its restore scan completes later', async () => {
    const starsectorRoot = 'D:/game';
    mocks.loadPersistedWorkspace.mockResolvedValue({
      mods: [{ modRoot, displayName: 'Demo', version: '' }],
      starsectorRoot,
      gameMods: [],
      gameWarnings: [],
      columnWidths: {},
    });
    let resolveScan!: (overview: unknown) => void;
    mocks.scanDirectoryGameOverview.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveScan = resolve;
      }),
    );
    const restoring = restorePersistedWorkspace({ onModRestoreError: vi.fn() });
    await vi.waitFor(() => expect(mocks.scanDirectoryGameOverview).toHaveBeenCalledTimes(1));
    await closeWorkspaceRuntime(captureWorkspaceCloseTarget(), requestClose);
    resolveScan({ starsectorRoot, mods: [], warnings: [] });
    await restoring;
    expect(useWorkspaceStore().gameOverview).toBeNull();
    expect(mocks.openProject).not.toHaveBeenCalled();
  });
});

describe('created Mod workspace acceptance', () => {
  it('accepts the created session through the current workspace opening', async () => {
    mocks.openProject.mockResolvedValueOnce(manifest('created'));
    await expect(openCreatedWorkspaceMod({ modRoot, starsectorRoot: null })).resolves.toEqual({ modName: 'Demo', warnings: [] });
    expect(useProjectStore().getSessionId(modRoot)).toBe('created');
    expect(mocks.initializeModTables).toHaveBeenCalledOnce();
  });
  it('closes a created session that finishes after its Mod is removed', async () => {
    const pending = pendingOpen();
    const opening = openCreatedWorkspaceMod({ modRoot, starsectorRoot: null });
    await removeLoadedModRuntime(modRoot, requestClose);
    pending.resolve(manifest('late-created'));
    await expect(opening).resolves.toBeNull();
    expect(mocks.closeProjectSession).toHaveBeenCalledExactlyOnceWith('late-created');
    expect(mocks.initializeModTables).not.toHaveBeenCalled();
  });
  it('keeps the workspace closed after a created Mod overview scan arrives late', async () => {
    let finish!: (overview: unknown) => void;
    mocks.scanDirectoryGameOverview.mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    const opening = openCreatedWorkspaceMod({ modRoot, starsectorRoot: 'D:/game' });
    await closeWorkspaceRuntime(captureWorkspaceCloseTarget(), requestClose);
    finish({ starsectorRoot: 'D:/game', mods: [], warnings: [] });
    await expect(opening).resolves.toBeNull();
    expect(useWorkspaceStore().gameOverview).toBeNull();
    expect(mocks.openProject).not.toHaveBeenCalled();
  });
  it('reports a created target already accepted by the workspace', async () => {
    mocks.openProject.mockResolvedValueOnce(manifest('existing'));
    await openWorkspaceMod(modRoot);
    await expect(openCreatedWorkspaceMod({ modRoot, starsectorRoot: null })).rejects.toMatchObject({ action: 'open-created-mod' });
    expect(mocks.openProject).toHaveBeenCalledOnce();
  });
});
