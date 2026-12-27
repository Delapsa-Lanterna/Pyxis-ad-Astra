<template>
  <section ref="workspace" class="code-workspace" @scroll.capture="scrolled">
    <n-split
      :size="tree ? treeSize + 'px' : '0px'"
      :min="treeMin + 'px'"
      :max="treeMax + 'px'"
      :disabled="!tree"
      :resize-trigger-size="tree ? 6 : 0"
      @update:size="(size) => (treeWidth = parseFloat(String(size)))"
    >
      <template #1
        ><div v-show="tree" class="code-analysis-body"><slot name="tree" /></div
      ></template>
      <template #resize-trigger>
        <div
          class="code-resize"
          role="separator"
          tabindex="0"
          aria-label="调整项目树宽度"
          aria-orientation="vertical"
          :aria-valuenow="Math.round(treeSize)"
          :aria-valuemin="treeMin"
          :aria-valuemax="treeMax"
          @keydown="resizeKey($event, 'tree')"
        />
      </template>
      <template #2>
        <div v-show="overview" class="code-analysis-body"><slot name="overview" /></div>
        <section v-if="active" v-show="!overview" class="code-analysis-body">
          <n-split
            direction="vertical"
            :size="results ? `calc(100% - ${panelSize + 6}px)` : 1"
            :min="0.4"
            :max="1"
            :disabled="!results"
            :resize-trigger-size="results ? 6 : 0"
            @update:size="(size) => (panelHeight = height - 6 - parseFloat(String(size)))"
          >
            <template #1>
              <n-split
                :size="outline ? `calc(100% - ${outlineSize + 6}px)` : 1"
                :min="textMin + 'px'"
                :max="Math.max(textMin, mainWidth - 146) + 'px'"
                :disabled="!outline"
                :resize-trigger-size="outline ? 6 : 0"
                @update:size="(size) => (outlineWidth = mainWidth - 6 - parseFloat(String(size)))"
              >
                <template #1>
                  <n-split
                    :direction="stacked ? 'vertical' : 'horizontal'"
                    :size="compare ? fraction : 1"
                    :min="limit"
                    :max="compare ? 1 - limit : 1"
                    :disabled="!compare"
                    :resize-trigger-size="compare ? 6 : 0"
                    @update:size="(size) => (ratio = Number(size))"
                  >
                    <template #1><slot name="text" /></template>
                    <template #resize-trigger>
                      <div
                        v-if="compare"
                        class="code-resize"
                        :class="{ 'code-resize-horizontal': stacked }"
                        role="separator"
                        tabindex="0"
                        aria-label="调整对照栏大小"
                        :aria-orientation="stacked ? 'horizontal' : 'vertical'"
                        :aria-valuemin="Math.round(limit * 100)"
                        :aria-valuemax="Math.round((1 - limit) * 100)"
                        :aria-valuenow="Math.round(fraction * 100)"
                        @keydown="resizeCompare"
                      />
                    </template>
                    <template #2><slot v-if="compare" name="comparison" :stacked="stacked" :wide="wide" /></template>
                  </n-split>
                </template>
                <template #resize-trigger>
                  <div
                    class="code-resize"
                    role="separator"
                    tabindex="0"
                    aria-label="调整大纲宽度"
                    aria-orientation="vertical"
                    :aria-valuenow="Math.round(outlineSize)"
                    :aria-valuemin="140"
                    :aria-valuemax="mainWidth - textMin - 6"
                    @keydown="resizeKey($event, 'outline')"
                  />
                </template>
                <template #2
                  ><div v-show="outline" class="code-analysis-body"><slot name="outline" :restore-top="restoreOutlineTop" /></div
                ></template>
              </n-split>
            </template>
            <template #resize-trigger>
              <div
                class="code-resize code-resize-horizontal"
                role="separator"
                tabindex="0"
                aria-label="调整结果面板高度"
                aria-orientation="horizontal"
                :aria-valuenow="Math.round(panelSize)"
                :aria-valuemin="96"
                :aria-valuemax="Math.round(height * 0.6)"
                @keydown="resizeKey($event, 'panel')"
              />
            </template>
            <template #2><slot name="results" /></template>
          </n-split>
        </section>
      </template>
    </n-split>
  </section>
</template>
<script setup lang="ts">
import { computed, onMounted, onScopeDispose, onUpdated, ref, useTemplateRef, watch } from 'vue';
import type { CodeLayout } from '@/shared/types';

const props = defineProps<{
  active: boolean;
  results: boolean;
  overview?: boolean;
  searching?: boolean;
  compare?: boolean;
  vertical?: boolean;
}>();
const ratio = defineModel<number>('ratio', { default: 0.5 });
// Each pane needs 200px for its header, gutter and code. Stack temporarily to preserve the requested split and ratio.
const room = computed(() => mainWidth.value - (outline.value ? outlineSize.value + 6 : 0) - 6);
const wide = computed(() => room.value >= 400);
const stacked = computed(() => props.vertical || !wide.value);
const limit = computed(() => {
  const available = height.value - (props.results ? panelSize.value + 6 : 0) - 6;
  const minimum = stacked.value ? 100 / Math.max(1, available) : 200 / room.value;
  return Math.min(0.5, Math.max(0.3, minimum));
});
function constrain(size: number) {
  return Math.min(1 - limit.value, Math.max(limit.value, size));
}
const fraction = computed(() => constrain(ratio.value));
function resizeCompare(event: KeyboardEvent) {
  const keys = stacked.value ? ['ArrowUp', 'ArrowDown'] : ['ArrowLeft', 'ArrowRight'];
  if (!keys.includes(event.key)) return;
  event.preventDefault();
  ratio.value = constrain(fraction.value + (event.key === keys[0] ? -0.05 : 0.05));
}
const tree = defineModel<boolean>('tree', { required: true });
const outline = defineModel<boolean>('outline', { required: true });
const workspace = useTemplateRef<HTMLElement>('workspace');
const width = ref(window.innerWidth),
  height = ref(window.innerHeight);
const treeWidth = ref(240),
  outlineWidth = ref(180),
  panelHeight = ref(200);
const textMin = computed(() => Math.min(320, width.value * 0.6));
const treeMin = computed(() => Math.min(180, width.value * 0.35));
const treeMax = computed(() => Math.max(treeMin.value, width.value - textMin.value - (outline.value ? 152 : 6)));
const treeSize = computed(() => Math.min(treeMax.value, Math.max(treeMin.value, treeWidth.value)));
const mainWidth = computed(() => width.value - (tree.value ? treeSize.value + 6 : 0));
const outlineSize = computed(() => Math.max(140, Math.min(outlineWidth.value, mainWidth.value - textMin.value - 6)));
const panelSize = computed(() => Math.min(Math.max(96, panelHeight.value), height.value * 0.6));
watch([tree, outline], ([treeOpen, outlineOpen], [previousTree, previousOutline]) => {
  if (width.value >= 800) return;
  if (treeOpen && !previousTree) outline.value = false;
  else if (outlineOpen && !previousOutline) tree.value = false;
});
watch(
  width,
  (value) => {
    if (value < 640) {
      outline.value = false;
      if (!props.searching) tree.value = false;
    } else if (value < 800 && tree.value && outline.value) outline.value = false;
  },
  { immediate: true },
);
function resizeKey(event: KeyboardEvent, pane: 'tree' | 'outline' | 'panel') {
  const keys = pane === 'panel' ? ['ArrowDown', 'ArrowUp'] : pane === 'outline' ? ['ArrowRight', 'ArrowLeft'] : ['ArrowLeft', 'ArrowRight'];
  if (!keys.includes(event.key)) return;
  event.preventDefault();
  const delta = event.key === keys[0] ? -16 : 16;
  if (pane === 'tree') treeWidth.value = Math.max(treeMin.value, Math.min(treeMax.value, treeSize.value + delta));
  else if (pane === 'outline') outlineWidth.value = Math.max(140, Math.min(mainWidth.value - textMin.value - 6, outlineSize.value + delta));
  else panelHeight.value = Math.max(96, Math.min(height.value * 0.6, panelSize.value + delta));
}
const panes = {
  overviewTop: '.code-overview',
  outlineTop: '.code-outline .code-rows',
  panelTop: '.code-results-content',
};
const offsets = { overviewTop: 0, outlineTop: 0, panelTop: 0 };
const keys = Object.keys(panes) as (keyof typeof panes)[];
const pending = new Set<keyof typeof panes>();
const pixels = (n: number) => Math.max(0, Math.round(n));
function scrolled(event: Event) {
  const element = event.target;
  if (!(element instanceof HTMLElement) || (!element.scrollTop && !element.clientHeight)) return;
  for (const key of keys) {
    if (!element.matches(panes[key])) continue;
    offsets[key] = pixels(element.scrollTop);
    pending.delete(key);
  }
}
// Restore the outline once its pane and first declarations are ready. Subsequent navigation follows the caret.
function restoreOutlineTop() {
  return pending.delete('outlineTop') ? offsets.outlineTop : undefined;
}
function revealPosition() {
  for (const key of pending) {
    if (key === 'outlineTop') continue;
    const pane = workspace.value?.querySelector<HTMLElement>(panes[key]);
    if (!pane?.clientHeight || pane.scrollHeight <= pane.clientHeight) continue;
    pane.scrollTop = offsets[key];
    pending.delete(key);
  }
}
function restore(layout: CodeLayout) {
  treeWidth.value = layout.treeWidth;
  outlineWidth.value = layout.outlineWidth;
  panelHeight.value = layout.panelHeight;
  // Apply panel visibility and size constraints locally so a narrow window preserves the saved wide layout.
  tree.value = layout.tree && (width.value >= 640 || layout.side !== 'files');
  outline.value = layout.outline && width.value >= 640 && (width.value >= 800 || !tree.value);
  for (const key of keys) {
    offsets[key] = layout[key];
    if (key === 'outlineTop' ? layout.outline : layout[key]) pending.add(key);
  }
}
function capture() {
  return {
    ...offsets,
    treeWidth: pixels(treeWidth.value),
    outlineWidth: pixels(outlineWidth.value),
    panelHeight: pixels(panelHeight.value),
  };
}
onUpdated(revealPosition);
const stackComparison = computed(() => room.value < 600);
defineExpose({ restore, capture, revealPosition, stackComparison });
const observer = new ResizeObserver(([entry]) => {
  width.value = entry!.contentRect.width;
  height.value = entry!.contentRect.height;
});
onMounted(() => observer.observe(workspace.value!));
onScopeDispose(() => observer.disconnect());
</script>
