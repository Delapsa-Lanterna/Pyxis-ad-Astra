import { computed, watch } from 'vue';
import { useRetainedList } from '@/shared/runtime/retained-list';

export function useCodeRows(length: () => number, height: number, pinned: () => readonly string[]) {
  const count = computed(length);
  // Keep selection with the results and key mounted rows by position so appending hits or toggling a checkbox reuses them.
  const viewport = useRetainedList(
    () => Array.from({ length: count.value }, (_, index) => String(index)),
    (key) => key,
    (key) => key,
    height,
    Infinity,
    () => ({ kind: 'code' }),
    pinned,
  );
  // Mount newly visible rows immediately. Prepare the two adjacent screens over successive frames.
  watch([viewport.firstVisibleIndex, viewport.lastVisibleIndex], ([first, last], [before, after]) => {
    for (let index = first; index < last; index++) {
      if (index < before || index >= after) void viewport.ensure(index);
    }
  });
  return viewport;
}
