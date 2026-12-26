<template>
  <aside class="variant-wing-list ui-layout-row ui-layout-stack" :style="layout">
    <ImmersiveText text="战机甲板" font="ship-title" />
    <div
      class="variant-wing-viewport"
      ref="viewport"
      role="group"
      :aria-label="'战机甲板 · 共 ' + variant.bayCount + ' 个'"
      @scroll="scroll"
      @wheel="wheel"
    >
      <div class="variant-wing-columns">
        <div
          class="variant-wing-bays ui-layout-grid"
          :style="{ width: columns * pitch - gap + 'px', paddingInlineStart: start * pitch + 'px' }"
        >
          <button
            v-for="wing in mounted"
            :key="wing.index"
            class="variant-wing-tile ui-button ui-control-center ui-layout-clip ui-control-pointer ui-control-reset"
            :data-bay-index="wing.index"
            :disabled="wing.builtin"
            :aria-label="wing.name + ' · 战机甲板 ' + (wing.index + 1)"
            @click="emit('pick', wing.index, $event)"
            @contextmenu.prevent.stop="emit('remove', wing.index)"
          >
            <VariantWingIcon v-if="wing.id" :root="root" :id="wing.id" :size="tile" :renderer-size="72" />
            <img class="ui-image" v-else-if="deckIcon" :src="deckIcon" :width="tile" :height="tile" alt="空置战机甲板" />
            <ImmersiveFallbackIcon v-else kind="fighter" :size="tile" label="空置战机甲板" />
            <strong class="variant-wing-tile-value" v-if="wing.id && !wing.builtin"
              ><ImmersiveText :text="formatVariantNumber(wing.cost)" font="heading"
            /></strong>
          </button>
          <button
            v-if="more && end === shown"
            class="variant-cut-button ui-button ui-control-pointer ui-content-surface-muted"
            :title="'已展开 ' + shown + ' / ' + variant.bayCount + ' 个战机甲板'"
            @click="expand"
          >
            显示更多
          </button>
        </div>
      </div>
    </div>
  </aside>
</template>
<script setup lang="ts">
import { computed, nextTick, ref, useTemplateRef } from 'vue';
import type { JointEditRoot } from '@/shared/types';
import { formatVariantNumber, variantWingAt, type VariantPanelEntry } from '@/domain/immersive/variant/variant-panel';
import ImmersiveText from '../ImmersiveText.vue';
import ImmersiveFallbackIcon from '../ImmersiveFallbackIcon.vue';
import VariantWingIcon from './VariantWingIcon.vue';

const props = defineProps<{ variant: VariantPanelEntry; root: JointEditRoot; deckIcon: string }>();
const emit = defineEmits<{ pick: [index: number, event: MouseEvent]; remove: [index: number] }>();
// Keep the game's four bays per column. Show at most three columns, scroll horizontally inside
// the refit panel and mount only the viewport and its neighbours, even for a fully equipped carrier.
const rows = 4,
  visibleColumns = 3,
  tile = 64,
  gap = 10,
  pitch = tile + gap;
// Installing on a distant bay has to write every preceding empty ID. Reveal the empty tail in batches.
const batch = 64;
const limit = ref(props.variant.wings.length + batch);
const shown = computed(() => Math.min(props.variant.bayCount, Math.max(limit.value, props.variant.wings.length)));
const more = computed(() => shown.value < props.variant.bayCount);
const columns = computed(() => Math.ceil((shown.value + Number(more.value)) / rows));
const layout = computed(() => ({
  '--bay-size': tile + 'px',
  '--bay-gap': gap + 'px',
  '--bay-rows': Math.min(rows, shown.value),
  '--bay-width': visibleColumns * pitch - gap + 'px',
}));
const viewport = useTemplateRef<HTMLElement>('viewport');
const first = ref(0);
const start = computed(() => Math.max(0, Math.min(first.value, columns.value - visibleColumns) - 1));
const end = computed(() => Math.min(shown.value, (first.value + visibleColumns + 2) * rows));
const mounted = computed(() =>
  Array.from({ length: end.value - start.value * rows }, (_, offset) => variantWingAt(props.variant, start.value * rows + offset)),
);
function scroll() {
  first.value = Math.floor(viewport.value!.scrollLeft / pitch);
}
function wheel(event: WheelEvent) {
  const area = viewport.value!;
  if (event.ctrlKey || event.shiftKey || event.deltaX || area.scrollHeight > area.clientHeight || area.scrollWidth <= area.clientWidth)
    return;
  const left = area.scrollLeft;
  area.scrollLeft += event.deltaY * (event.deltaMode ? pitch : 1);
  if (area.scrollLeft !== left) event.preventDefault();
}
async function expand() {
  const index = shown.value;
  limit.value = index + batch;
  await nextTick();
  viewport.value?.querySelector<HTMLButtonElement>('[data-bay-index="' + index + '"]')?.focus();
}
</script>
