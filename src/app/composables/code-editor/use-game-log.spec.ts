import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ref } from 'vue';
import { enableAutoUnmount, flushPromises } from '@vue/test-utils';
import { mountSetup } from '@/test/unit/mount-setup';
import { pauseQueryReads } from '@/app/composables/use-query-read-owner';
import { useGameLog } from './use-game-log';
import type { GameLogChunk } from '@/shared/types';

const read = vi.hoisted(() => vi.fn());
vi.mock('@/services/java-project.service', () => ({ readGameLog: read }));
enableAutoUnmount(afterEach);
beforeEach(() => {
  read.mockReset();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
});
afterEach(() => {
  vi.useRealTimers();
});
const sample: GameLogChunk = {
  path: 'test',
  cursor: { offset: 1, fingerprint: 'x' },
  append: false,
  start: 0,
  bytesBase64: 'eA==',
  clippedLine: false,
};
it('uses the accepted cursor after settling, preserves the last tail on failure and resumes on demand', async () => {
  const shown = ref(false);
  const { value, wrapper } = mountSetup(() => useGameLog(() => shown.value));
  read
    .mockResolvedValueOnce({ ...sample, cursor: null, bytesBase64: '' })
    .mockResolvedValueOnce(sample)
    .mockRejectedValueOnce(new Error('locked'))
    .mockResolvedValueOnce({ ...sample, append: true, bytesBase64: '' });
  await flushPromises();
  expect(read).not.toHaveBeenCalled();
  shown.value = true;
  await flushPromises();
  expect(read).toHaveBeenCalledWith(null);
  expect(value.tail.value?.cursor).toBeNull();
  await vi.advanceTimersByTimeAsync(1000);
  expect(value.tail.value?.cursor).toEqual(sample.cursor);
  const accepted = value.tail.value;
  await vi.advanceTimersByTimeAsync(4000);
  expect(read).toHaveBeenCalledTimes(3);
  expect(read).toHaveBeenLastCalledWith(sample.cursor);
  expect(value.problem.value).toContain('locked');
  expect(value.tail.value).toBe(accepted);
  value.reload();
  await flushPromises();
  expect(value.tail.value).toBe(accepted);
  expect(value.problem.value).toBe('');
  wrapper.unmount();
  await vi.advanceTimersByTimeAsync(2000);
  expect(read).toHaveBeenCalledTimes(4);
});
it('identifies the game log when opening it fails without misreporting a missing log', async () => {
  read.mockRejectedValueOnce({
    code: 'io.unexpected',
    location: { path: 'D:/game/starsector-core/starsector.log' },
    message: 'Open game log: access denied',
  });
  const { value } = mountSetup(() => useGameLog(() => true));
  await flushPromises();
  expect(value.problem.value).toContain('游戏日志');
  expect(value.problem.value).not.toMatch(/Open game log|找不到/);
  expect(value.tail.value).toBeFalsy();
});
it('keeps a single native read in flight while hidden or paused and ignores obsolete bytes', async () => {
  const shown = ref(true);
  let finish!: (value: GameLogChunk) => void;
  read
    .mockImplementationOnce(
      () =>
        new Promise<GameLogChunk>((resolve) => {
          finish = resolve;
        }),
    )
    .mockResolvedValue(sample);
  const { value } = mountSetup(() => useGameLog(() => shown.value));
  await flushPromises();
  shown.value = false;
  shown.value = true;
  await vi.advanceTimersByTimeAsync(5000);
  expect(read).toHaveBeenCalledTimes(1);
  finish({ ...sample, path: 'old' });
  await flushPromises();
  expect(read).toHaveBeenCalledTimes(2);
  expect(read).toHaveBeenLastCalledWith(null);
  expect(value.tail.value?.path).toBe('test');
  value.paused.value = true;
  await vi.advanceTimersByTimeAsync(2000);
  expect(read).toHaveBeenCalledTimes(2);
  const resume = pauseQueryReads();
  value.paused.value = false;
  await flushPromises();
  expect(read).toHaveBeenCalledTimes(2);
  await resume();
  await flushPromises();
  expect(read).toHaveBeenCalledTimes(3);
  expect(read).toHaveBeenLastCalledWith(sample.cursor);
});
