import type * as PerformanceMonitorServiceModule from '@/services/performance-monitor.service';
import { createApp } from 'vue';
import { createPinia, defineStore } from 'pinia';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  controlPerformanceMonitor,
  flushPerformanceMonitor,
  performanceMonitorError,
  startPerformanceMonitor,
} from './performance-monitor';
import { subscribeCacheLimits } from '@/shared/runtime/cache-limits';
import { createRuntimeCache } from '@/shared/runtime/cache';
import { createResidentCache } from '@/shared/runtime/resident-cache';
import { performanceMonitorEnabled, recordPerformance } from '@/shared/runtime/performance';
import type { PerformanceBatch } from '@/shared/types/performance-monitor.types';

const api = vi.hoisted(() => ({
  deliver: vi.fn<typeof PerformanceMonitorServiceModule.deliverPerformanceBatch>(),
  report: vi.fn<typeof PerformanceMonitorServiceModule.performanceMonitorReport>(),
}));
vi.mock('@/services/performance-monitor.service', () => ({ deliverPerformanceBatch: api.deliver, performanceMonitorReport: api.report }));
let callback: PerformanceObserverCallback;
const observe = vi.fn(),
  disconnect = vi.fn();
beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  api.deliver.mockResolvedValue(undefined);
  api.report.mockResolvedValue({
    enabled: true,
    records: 0,
    overwritten: 0,
    startedAt: 0,
    path: '',
    traceAvailable: false,
    traceState: 'idle',
    traceSeconds: 15,
    traceStartedAt: 0,
    traceError: '',
  });
  performanceMonitorError.value = '';
  vi.stubGlobal(
    'PerformanceObserver',
    class {
      static supportedEntryTypes = ['event', 'longtask'];
      constructor(ready: PerformanceObserverCallback) {
        callback = ready;
      }
      observe = observe;
      disconnect = disconnect;
    },
  );
});
afterEach(() => {
  window.dispatchEvent(new Event('pagehide'));
  vi.useRealTimers();
  vi.unstubAllGlobals();
});
function boot(enabled = true) {
  const pinia = createPinia();
  startPerformanceMonitor(pinia, enabled);
  const app = createApp({ render: () => null }).use(pinia);
  return { pinia, app };
}
describe('window performance collection', () => {
  it('installs zero observers, timers or recording hooks while disabled', () => {
    boot(false);
    expect(performanceMonitorEnabled).toBe(false);
    expect(observe).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
    expect(flushPerformanceMonitor()).toBeUndefined();
    recordPerformance('none', 2);
    expect(api.deliver).not.toHaveBeenCalled();
  });
  it('takes no cache samples with monitoring disabled', async () => {
    const usage = vi.fn(() => ({ name: 'unused', fields: { entries: 1 } }));
    const release = subscribeCacheLimits({ usage, trim: vi.fn() });
    try {
      boot(false);
      await vi.advanceTimersByTimeAsync(2000);
      await flushPerformanceMonitor();
      expect(usage).not.toHaveBeenCalled();
      expect(api.deliver).not.toHaveBeenCalled();
    } finally {
      release();
    }
  });
  it('reports only fingerprint and size on membership changes including same-size replacements and failed delivery', async () => {
    const cache = createResidentCache<string>(() => ({ entries: 2, bytes: 128 }), 'media-data');
    const stop = subscribeCacheLimits(cache);
    try {
      boot();
      cache.put('private-path', 'private-body', 16, 0, 'one');
      for (let i = 0; i < 520; i++) recordPerformance('action', 1);
      await flushPerformanceMonitor();
      const first = api.deliver.mock.calls[0]![0];
      expect(first.media).toEqual({ 'media-data': [['one', 16]] });
      expect(JSON.stringify(first)).not.toContain('private');
      expect(api.deliver.mock.calls[1]![0].media).toBeUndefined();
      const release = cache.retain('private-path');
      await flushPerformanceMonitor();
      expect(api.deliver.mock.calls[2]![0].media).toBeUndefined();
      release();
      cache.put('private-path', 'new', 16, 0, 'two');
      api.deliver.mockRejectedValueOnce(new Error('interrupted'));
      await expect(flushPerformanceMonitor()).rejects.toThrow('interrupted');
      await flushPerformanceMonitor();
      expect(api.deliver.mock.calls[4]![0].media).toEqual({ 'media-data': [['two', 16]] });
      cache.put('private-path', 'other', 16, 0, 'three');
      await flushPerformanceMonitor();
      expect(api.deliver.mock.calls[5]![0].media).toEqual({ 'media-data': [['three', 16]] });
      expect(first.media).toEqual({ 'media-data': [['one', 16]] });
    } finally {
      stop();
    }
    await flushPerformanceMonitor();
    expect(api.deliver.mock.calls.at(-1)![0].media).toEqual({});
  });
  it('combines active and idle budgets once per window flush without touching LRU order or exposing cache keys', async () => {
    const query = createRuntimeCache<string, string, number>({ name: 'fixture-query', capacity: 2 });
    const page = () => createResidentCache<string>(() => ({ entries: 2, bytes: 64 }), 'font-glyphs');
    const a = page(),
      b = page();
    const releases = [query, a, b].map(subscribeCacheLimits);
    try {
      query.set('private key', 'private data');
      query.set('second', 'second');
      query.setPending('private input', 3);
      a.put('alpha', 'private glyph', 10, 1);
      b.put('beta', 'idle', 12);
      const measure = vi.spyOn(query, 'usage');
      boot();
      for (let index = 0; index < 513; index++) recordPerformance('action', 1);
      await flushPerformanceMonitor();
      expect(measure).toHaveBeenCalledOnce();
      expect(api.deliver).toHaveBeenCalledTimes(2);
      const first = api.deliver.mock.calls[0]![0].environment.caches;
      expect(first['fixture-query']).toEqual({ instances: 1, entries: 2, pending: 1 });
      expect(first['font-glyphs']).toEqual({
        instances: 2,
        activeEntries: 1,
        activeBytes: 10,
        idleEntries: 1,
        idleBytes: 12,
        evictions: 0,
      });
      expect(JSON.stringify(first)).not.toContain('private');
      await vi.advanceTimersByTimeAsync(1000);
      expect(api.deliver).toHaveBeenCalledTimes(2);
      query.set('next', 'third');
      expect([...query.keys()]).toEqual(['second', 'next']);
      query.deletePending('private input');
      a.release('alpha');
      await vi.advanceTimersByTimeAsync(1000);
      const last = api.deliver.mock.calls[2]![0];
      expect(last.samples).toEqual([]);
      expect(last.environment.caches['fixture-query']!.pending).toBe(0);
      expect(last.environment.caches['font-glyphs']).toMatchObject({ activeEntries: 0, idleBytes: 22 });
      expect(first['font-glyphs']!.activeBytes).toBe(10);
    } finally {
      releases.forEach((stop) => stop());
    }
    await flushPerformanceMonitor();
    expect(api.deliver.mock.calls.at(-1)![0].environment.caches).toEqual({});
  });
  it('delivers cache-only changes after a failed publication without resending unchanged snapshots', async () => {
    const cache = createRuntimeCache<string, number>({ capacity: 1, name: 'fixture' });
    const release = subscribeCacheLimits(cache);
    try {
      boot();
      api.deliver.mockRejectedValueOnce(new Error('fixture'));
      await expect(flushPerformanceMonitor()).rejects.toThrow('fixture');
      cache.set('entry', 2);
      await flushPerformanceMonitor();
      expect(api.deliver.mock.calls[1]![0].environment.caches.fixture).toMatchObject({ entries: 1 });
      await flushPerformanceMonitor();
      expect(api.deliver).toHaveBeenCalledTimes(2);
    } finally {
      release();
    }
  });
  it('records numeric long-frame phases without script source details when supported', async () => {
    (PerformanceObserver as unknown as { supportedEntryTypes: string[] }).supportedEntryTypes.push('long-animation-frame');
    boot();
    expect(observe).toHaveBeenCalledWith({ type: 'long-animation-frame', buffered: true });
    callback(
      {
        getEntries: () => [
          {
            name: 'long-animation-frame',
            entryType: 'long-animation-frame',
            startTime: 3,
            duration: 78,
            blockingDuration: 48,
            renderStart: 20,
            styleAndLayoutStart: 30,
            scripts: [{ duration: 25, forcedStyleAndLayoutDuration: 5, sourceURL: 'private.js' }],
          },
        ],
      } as unknown as PerformanceObserverEntryList,
      {} as PerformanceObserver,
    );
    await flushPerformanceMonitor();
    const sample = (api.deliver.mock.calls[0]![0] as PerformanceBatch).samples[0]!;
    expect(sample.fields).toEqual({
      blockingDuration: 48,
      renderStart: 20,
      styleAndLayoutStart: 30,
    });
    expect(JSON.stringify(sample)).not.toContain('private.js');
  });
  it('does not observe long animation frames when the browser does not support them', () => {
    boot();
    expect(observe).not.toHaveBeenCalledWith({ type: 'long-animation-frame', buffered: true });
  });
  it('automatically records synchronous, asynchronous and failing actions', async () => {
    const { pinia } = boot();
    const store = defineStore('automatic', {
      actions: {
        sync() {
          return 4;
        },
        async asyncAction() {
          return 5;
        },
        failure() {
          throw new Error('fixture');
        },
        async asyncFailure() {
          throw new Error('async fixture');
        },
      },
    })(pinia);
    expect(store.sync()).toBe(4);
    expect(await store.asyncAction()).toBe(5);
    expect(() => store.failure()).toThrow('fixture');
    await expect(store.asyncFailure()).rejects.toThrow('async fixture');
    await flushPerformanceMonitor();
    const batch: PerformanceBatch = api.deliver.mock.calls[0]![0];
    expect(batch.samples.map((sample) => [sample.name, sample.fields.status])).toEqual([
      ['automatic.sync', 'ok'],
      ['automatic.asyncAction', 'ok'],
      ['automatic.failure', 'error'],
      ['automatic.asyncFailure', 'error'],
    ]);
    window.dispatchEvent(new Event('pagehide'));
    const clock = vi.spyOn(performance, 'now');
    store.sync();
    defineStore('after-release', { actions: { sync: () => 1 } })(pinia).sync();
    expect(clock).not.toHaveBeenCalled();
    clock.mockRestore();
  });
  it('bounds pending samples, batches at 512 and reports overwritten records', async () => {
    boot();
    for (let index = 0; index < 2050; index++) recordPerformance(`sample-${index}`, 0.25);
    await vi.advanceTimersByTimeAsync(1000);
    const batches = api.deliver.mock.calls.map(([batch]) => batch as PerformanceBatch);
    expect(batches.map((batch) => batch.samples.length)).toEqual([512, 512, 512, 512]);
    expect(batches.reduce((sum, batch) => sum + batch.overwritten, 0)).toBe(2);
    expect(batches[0]!.samples[0]!.name).toBe('sample-2');
  });
  it('serializes delivery, preserves failed samples and clears the error after retry', async () => {
    boot();
    recordPerformance('retained', 1);
    api.deliver.mockRejectedValueOnce(new Error('delivery failed'));
    await expect(flushPerformanceMonitor()).rejects.toThrow('delivery failed');
    expect(performanceMonitorError.value).toContain('delivery failed');
    let done!: () => void;
    api.deliver.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          done = resolve;
        }),
    );
    const first = flushPerformanceMonitor(),
      second = flushPerformanceMonitor();
    expect(first).toBe(second);
    recordPerformance('during-delivery', 2);
    done();
    await first;
    expect(api.deliver.mock.calls[1]![0].samples[0]!.name).toBe('retained');
    expect(api.deliver.mock.calls[2]![0].samples[0]!.name).toBe('during-delivery');
    expect(performanceMonitorError.value).toBe('');
  });
  it('flushes local observations before control operations and releases on pagehide', async () => {
    boot();
    callback(
      { getEntries: () => [{ name: 'click', entryType: 'event', startTime: 3, duration: 16 }] } as unknown as PerformanceObserverEntryList,
      {} as PerformanceObserver,
    );
    await controlPerformanceMonitor('export');
    expect(api.deliver.mock.invocationCallOrder[0]).toBeLessThan(api.report.mock.invocationCallOrder[0]!);
    expect(api.deliver.mock.calls[0]![0].samples[0]!.category).toBe('event');
    window.dispatchEvent(new Event('pagehide'));
    expect(disconnect).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
    expect(performanceMonitorEnabled).toBe(false);
  });
});
