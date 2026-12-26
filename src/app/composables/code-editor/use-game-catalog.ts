import { watch, onScopeDispose } from 'vue';
import { useQueryReadOwner } from '@/app/composables/use-query-read-owner';
import { createRuntimeCache } from '@/shared/runtime/cache';
import { subscribeCacheLimits, windowCacheLimits } from '@/shared/runtime/cache-limits';
import { scanInputs, type ScanHost } from './use-code-scan';
import { catalogKey, loadGameCatalog, type GameCatalog, type GameTarget } from './code-game-catalog';
import { gameRecordFile } from './use-code-configuration';

export function useGameCatalog(host: ScanHost) {
  const owner = useQueryReadOwner();
  const inputs = scanInputs(host, gameRecordFile);
  const catalogs = createRuntimeCache<string, GameCatalog, Promise<GameCatalog | undefined>>({
    name: 'code.game',
    capacity: () => windowCacheLimits().queries['csv-source-options'],
  });
  const unsubscribe = subscribeCacheLimits(catalogs);
  function clear() {
    owner.revoke();
    catalogs.reset();
  }
  watch(inputs, clear, { flush: 'sync' });
  onScopeDispose(() => {
    clear();
    unsubscribe();
  });
  function read(target: GameTarget, value: string): Promise<GameCatalog | undefined> {
    const sources = host.project.sources.value;
    const key = catalogKey(target, value);
    if (!sources || key === null) return Promise.resolve(undefined);
    const cached = catalogs.get(key);
    if (cached) return Promise.resolve(cached);
    const loading = catalogs.getPending(key);
    if (loading) return loading;
    let response: GameCatalog | undefined;
    const request = owner
      .consume(key, sources, (signal) => loadGameCatalog(host, sources, target, value, signal), {
        ready(result) {
          response = result;
          if (!result.problems.length) catalogs.set(key, result);
        },
      })
      .then(() => response)
      .finally(() => {
        if (catalogs.getPending(key) === request) catalogs.deletePending(key);
      });
    catalogs.setPending(key, request);
    return request;
  }
  return { read, inputs, clear };
}
