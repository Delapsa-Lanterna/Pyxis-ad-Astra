import { defineStore } from 'pinia';
import { computed, shallowReactive } from 'vue';
import type { CommittedWriteEvent, ErrorDiagnostic, ProjectSyncDelivery, SaveAcceptanceTask } from '@/shared/types';
import { normalizeFsPath } from '@/shared/lib/paths';

export interface PendingWriteSync {
  id: string;
  event: CommittedWriteEvent;
  tasks: SaveAcceptanceTask[];
  running: Promise<void> | null;
  error: ErrorDiagnostic | null;
}
export interface PendingCoreSync extends Omit<PendingWriteSync, 'event'> {
  event: null;
  modRoot: string;
  sessionId: null;
}
export type PendingContentSync = PendingWriteSync | PendingCoreSync;

interface PreparingSave {
  id: string;
  event: null;
  modRoot: string;
  sessionId: string | null;
  error: ErrorDiagnostic | null;
}

export const useProjectSyncStore = defineStore('project-sync', () => {
  const requests = shallowReactive(new Map<string, PendingContentSync | PreparingSave>());
  const waitingRoots = shallowReactive(new Set<string>());
  const sources = shallowReactive(new Map<string, Extract<ProjectSyncDelivery, { kind: 'sourceStatus' }>>());
  const sourceIssues = computed(() => [...sources.values()].filter((source) => source.state === 'failed'));
  const scanningSources = computed(() => [...sources.values()].filter((source) => source.state === 'scanning').length);
  function setSourceStatus(delivery: Extract<ProjectSyncDelivery, { kind: 'sourceStatus' }>) {
    const key = normalizeFsPath(delivery.root);
    if (delivery.state === 'released') sources.delete(key);
    else sources.set(key, delivery);
  }
  const pending = computed(() => [...requests.values()].filter((work): work is PendingContentSync => 'tasks' in work));
  const blocked = computed(() =>
    [...requests.values()]
      .filter((work) => work.error !== null)
      .map((work) => ({
        requestId: work.id,
        modRoot: work.event ? work.event.modRoot : work.modRoot,
        sessionId: work.event ? work.event.sessionId : work.sessionId,
        sessionIds: work.event ? work.event.result.sessionUpdates.map((update) => update.sessionId) : [],
        phase: 'tasks' in work ? 'content' : work.error?.committedStage ? 'committed' : 'preparing',
        diagnostic: work.error!,
      })),
  );
  function receive(entry: PendingContentSync) {
    const owned = shallowReactive(entry);
    requests.set(entry.id, owned);
    return owned;
  }
  function isWaiting(modRoot: string | null | undefined) {
    return !!modRoot && waitingRoots.has(normalizeFsPath(modRoot));
  }
  function setWaiting(modRoot: string, waiting: boolean) {
    const root = normalizeFsPath(modRoot);
    if (waiting) {
      waitingRoots.add(root);
      for (const work of requests.values()) {
        const modRoot = work.event ? work.event.modRoot : work.modRoot;
        if (!('tasks' in work) && normalizeFsPath(modRoot) === root) work.error = null;
      }
    } else {
      waitingRoots.delete(root);
      for (const work of requests.values()) {
        const modRoot = work.event ? work.event.modRoot : work.modRoot;
        if (normalizeFsPath(modRoot) === root && !('tasks' in work)) requests.delete(work.id);
      }
    }
  }
  function setBlocked(delivery: Extract<ProjectSyncDelivery, { kind: 'blocked' }>) {
    waitingRoots.add(normalizeFsPath(delivery.modRoot));
    const work = requests.get(delivery.requestId);
    if (work) work.error = delivery.diagnostic;
    else
      requests.set(
        delivery.requestId,
        shallowReactive({
          id: delivery.requestId,
          event: null,
          modRoot: delivery.modRoot,
          sessionId: delivery.sessionId,
          error: delivery.diagnostic,
        }),
      );
  }
  function complete(id: string) {
    requests.delete(id);
  }
  function releaseWindow() {
    sources.clear();
    requests.clear();
    waitingRoots.clear();
  }
  function removeModState(modRoot: string, _sessionId: string | null) {
    sources.delete(normalizeFsPath(modRoot));
    void _sessionId;
    for (const work of requests.values()) {
      const root = work.event ? work.event.modRoot : work.modRoot;
      if (normalizeFsPath(root) === normalizeFsPath(modRoot)) complete(work.id);
    }
    setWaiting(modRoot, false);
  }
  return {
    sourceIssues,
    scanningSources,
    setSourceStatus,
    pending,
    blocked,
    isWaiting,
    setWaiting,
    setBlocked,
    complete,
    releaseWindow,
    removeModState,
    receive,
  };
});
