import { describe, expect, expectTypeOf, it, vi, onTestFinished } from 'vitest';
import {
  CachedSessionQuery,
  readLiveSessionQuery,
  invalidateQueryCacheByProject,
  invalidateQueryCacheForSession,
} from './query-cache.service';
import {
  markSessionPending,
  markSessionReady,
  setReferenceReadiness,
  acceptReferenceRevision,
  currentReferenceRevision,
} from './project-readiness.service';
import { initializeCacheLimits } from '@/shared/runtime/cache-limits';
import { createSettingsFixture } from '@/test/fixtures/settings';
import type { DeepReadonly, ProjectInvalidation } from '@/shared/types';
import { installPerformanceMonitor, type PerformanceSample } from '@/shared/runtime/performance';
import { appLogQueue } from '@/shared/runtime/app-log-queue';
import type { AppLogEntry } from '@/shared/types';

const changed: ProjectInvalidation = { paths: ['changed'], tables: [], entities: [], resources: [], queryScopes: [], session: false };
const createReader = (load: () => Promise<Array<{ name: string }>>) =>
  new CachedSessionQuery<{ id: string }, Array<{ name: string }>>({ queryKind: 'entity-list', load, invalidates: () => true });

describe('session query ownership', () => {
  it.each(['success', 'failure', 'project', 'session'] as const)(
    'shares live transport through cancellation and %s completion',
    async (mode) => {
      const session = 'live-' + mode,
        controller = new AbortController();
      let finish!: (value: string[]) => void, reject!: (error: Error) => void;
      const load = vi.fn(
        () =>
          new Promise<string[]>((yes, no) => {
            finish = yes;
            reject = no;
          }),
      );
      const definition = { queryKind: 'live-sample', load, invalidates: () => true };
      const read = (signal?: AbortSignal) => readLiveSessionQuery(definition, session, { id: 'a' }, signal);
      const first = read(controller.signal).catch((error: unknown) => error),
        second = read().catch((error: unknown) => error);
      onTestFinished(async () => {
        finish([]);
        invalidateQueryCacheForSession(session);
        await Promise.all([first, second]);
      });
      expect(load).toHaveBeenCalledTimes(1);
      controller.abort();
      await expect(first).resolves.toMatchObject({ code: 'query.invalidated' });
      if (mode === 'project') invalidateQueryCacheByProject(session, changed);
      if (mode === 'session') invalidateQueryCacheForSession(session);
      if (mode === 'failure') reject(new Error('source failed'));
      else finish(['ready']);
      if (mode === 'success') await expect(second).resolves.toEqual(['ready']);
      else if (mode === 'failure') await expect(second).resolves.toMatchObject({ message: 'source failed' });
      else await expect(second).resolves.toMatchObject({ code: 'query.invalidated' });
      const next = read();
      expect(load).toHaveBeenCalledTimes(2);
      finish(['fresh']);
      await expect(next).resolves.toEqual(['fresh']);
    },
  );
  it('waits for the first source snapshot before loading or using the cache', async () => {
    let received!: () => void;
    const ready = new Promise<void>((resolve) => {
      received = resolve;
    });
    setReferenceReadiness(ready);
    const load = vi.fn(async () => [{ name: 'Current' }]);
    const read = createReader(load);
    const value = read.read('reference-ready', { id: 'a' });
    expect(load).not.toHaveBeenCalled();
    received();
    await expect(value).resolves.toEqual([{ name: 'Current' }]);
    expect(load).toHaveBeenCalledOnce();
  });

  it('rejects an old source result as soon as the reference revision changes', async () => {
    let finish!: (value: []) => void;
    const load = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise<[]>((resolve) => {
            finish = resolve;
          }),
      )
      .mockResolvedValue([{ name: 'New' }]);
    const read = createReader(load);
    const pending = read.read('reference-revision', { id: 'a' });
    acceptReferenceRevision({ revision: currentReferenceRevision() + 1, sources: [] });
    const rejected = expect(pending).rejects.toMatchObject({ code: 'query.invalidated' });
    finish([]);
    await rejected;
    await expect(read.read('reference-revision', { id: 'a' })).resolves.toEqual([{ name: 'New' }]);
  });

  it.each(['cached', 'live'] as const)(
    'retains only the %s read of the publishing session across consecutive publications',
    async (mode) => {
      const publisher = 'publishing-' + mode,
        receiver = 'receiving-' + mode;
      const sources = [
        { sessionId: publisher, modRoot: 'M:/a' },
        { sessionId: receiver, modRoot: 'M:/b' },
      ];
      const revision = currentReferenceRevision() + 1;
      acceptReferenceRevision({ revision, sources });
      let finish!: (value: Array<{ name: string }>) => void;
      const pending = new Promise<Array<{ name: string }>>((resolve) => {
        finish = resolve;
      });
      const load = vi.fn(() => pending);
      const reader = createReader(load);
      const definition = { queryKind: 'live-sample', load, invalidates: () => true };
      const read = (id: string) => (mode === 'live' ? readLiveSessionQuery(definition, id, { id: 'a' }) : reader.read(id, { id: 'a' }));
      const first = read(publisher);
      const rejected = expect(read(receiver)).rejects.toMatchObject({ code: 'query.invalidated' });
      const retainedScope = { sessionId: publisher, revision };
      acceptReferenceRevision({ revision: revision + 1, sources, retainedScope });
      const second = read(publisher);
      acceptReferenceRevision({ revision: revision + 2, sources, retainedScope });
      expect(load).toHaveBeenCalledTimes(2);
      finish([{ name: 'Current' }]);
      await rejected;
      expect(await second).toBe(await first);
      if (mode === 'cached') {
        expect(await read(publisher)).toBe(await first);
        expect(load).toHaveBeenCalledTimes(2);
        acceptReferenceRevision({ revision: revision + 3, sources, retainedScope: { sessionId: receiver, revision: revision + 2 } });
        await read(publisher);
        expect(load).toHaveBeenCalledTimes(3);
      }
      invalidateQueryCacheForSession(publisher);
      invalidateQueryCacheForSession(receiver);
    },
  );

  it('logs query loading, sharing, cache hits and invalidation without request or response bodies', async () => {
    const records: AppLogEntry[] = [];
    appLogQueue.install(async (entries) => {
      records.push(...entries);
    }, vi.fn());
    appLogQueue.setLevel('debug');
    let finish!: (value: Array<{ name: string }>) => void;
    const read = createReader(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    try {
      const first = read.read('debug-query', { id: 'fixture-a' });
      const second = read.read('debug-query', { id: 'fixture-a' });
      finish([{ name: 'private response' }]);
      await Promise.all([first, second]);
      await read.read('debug-query', { id: 'fixture-a' });
      const pending = read.read('debug-query', { id: 'fixture-b' });
      const ended = expect(pending).rejects.toMatchObject({ code: 'query.invalidated' });
      invalidateQueryCacheForSession('debug-query');
      await ended;
      finish([]);
      await appLogQueue.flush();
      expect(records.filter((entry) => entry.code === 'query.completed').map((entry) => entry.fields?.cache)).toEqual([
        'load',
        'shared',
        'hit',
      ]);
      expect(records.some((entry) => entry.code === 'query.invalidated')).toBe(true);
      expect(records.some((entry) => entry.code === 'query.late_result')).toBe(true);
      expect(records.find((entry) => entry.code === 'query.completed')!.fields).toMatchObject({
        id: 'fixture-a',
        sessionId: 'debug-query',
        resultCount: '1',
      });
      expect(JSON.stringify(records)).not.toContain('private response');
    } finally {
      appLogQueue.setLevel('info');
      invalidateQueryCacheForSession('debug-query');
    }
  });
  it('automatically records loading, sharing, cache hits, failures and invalidation', async () => {
    const samples: PerformanceSample[] = [];
    const stop = installPerformanceMonitor((sample) => samples.push(sample));
    let finish!: (value: []) => void;
    const read = createReader(
      () =>
        new Promise<[]>((resolve) => {
          finish = resolve;
        }),
    );
    try {
      const first = read.read('monitored-query', { id: 'a' });
      const shared = read.read('monitored-query', { id: 'a' });
      finish([]);
      await Promise.all([first, shared]);
      await read.read('monitored-query', { id: 'a' });
      const cancelled = read.read('monitored-query', { id: 'b' });
      const ended = expect(cancelled).rejects.toMatchObject({ code: 'query.invalidated' });
      invalidateQueryCacheForSession('monitored-query');
      await ended;
      finish([]);
      await readLiveSessionQuery({ queryKind: 'monitor-live', load: async () => [], invalidates: () => true }, 'monitored-query', {});
      const failure = createReader(async () => {
        throw new Error('read failure');
      });
      await expect(failure.read('monitored-query', { id: 'a' })).rejects.toThrow('read failure');
      expect(samples.map((sample) => [sample.category, sample.name, sample.fields.cache, sample.fields.status])).toEqual([
        ['query', 'entity-list', 'load', 'ok'],
        ['query', 'entity-list', 'shared', 'ok'],
        ['query', 'entity-list', 'hit', 'ok'],
        ['query', 'entity-list', 'load', 'invalidated'],
        ['query', 'monitor-live', 'live', 'ok'],
        ['query', 'entity-list', 'load', 'error'],
      ]);
      expect(samples.every((sample) => sample.duration >= 0)).toBe(true);
    } finally {
      stop();
      invalidateQueryCacheForSession('monitored-query');
    }
  });
  it('fixes parameters and the read-only result at the query definition', async () => {
    const read = createReader(async () => [{ name: 'Original' }]);
    expectTypeOf(read.read).parameter(1).toEqualTypeOf<{ id: string }>();
    expectTypeOf<Awaited<ReturnType<typeof read.read>>>().toEqualTypeOf<DeepReadonly<Array<{ name: string }>>>();
    expect(await read.read('typed-query', { id: 'a' })).toEqual([{ name: 'Original' }]);
    invalidateQueryCacheForSession('typed-query');
  });
  it('ends an already released consumer before loading', async () => {
    const controller = new AbortController();
    controller.abort();
    const load = vi.fn(async () => []);
    await expect(createReader(load).read('aborted-query', { id: 'a' }, controller.signal)).rejects.toMatchObject({
      code: 'query.invalidated',
    });
    expect(load).not.toHaveBeenCalled();
  });
  it('shares a pending request while cancellation ends only the consumer wait', async () => {
    let finish!: (value: []) => void;
    const load = vi.fn(
      () =>
        new Promise<[]>((resolve) => {
          finish = resolve;
        }),
    );
    const read = createReader(load),
      controller = new AbortController();
    const first = read.read('shared-query', { id: 'a' }, controller.signal);
    const second = read.read('shared-query', { id: 'a' });
    const ended = expect(first).rejects.toMatchObject({ code: 'query.invalidated', cause: { reason: 'consumer' } });
    controller.abort();
    await ended;
    finish([]);
    await expect(second).resolves.toEqual([]);
    await read.read('shared-query', { id: 'a' });
    expect(load).toHaveBeenCalledOnce();
    invalidateQueryCacheForSession('shared-query');
  });
  it('retries failures and isolates sessions', async () => {
    const load = vi.fn().mockRejectedValueOnce(new Error('read failure')).mockResolvedValue([]);
    const read = createReader(load);
    await expect(read.read('failed-query', { id: 'a' })).rejects.toThrow('read failure');
    await read.read('failed-query', { id: 'a' });
    await read.read('other-query', { id: 'a' });
    expect(load).toHaveBeenCalledTimes(3);
    invalidateQueryCacheForSession('failed-query');
    invalidateQueryCacheForSession('other-query');
  });
  it.each(['success', 'error'] as const)('keeps replacement data after an invalidated late %s', async (outcome) => {
    let finish!: (value: []) => void, fail!: (error: Error) => void;
    const load = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise<[]>((resolve, reject) => {
            finish = resolve;
            fail = reject;
          }),
      )
      .mockResolvedValue([{ name: 'Current' }]);
    const read = createReader(load);
    const old = read.read('late-query', { id: 'a' });
    const ended = expect(old).rejects.toMatchObject({ code: 'query.invalidated' });
    invalidateQueryCacheByProject('late-query', changed);
    await ended;
    await read.read('late-query', { id: 'a' });
    if (outcome === 'success') finish([]);
    else fail(new Error('late failure'));
    expect(await read.read('late-query', { id: 'a' })).toEqual([{ name: 'Current' }]);
    expect(load).toHaveBeenCalledTimes(2);
    invalidateQueryCacheForSession('late-query');
  });
  it('gates cached values and pending completion with session readiness', async () => {
    const read = createReader(async () => []);
    await read.read('readiness-gated', { id: 'a' });
    markSessionPending('readiness-gated');
    await expect(read.read('readiness-gated', { id: 'a' })).rejects.toMatchObject({ code: 'session.content_pending' });
    markSessionReady('readiness-gated');
    await expect(read.read('readiness-gated', { id: 'a' })).resolves.toEqual([]);
    invalidateQueryCacheForSession('readiness-gated');
    let finish!: (value: []) => void;
    const pending = createReader(
      () =>
        new Promise<[]>((resolve) => {
          finish = resolve;
        }),
    ).read('readiness-gated', { id: 'b' });
    markSessionPending('readiness-gated');
    finish([]);
    await expect(pending).rejects.toMatchObject({ code: 'session.content_pending' });
    markSessionReady('readiness-gated');
    invalidateQueryCacheForSession('readiness-gated');
  });
  it('ends pending requests for a closed session and allows a fresh read', async () => {
    let finish!: (value: []) => void;
    const load = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise<[]>((resolve) => {
            finish = resolve;
          }),
      )
      .mockResolvedValue([]);
    const read = createReader(load),
      old = read.read('closed-query', { id: 'a' });
    const ended = expect(old).rejects.toMatchObject({ code: 'query.invalidated', cause: { reason: 'session' } });
    invalidateQueryCacheForSession('closed-query');
    await ended;
    finish([]);
    await read.read('closed-query', { id: 'a' });
    expect(load).toHaveBeenCalledTimes(2);
    invalidateQueryCacheForSession('closed-query');
  });
  it('preserves single-flight with zero retained capacity', async () => {
    const limits = createSettingsFixture().cacheLimits;
    limits.queries['entity-list'] = 0;
    initializeCacheLimits(limits);
    try {
      let finish!: (value: []) => void;
      const load = vi
        .fn()
        .mockImplementationOnce(
          () =>
            new Promise<[]>((resolve) => {
              finish = resolve;
            }),
        )
        .mockResolvedValue([]);
      const read = createReader(load);
      const first = read.read('zero-query', { id: 'a' }),
        second = read.read('zero-query', { id: 'a' });
      expect(load).toHaveBeenCalledOnce();
      finish([]);
      await Promise.all([first, second]);
      limits.queries['entity-list'] = 1;
      initializeCacheLimits(limits);
      await read.read('zero-query', { id: 'cached' });
      limits.queries['entity-list'] = 0;
      initializeCacheLimits(limits);
      await read.read('zero-query', { id: 'cached' });
      await read.read('zero-query', { id: 'a' });
      expect(load).toHaveBeenCalledTimes(4);
      invalidateQueryCacheForSession('zero-query');
    } finally {
      initializeCacheLimits(createSettingsFixture().cacheLimits);
    }
  });
  it.each(['cached', 'live'] as const)('captures %s parameters once for loading and invalidation', async (mode) => {
    let reads = 0,
      finish!: (value: []) => void;
    const input = {
      get path() {
        reads++;
        return 'original';
      },
    };
    const load = vi.fn(
      () =>
        new Promise<[]>((resolve) => {
          finish = resolve;
        }),
    );
    const invalidates = vi.fn((parameters: { path: string }) => parameters.path === 'original');
    const definition = { queryKind: 'entity-list' as const, load, invalidates };
    const cached = mode === 'cached' ? new CachedSessionQuery(definition) : null;
    const pending = cached ? cached.read('snapshot-query', input) : readLiveSessionQuery(definition, 'snapshot-query', input);
    expect(reads).toBe(1);
    expect(load).toHaveBeenCalledWith({ sessionId: 'snapshot-query', queryKind: 'entity-list', parameters: { path: 'original' } });
    const ended = expect(pending).rejects.toMatchObject({ code: 'query.invalidated' });
    invalidateQueryCacheByProject('snapshot-query', changed);
    await ended;
    expect(invalidates).toHaveBeenCalledWith({ path: 'original' }, changed);
    finish([]);
    invalidateQueryCacheForSession('snapshot-query');
  });
});
