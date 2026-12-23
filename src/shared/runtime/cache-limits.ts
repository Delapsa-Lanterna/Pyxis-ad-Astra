import type { CacheLimits, WindowCacheUsage, WindowMedia } from '@/shared/types';
import { debugLog } from './app-log-queue';

export interface WindowCache {
  trim(): void;
  usage(media?: WindowMedia): { name: string; fields: Record<string, number> };
}

let limits: CacheLimits;
const subscribers = new Set<WeakRef<WindowCache>>();
const collected = new FinalizationRegistry<WeakRef<WindowCache>>((reference) => subscribers.delete(reference));

export function initializeCacheLimits(value: CacheLimits): void {
  updateCacheLimits(value);
}

export function updateCacheLimits(value: CacheLimits): void {
  if (JSON.stringify(limits) === JSON.stringify(value)) return;
  limits = structuredClone(value);
  debugLog('cache.budget_updated', () => ({ limits: JSON.stringify(limits) }));
  for (const cache of currentCaches()) cache.trim();
}

function* currentCaches() {
  for (const reference of subscribers) {
    const cache = reference.deref();
    if (cache) yield cache;
    else subscribers.delete(reference);
  }
}

export function windowCacheUsage(media?: WindowMedia): WindowCacheUsage {
  // Multiple owners (notably font pages) share a budget category.
  const result: WindowCacheUsage = Object.create(null);
  for (const cache of currentCaches()) {
    const { name, fields } = cache.usage(media);
    const total = (result[name] ??= { instances: 0 });
    total.instances!++;
    for (const key in fields) total[key] = (total[key] ?? 0) + fields[key]!;
  }
  return result;
}

export function subscribeCacheLimits(cache: WindowCache): () => void {
  const reference = new WeakRef(cache);
  subscribers.add(reference);
  collected.register(cache, reference, reference);
  return () => {
    collected.unregister(reference);
    subscribers.delete(reference);
  };
}

export function windowCacheLimits(): Readonly<CacheLimits> {
  return limits;
}
