import { shallowRef, ref, watch } from 'vue';
import { useQueryReadOwner } from '@/app/composables/use-query-read-owner';
import { readGameLog } from '@/services/java-project.service';
import { formatError } from '@/shared/lib/errors';
import { acceptLogChunk, type GameLogTail } from './game-log';

export function useGameLog(visible: () => boolean) {
  const tail = shallowRef<GameLogTail>(),
    paused = ref(false),
    problem = ref(''),
    loading = ref(false);
  const owner = useQueryReadOwner();
  let pending: ReturnType<typeof readGameLog> | undefined;
  const refresh = ref(0);
  watch(
    [visible, paused, refresh],
    ([shown, stop], _, cleanup) => {
      owner.revoke();
      loading.value = false;
      if (!shown || stop) return;
      let timer: ReturnType<typeof setTimeout>;
      cleanup(() => clearTimeout(timer));
      function poll() {
        owner.schedule('log', () => {
          loading.value = true;
          void owner.consume(
            'log',
            {},
            async (signal) => {
              // A native read cannot be cancelled. Wait for it even if the user quickly hides and reopens the log.
              if (pending) await Promise.allSettled([pending]);
              signal.throwIfAborted();
              pending = readGameLog(tail.value?.cursor ?? null);
              try {
                return await pending;
              } finally {
                pending = undefined;
              }
            },
            {
              ready(chunk) {
                tail.value = acceptLogChunk(tail.value, chunk);
                problem.value = '';
              },
              error(error) {
                problem.value = formatError(error, '读取游戏日志失败');
              },
              settled() {
                loading.value = false;
                if (!problem.value) timer = setTimeout(poll, 1000);
              },
            },
          );
        });
      }
      poll();
    },
    { immediate: true, flush: 'sync' },
  );
  return {
    tail,
    paused,
    problem,
    loading,
    reload: () => {
      refresh.value++;
    },
  };
}
