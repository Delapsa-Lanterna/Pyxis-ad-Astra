import { computed, watch } from 'vue';
import { useRetainedList } from '@/shared/runtime/retained-list';

export function useCodeRows(length: () => number, height: number, pinned: () => readonly string[]) {
  const count = computed(length);
  // 视口只保留行位置，内容和选择归查询结果。追加一批命中或切换勾选时复用已挂载行。
  const viewport = useRetainedList(
    () => Array.from({ length: count.value }, (_, index) => String(index)),
    (key) => key,
    (key) => key,
    height,
    Infinity,
    () => ({ kind: 'code' }),
    pinned,
  );
  // 新进入视口的行即时挂载，相邻两屏仍由保留列表分帧准备。
  watch([viewport.firstVisibleIndex, viewport.lastVisibleIndex], ([first, last], [before, after]) => {
    for (let index = first; index < last; index++) {
      if (index < before || index >= after) void viewport.ensure(index);
    }
  });
  return viewport;
}
