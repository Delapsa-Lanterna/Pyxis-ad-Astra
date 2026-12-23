import type { WindowMedia } from '@/shared/types';
import { logIdentity } from '@/shared/lib/log-fields';
import { debugLog, shouldQueueLog } from './app-log-queue';
let nextCacheId = 0;

export interface ResidentCacheLimits {
  entries: number;
  bytes: number;
}
interface Entry<T> {
  value: T;
  fingerprint?: string;
  bytes: number;
  active: number;
}

export function createResidentCache<T>(limits: () => ResidentCacheLimits, name = 'resident', counters?: () => Record<string, number>) {
  const cacheId = String(++nextCacheId);
  const entries = new Map<string, Entry<T>>();
  const idle = new Map<string, Entry<T>>();
  let idleBytes = 0,
    activeBytes = 0,
    activeEntries = 0;
  let evictions = 0;
  let media: WindowMedia[string] | null | undefined;
  function trim() {
    const budget = limits();
    while (idle.size && (!budget.entries || !budget.bytes || idle.size > budget.entries || idleBytes > budget.bytes)) {
      const key = idle.keys().next().value!;
      const identity = shouldQueueLog('debug') ? logIdentity(entries.get(key)?.value) : {};
      remove(key);
      evictions++;
      debugLog('cache.evicted', () => ({
        ...identity,
        cacheId,
        kind: name,
        key,
        reason: 'capacity',
        remaining: String(entries.size),
        idleBytes: String(idleBytes),
      }));
    }
  }
  function get(key: string): T | undefined {
    const entry = entries.get(key);
    if (!entry) return undefined;
    if (!entry.active) {
      idle.delete(key);
      idle.set(key, entry);
    }
    return entry.value;
  }
  function put(key: string, value: T, bytes: number, active = 0, fingerprint?: string) {
    remove(key);
    const entry: Entry<T> = { value, bytes, active };
    if (fingerprint) {
      entry.fingerprint = fingerprint;
      media = null;
    }
    entries.set(key, entry);
    if (active) {
      activeBytes += bytes;
      activeEntries++;
    } else {
      idle.set(key, entry);
      idleBytes += bytes;
    }
    trim();
  }
  function retain(key: string) {
    const entry = entries.get(key)!;
    if (!entry.active) {
      idle.delete(key);
      idleBytes -= entry.bytes;
      activeBytes += entry.bytes;
      activeEntries++;
    }
    entry.active++;
    return () => {
      if (entries.get(key) === entry) release(key);
    };
  }
  function release(key: string) {
    const entry = entries.get(key);
    if (entry) {
      entry.active--;
      if (!entry.active) {
        activeBytes -= entry.bytes;
        activeEntries--;
        idle.set(key, entry);
        idleBytes += entry.bytes;
      }
      trim();
    }
  }
  function remove(key: string) {
    const entry = entries.get(key);
    if (!entry) return;
    entries.delete(key);
    if (entry.fingerprint) media = null;
    if (entry.active) {
      activeBytes -= entry.bytes;
      activeEntries--;
    } else {
      idle.delete(key);
      idleBytes -= entry.bytes;
    }
  }
  function clear() {
    debugLog('cache.cleared', () => ({
      cacheId,
      kind: name,
      entries: String(entries.size),
      activeEntries: String(activeEntries),
      idleBytes: String(idleBytes),
      activeBytes: String(activeBytes),
      reason: 'owner-release',
    }));
    entries.clear();
    media = undefined;
    idle.clear();
    idleBytes = 0;
    activeBytes = 0;
    activeEntries = 0;
  }
  function stats() {
    return { activeBytes, idleBytes, activeEntries, idleEntries: entries.size - activeEntries, evictions };
  }
  function usage(snapshot?: WindowMedia) {
    // Only membership changes invalidate the immutable inventory. Retaining a value changes its budget class only.
    if (snapshot && media !== undefined) {
      if (media === null) {
        const current: [string, number][] = [];
        for (const entry of entries.values()) if (entry.fingerprint) current.push([entry.fingerprint, entry.bytes]);
        media = current;
      }
      if (media.length) snapshot[name] = snapshot[name] ? [...snapshot[name], ...media] : media;
    }
    return { name, fields: { ...stats(), ...counters?.() } };
  }
  return {
    get,
    peek: (key: string) => entries.get(key)?.value,
    put,
    retain,
    release,
    remove,
    clear,
    trim,
    stats,
    usage,
    keys: () => entries.keys(),
  };
}
