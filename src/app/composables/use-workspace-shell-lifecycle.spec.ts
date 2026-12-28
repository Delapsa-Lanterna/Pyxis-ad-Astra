import { flushPromises, mount } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { useWriteRecoveryStore } from '@/stores/write-recovery.store';
vi.mock('@/app/composables/use-window-close-state', () => ({ useWindowCloseRequest: () => vi.fn() }));
import { useWorkspaceShellLifecycle } from './use-workspace-shell-lifecycle';
import { initializeSettingsStore } from '@/stores/settings.store';
import { createSettingsFixture } from '@/test/fixtures/settings';
import type { AppFeedback } from '@/shared/types';
import { useWorkspaceStore } from '@/stores/workspace.store';
import { useProjectStore } from '@/stores/project.store';
import { useSaveCommandStore } from '@/stores/save-command.store';
import { sessionUpdateFixture } from '@/test/fixtures/write-result';
import type * as ProjectSyncOrchestratorModule from '@/orchestrators/project-sync.orchestrator';

const mocks = vi.hoisted(() => ({
  identity: vi.fn(),
  events: vi.fn(),
  restore: vi.fn(),
  stopPersistence: vi.fn(),
  finishRestore: vi.fn(async () => {}),
  publish: vi.fn(async () => {}),
}));
vi.mock('@/orchestrators/project-sync.orchestrator', async (importOriginal) => ({
  ...(await importOriginal<typeof ProjectSyncOrchestratorModule>()),
  publishReferenceSources: mocks.publish,
}));
vi.mock('@/orchestrators/workspace-persistence.orchestrator', () => ({
  restorePersistedWorkspace: mocks.restore,
  watchWorkspacePersistence: () => ({ beginRestore: vi.fn(), finishRestore: mocks.finishRestore, stop: mocks.stopPersistence }),
}));
vi.mock('@/orchestrators/core-assets.orchestrator', () => ({ loadCoreFields: vi.fn() }));
vi.mock('@/services/app-log.service', () => ({ recordLogBestEffort: vi.fn() }));
beforeEach(() => {
  vi.clearAllMocks();
  mocks.restore.mockResolvedValue(undefined);
  mocks.finishRestore.mockResolvedValue(undefined);
  setActivePinia(createPinia());
  initializeSettingsStore(createSettingsFixture());
});
const feedback: AppFeedback = {
  success: vi.fn(),
  info: vi.fn(),
  warning: vi.fn(),
  error: vi.fn(),
  confirmDanger: vi.fn(),
  confirmWarning: vi.fn(),
  choose: vi.fn(async () => null),
};

function mountShell() {
  return mount({
    setup() {
      useWorkspaceShellLifecycle(feedback, async () => []);
      return () => null;
    },
  });
}

describe('workspace shell listener lifecycle', () => {
  it('keeps interruption details after startup removes a Mod with a damaged descriptor', async () => {
    const root = 'M:/broken';
    const recovery = useWriteRecoveryStore();
    mocks.restore.mockImplementationOnce(async ({ onModRestoreError }) => {
      useWorkspaceStore().registerMod({ modRoot: root, displayName: 'Broken', version: '', status: 'loading' });
      recovery.accept(root, {
        pending: true,
        reviewId: 'startup',
        transactionId: null,
        operation: 'damaged',
        startedAtMs: null,
        summary: { total: 0, before: 0, after: 0, unchanged: 0, changed: 0, intermediate: 0, unknown: 0 },
        offset: 0,
        nextOffset: null,
        files: [],
      });
      await onModRestoreError(root, 'Broken', new Error('mod_info.json'));
    });
    const wrapper = mountShell();
    onTestFinished(() => wrapper.unmount());
    await flushPromises();
    expect(useWorkspaceStore().hasLoadedMods).toBe(false);
    expect(useWorkspaceStore().hasModOpeningFailures).toBe(true);
    expect(Array.from(recovery.notices.values())).toMatchObject([{ modRoot: root, reviewId: 'startup' }]);
    expect(feedback.error).toHaveBeenCalledOnce();
  });
  it.each([
    ['active', false],
    ['active', true],
    ['released', false],
    ['released', true],
  ] as const)('holds closing until the %s shell finalizes its snapshot, rejected=%s', async (owner, rejected) => {
    let finish!: () => void, fail!: (error: Error) => void;
    const error = new Error('snapshot unavailable');
    mocks.finishRestore.mockReturnValueOnce(
      new Promise<void>((resolve, reject) => {
        finish = resolve;
        fail = reject;
      }),
    );
    const wrapper = mountShell();
    await flushPromises();
    expect(mocks.finishRestore).toHaveBeenCalledExactlyOnceWith(true);
    let settled = false;
    const closing = useSaveCommandStore()
      .settleCloseActions()
      .then(() => {
        settled = true;
      });
    await flushPromises();
    expect(settled).toBe(false);
    if (owner === 'released') wrapper.unmount();
    if (rejected) fail(error);
    else finish();
    await closing;
    await flushPromises();
    expect(settled).toBe(true);
    expect(feedback.error).toHaveBeenCalledTimes(rejected && owner === 'active' ? 1 : 0);
    if (rejected && owner === 'active') expect(feedback.error).toHaveBeenCalledWith(error, '保存工作区状态失败');
    if (owner === 'active') wrapper.unmount();
    expect(mocks.stopPersistence).toHaveBeenCalledOnce();
  });
  it.each(['restore-error', 'released'] as const)('finishes without persisting a %s restore', async (stage) => {
    let finish!: () => void, fail!: (error: Error) => void;
    const error = new Error('restore unavailable');
    mocks.restore.mockReturnValueOnce(
      new Promise<void>((resolve, reject) => {
        finish = resolve;
        fail = reject;
      }),
    );
    const wrapper = mountShell();
    await flushPromises();
    if (stage === 'released') {
      wrapper.unmount();
      finish();
    } else fail(error);
    await flushPromises();
    expect(mocks.finishRestore).toHaveBeenCalledExactlyOnceWith(false);
    expect(feedback.error).toHaveBeenCalledTimes(stage === 'restore-error' ? 1 : 0);
    if (stage === 'restore-error') wrapper.unmount();
  });

  it('publishes only ready sessions while restored tabs load and fail', async () => {
    const wrapper = mountShell();
    await flushPromises();
    const workspace = useWorkspaceStore();
    const project = useProjectStore();
    workspace.applyPersistedWorkspaceSnapshot({
      mods: ['atlas', 'beacon', 'comet'].map((id) => ({ modRoot: `M:/${id}`, displayName: id, version: '', referenceable: true })),
      starsectorRoot: null,
      gameMods: [],
      gameWarnings: [],
      columnWidths: {},
    });
    await flushPromises();
    expect(mocks.publish).toHaveBeenCalledTimes(0);
    project.registerProjectManifest(sessionUpdateFixture('beacon', 'M:/beacon').content.manifest);
    await flushPromises();
    expect(mocks.publish).toHaveBeenCalledTimes(0);
    workspace.updateModStatus('M:/beacon', 'ready');
    await flushPromises();
    const beacon = { sessionId: 'beacon', modRoot: 'M:/beacon' };
    expect(mocks.publish).toHaveBeenCalledExactlyOnceWith([beacon], ['beacon']);
    workspace.updateModStatus('M:/comet', 'error');
    await flushPromises();
    expect(mocks.publish).toHaveBeenCalledTimes(1);
    project.registerProjectManifest(sessionUpdateFixture('atlas', 'M:/atlas').content.manifest);
    workspace.updateModStatus('M:/atlas', 'ready');
    await flushPromises();
    const atlas = { sessionId: 'atlas', modRoot: 'M:/atlas' };
    expect(mocks.publish).toHaveBeenNthCalledWith(2, [atlas, beacon], ['atlas', 'beacon']);
    workspace.removeLoadedModEntry('M:/beacon');
    project.removeProjectManifest('M:/beacon');
    await flushPromises();
    expect(mocks.publish).toHaveBeenNthCalledWith(3, [atlas], ['atlas']);
    expect(mocks.publish).toHaveBeenCalledTimes(3);
    expect(feedback.error).toHaveBeenCalledTimes(0);
    wrapper.unmount();
  });

  it('publishes the current tab order when the first source becomes available and clears the last source', async () => {
    const wrapper = mountShell();
    await flushPromises();
    const workspace = useWorkspaceStore();
    const project = useProjectStore();
    for (const id of ['atlas', 'beacon', 'comet']) {
      const modRoot = `M:/${id}`;
      project.registerProjectManifest({ ...sessionUpdateFixture(id, modRoot).content.manifest, modInfo: { id } });
      workspace.registerMod({ modRoot, displayName: id, version: '', status: 'ready' });
      await flushPromises();
    }
    workspace.moveMod('M:/comet', 'M:/atlas', false);
    await flushPromises();
    expect(mocks.publish).toHaveBeenCalledTimes(0);
    const beacon = { sessionId: 'beacon', modRoot: 'M:/beacon' };
    workspace.setModReferenceable('M:/beacon', true);
    await flushPromises();
    expect(mocks.publish).toHaveBeenCalledExactlyOnceWith([beacon], ['comet', 'atlas', 'beacon']);
    workspace.moveMod('M:/beacon', 'M:/atlas', false);
    await flushPromises();
    expect(mocks.publish).toHaveBeenNthCalledWith(2, [beacon], ['comet', 'beacon', 'atlas']);
    workspace.setModReferenceable('M:/beacon', false);
    await flushPromises();
    expect(mocks.publish).toHaveBeenNthCalledWith(3, [], ['comet', 'beacon', 'atlas']);
    workspace.removeLoadedModEntry('M:/comet');
    project.removeProjectManifest('M:/comet');
    await flushPromises();
    expect(mocks.publish).toHaveBeenCalledTimes(3);
    const manifest = project.getManifest('M:/atlas')!;
    project.replaceProjectManifest({ ...manifest, modInfo: { id: 'atlas', dependencies: [{ id: 'beacon' }] } });
    workspace.setModReferenceable('M:/beacon', undefined);
    await flushPromises();
    expect(mocks.publish).toHaveBeenNthCalledWith(4, [beacon], ['beacon', 'atlas']);
    expect(mocks.publish).toHaveBeenCalledTimes(4);
    expect(feedback.error).toHaveBeenCalledTimes(0);
    wrapper.unmount();
  });

  it('holds the latest publication pending and can explicitly republish a failed removal', async () => {
    const wrapper = mountShell();
    await flushPromises();
    const workspace = useWorkspaceStore();
    const modRoot = 'M:/source';
    useProjectStore().registerProjectManifest(sessionUpdateFixture('source', modRoot).content.manifest);
    let finish!: () => void;
    const first = new Promise<void>((resolve) => {
      finish = resolve;
    });
    let fail!: (error: Error) => void;
    mocks.publish.mockReturnValueOnce(first).mockImplementationOnce(
      () =>
        new Promise<void>((_, reject) => {
          fail = reject;
        }),
    );
    workspace.registerMod({ modRoot, displayName: 'source', version: '', status: 'ready', referenceable: true });
    await flushPromises();
    expect(workspace.referenceStatus).toBe('pending');
    workspace.setModReferenceable(modRoot, false);
    await flushPromises();
    expect(mocks.publish).toHaveBeenCalledTimes(1);
    finish();
    await flushPromises();
    expect(mocks.publish).toHaveBeenNthCalledWith(2, [], ['source']);
    expect(workspace.referenceStatus).toBe('pending');
    const error = new Error('Unavailable');
    fail(error);
    await flushPromises();
    expect(workspace.referenceStatus).toBe('failed');
    expect(feedback.error).toHaveBeenCalledWith(error, '更新引用来源失败');
    workspace.retryReferences();
    await flushPromises();
    expect(mocks.publish).toHaveBeenNthCalledWith(3, [], ['source']);
    expect(workspace.referenceStatus).toBe('ready');
    wrapper.unmount();
  });
  it('publishes changed reference sequences and releases the shell after startup', async () => {
    mocks.restore.mockImplementation(async () => {});
    const wrapper = mountShell();
    await flushPromises();
    const workspace = useWorkspaceStore();
    const project = useProjectStore();
    for (const id of ['atlas', 'beacon', 'comet']) {
      const modRoot = `M:/${id}`;
      workspace.registerMod({ modRoot, displayName: id, version: '', status: 'ready' });
      const manifest = sessionUpdateFixture(id, modRoot).content.manifest;
      project.registerProjectManifest({ ...manifest, modInfo: { id } });
    }
    const manifest = project.getManifest('M:/atlas')!;
    project.replaceProjectManifest({ ...manifest, modInfo: { id: 'atlas', dependencies: [{ id: 'beacon' }, { id: 'comet' }] } });
    await flushPromises();
    const beacon = { sessionId: 'beacon', modRoot: 'M:/beacon' };
    const comet = { sessionId: 'comet', modRoot: 'M:/comet' };
    expect(mocks.publish).toHaveBeenCalledExactlyOnceWith([beacon, comet], ['atlas', 'beacon', 'comet']);
    workspace.setModReferenceable('M:/beacon', true);
    await flushPromises();
    expect(mocks.publish).toHaveBeenCalledTimes(1);
    workspace.moveMod('M:/comet', 'M:/beacon', false);
    await flushPromises();
    expect(mocks.publish).toHaveBeenLastCalledWith([comet, beacon], ['atlas', 'comet', 'beacon']);
    workspace.setModReferenceable('M:/beacon', false);
    await flushPromises();
    expect(mocks.publish).toHaveBeenLastCalledWith([comet], ['atlas', 'comet', 'beacon']);
    workspace.setModReferenceable('M:/beacon', undefined);
    await flushPromises();
    expect(mocks.publish).toHaveBeenLastCalledWith([comet, beacon], ['atlas', 'comet', 'beacon']);
    project.replaceProjectManifest({ ...manifest, modInfo: { id: 'atlas' } });
    await flushPromises();
    expect(mocks.publish).toHaveBeenLastCalledWith([], ['atlas', 'comet', 'beacon']);
    expect(mocks.publish).toHaveBeenCalledTimes(5);
    wrapper.unmount();
    await flushPromises();
    expect(mocks.restore).toHaveBeenCalledOnce();
    expect(mocks.stopPersistence).toHaveBeenCalledOnce();
  });
});
