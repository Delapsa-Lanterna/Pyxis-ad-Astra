<template>
  <div v-if="items.length" ref="list" role="list" @keydown="navigate" @focusin="held = blockOf($event)" @focusout="release">
    <div v-for="block of blocks" :key="block.start" role="presentation" :data-block="block.start">
      <template v-if="block.near || block.start === held">
        <div
          v-for="(item, i) in items.slice(block.start, block.start + size)"
          :key="i"
          role="listitem"
          :data-position="block.start + i"
          :aria-posinset="block.start + i + 1"
          :aria-setsize="items.length"
        >
          <slot :item="item" :index="block.start + i" />
        </div>
      </template>
      <div v-else aria-hidden="true" :style="{ height: block.height + 'px' }" />
    </div>
  </div>
</template>
<script setup lang="ts" generic="T">
import { computed, nextTick, ref, shallowReactive, useTemplateRef, watch } from 'vue';

const props = defineProps<{ items: readonly T[] }>();
const list = useTemplateRef<HTMLElement>('list');
const held = ref(-1);
// Headings, paths and snippets wrap. Measure small blocks to reserve space offscreen in the native scroller.
const size = 16;
const blocks = computed(() => {
  const count = props.items.length;
  return Array.from({ length: Math.ceil(count / size) }, (_, i) => {
    const start = i * size;
    return shallowReactive({ start, near: !i, height: Math.min(size, count - start) * 44 });
  });
});
watch(
  [list, blocks],
  ([element, parts], _, release) => {
    held.value = -1;
    if (!element || parts.length < 2) return;
    const pane = element.closest<HTMLElement>('.ui-content-scroll')!;
    const observer = new IntersectionObserver(
      (entries) => {
        const end = pane.scrollHeight > pane.clientHeight && pane.scrollTop + pane.clientHeight >= pane.scrollHeight - 1;
        let added = false;
        for (const entry of entries) {
          const block = parts[Number((entry.target as HTMLElement).dataset.block) / size]!;
          if (block.near === entry.isIntersecting) continue;
          if (entry.isIntersecting) added = true;
          else if (entry.boundingClientRect.height) block.height = entry.boundingClientRect.height;
          block.near = entry.isIntersecting;
        }
        if (added && end)
          void nextTick(() => {
            if (list.value === element && blocks.value === parts) pane.scrollTop = pane.scrollHeight;
          });
      },
      { root: pane, rootMargin: '100% 0px' },
    );
    for (const block of element.children) observer.observe(block);
    release(() => observer.disconnect());
  },
  { flush: 'post' },
);
function blockOf(event: FocusEvent) {
  return Number((event.target as HTMLElement).closest<HTMLElement>('[data-block]')!.dataset.block);
}
function release(event: FocusEvent) {
  // Navigation mounts the destination first. A late blur from the old block must release only that block.
  if (held.value === blockOf(event)) held.value = -1;
}
async function navigate(event: KeyboardEvent) {
  if (event.isComposing || event.altKey || event.ctrlKey || event.metaKey || (event.shiftKey && event.key !== 'Tab')) return;
  const target = event.target as HTMLElement;
  const position = Number(target.closest<HTMLElement>('[data-position]')!.dataset.position);
  const last = props.items.length - 1;
  let index: number;
  switch (event.key) {
    case 'Tab':
      index = position + (event.shiftKey ? -1 : 1);
      if (index < 0 || index > last || Math.floor(position / size) === Math.floor(index / size)) return;
      break;
    case 'Home':
      index = 0;
      break;
    case 'End':
      index = last;
      break;
    case 'ArrowDown':
      index = Math.min(last, position + 1);
      break;
    case 'ArrowUp':
      index = Math.max(0, position - 1);
      break;
    default:
      return;
  }
  event.preventDefault();
  held.value = Math.floor(index / size) * size;
  await nextTick();
  const button = list.value?.querySelector<HTMLButtonElement>('[data-position="' + index + '"] button');
  button?.focus({ preventScroll: true });
  button?.scrollIntoView({ block: 'nearest' });
}
</script>
