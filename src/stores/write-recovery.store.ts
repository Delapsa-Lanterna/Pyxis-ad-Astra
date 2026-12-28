import { defineStore } from 'pinia';
import { computed, ref, shallowReactive } from 'vue';
import { normalizeFsPath } from '@/shared/lib/paths';
import type { WriteRecoveryStatus } from '@/shared/types';

interface ReviewNotice {
  modRoot: string;
  reviewId: string | null;
  total: number;
  problem: string | null;
}

export const useWriteRecoveryStore = defineStore('write-recovery', () => {
  const notices = shallowReactive(new Map<string, ReviewNotice>());
  const selectedRoot = ref<string | null>(null);
  const selectedKey = computed(() => selectedRoot.value && normalizeFsPath(selectedRoot.value));

  function open(modRoot: string) {
    selectedRoot.value = modRoot;
  }

  function close() {
    selectedRoot.value = null;
  }

  function remove(modRoot: string) {
    const key = normalizeFsPath(modRoot);
    notices.delete(key);
    if (selectedKey.value === key) close();
  }

  function accept(modRoot: string, status: WriteRecoveryStatus) {
    if (!status.pending) return remove(modRoot);
    // Keep only the summary while the dialog is closed, never the file list.
    notices.set(normalizeFsPath(modRoot), { modRoot, reviewId: status.reviewId, total: status.summary.total, problem: null });
  }

  function reportProblem(modRoot: string, problem: string) {
    const key = normalizeFsPath(modRoot);
    const previous = notices.get(key);
    notices.set(key, { modRoot, reviewId: previous?.reviewId ?? null, total: previous?.total ?? 0, problem });
  }

  function acknowledged(reviewId: string) {
    for (const notice of notices.values()) if (notice.reviewId === reviewId) remove(notice.modRoot);
  }

  function clear() {
    notices.clear();
    close();
  }

  return { notices, selectedRoot, selectedKey, open, close, accept, reportProblem, acknowledged, remove, clear };
});
