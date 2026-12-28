import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => {
  interface MockWorkspaceStore {
    activeModRoot: string | null;
    currentView: string;
    gameOverview: { starsectorRoot: string };
    mods: Map<string, unknown>;
    activateModOverview: ReturnType<typeof vi.fn>;
    clearModOpeningFailure: ReturnType<typeof vi.fn>;
    clearModOpeningFailures: ReturnType<typeof vi.fn>;
    isModImported: ReturnType<typeof vi.fn>;
    registerMod: ReturnType<typeof vi.fn>;
    getModGeneration: ReturnType<typeof vi.fn>;
    getWorkspaceGeneration: ReturnType<typeof vi.fn>;
    removeLoadedModEntry: ReturnType<typeof vi.fn>;
    setModOpeningFailure: ReturnType<typeof vi.fn>;
    showOverview: ReturnType<typeof vi.fn>;
    updateModInfo: ReturnType<typeof vi.fn>;
    updateModStatus: ReturnType<typeof vi.fn>;
    revokeWorkspaceGeneration: ReturnType<typeof vi.fn>;
  }

  const workspaceStore: MockWorkspaceStore = {
    activeModRoot: null,
    currentView: 'overview',
    gameOverview: { starsectorRoot: 'D:\\game' },
    mods: new Map<string, unknown>(),
    activateModOverview: vi.fn((modRoot: string) => {
      workspaceStore.activeModRoot = modRoot;
      workspaceStore.currentView = 'mod-overview';
    }),
    clearModOpeningFailure: vi.fn(),
    clearModOpeningFailures: vi.fn(),
    isModImported: vi.fn(() => false),
    registerMod: vi.fn((entry: { modRoot: string }) => {
      workspaceStore.mods.set(entry.modRoot, entry);
      return 1;
    }),
    getModGeneration: vi.fn((modRoot: string) => (workspaceStore.mods.has(modRoot) ? 1 : null)),
    getWorkspaceGeneration: vi.fn(() => 0),
    removeLoadedModEntry: vi.fn(),
    setModOpeningFailure: vi.fn(),
    showOverview: vi.fn(() => {
      workspaceStore.currentView = 'overview';
    }),
    updateModInfo: vi.fn(),
    updateModStatus: vi.fn(),
    revokeWorkspaceGeneration: vi.fn(),
  };
  return {
    workspaceStore,
    project: {
      registerProjectManifest: vi.fn(),
      getManifest: vi.fn(() => null),
      getSessionId: vi.fn(() => null),
      removeProjectManifest: vi.fn(),
      setActiveModRoot: vi.fn(),
      setLoading: vi.fn(),
    },
    tables: { initializeModTables: vi.fn(), removeModState: vi.fn() },
    fileHistory: { activateFor: vi.fn(), removeModState: vi.fn() },
    csvHistory: { clearForMod: vi.fn() },
    writeSync: { pending: [], removeModState: vi.fn() },
    fileBrowser: { releaseProjectState: vi.fn() },
    openProject: vi.fn(),
    closeProjectSession: vi.fn(async () => {}),
  };
});

vi.mock('@/stores/workspace.store', () => ({ useWorkspaceStore: () => mocks.workspaceStore }));
vi.mock('@/stores/project.store', () => ({ useProjectStore: () => mocks.project }));
vi.mock('@/stores/csv-editor.store', () => ({ useCsvEditorStore: () => mocks.tables }));
vi.mock('@/stores/file-history.store', () => ({ useFileHistoryStore: () => mocks.fileHistory }));
vi.mock('@/stores/project-sync.store', () => ({ useProjectSyncStore: () => mocks.writeSync }));
vi.mock('@/stores/file-browser.store', () => ({ useFileBrowserStore: () => mocks.fileBrowser }));
vi.mock('@/services/project-sync.service', () => ({ closeProjectSession: mocks.closeProjectSession }));
vi.mock('@/services/project-session.service', () => ({
  openProject: mocks.openProject,
}));
vi.mock('@/services/directory.service', () => ({
  detectDirectoryTarget: vi.fn(),
  scanDirectoryGameOverview: vi.fn(),
}));
vi.mock('@/services/core-assets.service', () => ({
  invalidateCoreCacheForRoot: vi.fn(async () => {}),
}));
vi.mock('@/services/app-log.service', () => ({ recordLogBestEffort: vi.fn() }));
vi.mock('@/services/window.service', () => ({
  beginSessionWindowClose: vi.fn(async () => {}),
  releaseSessionWindowClose: vi.fn(async () => {}),
}));
vi.mock('@/orchestrators/workspace-navigation.orchestrator', () => ({ navigateToModOverview: vi.fn() }));
vi.mock('@/orchestrators/write-recovery.orchestrator', () => ({ probeWriteRecovery: vi.fn(async () => {}) }));

import { openWorkspaceMod } from '@/orchestrators/workspace-opening.orchestrator';

beforeEach(() => {
  mocks.workspaceStore.activeModRoot = null;
  mocks.workspaceStore.currentView = 'overview';
  mocks.workspaceStore.mods.clear();
  mocks.workspaceStore.isModImported.mockReturnValue(false);
  mocks.workspaceStore.removeLoadedModEntry.mockImplementation((modRoot: string) => mocks.workspaceStore.mods.delete(modRoot));
  mocks.openProject.mockResolvedValue({ modInfo: { name: 'Demo' }, warnings: [] });
});

describe('workspace Mod opening navigation', () => {
  it('passes the effective Core source through the existing project opening flow', async () => {
    const modRoot = 'E:\\game\\starsector-core';
    await openWorkspaceMod(modRoot, 'E:\\game');
    expect(mocks.openProject).toHaveBeenCalledExactlyOnceWith(modRoot, 'E:\\game');
    expect(mocks.workspaceStore.currentView).toBe('mod-overview');
  });

  it('enters the opened Mod overview after its ProjectSession loads', async () => {
    const modRoot = 'D:\\game\\mods\\demo';

    const outcome = await openWorkspaceMod(modRoot);

    expect(outcome).toEqual({ type: 'mod-loaded', modRoot, modName: 'Demo', warnings: [] });
    expect(mocks.workspaceStore.activeModRoot).toBe(modRoot);
    expect(mocks.workspaceStore.currentView).toBe('mod-overview');
    expect(mocks.workspaceStore.clearModOpeningFailure).toHaveBeenCalledWith(modRoot);
  });

  it('records a structured runtime failure after rolling back the Mod', async () => {
    const modRoot = '\\\\?\\D:\\game\\mods\\demo';
    mocks.openProject.mockRejectedValue({
      code: 'parse.csv',
      message: 'CSV parse failed',
      location: { path: 'D:\\game\\mods\\demo\\data\\hulls\\ship_data.csv', line: 5, column: null },
    });

    await expect(openWorkspaceMod(modRoot)).rejects.toMatchObject({
      code: 'parse.csv',
      fileTarget: { mode: 'recovery', sessionId: null, modRoot, path: 'D:\\game\\mods\\demo\\data\\hulls\\ship_data.csv' },
    });

    expect(mocks.workspaceStore.removeLoadedModEntry).toHaveBeenCalledWith(modRoot);
    expect(mocks.fileBrowser.releaseProjectState).toHaveBeenCalledWith(modRoot);
    expect(mocks.workspaceStore.setModOpeningFailure).toHaveBeenCalledWith({
      modRoot,
      message: 'CSV 解析失败',
      diagnostic: expect.objectContaining({ code: 'parse.csv', message: 'CSV parse failed' }),
      file: {
        path: 'D:\\game\\mods\\demo\\data\\hulls\\ship_data.csv',
        line: 5,
        column: undefined,
      },
    });
    expect(mocks.workspaceStore.currentView).toBe('overview');
  });
});
