import { shallowReactive, shallowRef, type ShallowRef, watch } from 'vue';
import { dialogBody, dialogGroup, dialogFiles, dialogDisclosure } from '@/shared/ui/dialog-content';
import { debugLog, infoLog } from '@/shared/runtime/app-log-queue';
import { logIdentity } from '@/shared/lib/log-fields';
import { recordWindowEventHandlerError } from '@/orchestrators/window-event-errors.orchestrator';
import { useProjectStore } from '@/stores/project.store';
import { useFileHistoryStore } from '@/stores/file-history.store';
import { useProjectSyncStore, type PendingWriteSync, type PendingContentSync } from '@/stores/project-sync.store';
import type { SaveAcceptanceTask, AppFeedback, ReferenceSource, ProjectSyncDelivery } from '@/shared/types';
import { markSessionReady, acceptReferenceRevision, setReferenceReadiness } from '@/services/project-readiness.service';
import { AppError, errorDiagnosticOf, formatError } from '@/shared/lib/errors';
import type { InvalidatedResourceScope, CommittedWriteEvent, SessionContentUpdate, EntityEditTarget } from '@/shared/types';
import {
  registerSaveWindow,
  retryProjectSave,
  refreshProjectSources,
  waitProjectSaves,
  unregisterSaveWindow,
  resolveSaveSources,
  abandonProjectSaves,
  setReferenceSources,
} from '@/services/project-sync.service';
import { managedWindowContext } from '@/windows/window-context.window';
import type { CloseScope } from '@/shared/types';
import { pathBelongsToRoot, relativePathFromRoot, normalizeFsPath, normalizeRelPath, renamedPath } from '@/shared/lib/paths';
import { invalidateQueryCacheByProject } from '@/services/query-cache.service';
import { invalidateResourceMediaByProject } from '@/services/resource-media.service';
import type { SaveTask, SaveCommandRequest } from '@/shared/runtime/command.runtime';

type SaveHandler = (event: CommittedWriteEvent) => ReturnType<SaveAcceptanceTask>;
type CoreHandler = (root: string, sources: readonly InvalidatedResourceScope[]) => ReturnType<SaveAcceptanceTask>;
export interface SaveWindowHandoff {
  targets: Array<() => Promise<void>>;
  refresh?: SaveAcceptanceTask;
}
interface SavedContentHandler {
  handler: SaveHandler;
  release?: (sessionId: string) => void;
}
interface SaveConsumers {
  closeSave?: { operationId: number; requests: Set<string> };
  core: Set<CoreHandler>;
  targets: WeakSet<SaveAcceptanceTask>;
  feedback?: AppFeedback;
  content: Set<SavedContentHandler>;
  identity: Set<SaveHandler>;
  ready: Promise<void>;
  references: ShallowRef<number | null>;
  processing: Promise<void>;
  sources: Map<string, { receive: () => SaveAcceptanceTask[]; fail: (error: unknown) => void }>;
}
const windows = new WeakMap<ReturnType<typeof useProjectSyncStore>, SaveConsumers>();
let displayReady: Promise<void> | null = null;

export async function publishReferenceSources(
  sources: readonly Pick<ReferenceSource, 'sessionId' | 'modRoot'>[],
  order = sources.map((source) => source.sessionId),
) {
  const window = consumers(),
    sync = useProjectSyncStore();
  await window.ready;
  await waitProjectSaves(sources.map((source) => source.modRoot));
  const revision = await setReferenceSources(
    sources.map((source) => source.sessionId),
    order,
  );
  // Command completion and channel delivery can arrive in either order. A later snapshot also supersedes this order.
  if (window.references.value !== null && window.references.value < revision) {
    await new Promise<void>((resolve) => {
      const stop = watch(window.references, (received) => {
        if (received !== null && received < revision) return;
        stop();
        resolve();
      });
    });
  }
  await window.processing;
  if (window.references.value === null) throw new AppError('显示引用信息的窗口已关闭', { code: 'reference.window_destroyed' });
  const failure = sync.pending.find((task) => task.id === 'references:' + window.references.value)?.error;
  if (failure) throw failure;
}

export function pauseProjectDisplay() {
  let resume!: () => void;
  const paused = new Promise<void>((resolve) => {
    resume = resolve;
  });
  const waiting = displayReady ? Promise.all([displayReady, paused]).then(() => {}) : paused;
  displayReady = waiting;
  void waiting.then(() => {
    if (displayReady === waiting) displayReady = null;
  });
  return async () => {
    resume();
  };
}

export function sessionContentUpdate(event: CommittedWriteEvent, sessionId: string | null | undefined) {
  const update = event.result.sessionUpdates.find((update) => update.sessionId === sessionId);
  return update?.content ?? null;
}

function mergeEarlierWrite(event: CommittedWriteEvent, previous: CommittedWriteEvent) {
  const earlier = previous.result,
    latest = event.result;
  const paths = earlier.changes.flatMap((change) => [change.beforePath, change.afterPath]);
  const key = (target: EntityEditTarget) => JSON.stringify([target.kind, target.id, normalizeFsPath(target.write.path)]);
  const targets = new Map(latest.identityChanges.map((change) => [key(change.before), change.after]));
  const rows = new Map(latest.keyMap.map((row) => [row.previousKey, row]));
  event.result = {
    ...latest,
    content: null,
    identityChanges: [
      ...earlier.identityChanges.map(({ before, after }) => ({ before, after: targets.get(key(after)) ?? after })),
      ...latest.identityChanges,
    ],
    keyMap: [...earlier.keyMap.map((row) => ({ ...(rows.get(row.nextKey) ?? row), previousKey: row.previousKey })), ...latest.keyMap],
    sessionUpdates: latest.sessionUpdates.map((update) => {
      const { content } = update;
      const prior = sessionContentUpdate(previous, update.sessionId)?.invalidation;
      const renames = content.invalidation.renames;
      const moves = prior?.renames?.map(([before, after]): [string, string] => [before, renamedPath(after, renames) ?? after]);
      return {
        ...update,
        content: {
          ...content,
          invalidation: {
            ...content.invalidation,
            session: true,
            paths: [...new Set([...(prior?.paths ?? []), ...paths, ...content.invalidation.paths])],
            ...(moves?.length ? { renames: [...moves, ...(renames ?? [])] } : {}),
          },
        },
      };
    }),
  };
}

function consumers() {
  const sync = useProjectSyncStore();
  let window = windows.get(sync);
  if (window) return window;
  const content = new Set<SavedContentHandler>(),
    identity = new Set<SaveHandler>();
  window = {
    core: new Set(),
    targets: new WeakSet(),
    content,
    identity,
    ready: Promise.resolve(),
    references: shallowRef<number | null>(0),
    processing: Promise.resolve(),
    sources: shallowReactive(new Map()),
  };
  windows.set(sync, window);
  const registration = window;
  registration.ready = registerSaveWindow((delivery) => {
    if (delivery.kind === 'coreChanged') {
      const changed = delivery;
      const entry = sync.receive({
        id: crypto.randomUUID(),
        event: null,
        modRoot: changed.root,
        sessionId: null,
        tasks: [...registration.core].map((receive) => async () => {
          if (!registration.core.has(receive)) return;
          const tasks = await receive(changed.root, changed.sources);
          if (!Array.isArray(tasks)) return;
          let unfinished = tasks;
          return [
            async () => {
              if (!registration.core.has(receive)) return;
              const results = await Promise.allSettled(unfinished.map((task) => task()));
              unfinished = unfinished.filter((_, index) => results[index]!.status === 'rejected');
              const failures = results.filter((result) => result.status === 'rejected');
              if (failures.length)
                throw new AggregateError(
                  failures.map((result) => result.reason),
                  'Core content acceptance failed',
                );
            },
          ];
        }),
        running: null,
        error: null,
      });
      void consume(entry).catch((error) => recordWindowEventHandlerError(error, 'core-refresh'));
      return;
    }
    if (delivery.kind === 'sourceStatus') {
      sync.setSourceStatus(delivery);
      return;
    }
    let unchangedSessionId: string | undefined;
    if (delivery.kind === 'references') {
      if (registration.references.value === null) return;
      registration.references.value = Math.max(registration.references.value, delivery.snapshot.revision);
      const accepted = acceptReferenceRevision(delivery.snapshot);
      if (!accepted || !delivery.event) return;
      unchangedSessionId = accepted.unchangedSessionId;
      delivery = { kind: 'saved', requestId: `references:${delivery.snapshot.revision}`, event: delivery.event };
    }
    if (delivery.kind === 'missing') {
      void confirmMissingSources(registration, delivery).catch((error) => recordWindowEventHandlerError(error, 'save-confirmation'));
      return;
    }
    if (delivery.kind === 'waiting') {
      debugLog('save.waiting', () => logIdentity(delivery));
      sync.setWaiting(delivery.modRoot, delivery.waiting);
      return;
    }
    if (delivery.kind === 'blocked') {
      debugLog('save.blocked', () => ({
        ...logIdentity(delivery),
        errorCode: delivery.diagnostic.code,
        committedStage: delivery.diagnostic.committedStage ?? '',
        error: delivery.diagnostic.message,
      }));
      sync.setBlocked(delivery);
      return;
    }
    const { event, requestId } = delivery;
    event.result.requestId = requestId;
    debugLog('save.delivered', () => ({
      requestId,
      reason: event.reason,
      modRoot: event.modRoot,
      sessionId: event.sessionId ?? '',
      changes: String(event.result.changes.length),
    }));
    const tasks: PendingWriteSync['tasks'] = [
      async () => {
        if (displayReady) await displayReady;
      },
      () => {
        // Earlier deliveries may have failed while this one waited for its turn.
        const targets: SaveAcceptanceTask[] = [];
        for (const previous of sync.pending) {
          if (previous.id === requestId) break;
          if (!previous.error || !previous.event || normalizeFsPath(previous.event.modRoot) !== normalizeFsPath(event.modRoot)) continue;
          if (unchangedSessionId && sessionContentUpdate(previous.event, unchangedSessionId)) unchangedSessionId = undefined;
          mergeEarlierWrite(event, previous.event);
          targets.push(...previous.tasks.filter((task) => registration.targets.has(task)));
          previous.tasks.length = 0;
          registration.sources.delete(previous.id);
          sync.complete(previous.id);
        }
        if (unchangedSessionId)
          event.result = {
            ...event.result,
            sessionUpdates: event.result.sessionUpdates.filter((update) => update.sessionId !== unchangedSessionId),
          };
        const updates: SaveAcceptanceTask[] = [];
        if (event.reason !== 'refresh' && event.sessionId)
          updates.push(() => useFileHistoryStore().applySnapshot(event.modRoot, event.result.history));
        for (const update of event.result.sessionUpdates)
          updates.push(() => {
            const current = useProjectStore().getManifest(update.modRoot);
            if (current && current.sessionId !== update.sessionId) return;
            markSessionReady(update.sessionId);
            acceptContentUpdate(update.content);
          });
        return [...updates, ...targets];
      },
    ];
    const source = registration.sources.get(requestId);
    if (source) for (const task of source.receive()) tasks.push(task);
    for (const handler of identity)
      tasks.push(async () => {
        if (identity.has(handler)) return handler(event);
      });
    function ownedTask(owner: SavedContentHandler, task: SaveAcceptanceTask): SaveAcceptanceTask {
      return async () => {
        if (!content.has(owner)) return;
        const result = await task();
        return Array.isArray(result) ? result.map((task) => ownedTask(owner, task)) : result;
      };
    }
    for (const owner of content) tasks.push(ownedTask(owner, () => owner.handler(event)));
    const entry: PendingWriteSync = {
      id: requestId,
      event,
      tasks,
      running: null,
      error: null,
    };
    void consume(sync.receive(entry)).catch((error) => recordWindowEventHandlerError(error, 'save-delivery'));
  });
  setReferenceReadiness(registration.ready);
  return registration;
}

async function consume(entry: PendingContentSync): Promise<void> {
  if (entry.running) return entry.running;
  const sync = useProjectSyncStore();
  // Only unfinished task remains in this list. A successful callback immediately relinquishes its position.
  const window = consumers();
  const operation = window.processing.then(async () => {
    try {
      if (!entry.tasks.length) return;
      entry.error = null;
      while (entry.tasks.length) {
        if (windows.get(sync) !== window) return;
        const next = await entry.tasks[0]!();
        entry.tasks.shift();
        if (Array.isArray(next)) entry.tasks.unshift(...next);
      }
      if (windows.get(sync) !== window) return;
      sync.complete(entry.id);
      debugLog('save.accepted', () => ({
        requestId: entry.id,
        modRoot: entry.event ? entry.event.modRoot : entry.modRoot,
        sessionId: entry.event?.sessionId ?? '',
      }));
    } catch (error) {
      entry.error = errorDiagnosticOf(error);
      debugLog('save.acceptance_failed', () => ({
        requestId: entry.id,
        modRoot: entry.event ? entry.event.modRoot : entry.modRoot,
        remaining: String(entry.tasks.length),
        errorCode: entry.error!.code,
        error: entry.error!.message,
      }));
      throw error;
    } finally {
      entry.running = null;
    }
  });
  // A failed project retains its own task; the window remains available to the next project's event.
  window.processing = operation.then(
    () => undefined,
    () => undefined,
  );
  entry.running = operation;
  return operation;
}

async function confirmMissingSources(window: SaveConsumers, delivery: Extract<ProjectSyncDelivery, { kind: 'missing' }>) {
  const choice = await window.feedback?.choose({
    title: '重新创建文件并保存？',
    content:
      (delivery.paths.length === 1 ? '找不到这个文件' : '找不到以下 ' + delivery.paths.length + ' 个文件') +
      '。将用上次读取的内容加上本次修改重新创建。\n\n' +
      delivery.paths.join('\n'),
    choices: [{ label: '重新创建并保存', value: 'recreate', type: 'warning' }],
    cancelText: '返回编辑',
  });
  for (const path of delivery.paths)
    infoLog('save.source_rebuild_decided', () => ({
      requestId: delivery.requestId,
      path,
      status: choice === 'recreate' ? 'confirmed' : 'cancelled',
    }));
  await resolveSaveSources(delivery.requestId, delivery.paths, choice === 'recreate');
}

export async function startProjectSync(feedback?: AppFeedback) {
  const sync = useProjectSyncStore();
  const window = consumers();
  window.feedback = feedback;
  await window.ready;
  return () => {
    windows.delete(sync);
    window.references.value = null;
    const ended = new AppError('负责保存的窗口已关闭', { code: 'write.window_destroyed' });
    for (const source of window.sources.values()) source.fail(ended);
    window.sources.clear();
    window.content.clear();
    window.identity.clear();
    sync.releaseWindow();
    void unregisterSaveWindow().catch((error) => recordWindowEventHandlerError(error, 'save-release'));
  };
}

// Retain only the registration lookup, never the write promise and its content in a live editor.
function sourceAcceptance(sources: SaveConsumers['sources'], sync: ReturnType<typeof useProjectSyncStore>, id: string) {
  return () => sources.has(id) && !sync.blocked.some((work) => work.requestId === id);
}

// A command may return before its ordered receipt reaches this window. Keep the
// close pending until that receipt is accepted, or return control on a blocked step.
export async function runCloseSave<T>(operationId: number, save: () => Promise<T>): Promise<T> {
  const window = consumers(),
    sync = useProjectSyncStore();
  const requests = new Set<string>();
  window.closeSave = { operationId, requests };
  let rejectBlocked!: (error: unknown) => void;
  const blocked = new Promise<never>((_, reject) => {
    rejectBlocked = reject;
  });
  const stop = watch(
    () => sync.blocked.find((task) => requests.has(task.requestId)),
    (failure) => {
      if (failure) rejectBlocked(failure.diagnostic);
    },
    { flush: 'sync' },
  );
  try {
    const result = await Promise.race([save(), blocked]);
    if ([...requests].some((id) => window.sources.has(id))) {
      let finish!: () => void;
      const done = new Promise<void>((resolve) => {
        finish = resolve;
      });
      const release = watch(
        () => [...requests].every((id) => !window.sources.has(id)),
        (ready) => {
          if (ready) finish();
        },
        { flush: 'sync' },
      );
      try {
        await Promise.race([done, blocked]);
      } finally {
        release();
      }
    }
    await window.processing;
    return result;
  } finally {
    stop();
    delete window.closeSave;
  }
}
export function beginSavedWrite<T>(
  write: (request: SaveCommandRequest) => Promise<T>,
  accept: (value: Exclude<T, void | null>) => SaveAcceptanceTask[],
  handoff?: SaveWindowHandoff,
): SaveTask<T> {
  const id = crypto.randomUUID();
  const window = consumers();
  const close = window.closeSave;
  close?.requests.add(id);
  const sync = useProjectSyncStore();
  let release!: (error: unknown) => void;
  const released = new Promise<never>((_, reject) => {
    release = reject;
  });
  const targets = handoff?.targets ?? [];
  for (const task of targets) window.targets.add(task);
  window.sources.set(id, {
    fail: release,
    receive: () => [
      async () => {
        const value = await written;
        return value ? accept(value as Exclude<T, void | null>) : [];
      },
      ...targets,
      ...(handoff?.refresh ? [handoff.refresh] : []),
      () => {
        window.sources.delete(id);
      },
    ],
  });
  const written = window.ready.then(() => {
    if (windows.get(sync) !== window) throw new AppError('负责保存的窗口已关闭', { code: 'write.window_destroyed' });
    return write(close ? { id, closeOperationId: close.operationId } : { id });
  });
  const result = Promise.race([written, released]);
  void result.then(
    (value) => {
      if (!value) window.sources.delete(id);
    },
    () => {
      window.sources.delete(id);
    },
  );
  return { id, result, isAccepting: sourceAcceptance(window.sources, sync, id) };
}

export async function settleSavedContent(modRoot: string) {
  const window = consumers();
  await window.ready;
  await waitProjectSaves([modRoot]);
  await window.processing;
}

export async function settleProjectSaves(scope: CloseScope, feedback?: AppFeedback) {
  const roots =
    scope.kind === 'window'
      ? [managedWindowContext.value?.identity.modRoot].filter((root): root is string => !!root)
      : [...useProjectStore().manifests.values()]
          .filter((manifest) => scope.kind === 'application' || scope.sessionIds.includes(manifest.sessionId))
          .map((manifest) => manifest.modRoot);
  if (!roots.length) return;
  try {
    await waitProjectSaves(roots);
  } catch (error) {
    if (!feedback) throw error;
    const pending = useProjectSyncStore().blocked.filter((task) =>
      roots.some((root) => normalizeFsPath(root) === normalizeFsPath(task.modRoot)),
    );
    // The blocking error can arrive before the window receives its own status update.
    const problems = pending.length ? pending : [{ modRoot: '', requestId: '', diagnostic: errorDiagnosticOf(error) }];
    const choice = await feedback.choose({
      title: '还有操作未完成，仍要关闭吗？',
      content: () =>
        dialogBody(
          '关闭会停止这些操作。磁盘上的文件会保持现状，可能只有部分修改生效。',
          ...problems.map(({ modRoot, requestId, diagnostic }) =>
            dialogGroup(
              modRoot || diagnostic.location?.path || '未完成的操作',
              formatError(diagnostic),
              ...(modRoot && diagnostic.location?.path && diagnostic.location.path !== modRoot
                ? [dialogFiles([diagnostic.location.path])]
                : []),
              dialogDisclosure('查看详情', diagnostic.code, diagnostic.message, requestId),
            ),
          ),
        ),
      choices: [{ label: '停止处理并关闭', value: 'abandon', type: 'warning' }],
      cancelText: '返回处理',
    });
    for (const task of pending)
      infoLog('save.recovery_decided', () => ({
        requestId: task.requestId,
        modRoot: task.modRoot,
        status: choice === 'abandon' ? 'abandoned' : 'retained',
      }));
    if (choice !== 'abandon') throw error;
    await abandonProjectSaves(roots);
    await waitProjectSaves(roots);
  }
}

export function observeSavedContent(handler: SaveHandler, release?: SavedContentHandler['release']) {
  const window = consumers();
  const owner = { handler, release };
  window.content.add(owner);
  void window.ready.catch((error) => recordWindowEventHandlerError(error, 'save-registration'));
  return () => {
    window.content.delete(owner);
  };
}

export async function listenSavedContent(handler: SaveHandler, release?: SavedContentHandler['release']) {
  const stop = observeSavedContent(handler, release);
  try {
    await consumers().ready;
    return stop;
  } catch (error) {
    stop();
    throw error;
  }
}
export function observeCoreContent(handler: CoreHandler) {
  const window = consumers();
  window.core.add(handler);
  return {
    ready: window.ready,
    release: () => {
      window.core.delete(handler);
    },
  };
}

export async function listenSavedIdentity(handler: SaveHandler) {
  const window = consumers();
  const receive: SaveHandler = (event) => {
    if (
      event.sessionId &&
      event.result.identityChanges.some(
        (change) => change.before.id !== change.after.id || change.before.write.path !== change.after.write.path,
      )
    )
      return handler(event);
  };
  window.identity.add(receive);
  const stop = () => {
    window.identity.delete(receive);
  };
  try {
    await window.ready;
    return stop;
  } catch (error) {
    stop();
    throw error;
  }
}

export function releaseProjectContentConsumers(sessionId: string) {
  const window = windows.get(useProjectSyncStore());
  const errors: unknown[] = [];
  for (const owner of window?.content ?? []) {
    try {
      owner.release?.(sessionId);
    } catch (error) {
      errors.push(error);
    }
  }
  if (errors.length) throw new AggregateError(errors, 'Project content release failed');
}

export function retryPendingSessionSyncs(sessionId: string) {
  return retryRequests(useProjectSyncStore().blocked.filter((task) => task.sessionId === sessionId || task.sessionIds.includes(sessionId)));
}

export function retryPendingWrites() {
  return retryRequests(useProjectSyncStore().blocked);
}

async function retryRequests(requests: ReadonlyArray<{ requestId: string; modRoot: string }>): Promise<void> {
  const sync = useProjectSyncStore();
  for (const task of requests) {
    if (!sync.blocked.some((work) => work.requestId === task.requestId)) continue;
    const content = sync.pending.find((entry) => entry.id === task.requestId);
    infoLog('save.retry_started', () => ({ requestId: task.requestId, modRoot: task.modRoot, phase: content ? 'content' : 'native' }));
    if (content) await consume(content);
    else {
      await retryProjectSave(task.requestId);
      await waitProjectSaves([task.modRoot]);
    }
    infoLog('save.retry_completed', () => ({ requestId: task.requestId, modRoot: task.modRoot, phase: content ? 'content' : 'native' }));
  }
}

function acceptContentUpdate(update: SessionContentUpdate) {
  useProjectStore().replaceProjectManifest(update.manifest);
  invalidateResourceMediaByProject(update.manifest.sessionId, update.invalidation);
  invalidateQueryCacheByProject(update.manifest.sessionId, update.invalidation);
}

export async function refreshProjectSourcePaths(
  sessionId: string,
  modRoot: string,
  paths: string[],
  resources: readonly InvalidatedResourceScope[] = [],
) {
  const sources: InvalidatedResourceScope[] = paths.map((path) =>
    pathBelongsToRoot(path, modRoot)
      ? { source: 'mod', relPath: relativePathFromRoot(modRoot, path) }
      : {
          source: 'core',
          relPath: normalizeRelPath(path)
            .split(/\/starsector-core\//i)
            .at(-1)!,
        },
  );
  await consumers().ready;
  const result = await refreshProjectSources(sessionId, [
    ...new Map([...sources, ...resources].map((source) => [JSON.stringify(source), source])).values(),
  ]);
  void result;
}
