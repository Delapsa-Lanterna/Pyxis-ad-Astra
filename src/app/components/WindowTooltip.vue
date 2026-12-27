<template>
  <n-popover
    v-if="text"
    v-bind="point"
    class="window-tooltip"
    trigger="manual"
    raw
    :show="show"
    :show-arrow="false"
    :theme-overrides="{ fontSize: '11px' }"
    placement="bottom-start"
  >
    <span role="tooltip">{{ text }}</span>
  </n-popover>
</template>
<script setup lang="ts">
import { onScopeDispose, ref, watch } from 'vue';
import { useWindowCloseState } from '@/app/composables/use-window-close-state';

const closing = useWindowCloseState();
const text = ref(''),
  show = ref(false);
const point = ref({ x: 0, y: 0 });
let anchor: Element | null = null;
let anchorTitle = '';
let timer: ReturnType<typeof setTimeout>;
const observer = new MutationObserver(() => {
  const title = anchor!.getAttribute('title');
  observer.disconnect();
  if (title) {
    anchorTitle = title;
    if (show.value) text.value = title;
    suppressTitle();
  } else {
    anchor = null;
    close();
  }
});
function dismiss() {
  clearTimeout(timer);
  show.value = false;
}
function close() {
  dismiss();
  observer.disconnect();
  if (anchor?.getAttribute('title') === '') anchor.setAttribute('title', anchorTitle);
  anchor = null;
}
function suppressTitle() {
  anchor!.setAttribute('title', '');
  observer.observe(anchor!, { attributes: true, attributeFilter: ['title'] });
}
function open(event: MouseEvent) {
  const target = (event.target as Element).closest('[title]');
  if (target === anchor) return;
  close();
  if (closing?.value || !target?.getAttribute('title') || target.closest('[inert]')) return;
  anchor = target;
  anchorTitle = target.getAttribute('title')!;
  suppressTitle();
  // Keep the outgoing tooltip at its original anchor until the new text and position are ready together.
  const position = { x: event.clientX, y: event.clientY + 16 };
  timer = setTimeout(() => {
    if (!anchor!.isConnected) return close();
    text.value = anchorTitle;
    point.value = position;
    show.value = true;
  }, 400);
}
function leave(event: MouseEvent) {
  if (!(event.relatedTarget instanceof Node) || !anchor?.contains(event.relatedTarget)) close();
}
watch(() => closing?.value, close);
const listeners = new window.AbortController();
const options = { capture: true, signal: listeners.signal };
document.addEventListener('mouseover', open, options);
document.addEventListener('mouseout', leave, options);
for (const event of ['pointerdown', 'input', 'scroll'] as const) document.addEventListener(event, dismiss, options);
for (const event of ['resize', 'blur'] as const) window.addEventListener(event, dismiss, options);
onScopeDispose(close);
onScopeDispose(() => listeners.abort());
</script>
