<template>
  <div ref="list" class="code-rows ui-content-scroll" :style="{ '--code-row-height': height + 'px' }" @scroll="measure">
    <template v-for="view of viewport.entries.value" :key="view.key">
      <div v-if="view.kind === 'gap'" :style="{ height: view.height + 'px' }" data-retained-gap aria-hidden="true" />
      <div v-else class="code-row" @focusin="held = [view.item]" @focusout="held = []">
        <slot :item="items[view.index]!" :index="view.index" />
      </div>
    </template>
  </div>
</template>
<script setup lang="ts" generic="T">
import { computed, onMounted, onScopeDispose, shallowRef, useTemplateRef, watch } from 'vue';
import { useRetainedList } from '@/shared/runtime/retained-list';

const props = defineProps<{ items: readonly T[]; height: number; anchor?: number }>();
const list = useTemplateRef<HTMLElement>('list');
const count = computed(() => props.items.length);
const held = shallowRef<string[]>([]);
// 视口只保留行位置，内容和选择归查询结果。追加一批命中或切换勾选时复用已挂载行。
const viewport = useRetainedList(
  () => Array.from({ length: count.value }, (_, index) => String(index)),
  (key) => key,
  (key) => key,
  props.height,
  Infinity,
  () => ({ kind: 'code' }),
  () => (props.anchor === undefined ? held.value : [...held.value, String(props.anchor)]),
);
// 结果行只含文字与选择控件。新进入视口的行随查询一同交付，相邻两屏仍由保留列表分帧准备。
watch([viewport.firstVisibleIndex, viewport.lastVisibleIndex], ([first, last], [before, after]) => {
  for (let index = first; index < last; index++) {
    if (index < before || index >= after) void viewport.ensure(index);
  }
});
// 从总览恢复时分栏可能尚未显示，保留最后一次定位直到滚动容器有尺寸。
let pending: ((pane: HTMLElement) => void) | undefined;
function measure() {
  const pane = list.value;
  if (!pane || !pane.clientHeight) return;
  pending?.(pane);
  pending = undefined;
  viewport.setViewportMetrics(pane);
}
const observer = new ResizeObserver(measure);
onMounted(() => {
  observer.observe(list.value!);
  measure();
});
onScopeDispose(() => observer.disconnect());
function reset(top = 0) {
  pending = (pane) => {
    pane.scrollTop = top;
  };
  measure();
}
function reveal(index: number) {
  pending = (pane) => {
    const top = props.height * index;
    const bottom = top + props.height;
    if (top < pane.scrollTop) pane.scrollTop = top;
    else if (bottom > pane.scrollTop + pane.clientHeight) pane.scrollTop = bottom - pane.clientHeight;
  };
  measure();
}
defineExpose({ reset, reveal });
</script>
