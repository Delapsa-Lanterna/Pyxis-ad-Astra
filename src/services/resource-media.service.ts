import { readonly, shallowRef, type ShallowRef } from 'vue';
import type {
  ProjectInvalidation,
  ProjectSessionId,
  ResourceDataUrlBatchPayload,
  ResourceDataUrlBatchResult,
  ResourceRef,
  FeedbackContext,
} from '@/shared/types';
import { invokeCommand } from '@/shared/runtime/command.runtime';
import { requireSessionReady, currentReferenceRevision, waitForReferenceSources } from '@/services/project-readiness.service';
import { normalizeFsPath, pathBelongsToRoot } from '@/shared/lib/paths';
import { sameResourceRef } from '@/shared/lib/resource-ref';
import { AppError, MediaReadError } from '@/shared/lib/errors';
import { createResidentCache } from '@/shared/runtime/resident-cache';
import { createReadTicket, waitForRead, invalidatedRead, type ReadTicket } from '@/shared/runtime/read-request';
import { subscribeCacheLimits, windowCacheLimits } from '@/shared/runtime/cache-limits';
import { beginPerformance, performanceMonitorEnabled } from '@/shared/runtime/performance';
import { logIdentity } from '@/shared/lib/log-fields';
import { debugLog } from '@/shared/runtime/app-log-queue';

export const RESOURCE_MEDIA_FLUSH_DELAY_MS = 25;
export const mediaIdleEntryLimit = () => windowCacheLimits().mediaData.entries;
export const mediaIdleByteLimit = () => windowCacheLimits().mediaData.MiB * 1024 * 1024;
export interface ResourceMediaInvalidationEvent {
  invalidation: ProjectInvalidation | null;
  resources: ResourceRef[];
  sessionId: ProjectSessionId;
  scope: 'resources' | 'session';
}
export interface ResourceMediaLease {
  dataUrl: Readonly<ShallowRef<string | null | undefined>>;
  ready: Promise<string | null>;
  release(): void;
}
interface MediaEntry {
  sessionId: string;
  resource: ResourceRef;
  key: string;
  value: ShallowRef<string | null | undefined>;
  resolvedPath?: string;
  fingerprint?: string;
  references: number;
  request: ReadTicket<string | null> | null;
}
interface QueuedMedia {
  entry: MediaEntry;
  resolve(value: string | null): void;
  reject(error: unknown): void;
}
const retained = createResidentCache<MediaEntry>(
  () => ({ entries: mediaIdleEntryLimit(), bytes: mediaIdleByteLimit() }),
  'media-data',
  () => ({ pending: pendingMediaCount(), queued: queued.size }),
);
subscribeCacheLimits(retained);
const working = new Map<string, MediaEntry>();
const queued = new Map<string, QueuedMedia>();
const listeners = new Set<(event: ResourceMediaInvalidationEvent) => void>();
let flushHandle: ReturnType<typeof setTimeout> | null = null;

export function mediaResourceKey(sessionId: string, resource: Pick<ResourceRef, 'source' | 'relPath' | 'reference'>): string {
  return JSON.stringify([
    sessionId,
    resource.source,
    normalizeFsPath(resource.relPath),
    resource.reference?.sessionId,
    resource.reference?.modRoot,
    currentReferenceRevision(sessionId),
  ]);
}
function request(entry: MediaEntry): Promise<string | null> {
  if (entry.value.value !== undefined) return Promise.resolve(entry.value.value);
  if (entry.request) return entry.request.promise;
  debugLog('media.requested', () => ({ sessionId: entry.sessionId, ...logIdentity(entry.resource) }));
  const ticket = createReadTicket({ sessionId: entry.sessionId, resource: entry.resource }, (signal) =>
    new Promise<string | null>((resolve, reject) => queued.set(entry.key, { entry, resolve, reject })).then((value) => {
      if (signal.aborted) throw invalidatedRead({ sessionId: entry.sessionId, resource: entry.resource }, 'project');
      requireSessionReady(entry.sessionId);
      entry.value.value = value;
      debugLog('media.received', () => ({
        sessionId: entry.sessionId,
        ...logIdentity(entry.resource),
        available: String(value !== null),
      }));
      retained.put(entry.key, entry, value?.length ?? 0, entry.references, entry.fingerprint);
      return value;
    }),
  );
  entry.request = ticket;
  function settled() {
    if (entry.request === ticket) entry.request = null;
    if (!entry.references && working.get(entry.key) === entry) working.delete(entry.key);
  }
  void ticket.promise.then(() => {
    ticket.requireCurrent();
    settled();
  }, settled);
  if (flushHandle === null)
    flushHandle = setTimeout(() => {
      flushHandle = null;
      dispatch([...queued.values()]);
    }, RESOURCE_MEDIA_FLUSH_DELAY_MS);
  return ticket.promise;
}
function dispatch(items: QueuedMedia[]) {
  const batches = new Map<string, QueuedMedia[]>();
  for (const item of items) {
    queued.delete(item.entry.key);
    const batch = batches.get(item.entry.sessionId) ?? [];
    batch.push(item);
    batches.set(item.entry.sessionId, batch);
  }
  if (!queued.size && flushHandle !== null) {
    clearTimeout(flushHandle);
    flushHandle = null;
  }
  for (const [sessionId, batch] of batches) {
    const resources = batch.map((item) => item.entry.resource);
    const load = () => {
      const revision = currentReferenceRevision(sessionId);
      return invokeCommand<ResourceDataUrlBatchResult>('query_resource_data_urls', {
        payload: { sessionId, resources } satisfies ResourceDataUrlBatchPayload,
      }).then((result) => {
        requireSessionReady(sessionId, revision);
        return result;
      });
    };
    const ready = waitForReferenceSources();
    void (ready ? ready.then(load) : load())
      .then((result) => {
        if (
          result.entries.length !== resources.length ||
          result.entries.some(
            (item, index) => !sameResourceRef(item, resources[index]!) || (item.dataUrl !== null && typeof item.dataUrl !== 'string'),
          )
        )
          throw new AppError('读取结果与所选资源不符，请重新加载', { action: 'query-resource-data-urls' });
        const failures = result.entries.flatMap((item) => (item.error ? [item.error] : []));
        const error = failures.length ? new MediaReadError(failures) : null;
        batch.forEach((item, index) => {
          const entry = result.entries[index]!;
          item.entry.resolvedPath = entry.resolvedPath;
          if (performanceMonitorEnabled) item.entry.fingerprint = entry.mediaFingerprint;
          if (entry.error) item.reject(error);
          else item.resolve(entry.dataUrl);
        });
      })
      .catch((error) => batch.forEach((item) => item.reject(error)));
  }
}
export function resourceMediaFingerprint(key: string, url: string) {
  const entry = working.get(key) ?? retained.peek(key);
  return entry?.value.value === url ? entry.fingerprint : undefined;
}
export function acquireResourceMedia(sessionId: string, resource: ResourceRef): ResourceMediaLease {
  requireSessionReady(sessionId);
  const key = mediaResourceKey(sessionId, resource);
  let entry = working.get(key) ?? retained.get(key);
  const fields = performanceMonitorEnabled
    ? { requested: 1, hits: Number(entry?.value.value !== undefined), resolved: 0, failed: 0 }
    : null;
  const finish = fields ? beginPerformance('media', 'resource.ready', fields) : null;
  if (!entry) entry = { sessionId, resource: { ...resource }, key, value: shallowRef(undefined), references: 0, request: null };
  working.set(key, entry);
  entry.references++;
  if (retained.get(key) === entry) retained.retain(key);
  const owned = entry;
  const consumer = owned.value.value === undefined ? createReadTicket({ sessionId, resource }, () => request(owned)) : null;
  const ready = consumer
    ? consumer.promise.then((value) => {
        consumer.requireCurrent();
        return value;
      })
    : Promise.resolve(owned.value.value!);
  let released = false;
  return {
    dataUrl: readonly(owned.value),
    ready: finish
      ? ready.then(
          (value) => {
            fields!.resolved = Number(value !== null);
            fields!.failed = Number(value === null);
            finish();
            return value;
          },
          (error) => {
            fields!.failed = 1;
            finish('error');
            throw error;
          },
        )
      : ready,
    release: () => {
      if (released) return;
      released = true;
      consumer?.invalidate('consumer');
      owned.references--;
      if (retained.get(key) === owned) {
        if (
          !owned.references &&
          (!mediaIdleEntryLimit() || !mediaIdleByteLimit() || (owned.value.value?.length ?? 0) > mediaIdleByteLimit())
        )
          retained.remove(key);
        else retained.release(key);
      }
      if (!owned.references && queued.get(key)?.entry === owned) {
        queued.delete(key);
        owned.request?.invalidate('consumer');
        owned.request = null;
      }
      if (!owned.references && !owned.request && working.get(key) === owned) working.delete(key);
    },
  };
}
export function dispatchResourceMedia(sessionId: string, resources: readonly ResourceRef[]) {
  const keys = new Set(resources.map((resource) => mediaResourceKey(sessionId, resource)));
  dispatch([...queued.values()].filter((item) => keys.has(item.entry.key)));
}
export async function queryResourceDataUrls(
  sessionId: string,
  resources: readonly ResourceRef[],
  signal?: AbortSignal,
): Promise<(string | null)[]> {
  if (signal?.aborted) throw invalidatedRead({ sessionId, resources }, 'consumer');
  const leases = resources.map((resource) => acquireResourceMedia(sessionId, resource));
  dispatchResourceMedia(sessionId, resources);
  try {
    const values = await waitForRead(Promise.all(leases.map((lease) => lease.ready)), { sessionId, resources }, signal);
    requireSessionReady(sessionId);
    return values;
  } finally {
    leases.forEach((lease) => lease.release());
  }
}
export function resourceMediaDataUrl(sessionId: string | null | undefined, resource: ResourceRef | null | undefined): string | undefined {
  if (!sessionId || !resource) return undefined;
  const key = mediaResourceKey(sessionId, resource);
  return (working.get(key) ?? retained.get(key))?.value.value ?? undefined;
}
export function resourceMediaError(sessionId: string, resource: ResourceRef, code: string, message: string): AppError {
  const key = mediaResourceKey(sessionId, resource);
  const path = (working.get(key) ?? retained.get(key))?.resolvedPath;
  return new AppError(message + ': ' + resource.relPath, {
    code,
    location: path ? { path, line: null, column: null } : null,
    logContext: { sessionId, ...logIdentity(resource) },
  });
}
export function resourceMediaContext(sessionId: string, resources: readonly ResourceRef[]): FeedbackContext {
  return {
    paths: resources.flatMap((resource) => {
      const key = mediaResourceKey(sessionId, resource);
      const path = (working.get(key) ?? retained.get(key))?.resolvedPath;
      return [...(path ? [path] : []), ...(resource.reference ? [resource.reference.modRoot] : [])];
    }),
  };
}
export function subscribeResourceInvalidations(listener: (event: ResourceMediaInvalidationEvent) => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
function mediaScopeMatches(scope: ProjectInvalidation['resources'][number], resource: ResourceRef): boolean {
  return (
    mediaResourceKey('', { ...scope, relPath: '' }) === mediaResourceKey('', { ...resource, relPath: '' }) &&
    (!scope.relPath || pathBelongsToRoot(resource.relPath, scope.relPath))
  );
}
export function hasResourceInvalidation(invalidation: ProjectInvalidation, resources: readonly ResourceRef[]): boolean {
  if (!resources.length) return false;
  if (invalidation.session) return true;
  return invalidation.resources.some((scope) => resources.some((resource) => mediaScopeMatches(scope, resource)));
}
function invalidate(sessionId: string, invalidation: ProjectInvalidation | null) {
  debugLog('media.invalidated', () => ({ sessionId, reason: invalidation ? 'project' : 'session' }));
  const all = new Map([...retained.keys()].map((key) => [key, retained.get(key)!]));
  for (const [key, entry] of working) all.set(key, entry);
  const scopes = invalidation && !invalidation.session ? invalidation.resources : null;
  const resources: ResourceRef[] = [];
  for (const [key, entry] of all) {
    if (entry.sessionId !== sessionId || (scopes && !scopes.some((scope) => mediaScopeMatches(scope, entry.resource)))) continue;
    resources.push(entry.resource);
    entry.request?.invalidate(invalidation ? 'project' : 'session');
    entry.value.value = undefined;
    working.delete(key);
    queued.delete(key);
    retained.remove(key);
  }
  if (!queued.size && flushHandle !== null) {
    clearTimeout(flushHandle);
    flushHandle = null;
  }
  const event: ResourceMediaInvalidationEvent = { sessionId, resources, invalidation, scope: invalidation ? 'resources' : 'session' };
  for (const listener of listeners) listener(event);
}
export function invalidateResourceMediaForSession(sessionId: string) {
  invalidate(sessionId, null);
}
export function invalidateResourceMediaByProject(sessionId: string, invalidation: ProjectInvalidation) {
  invalidate(sessionId, invalidation);
}
function pendingMediaCount() {
  let count = 0;
  for (const entry of working.values()) if (entry.request) count++;
  return count;
}
export function resourceMediaStats() {
  return { ...retained.stats(), pending: pendingMediaCount() };
}
export function disposeResourceMedia() {
  const sessions = new Set([...working.values()].map((entry) => entry.sessionId));
  for (const key of retained.keys()) sessions.add(retained.get(key)!.sessionId);
  for (const sessionId of sessions) invalidateResourceMediaForSession(sessionId);
}
