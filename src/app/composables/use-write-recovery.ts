import { onScopeDispose, ref, shallowRef, watch, type Ref } from 'vue';
import { probeWriteRecovery, releaseWriteRecovery } from '@/orchestrators/write-recovery.orchestrator';
import { acknowledgeWriteRecovery, listenWriteRecoveryAcknowledged, readWriteRecovery } from '@/services/write-recovery.service';
import { errorCodeOf, formatError } from '@/shared/lib/errors';
import { createReadOwner } from '@/shared/runtime/read-request';
import type { AppFeedback, PendingWriteRecovery, WriteRecoveryQuery } from '@/shared/types';
import { useSaveCommandStore } from '@/stores/save-command.store';
import { useWriteRecoveryStore } from '@/stores/write-recovery.store';
import { useAppFeedback } from './use-app-feedback';
import { useWindowCloseState } from './use-window-close-state';

export function useWriteRecoveryWindow(feedback: Pick<AppFeedback, 'error'>, closing?: Readonly<Ref<boolean>>) {
  const store = useWriteRecoveryStore();
  watch(
    () => store.notices.size > 0 || !!store.selectedRoot,
    (needed, _, cleanup) => {
      if (!needed) return;
      let active = true;
      let release: (() => void) | undefined;
      const failed = (error: unknown) => {
        if (active) feedback.error(error, '接收中断核对通知失败');
      };
      void listenWriteRecoveryAcknowledged(store.acknowledged, failed)
        .then((stop) => {
          if (active) release = stop;
          else stop();
        })
        .catch(failed);
      // A headless process can acknowledge while the window has no desktop connection.
      function refresh() {
        if (closing?.value) return;
        for (const [key, entry] of store.notices)
          if (key !== store.selectedKey) void probeWriteRecovery(entry.modRoot, () => active, store);
      }
      window.addEventListener('focus', refresh);
      cleanup(() => {
        active = false;
        window.removeEventListener('focus', refresh);
        release?.();
      });
    },
    { immediate: true },
  );
  onScopeDispose(() => releaseWriteRecovery(undefined, store));
  return store;
}

export function useWriteRecoveryReview(modRoot: string) {
  const store = useWriteRecoveryStore();
  const commands = useSaveCommandStore();
  const feedback = useAppFeedback();
  const closing = useWindowCloseState();
  const reads = createReadOwner();
  const page = shallowRef<PendingWriteRecovery | null>(null);
  const previous = shallowRef<number[]>([]);
  const problem = ref('');
  const changed = ref(false);
  const busy = ref<'reading' | 'acknowledging' | null>(null);
  let active = true;
  const current = () => active && store.selectedRoot === modRoot;

  function failed(error: unknown) {
    problem.value = formatError(error);
    page.value = null;
    store.reportProblem(modRoot, problem.value);
    feedback.error(error, '核对中断写入失败');
  }

  async function load(input?: WriteRecoveryQuery, history: number[] = [], stale = false) {
    if (!current() || closing?.value || busy.value) return;
    busy.value = 'reading';
    let invalidated = false;
    await reads.consume('review', { modRoot, ...input }, () => (input ? readWriteRecovery(modRoot, input) : readWriteRecovery(modRoot)), {
      ready: (status) => {
        if (!current()) return;
        if (status.pending) {
          changed.value = stale || (!!page.value && status.reviewId !== page.value.reviewId);
          page.value = status;
          previous.value = history;
          problem.value = '';
        } else feedback.info('当前目录已没有待核对的中断记录。');
        store.accept(modRoot, status);
      },
      error: (error) => {
        if (!current()) return;
        if (input?.reviewId && errorCodeOf(error) === 'recovery.stale') invalidated = true;
        else failed(error);
      },
      settled: () => {
        busy.value = null;
      },
    });
    // Never carry the old offsets or the user's previous decision into a changed review.
    if (invalidated) await load(undefined, [], true);
  }

  async function next() {
    const result = page.value;
    if (result && result.nextOffset !== null)
      await load({ offset: result.nextOffset, reviewId: result.reviewId }, [...previous.value, result.offset]);
  }

  async function back() {
    const offset = previous.value.at(-1);
    if (page.value && offset !== undefined) await load({ offset, reviewId: page.value.reviewId }, previous.value.slice(0, -1));
  }

  async function acknowledge(reviewId: string) {
    busy.value = 'acknowledging';
    try {
      const status = await acknowledgeWriteRecovery(modRoot, reviewId);
      if (!current()) return;
      if (!status.pending) {
        store.acknowledged(reviewId);
        feedback.success('已确认核对结果，允许新的写入。当前文件保持原样。');
      }
    } catch (error) {
      if (!current()) return;
      if (errorCodeOf(error) !== 'recovery.stale') {
        failed(error);
        return;
      }
      busy.value = null;
      await load(undefined, [], true);
    } finally {
      busy.value = null;
    }
  }

  function confirm() {
    const result = page.value;
    if (!current() || closing?.value || busy.value || !result || result.operation === 'unsupported') return;
    return commands.trackCloseAction(acknowledge(result.reviewId));
  }

  function close() {
    if (busy.value !== 'acknowledging') store.close();
  }

  function focus() {
    if (page.value) void load({ offset: page.value.offset, reviewId: page.value.reviewId }, previous.value);
  }

  window.addEventListener('focus', focus);
  onScopeDispose(() => {
    active = false;
    window.removeEventListener('focus', focus);
    reads.revoke();
  });
  void load();
  return { page, previous, problem, changed, busy, refresh: () => load(), next, back, confirm, close };
}
