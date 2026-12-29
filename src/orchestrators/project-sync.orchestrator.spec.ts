import type * as ProjectSyncServiceModule from '@/services/project-sync.service';
import type * as ResourceMediaServiceModule from '@/services/resource-media.service';
import type * as QueryCacheServiceModule from '@/services/query-cache.service';
import type * as WindowEventErrorsOrchestratorModule from '@/orchestrators/window-event-errors.orchestrator';
import { formatError } from '@/shared/lib/errors';
import { dialogText } from '@/test/unit/dialog-text';
import { createPinia, setActivePinia } from 'pinia';
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import type { ProjectSyncDelivery, CommittedWriteEvent, WriteResult, AppFeedback } from '@/shared/types';
import { savedWriteFixture, sessionUpdateFixture } from '@/test/fixtures/write-result';
import { entityTargetFixture } from '@/test/fixtures/entity-target';

const mocks = vi.hoisted(() => ({
  receive: null as null | ((message: ProjectSyncDelivery) => void),
  register: vi.fn<typeof ProjectSyncServiceModule.registerSaveWindow>(),
  references: vi.fn<typeof ProjectSyncServiceModule.setReferenceSources>(),
  unregister: vi.fn<typeof ProjectSyncServiceModule.unregisterSaveWindow>(),
  resolve: vi.fn<typeof ProjectSyncServiceModule.resolveSaveSources>(),
  wait: vi.fn<typeof ProjectSyncServiceModule.waitProjectSaves>(),
  abandon: vi.fn<typeof ProjectSyncServiceModule.abandonProjectSaves>(),
  retry: vi.fn<typeof ProjectSyncServiceModule.retryProjectSave>(),
  media: vi.fn<typeof ResourceMediaServiceModule.invalidateResourceMediaByProject>(),
  query: vi.fn<typeof QueryCacheServiceModule.invalidateQueryCacheByProject>(),
  report: vi.fn<typeof WindowEventErrorsOrchestratorModule.recordWindowEventHandlerError>(),
}));
vi.mock('@/services/project-sync.service', () => ({
  registerSaveWindow: mocks.register,
  unregisterSaveWindow: mocks.unregister,
  retryProjectSave: mocks.retry,
  refreshProjectSources: vi.fn(),
  resolveSaveSources: mocks.resolve,
  abandonProjectSaves: mocks.abandon,
  waitProjectSaves: mocks.wait,
  setReferenceSources: mocks.references,
}));
vi.mock('@/services/query-cache.service', () => ({ invalidateQueryCacheByProject: mocks.query }));
vi.mock('@/services/resource-media.service', () => ({ invalidateResourceMediaByProject: mocks.media }));
vi.mock('@/orchestrators/window-event-errors.orchestrator', () => ({ recordWindowEventHandlerError: mocks.report }));
vi.mock('@/services/app-log.service', () => ({ recordLogBestEffort: vi.fn() }));
vi.mock('@/windows/current.window', () => ({ currentWindowLabel: () => 'main' }));

import {
  listenSavedContent,
  observeSavedContent,
  listenSavedIdentity,
  beginSavedWrite,
  retryPendingWrites,
  pauseProjectDisplay,
  runCloseSave,
  releaseProjectContentConsumers,
  retryPendingSessionSyncs,
  startProjectSync,
  settleProjectSaves,
  settleSavedContent,
  publishReferenceSources,
  observeCoreContent,
} from './project-sync.orchestrator';
import { currentReferenceRevision } from '@/services/project-readiness.service';
import { useProjectSyncStore } from '@/stores/project-sync.store';
import { useProjectStore } from '@/stores/project.store';
import { useFileHistoryStore } from '@/stores/file-history.store';
import { useEditTargetDraftSession } from '@/app/composables/use-edit-target-draft-session';
import type { SaveCommandRequest } from '@/shared/runtime/command.runtime';

const nativeWaits = new Map<string, (value: unknown) => void>();
async function invokeSave(request: SaveCommandRequest) {
  return new Promise<unknown>((resolve) => nativeWaits.set(request.id, resolve));
}
const root = 'C:/mods/queue';
function event(id = 1, originWindowLabel = 'peer'): CommittedWriteEvent {
  const result = savedWriteFixture({ speed: id });

  result.requestId = 'request-' + id;
  result.history.revision = id;
  result.identityChanges = [{ before: entityTargetFixture('ship', 'before'), after: entityTargetFixture('ship', 'after') }];
  const update = sessionUpdateFixture('s1', root);
  update.content.invalidation.paths = ['notes.txt'];
  result.sessionUpdates = [update];
  return { originWindowLabel, sessionId: 's1', modRoot: root, reason: 'save', result };
}
function deliver(value: CommittedWriteEvent) {
  mocks.receive!({ kind: 'saved', requestId: value.result.requestId!, event: value });
  nativeWaits.get(value.result.requestId!)?.(value.result);
}
beforeEach(() => {
  setActivePinia(createPinia());
  vi.resetAllMocks();
  mocks.register.mockImplementation(async (receive) => {
    mocks.receive = receive;
  });
  mocks.unregister.mockResolvedValue(undefined);
  nativeWaits.clear();
  mocks.retry.mockResolvedValue(undefined);
  useProjectStore().registerProjectManifest(sessionUpdateFixture('s1', root).content.manifest);
});

describe('ordered save consumption', () => {
  it('keeps a closing editor until its own delayed receipt has finished', async () => {
    const stop = await startProjectSync();
    onTestFinished(stop);
    let finish!: () => void;
    const slow = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const accepted = vi.fn(),
      completed = vi.fn();
    const saved = event(7, 'main');
    const write = vi.fn<(request: SaveCommandRequest) => Promise<typeof saved.result>>().mockResolvedValue(saved.result);
    const close = runCloseSave(
      71,
      () =>
        beginSavedWrite(write, () => [
          async () => {
            await slow;
            accepted();
          },
        ]).result,
    ).then(completed);
    await flushPromises();
    const request = write.mock.calls[0]![0];
    expect(request.closeOperationId).toBe(71);
    expect(completed).not.toHaveBeenCalled();
    saved.result.requestId = request.id;
    deliver(saved);
    await flushPromises();
    expect(completed).not.toHaveBeenCalled();
    finish();
    await close;
    expect(accepted).toHaveBeenCalledOnce();
    expect(completed).toHaveBeenCalledOnce();
    const ordinary = vi.fn<(request: SaveCommandRequest) => Promise<null>>().mockResolvedValue(null);
    await beginSavedWrite(ordinary, () => []).result;
    expect(ordinary.mock.calls[0]![0].closeOperationId).toBeUndefined();
  });
  it('returns blocked close saves to recovery with the same unfinished write', async () => {
    const stop = await startProjectSync();
    onTestFinished(stop);
    const write = vi.fn(invokeSave);
    const close = runCloseSave(92, () => beginSavedWrite(write, () => []).result);
    await flushPromises();
    const requestId = write.mock.calls[0]![0].id;
    const diagnostic = { code: 'write.receipt', message: 'receipt', location: null, committedStage: 'receipt' as const };
    mocks.receive!({ kind: 'blocked', modRoot: root, sessionId: 's1', requestId, diagnostic });
    await expect(close).rejects.toEqual(diagnostic);
    expect(useProjectSyncStore().blocked[0]?.requestId).toBe(requestId);
    const saved = event(3, 'main');
    saved.result.requestId = requestId;
    deliver(saved);
    await flushPromises();
    expect(write).toHaveBeenCalledOnce();
    expect(useProjectSyncStore().blocked).toHaveLength(0);
  });
  it('releases both subscriptions when native registration fails after local registration', async () => {
    const failure = new Error('registration failed');
    mocks.register.mockImplementationOnce(async (receive) => {
      mocks.receive = receive;
      throw failure;
    });
    const content = vi.fn(),
      identity = vi.fn(),
      release = vi.fn();
    await Promise.all([
      expect(listenSavedContent(content, release)).rejects.toBe(failure),
      expect(listenSavedIdentity(identity)).rejects.toBe(failure),
    ]);
    releaseProjectContentConsumers('s1');
    deliver(event());
    await flushPromises();
    expect(release).not.toHaveBeenCalled();
    expect(content).not.toHaveBeenCalled();
    expect(identity).not.toHaveBeenCalled();
  });
  it('retries only the failed Core product while retaining the ordered event', async () => {
    const release = await startProjectSync();
    const fields = vi.fn().mockRejectedValueOnce(new Error('fields')).mockResolvedValue(undefined);
    const graphics = vi.fn().mockResolvedValue(undefined);
    const subscription = observeCoreContent(() => [fields, graphics]);
    onTestFinished(() => {
      subscription.release();
      release();
    });
    mocks.receive!({
      kind: 'coreChanged',
      root: 'G:/products',
      sources: [
        { source: 'core', relPath: 'data' },
        { source: 'core', relPath: 'graphics' },
      ],
    });
    await flushPromises();
    expect(fields).toHaveBeenCalledTimes(1);
    expect(graphics).toHaveBeenCalledTimes(1);
    expect(useProjectSyncStore().blocked).toHaveLength(1);
    const { diagnostic, modRoot } = useProjectSyncStore().blocked[0]!;
    expect(modRoot).toBe('G:/products');
    expect(formatError(diagnostic)).toMatch(/原版.*刷新/);
    expect(diagnostic.message).toContain('fields');
    expect(diagnostic.message).not.toContain('graphics');
    await retryPendingWrites();
    expect(fields).toHaveBeenCalledTimes(2);
    expect(graphics).toHaveBeenCalledTimes(1);
    expect(useProjectSyncStore().blocked).toHaveLength(0);
  });
  it('keeps separate file positions and retries only the unfinished Core updates', async () => {
    const release = await startProjectSync();
    const fields = vi
      .fn()
      .mockRejectedValueOnce({
        code: 'parse.json_syntax',
        message: 'Expected colon',
        location: { path: 'G:/data/settings.json', line: 7, column: 9 },
      })
      .mockResolvedValue(undefined);
    const graphics = vi
      .fn()
      .mockRejectedValueOnce({
        code: 'io.unexpected',
        message: 'Access denied',
        location: { path: 'G:/graphics/image.png', line: null, column: null },
      })
      .mockResolvedValue(undefined);
    const tables = vi.fn().mockResolvedValue(undefined);
    const subscription = observeCoreContent(() => [fields, graphics, tables]);
    onTestFinished(() => {
      subscription.release();
      release();
    });
    mocks.receive!({
      kind: 'coreChanged',
      root: 'G:/',
      sources: [
        { source: 'core', relPath: 'data' },
        { source: 'core', relPath: 'graphics' },
      ],
    });
    await flushPromises();
    const [work] = useProjectSyncStore().blocked;
    expect(work!.diagnostic.location).toBeNull();
    expect(work!.diagnostic.message.split('\n')).toEqual([
      expect.stringMatching(/parse\.json_syntax.*settings\.json.*第 7 行.*第 9 列.*Expected colon/),
      expect.stringMatching(/io\.unexpected.*image\.png.*Access denied/),
    ]);
    expect(formatError(work!.diagnostic)).not.toContain('Access denied');
    await retryPendingWrites();
    expect([fields, graphics, tables].map((update) => update.mock.calls.length)).toEqual([2, 2, 1]);
    expect(useProjectSyncStore().blocked).toHaveLength(0);
  });
  it('source watch review retains and retries a failed Core content step', async () => {
    const release = await startProjectSync();
    const receive = vi.fn().mockRejectedValueOnce(new Error('review Core content failure')).mockResolvedValue(undefined);
    const subscription = observeCoreContent(receive);
    onTestFinished(() => {
      subscription.release();
      release();
    });
    mocks.receive!({ kind: 'coreChanged', root: 'G:/review', sources: [{ source: 'core', relPath: 'graphics' }] });
    await flushPromises();
    const pending = useProjectSyncStore().blocked.length;
    await retryPendingWrites();
    await flushPromises();
    expect({ pending, calls: receive.mock.calls.length }).toEqual({ pending: 1, calls: 2 });
  });

  it('source watch review releases a Core consumer before queued delivery starts', async () => {
    const release = await startProjectSync();
    const receive = vi.fn().mockResolvedValue(undefined);
    const subscription = observeCoreContent(receive);
    onTestFinished(release);
    mocks.receive!({ kind: 'coreChanged', root: 'G:/review', sources: [{ source: 'core', relPath: 'graphics' }] });
    subscription.release();
    await flushPromises();
    expect(receive).toHaveBeenCalledTimes(0);
  });
  it('waits for source saves before publishing the captured reference order', async () => {
    mocks.references.mockResolvedValueOnce(0);
    await publishReferenceSources([
      { sessionId: 'source-b', modRoot: 'M:/beta' },
      { sessionId: 'source-c', modRoot: 'M:/gamma' },
    ]);
    expect(mocks.wait).toHaveBeenCalledExactlyOnceWith(['M:/beta', 'M:/gamma']);
    expect(mocks.references).toHaveBeenCalledExactlyOnceWith(['source-b', 'source-c'], ['source-b', 'source-c']);
  });

  it('accepts a reference revision once and refreshes content through the existing delivery queue', async () => {
    const content = vi.fn();
    await listenSavedContent(content);
    const update = event();
    update.reason = 'refresh';
    update.sessionId = null;
    update.modRoot = '';
    update.result.identityChanges = [];
    update.result.sessionUpdates[0]!.content.invalidation.session = true;
    mocks.receive!({ kind: 'references', snapshot: { revision: 100, sources: [] }, event: update });
    await flushPromises();
    expect(content).toHaveBeenCalledOnce();
    expect(mocks.query).toHaveBeenCalledWith('s1', expect.objectContaining({ session: true }));
    expect(mocks.media).toHaveBeenCalledWith('s1', expect.objectContaining({ session: true }));
    mocks.receive!({ kind: 'references', snapshot: { revision: 99, sources: [] }, event: event(2) });
    await flushPromises();
    expect(content).toHaveBeenCalledOnce();
  });

  it('skips unchanged inputs while preserving missed or failed reference updates', async () => {
    const content = vi.fn();
    await listenSavedContent(content);
    const sources = [{ sessionId: 's1', modRoot: root }];
    const publish = (revision: number, retained: number) => {
      const update = event();
      update.reason = 'refresh';
      update.sessionId = null;
      update.modRoot = '';
      update.result.identityChanges = [];
      update.result.sessionUpdates.push(sessionUpdateFixture('s2', 'C:/mods/receiver'));
      for (const entry of update.result.sessionUpdates) entry.content.invalidation.session = true;
      mocks.receive!({
        kind: 'references',
        snapshot: { revision, sources, retainedScope: { sessionId: 's1', revision: retained } },
        event: update,
      });
      return flushPromises();
    };
    mocks.receive!({
      kind: 'references',
      snapshot: { revision: 201, sources, retainedScope: { sessionId: 's1', revision: 200 } },
      event: null,
    });
    await publish(202, 200);
    await publish(203, 200);
    expect(mocks.media.mock.calls.map(([id]) => id)).toEqual(['s2', 's2']);
    expect(mocks.query.mock.calls.map(([id]) => id)).toEqual(['s2', 's2']);
    expect(content.mock.calls[0]![0].result.sessionUpdates).toMatchObject([{ sessionId: 's2' }]);
    content.mockRejectedValueOnce(new Error('reference content'));
    await publish(205, 204);
    expect(useProjectSyncStore().blocked).toHaveLength(1);
    await publish(206, 204);
    expect(useProjectSyncStore().blocked).toHaveLength(0);
    await publish(207, 204);
    expect(mocks.query.mock.calls.map(([id]) => id)).toEqual(['s2', 's2', 's1', 's2', 's1', 's2', 's2']);
    expect(mocks.media.mock.calls.map(([id]) => id)).toEqual(['s2', 's2', 's1', 's2', 's1', 's2', 's2']);
    expect(content).toHaveBeenCalledTimes(5);
  });

  it.each([false, true])('tracks only local handoff after the command, keeping later edits %s', async (later) => {
    const session = useEditTargetDraftSession<{ speed: number }, { id: string }>({
      emptyValue: { speed: 0 },
      targetKey: (target) => target.id,
      load: () => ({ target: { id: 'a' }, value: { speed: 80 }, baseVersions: [], meta: null }),
      beginSave: beginSavedWrite,
      save: async (target, _value, _versions, _original, request) => {
        const result = (await invokeSave(request!)) as WriteResult<{ speed: number }>;
        return { target, value: result.content!.value, baseVersions: result.baseVersions, meta: null, requestId: request!.id };
      },
    });
    const release = await startProjectSync();
    session.loadBaseForTarget({ target: { id: 'a' }, value: { speed: 80 }, baseVersions: [], meta: null });
    const resume = pauseProjectDisplay();
    try {
      session.setDraft({ speed: 100 });
      useProjectSyncStore().setWaiting(root, true);
      expect(session.savingStatus.value).toBe(false);
      const writing = session.saveDraft();
      expect(session.savingStatus.value).toBe(true);
      await flushPromises();
      const id = [...nativeWaits.keys()][0]!;
      const saved = event(100, 'main');
      saved.result.requestId = id;
      nativeWaits.get(id)!(saved.result);
      await writing;
      expect(session.saving.value).toBe(false);
      expect(await session.waitForSave()).toBe(true);
      expect(session.savingStatus.value).toBe(true);
      if (later) session.setDraft({ speed: 120 });
      mocks.receive!({ kind: 'saved', requestId: id, event: saved });
      useProjectSyncStore().setWaiting(root, false);
      await flushPromises();
      expect(session.savingStatus.value).toBe(true);
      expect(session.baselineSnapshot.value!.value.speed).toBe(80);
      expect(useProjectSyncStore().pending).toHaveLength(1);
    } finally {
      await resume();
    }
    await settleSavedContent(root);
    expect(useProjectSyncStore().pending).toHaveLength(0);
    expect(session.savingStatus.value).toBe(false);
    expect(session.baselineSnapshot.value!.value.speed).toBe(100);
    expect(session.draftValue.value.speed).toBe(later ? 120 : 100);
    expect(session.dirty.value).toBe(later);
    session.dispose();
    release();
  });
  it('ends the local indicator before unrelated consumers and releases cancelled requests', async () => {
    let finish!: () => void;
    const receiving = new Promise<void>((resolve) => {
      finish = resolve;
    });
    await listenSavedContent(() => receiving);
    const operation = beginSavedWrite(invokeSave, () => []);
    expect(operation.isAccepting()).toBe(true);
    await flushPromises();
    const saved = event(100);
    saved.result.requestId = operation.id;
    deliver(saved);
    await operation.result;
    await flushPromises();
    expect(operation.isAccepting()).toBe(false);
    expect(useProjectSyncStore().pending).toHaveLength(1);
    finish();
    await flushPromises();
    expect(useProjectSyncStore().pending).toHaveLength(0);
    const cancelled = beginSavedWrite(
      async () => null,
      () => [],
    );
    await cancelled.result;
    expect(cancelled.isAccepting()).toBe(false);
    const failed = beginSavedWrite(
      async () => {
        throw new Error('declined');
      },
      () => [],
    );
    await expect(failed.result).rejects.toThrow('declined');
    expect(failed.isAccepting()).toBe(false);
  });

  it('accepts captured content once after save completion and retains a later draft', async () => {
    const session = useEditTargetDraftSession<{ speed: number }, { id: string }>({
      emptyValue: { speed: 0 },
      targetKey: (target) => target.id,
      load: () => ({ target: { id: 'a' }, value: { speed: 80 }, baseVersions: [], meta: null }),
      beginSave: beginSavedWrite,
      save: async (target, _value, _versions, _original, request) => {
        const result = (await invokeSave(request!)) as WriteResult<{ speed: number }>;
        return { target, value: result.content!.value, baseVersions: result.baseVersions, meta: null, requestId: request!.id };
      },
    });
    session.loadBaseForTarget({ target: { id: 'a' }, value: { speed: 80 }, baseVersions: [], meta: null });
    const consumer = vi.fn((saved: CommittedWriteEvent) => {
      if (session.acceptsSaveDelivery({ id: 'a' }, saved.result.requestId))
        session.applyExternalForTarget({ target: { id: 'a' }, value: { speed: 0 }, baseVersions: [], meta: null });
    });
    await listenSavedContent(consumer);
    session.setDraft({ speed: 100 });
    const saving = session.saveDraft();
    await flushPromises();
    const id = [...nativeWaits.keys()][0]!;
    session.setDraft({ speed: 80 });
    const saved = event(100);
    saved.result.requestId = id;
    deliver(saved);
    await saving;
    await flushPromises();
    expect(session.baselineSnapshot.value!.value.speed).toBe(100);
    expect(session.draftValue.value.speed).toBe(80);
    expect(session.pendingSnapshot.value).toBeNull();
    expect(consumer).toHaveBeenCalledOnce();
    expect(useProjectSyncStore().pending).toHaveLength(0);
  });
  it.each([true, false])('settles project recovery with explicit abandon choice %s', async (abandon) => {
    const error = {
      code: 'io.unexpected',
      message: 'restore unavailable',
      location: { path: root + '/notes.txt', line: null, column: null },
    };
    mocks.wait.mockRejectedValueOnce(error).mockResolvedValue(undefined);
    useProjectSyncStore().setBlocked({ kind: 'blocked', modRoot: root, sessionId: 's1', requestId: 'restore', diagnostic: error });
    const choose = vi.fn().mockResolvedValue(abandon ? 'abandon' : null);
    const result = settleProjectSaves({ kind: 'sessions', sessionIds: ['s1'] }, {
      choose,
    } as unknown as AppFeedback);
    if (abandon) {
      await result;
      expect(mocks.abandon).toHaveBeenCalledExactlyOnceWith([root]);
      expect(mocks.wait).toHaveBeenCalledTimes(2);
    } else {
      await expect(result).rejects.toBe(error);
      expect(mocks.abandon).not.toHaveBeenCalled();
    }
    const prompt = choose.mock.calls[0]![0];
    expect(prompt.choices[0].label).toContain('关闭');
    expect(dialogText(prompt)).toContain('磁盘上的文件会保持现状');
    expect(dialogText(prompt)).toContain(root + '/notes.txt');
    expect(dialogText(prompt)).toContain('查看详情');
    expect(dialogText(prompt)).not.toContain('请求：restore');
    const details = mount({ render: prompt.content });
    expect(details.text()).not.toContain('restore unavailable');
    await details.get('.n-collapse-item__header-main').trigger('click');
    expect(details.text()).toContain('restore unavailable');
    expect(details.text()).toContain(error.code);
    details.unmount();
  });
  it('explains the blocked write when the waiting window has not received its local notice yet', async () => {
    const error = { code: 'write.history', message: 'lock', committedStage: 'history', location: { path: root + '/a.ship' } };
    mocks.wait.mockRejectedValueOnce(error);
    const choose = vi.fn().mockResolvedValue(null);
    await expect(settleProjectSaves({ kind: 'sessions', sessionIds: ['s1'] }, { choose } as unknown as AppFeedback)).rejects.toBe(error);
    const text = dialogText(choose.mock.calls[0]![0]);
    expect(text).toContain('文件已更改');
    expect(text).toContain('撤销记录');
    expect(text).toContain(root + '/a.ship');
    expect(text).not.toContain('0 个');
    expect(mocks.abandon).not.toHaveBeenCalled();
  });
  it.each(['recreate', null])('asks about exact missing sources and returns the user choice %s', async (choice) => {
    const choose = vi.fn().mockResolvedValue(choice);
    await startProjectSync({ choose } as unknown as AppFeedback);
    mocks.receive!({ kind: 'missing', requestId: 'missing', paths: ['C:/mods/queue/notes.txt'] });
    await flushPromises();
    expect(dialogText(choose.mock.calls[0]![0])).toContain('C:/mods/queue/notes.txt');
    expect(mocks.resolve).toHaveBeenCalledExactlyOnceWith('missing', ['C:/mods/queue/notes.txt'], choice === 'recreate');
  });

  it('completes the save while content continues and retries reading separately', async () => {
    const content = vi.fn().mockRejectedValueOnce(new Error('read')).mockResolvedValue(undefined);
    await listenSavedContent(content);
    const operation = beginSavedWrite(invokeSave, () => []);
    await flushPromises();
    const saved = event();
    saved.result.requestId = operation.id;
    deliver(saved);
    await expect(operation.result).resolves.toBe(saved.result);
    await flushPromises();
    expect(useProjectSyncStore().pending).toHaveLength(1);
    await retryPendingWrites();
    expect(content).toHaveBeenCalledTimes(2);
    expect(mocks.retry).not.toHaveBeenCalled();
    expect(useProjectSyncStore().pending).toHaveLength(0);
  });

  it('keeps one source wait through project recovery and ends it with the actual result', async () => {
    const operation = beginSavedWrite(invokeSave, () => []);
    let finished = false;
    void operation.result.then(() => {
      finished = true;
    });
    await flushPromises();
    mocks.receive!({
      kind: 'blocked',
      requestId: operation.id,
      modRoot: root,
      sessionId: 's1',
      diagnostic: { code: 'io.unexpected', message: 'restore', location: null },
    });
    await flushPromises();
    expect(finished).toBe(false);
    const saved = event();
    saved.result.requestId = operation.id;
    deliver(saved);
    await operation.result;
    await flushPromises();
    expect(finished).toBe(true);
    expect(useProjectSyncStore().pending).toHaveLength(0);
  });

  it('updates current content after a failed older delivery without replaying the old snapshot', async () => {
    const observed: number[] = [];
    const receive = vi.fn((saved: CommittedWriteEvent) => {
      observed.push(saved.result.history.revision);
      if (saved.result.history.revision === 1) throw new Error('read');
    });
    await listenSavedContent(receive);
    deliver(event(1));
    await flushPromises();
    mocks.receive!({ kind: 'waiting', modRoot: root, waiting: true });
    expect(useProjectSyncStore().blocked.map((work) => work.requestId)).toEqual(['request-1']);
    deliver(event(2));
    mocks.receive!({ kind: 'waiting', modRoot: root, waiting: false });
    await flushPromises();
    expect(observed).toEqual([1, 2]);
    expect(useFileHistoryStore().getHistoryStacks(root).revision).toBe(2);
    expect(useProjectSyncStore().pending).toHaveLength(0);
  });

  it.each([false, true])('supersedes a failed read when the next save is already queued and retry=%s', async (retry) => {
    const seen: number[] = [];
    const failed = new Error('first read');
    const resume = await listenSavedContent((saved) => {
      seen.push(saved.result.history.revision);
      if (seen.length === 1) throw failed;
    });
    const sync = useProjectSyncStore();
    const show = pauseProjectDisplay();
    deliver(event(1));
    if (!retry) deliver(event(2));
    await show();
    await flushPromises();
    if (retry) {
      expect(sync.blocked.map((task) => task.requestId)).toEqual(['request-1']);
      deliver(event(2));
    }
    await retryPendingWrites();
    await flushPromises();
    expect(seen).toEqual([1, 2]);
    expect(mocks.report).toHaveBeenCalledExactlyOnceWith(failed, 'save-delivery');
    expect(mocks.query.mock.calls.at(-1)).toEqual(['s1', expect.objectContaining({ session: true })]);
    expect(sync.pending).toHaveLength(0);
    expect(mocks.retry).not.toHaveBeenCalled();
    resume();
  });

  it('keeps the full reference update when the preceding read fails after publication', async () => {
    const accept = vi.fn().mockRejectedValueOnce(new Error('read first'));
    await listenSavedContent(accept);
    const show = pauseProjectDisplay();
    for (const revision of [209, 210]) {
      const next = event(revision);
      next.reason = 'refresh';
      next.sessionId = null;
      next.modRoot = '';
      next.result.identityChanges = [];
      mocks.receive!({
        kind: 'references',
        snapshot: { revision, sources: [], retainedScope: { sessionId: 's1', revision: 208 } },
        event: next,
      });
    }
    await show();
    await flushPromises();
    expect(
      accept.mock.calls.map(([saved]) => saved.result.sessionUpdates.map((update: { sessionId: string }) => update.sessionId)),
    ).toEqual([['s1'], ['s1']]);
    expect(useProjectSyncStore().pending).toHaveLength(0);
  });

  it('carries only unfinished window steps across newer receipts and retries the latest content', async () => {
    const order: string[] = [];
    const transfer = vi.fn(async () => {
      order.push('retarget');
    });
    const release = vi
      .fn(async () => {
        order.push('release');
      })
      .mockRejectedValueOnce(new Error('release one'))
      .mockRejectedValueOnce(new Error('release two'))
      .mockRejectedValueOnce(new Error('release three'));
    const local = vi.fn();
    const stale = vi.fn();
    const operation = beginSavedWrite(invokeSave, () => [local], { targets: [transfer, release], refresh: stale });
    await listenSavedContent((value) => {
      order.push('read ' + value.result.history.revision);
    });
    const first = event(1, 'main');
    first.result.requestId = operation.id;
    await flushPromises();
    deliver(first);
    deliver(event(2));
    deliver(event(3));
    await operation.result;
    await flushPromises();
    const sync = useProjectSyncStore();
    expect(sync.blocked.map((work) => work.requestId)).toEqual(['request-3']);
    expect(operation.isAccepting()).toBe(false);
    expect(order).toEqual(['retarget']);
    await retryPendingWrites();
    expect(order).toEqual(['retarget', 'release', 'read 3']);
    expect(local).toHaveBeenCalledOnce();
    expect(transfer).toHaveBeenCalledOnce();
    expect(release).toHaveBeenCalledTimes(4);
    expect(stale).not.toHaveBeenCalled();
    expect(sync.pending).toHaveLength(0);
  });

  it('skips a replaced task while retrying a different project', async () => {
    const calls: number[] = [];
    const other = event(5);
    other.modRoot = 'C:/mods/other';
    let release!: () => void;
    const wait = new Promise<void>((resolve) => {
      release = resolve;
    });
    await listenSavedContent(async (saved) => {
      calls.push(saved.result.history.revision);
      if (calls.length <= 2) throw new Error('read');
      if (saved.modRoot === other.modRoot) await wait;
    });
    deliver(other);
    deliver(event(1));
    await flushPromises();
    const sync = useProjectSyncStore();
    expect(sync.blocked.map((it) => it.requestId)).toEqual(['request-5', 'request-1']);
    const retry = retryPendingWrites();
    await flushPromises();
    deliver(event(2));
    release();
    await retry;
    await flushPromises();
    expect(calls).toEqual([5, 1, 5, 2]);
    expect(mocks.retry).not.toHaveBeenCalled();
    expect(sync.pending).toHaveLength(0);
  });

  it('follows the final entity, row and file after two superseded deliveries', async () => {
    const identity = vi.fn().mockRejectedValueOnce(new Error('target busy')).mockRejectedValueOnce(new Error('read next'));
    const content = vi.fn();
    await listenSavedIdentity(identity);
    await listenSavedContent(content);
    const first = event(1),
      second = event(2),
      third = event(3);
    for (const [saved, before, after, index] of [
      [first, 'a', 'b', 1],
      [second, 'b', 'c', 2],
      [third, 'c', 'd', 3],
    ] as const) {
      saved.result.identityChanges = [{ before: entityTargetFixture('ship', before), after: entityTargetFixture('ship', after) }];
      saved.result.keyMap = [{ previousKey: 'ships:' + before, nextKey: 'ships:' + after, rowIndex: index }];
      const update = saved.result.sessionUpdates[0]!.content.invalidation;
      update.paths = [before + '.txt'];
      update.renames =
        index === 1
          ? [[root + '/a.txt', root + '/Folder/B.txt']]
          : index === 2
            ? [[root + '/FOLDER', root + '/Other']]
            : [[root + '/Other/b.txt', root + '/final.txt']];
      deliver(saved);
    }
    await flushPromises();
    expect(identity).toHaveBeenCalledTimes(3);
    expect(content).toHaveBeenCalledOnce();
    const { result } = content.mock.calls[0]![0] as CommittedWriteEvent;
    expect(result.identityChanges.map(({ before, after }) => [before.id, after.id])).toEqual([
      ['a', 'd'],
      ['b', 'd'],
      ['c', 'd'],
    ]);
    expect(result.keyMap).toEqual(['a', 'b', 'c'].map((id) => ({ previousKey: 'ships:' + id, nextKey: 'ships:d', rowIndex: 3 })));
    const update = result.sessionUpdates[0]!.content.invalidation;
    expect(update.renames).toEqual([
      [root + '/a.txt', root + '/final.txt'],
      [root + '/FOLDER', root + '/Other'],
      [root + '/Other/b.txt', root + '/final.txt'],
    ]);
    expect(update.paths).toEqual(['a.txt', 'b.txt', 'c.txt']);
    expect(result.content).toBeNull();
    expect(useProjectSyncStore().pending).toHaveLength(0);
  });

  it('owns one channel per window and keeps content subscriptions independent', async () => {
    const first = vi.fn(),
      second = vi.fn();
    const stop = observeSavedContent(first);
    await listenSavedContent(second);
    stop();
    deliver(event());
    await flushPromises();
    expect(mocks.register).toHaveBeenCalledOnce();
    expect(first).not.toHaveBeenCalled();
    expect(second).toHaveBeenCalledOnce();
    expect(useProjectSyncStore().pending).toHaveLength(0);
  });
  it('accepts history and invalidates caches once before waiting for identity and content', async () => {
    const order: string[] = [];
    mocks.media.mockImplementation(() => order.push('media'));
    mocks.query.mockImplementation(() => order.push('cache'));
    const history = vi.spyOn(useFileHistoryStore(), 'applySnapshot');
    await listenSavedIdentity(async () => {
      order.push('identity');
      await Promise.resolve();
      order.push('identity-ready');
    });
    await listenSavedContent(() => {
      order.push('content');
    });
    deliver(event());
    await flushPromises();
    expect(order).toEqual(['media', 'cache', 'identity', 'identity-ready', 'content']);
    expect(history).toHaveBeenCalledOnce();
  });
  it('consumes two distinct saves in delivered order', async () => {
    const receive = vi.fn();
    await listenSavedContent(receive);
    deliver(event(1));
    await flushPromises();
    deliver(event(2));
    await flushPromises();
    expect(receive.mock.calls.map(([event]) => event.result.requestId)).toEqual(['request-1', 'request-2']);
    expect(mocks.query).toHaveBeenCalledTimes(2);
  });
  it('finishes the current event before beginning the next delivered event', async () => {
    let finish!: () => void;
    const order: number[] = [];
    await listenSavedContent(async (event) => {
      const id = Number(event.result.requestId!.split('-').at(-1));
      order.push(id);
      if (id === 1)
        await new Promise<void>((resolve) => {
          finish = resolve;
        });
    });
    deliver(event(1));
    deliver(event(2));
    await flushPromises();
    expect(order).toEqual([1]);
    finish();
    await flushPromises();
    expect(order).toEqual([1, 2]);
  });
  it('runs source acceptance inside the ordered consumer and retries its unfinished step', async () => {
    const order: string[] = [];
    await listenSavedContent(() => {
      order.push('content');
    });
    const accept = vi
      .fn()
      .mockRejectedValueOnce(new Error('source'))
      .mockImplementationOnce(async () => {
        order.push('source');
      });
    const operation = beginSavedWrite(invokeSave, () => [accept]);
    const saved = event(1, 'main');
    saved.result.requestId = operation.id;
    const finished = operation.result;
    await flushPromises();
    deliver(saved);
    await finished;
    await flushPromises();
    expect(order).toEqual([]);
    expect(operation.isAccepting()).toBe(false);
    await retryPendingWrites();
    expect(operation.isAccepting()).toBe(false);
    expect(accept).toHaveBeenCalledTimes(2);
    expect(order).toEqual(['source', 'content']);
    expect(useProjectSyncStore().pending).toHaveLength(0);
  });
  it('continues only unfinished tasks after a content failure', async () => {
    const first = vi.fn(),
      last = vi.fn();
    const failing = vi.fn().mockRejectedValueOnce(new Error('content')).mockResolvedValue(undefined);
    await listenSavedContent(first);
    await listenSavedContent(failing);
    await listenSavedContent(last);
    deliver(event());
    await flushPromises();
    expect(first).toHaveBeenCalledOnce();
    expect(last).not.toHaveBeenCalled();
    expect(useProjectSyncStore().pending[0]?.error?.message).toBe('content');
    mocks.receive!({ kind: 'waiting', modRoot: root, waiting: true });
    mocks.receive!({ kind: 'waiting', modRoot: root, waiting: false });
    expect(useProjectSyncStore().blocked.map((work) => work.requestId)).toEqual(['request-1']);
    await retryPendingSessionSyncs('s1');
    await flushPromises();
    expect(first).toHaveBeenCalledOnce();
    expect(failing).toHaveBeenCalledTimes(2);
    expect(last).toHaveBeenCalledOnce();
    expect(mocks.query).toHaveBeenCalledOnce();
    expect(useProjectSyncStore().pending).toHaveLength(0);
  });
  it('retains pending content until its asynchronous consumer completes', async () => {
    let finish!: () => void;
    await listenSavedContent(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    );
    deliver(event());
    await flushPromises();
    expect(useProjectSyncStore().pending).toHaveLength(1);
    finish();
    await flushPromises();
    expect(useProjectSyncStore().pending).toHaveLength(0);
  });
  it('registers the originating acceptance before dispatch and shares its completion promise', async () => {
    const receive = vi.fn(),
      identity = vi.fn(),
      accept = vi.fn();
    await listenSavedIdentity(identity);
    await listenSavedContent(receive);
    const operation = beginSavedWrite(invokeSave, () => [accept]);
    const one = operation.result,
      two = operation.result;
    expect(one).toBe(two);
    const saved = event(1, 'main');
    saved.result.requestId = operation.id;
    await flushPromises();
    deliver(saved);
    await Promise.all([one, two]);
    await flushPromises();
    expect(accept).toHaveBeenCalledOnce();
    expect(receive).toHaveBeenCalledOnce();
    expect(identity).toHaveBeenCalledOnce();
    expect(useProjectSyncStore().pending).toHaveLength(0);
  });
  it('keeps paused identity work unfinished until resume and successful acceptance', async () => {
    const order: string[] = [];
    const identity = vi
      .fn()
      .mockImplementationOnce(async () => {
        order.push('failed-identity');
        throw new Error('identity');
      })
      .mockImplementationOnce(async () => {
        order.push('identity');
      });
    await listenSavedIdentity(identity);
    await listenSavedContent(() => {
      order.push('content');
    });
    const resume = pauseProjectDisplay();
    deliver(event());
    await flushPromises();
    expect(order).toEqual([]);
    await resume();
    await flushPromises();
    expect(order).toEqual(['failed-identity']);
    await retryPendingSessionSyncs('s1');
    await flushPromises();
    expect(order).toEqual(['failed-identity', 'identity', 'content']);
  });
  it('resumes each nested close pause independently', async () => {
    const receive = vi.fn();
    await listenSavedContent(receive);
    const outer = pauseProjectDisplay();
    const inner = pauseProjectDisplay();
    deliver(event());
    await outer();
    await flushPromises();
    expect(receive).not.toHaveBeenCalled();
    await inner();
    await flushPromises();
    expect(receive).toHaveBeenCalledOnce();
  });
  it('accepts the complete manifest supplied by the saved event', async () => {
    const receive = vi.fn();
    await listenSavedContent(receive);
    const saved = event();
    saved.result.sessionUpdates[0]!.content.manifest.modInfo = { id: 'prepared' };
    deliver(saved);
    await flushPromises();
    expect(receive).toHaveBeenCalledOnce();
    expect(useProjectStore().getManifest(root)!.modInfo).toEqual({ id: 'prepared' });
    expect(mocks.query).toHaveBeenCalledOnce();
  });
  it('retries a blocked request with no session', async () => {
    await startProjectSync();
    mocks.receive!({
      kind: 'blocked',
      requestId: 'recovery',
      modRoot: root,
      sessionId: null,
      diagnostic: { code: 'io.unexpected', message: 'disk', location: null },
    });
    mocks.retry.mockImplementationOnce(async () => mocks.receive!({ kind: 'waiting', modRoot: root, waiting: true }));
    await retryPendingWrites();
    expect(mocks.retry).toHaveBeenCalledExactlyOnceWith('recovery');
    expect(useProjectSyncStore().blocked).toHaveLength(0);
  });
  it('releases every content owner before reporting a release error', async () => {
    const released = vi.fn();
    await listenSavedContent(vi.fn(), () => {
      throw new Error('release');
    });
    await listenSavedContent(vi.fn(), released);
    let failure: unknown;
    try {
      releaseProjectContentConsumers('s1');
    } catch (error) {
      failure = error;
    }
    expect(failure).toBeInstanceOf(AggregateError);
    expect(failure).toMatchObject({ errors: [expect.objectContaining({ message: 'release' })] });
    expect(formatError(failure)).toMatch(/关闭项目.*窗口/);
    expect(released).toHaveBeenCalledExactlyOnceWith('s1');
  });
  it('projects native waiting status per project', async () => {
    await startProjectSync();
    mocks.receive!({ kind: 'waiting', modRoot: root, waiting: true });
    expect(useProjectSyncStore().isWaiting(root.toUpperCase())).toBe(true);
    expect(useProjectSyncStore().isWaiting('C:/mods/other')).toBe(false);
    mocks.receive!({ kind: 'waiting', modRoot: root, waiting: false });
    expect(useProjectSyncStore().isWaiting(root)).toBe(false);
  });
  it('retains a blocked write until its native retry resumes the same request', async () => {
    await startProjectSync();
    mocks.receive!({
      kind: 'blocked',
      modRoot: root,
      requestId: 'disk',
      sessionId: 's1',
      diagnostic: { code: 'io.unexpected', message: 'disk', location: null },
    });
    expect(useProjectSyncStore().blocked).toHaveLength(1);
    mocks.retry.mockImplementationOnce(async () => mocks.receive!({ kind: 'waiting', modRoot: root, waiting: true }));
    await retryPendingSessionSyncs('s1');
    expect(mocks.retry).toHaveBeenCalledExactlyOnceWith('disk');
    expect(useProjectSyncStore().blocked).toHaveLength(0);
    expect(useProjectSyncStore().isWaiting(root)).toBe(true);
  });

  it('keeps one local content failure and retries without invoking project recovery', async () => {
    const receive = vi.fn().mockRejectedValueOnce(new Error('content')).mockResolvedValue(undefined);
    await listenSavedContent(receive);
    deliver(event());
    await flushPromises();
    const sync = useProjectSyncStore();
    expect(sync.pending).toHaveLength(1);
    expect(sync.blocked).toHaveLength(1);
    expect(sync.blocked[0]!.diagnostic).toBe(sync.pending[0]!.error);
    await retryPendingWrites();
    await flushPromises();
    expect(mocks.retry).not.toHaveBeenCalled();
    expect(receive).toHaveBeenCalledTimes(2);
    expect(sync.pending).toHaveLength(0);
    expect(sync.blocked).toHaveLength(0);
  });

  it('completing an ended source preserves another request waiting in the same window', async () => {
    const sync = useProjectSyncStore();
    sync.receive({ id: 'other', event: event(2), tasks: [], running: null, error: null });
    sync.complete('already-ended');
    expect(sync.pending.map((work) => work.id)).toEqual(['other']);
  });

  it.each([true, false])('waits for the requested revision and its acceptance, command first %s', async (commandFirst) => {
    const release = await startProjectSync();
    onTestFinished(release);
    const revision = currentReferenceRevision() + 2;
    let finish!: () => void, received!: () => void;
    const receipt = new Promise<number>((resolve) => {
      finish = () => resolve(revision);
    });
    const applied = new Promise<void>((resolve) => {
      received = resolve;
    });
    const handler = vi.fn(() => applied);
    await listenSavedContent(handler);
    mocks.references.mockReturnValueOnce(receipt);
    const complete = vi.fn();
    const publishing = publishReferenceSources([]).then(complete);
    await flushPromises();
    if (commandFirst) finish();
    mocks.receive!({ kind: 'references', snapshot: { revision: revision - 1, sources: [] }, event: null });
    await flushPromises();
    expect(complete).not.toHaveBeenCalled();
    const update = event();
    update.reason = 'refresh';
    update.sessionId = null;
    update.modRoot = '';
    mocks.receive!({ kind: 'references', snapshot: { revision, sources: [] }, event: update });
    await flushPromises();
    expect(handler).toHaveBeenCalledOnce();
    if (!commandFirst) finish();
    await flushPromises();
    expect(complete).not.toHaveBeenCalled();
    received();
    await publishing;
    expect(complete).toHaveBeenCalledOnce();
  });

  it('reports a failed receipt instead of marking reference publication ready', async () => {
    const release = await startProjectSync();
    onTestFinished(release);
    const revision = currentReferenceRevision() + 1;
    await listenSavedContent(() => {
      throw new Error('reference projection interrupted');
    });
    mocks.references.mockResolvedValueOnce(revision);
    const blocked = expect(publishReferenceSources([])).rejects.toMatchObject({
      message: expect.stringContaining('reference projection interrupted'),
    });
    await flushPromises();
    mocks.receive!({ kind: 'references', snapshot: { revision, sources: [] }, event: event() });
    await blocked;
    expect(useProjectSyncStore().blocked.map((task) => task.requestId)).toEqual(['references:' + revision]);
  });

  it('ends a pending reference publication on window release', async () => {
    const release = await startProjectSync();
    mocks.references.mockResolvedValueOnce(currentReferenceRevision() + 1);
    const waiting = expect(publishReferenceSources([])).rejects.toMatchObject({ code: 'reference.window_destroyed' });
    await flushPromises();
    release();
    await waiting;
  });

  it('window release ends all source waiters and releases its content work', async () => {
    const release = await startProjectSync();
    const operation = beginSavedWrite(invokeSave, () => []);
    const first = expect(operation.result).rejects.toMatchObject({ code: 'write.window_destroyed' });
    const second = expect(operation.result).rejects.toMatchObject({ code: 'write.window_destroyed' });
    await flushPromises();
    release();
    await Promise.all([first, second]);
    expect(operation.isAccepting()).toBe(false);
    expect(useProjectSyncStore().pending).toHaveLength(0);
    expect(useProjectSyncStore().blocked).toHaveLength(0);
    expect(mocks.unregister).toHaveBeenCalledOnce();
  });
});
