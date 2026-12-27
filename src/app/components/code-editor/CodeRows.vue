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
import { onMounted, onScopeDispose, shallowRef, useTemplateRef } from 'vue';
import { useCodeRows } from '@/app/composables/code-editor/use-code-rows';

const props = defineProps<{ items: readonly T[]; height: number; anchor?: number }>();
const list = useTemplateRef<HTMLElement>('list');
const held = shallowRef<string[]>([]);
const viewport = useCodeRows(
  () => props.items.length,
  props.height,
  () => (props.anchor === undefined ? held.value : [...held.value, String(props.anchor)]),
);
// A pane restored from the overview can still be hidden. Keep the last request until the scroller has a height.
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
