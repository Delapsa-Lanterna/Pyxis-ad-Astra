import { afterEach, expect, it, vi } from 'vitest';
import { computed, effectScope, nextTick, ref } from 'vue';
import type { JavaApiEntry, JavaBrowse, JavaBrowseRequest } from '@/shared/types';
import { useApiBrowser } from './use-api-browser';
const method: JavaApiEntry = {
  kind: 'method',
  typeName: 'com.fs.starfarer.api.SettingsAPI',
  key: 'getWeaponSpec(java.lang.String)',
  name: 'getWeaponSpec',
  signature: 'WeaponSpecAPI getWeaponSpec(String)',
  origin: 'starfarer.api.jar',
};
const match: JavaBrowse = {
  purpose: 'apiMethods',
  project: 'mod',
  revision: 2,
  total: 1,
  entries: [method],
  parents: [],
  declaration: null,
  locations: [],
};
afterEach(() => {
  vi.useRealTimers();
});
it('loads pages on demand and preserves the selected package and query across member navigation', async () => {
  vi.useFakeTimers();
  const lifetime = effectScope(),
    visible = ref(false),
    sourceEpoch = ref(0);
  const browse = vi.fn(async (request: JavaBrowseRequest) => ({ ...match, purpose: request.purpose }));
  const ensureStarted = vi.fn(async () => {});
  try {
    const api = lifetime.run(() =>
      useApiBrowser(
        { browse, browseEpoch: computed(() => sourceEpoch.value), isStarting: () => false, ensureStarted },
        () => visible.value,
      ),
    )!;
    const tick = async () => {
      await nextTick();
      await vi.advanceTimersByTimeAsync(350);
    };
    await tick();
    expect(browse).not.toHaveBeenCalled();
    visible.value = true;
    await tick();
    api.choose({ ...method, kind: 'package', typeName: 'com.fs.starfarer.api' });
    await tick();
    api.search('apiMethods', 'wea');
    api.search('apiMethods', 'weapon');
    await tick();
    api.turn(80);
    await tick();
    expect(browse.mock.calls.at(-1)?.[0]).toEqual({ purpose: 'apiMethods', name: 'com.fs.starfarer.api.', query: 'weapon', offset: 80 });
    api.choose(method);
    await tick();
    expect(browse.mock.calls.at(-1)?.[0]).toEqual({ purpose: 'member', name: method.typeName, query: method.key });
    api.follow(method.typeName);
    await tick();
    expect(api.details.value?.purpose).toBe('type');
    expect(api.page.value?.purpose).toBe('members');
    api.back();
    api.back();
    await tick();
    expect(api.term.value).toBe('weapon');
    expect(api.offset.value).toBe(80);
    expect(api.folder.value).toBe('com.fs.starfarer.api.');
    expect(browse.mock.calls.map(([row]) => row.query)).not.toContain('wea');
    browse.mockResolvedValueOnce({ ...match, revision: 3 });
    api.follow('changed');
    await tick();
    expect(api.ready.value).toBe(false);
    expect(api.problem.value).toContain('刷新');
    sourceEpoch.value++;
    await tick();
    expect(api.ready.value).toBe(true);
    visible.value = false;
    await tick();
    expect(api.ready.value).toBe(false);
    expect(ensureStarted).toHaveBeenCalledExactlyOnceWith(false);
  } finally {
    lifetime.stop();
  }
});
