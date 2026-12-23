import { computed, nextTick, onScopeDispose, ref, shallowReactive, watch } from 'vue';
import { debugLog } from './app-log-queue';
let nextListId = 0;

export interface RetainedListItem<T> {
  kind: 'item';
  key: string;
  item: T;
  index: number;
  active: boolean;
  hidden: boolean;
}
export type RetainedListEntry<T> = RetainedListItem<T> | { kind: 'gap'; key: string; height: number };

export function useRetainedList<T>(
  keys: () => readonly string[],
  resolve: (key: string) => T | undefined,
  identity: (item: T) => string,
  rowHeight: number,
  maxBatchSize = Infinity,
  context: () => Record<string, string> = () => ({}),
  pinned: () => readonly string[] = () => [],
) {
  const listId = String(++nextListId);
  const order = computed(() => [...keys()]);
  const mounted = shallowReactive(new Map<string, RetainedListItem<T>>());
  const scrollTop = ref(0),
    viewportHeight = ref(0);
  const firstVisibleIndex = computed(() => Math.max(0, Math.floor(scrollTop.value / rowHeight)));
  const lastVisibleIndex = computed(() => Math.min(order.value.length, Math.ceil((scrollTop.value + viewportHeight.value) / rowHeight)));
  const startIndex = computed(() =>
    Math.min(order.value.length, Math.max(0, firstVisibleIndex.value - Math.ceil(viewportHeight.value / rowHeight))),
  );
  const endIndex = computed(() => Math.min(order.value.length, lastVisibleIndex.value + Math.ceil(viewportHeight.value / rowHeight)));
  let positions = new Map<string, number>(),
    queue: string[] = [],
    frame = 0,
    generation = 0,
    disposed = false;
  let costPerItem = 0.25;
  let pendingViewport: (() => void) | undefined;
  function requestFrame() {
    if (!frame)
      frame = requestAnimationFrame(() => {
        void flush();
      });
  }
  function scheduleViewport(update: () => void) {
    pendingViewport = update;
    requestFrame();
  }
  const active = shallowReactive(new Set<RetainedListItem<T>>());
  const activeItems = computed(() => [...active].map((view) => view.item));
  const entries = computed<RetainedListEntry<T>[]>(() => {
    const visible = [...mounted.values()].filter((view) => !view.hidden).sort((left, right) => left.index - right.index);
    const result: RetainedListEntry<T>[] = [];
    let index = 0;
    for (const view of visible) {
      if (view.index > index) result.push({ kind: 'gap', key: 'gap:' + index, height: (view.index - index) * rowHeight });
      result.push(view);
      index = view.index + 1;
    }
    if (index < order.value.length) result.push({ kind: 'gap', key: 'gap:' + index, height: (order.value.length - index) * rowHeight });
    return result;
  });
  function mount(key: string) {
    const item = resolve(key);
    if (!item) return;
    let view = mounted.get(key);
    if (!view) {
      view = shallowReactive({ kind: 'item' as const, key: 'item:' + key, item, index: positions.get(key)!, active: true, hidden: false });
      mounted.set(key, view);
    } else {
      view.item = item;
      view.active = true;
    }
    active.add(view);
  }
  async function flush() {
    // Apply the latest scroll before spending this frame on rows from the previous viewport.
    if (pendingViewport) {
      const update = pendingViewport;
      pendingViewport = undefined;
      update();
      await nextTick();
    }
    frame = 0;
    const token = generation,
      started = performance.now();
    while (queue.length && token === generation && !disposed) {
      const remaining = 4 - (performance.now() - started);
      if (remaining <= 0) break;
      const count = Math.min(maxBatchSize, Math.max(1, Math.floor(remaining / costPerItem))),
        batch = queue.splice(0, count);
      const before = performance.now();
      for (const key of batch) mount(key);
      await nextTick();
      costPerItem = Math.max(0.05, (performance.now() - before) / batch.length);
    }
    if ((pendingViewport || queue.length) && !disposed) requestFrame();
  }
  function schedule(items: (T | undefined)[]) {
    generation++;
    const held = new Set(pinned());
    const start = startIndex.value;
    for (const [key, view] of mounted) {
      if (view.hidden || !items[view.index - start]) {
        view.active = false;
        active.delete(view);
        if (!held.has(key)) mounted.delete(key);
      }
    }
    const visible: string[] = [],
      near: string[] = [];
    for (const [offset, item] of items.entries()) {
      if (!item) continue;
      const index = start + offset;
      const key = order.value[index]!;
      const view = mounted.get(key);
      if (view) {
        view.item = item;
        view.active = true;
        active.add(view);
      } else if (index >= firstVisibleIndex.value && index < lastVisibleIndex.value) visible.push(key);
      else near.push(key);
    }
    queue = visible.concat(near);
    if (queue.length) requestFrame();
  }
  watch(
    order,
    (next) => {
      positions = new Map(next.map((key, index) => [key, index]));
      for (const [key, view] of [...mounted]) {
        const current = identity(view.item);
        if (current !== key) {
          mounted.delete(key);
          mounted.set(current, view);
        }
        view.index = positions.get(current) ?? -1;
        const hidden = view.index < 0;
        if (hidden !== view.hidden)
          debugLog(hidden ? 'list.item_hidden' : 'list.item_restored', () => ({ ...context(), listId, key: current }));
        view.hidden = hidden;
      }
    },
    { immediate: true, flush: 'sync' },
  );
  // Keep key handoff synchronous, but resolve the final window only once for a batch of arriving records.
  watch([() => order.value.slice(startIndex.value, endIndex.value).map(resolve), pinned], ([items]) => schedule(items));
  function setViewportMetrics(metrics: { clientHeight: number; scrollTop: number }) {
    viewportHeight.value = metrics.clientHeight;
    scrollTop.value = metrics.scrollTop;
  }
  async function ensure(index: number) {
    const key = order.value[index]!;
    mount(key);
    await nextTick();
    return !disposed && positions.get(key) === index && mounted.has(key);
  }
  function release(reason: 'reset' | 'dispose') {
    debugLog('list.released', () => ({ ...context(), listId, reason, mounted: String(mounted.size) }));
    generation++;
    cancelAnimationFrame(frame);
    pendingViewport = undefined;
    frame = 0;
    mounted.clear();
    active.clear();
    queue = [];
  }
  function reset() {
    release('reset');
  }
  onScopeDispose(() => {
    disposed = true;
    release('dispose');
  });
  watch([startIndex, endIndex], ([start, end]) =>
    debugLog('list.range_changed', () => ({
      ...context(),
      listId,
      start: String(start),
      end: String(end),
      total: String(order.value.length),
    })),
  );
  return {
    entries,
    activeItems,
    startIndex,
    endIndex,
    firstVisibleIndex,
    lastVisibleIndex,
    setViewportMetrics,
    scheduleViewport,
    ensure,
    reset,
  };
}
