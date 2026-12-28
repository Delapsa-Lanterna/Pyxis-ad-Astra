<template>
  <aside ref="surface" class="variant-refit-stats" @scroll.capture="hover.locate" @keydown.capture="keyState" @keyup.capture="keyState">
    <div class="variant-op-display ui-layout-row ui-layout-center">
      <VariantShipInfo
        :variant="variant"
        :snapshot="vm.displaySnapshot.value!"
        :values="vm.displayValues.value"
        :root="vm.joint.currentTarget.value!"
      />
      <div class="variant-op-budget ui-control-center" :title="'已用点数 / 总装配点数，不计脚本对点数的调整\n' + variant.opSource">
        <div class="variant-op-fill ui-layout-row" aria-hidden="true">
          <span :style="{ width: opSegments.within * 100 + '%', background: VARIANT_COLORS.opGradient }" />
          <span :style="{ width: opSegments.overflow * 100 + '%', background: VARIANT_COLORS.opOverflow }" />
        </div>
        <ImmersiveText
          :text="formatVariantNumber(variant.opUsed) + ' / ' + formatVariantNumber(variant.opTotal)"
          font="ship-title"
          ink-aligned
          outlined
        />
      </div>
    </div>
    <div class="variant-stat-stack">
      <div class="variant-base-stats ui-layout-grid">
        <div
          v-for="stat in variant.stats.slice(0, 3)"
          :key="stat.id"
          class="variant-stat-cell ui-layout-row ui-layout-stack"
          :class="{ wide: wideStats.has(stat.id) }"
          :title="stat.formula"
        >
          <ImmersiveText :text="stat.label" font="caption" /><ImmersiveText
            :text="stat.display"
            :runs="stat.displayRuns"
            font="ship-title"
          />
        </div>
      </div>
      <div v-for="(field, index) in ['fluxCapacitors', 'fluxVents']" :key="field" class="variant-flux-row ui-layout-row">
        <div class="action-group">
          <ImmersiveText :text="index ? '耗散通道' : '幅能寄存器'" font="ship-title" ink-aligned />
          <div class="variant-flux-controls ui-control-row">
            <button
              class="variant-step ui-button ui-control-center ui-control-pointer ui-control-reset ui-content-surface-muted"
              :disabled="!variant.editable || (index ? variant.vents : variant.capacitors) <= 0"
              :aria-label="index ? '减少耗散通道' : '减少幅能寄存器'"
              @pointerdown="startStepRepeat(field, -1, $event)"
              @click="clickStep(field, -1, $event)"
            >
              <ImmersiveText text="−" font="op" />
            </button>
            <ImmersivePanelRow :stat="variant.fields[index + 2]!" :render="render" />
            <button
              class="variant-step ui-button ui-control-center ui-control-pointer ui-control-reset ui-content-surface-muted"
              :disabled="!variant.editable"
              :aria-label="index ? '增加耗散通道' : '增加幅能寄存器'"
              @pointerdown="startStepRepeat(field, 1, $event)"
              @click="clickStep(field, 1, $event)"
            >
              <ImmersiveText text="+" font="op" />
            </button>
          </div>
        </div>
        <div
          class="variant-stat-cell ui-layout-row ui-layout-stack"
          :class="{ wide: wideStats.has(variant.stats[index + 3]!.id) }"
          :title="variant.stats[index + 3]!.formula"
        >
          <ImmersiveText :text="index ? '幅能耗散' : '幅能容量'" font="caption" />
          <ImmersiveText
            :text="formatVariantNumber(index ? variant.dissipation : variant.capacity)"
            :runs="[
              {
                text: formatVariantNumber(index ? variant.dissipation : variant.capacity),
                color: (index ? variant.vents : variant.capacitors) > 0 ? VARIANT_COLORS.positive : VARIANT_COLORS.value,
              },
            ]"
            font="ship-title"
          />
        </div>
      </div>
      <div class="variant-defense-stats ui-layout-grid">
        <div
          v-for="stat in variant.stats.slice(5)"
          :key="stat.id"
          class="variant-stat-cell variant-defense-stats-content ui-layout-row ui-layout-stack"
          :class="{ wide: wideStats.has(stat.id) }"
          :title="stat.formula"
        >
          <ImmersiveText :text="stat.label" font="caption" /><ImmersiveText
            :text="stat.display"
            :runs="stat.displayRuns"
            font="ship-title"
          />
        </div>
      </div>
    </div>
    <section class="variant-mod-widget">
      <ImmersiveText text="船体插件" font="ship-title" />
      <div class="variant-mod-list">
        <div
          v-for="mod in variant.mods"
          :key="mod.id"
          :ref="media.mediaRef(mod.id, mod.icon)"
          class="variant-mod-row ui-layout-row ui-layout-center"
        >
          <n-popover
            trigger="click"
            placement="bottom-end"
            :disabled="blocked || !variant.editable"
            :show-arrow="false"
            :to="dialog ?? undefined"
          >
            <template #trigger
              ><button
                class="variant-mod-name ui-button ui-control-row ui-control-button ui-text-normal ui-layout-clip ui-control-reset"
                @focus="showDetails(mod.id, $event)"
                @blur="hover.leave"
                @click="hover.close()"
                @keydown.esc.stop.prevent="hover.close(true)"
              >
                <ImmersiveText
                  class="variant-mod-name-label"
                  @mouseenter="showDetails(mod.id, $event)"
                  @mouseleave="hover.leave"
                  :text="mod.name"
                  :runs="[{ text: mod.name, color: mod.category === 's' || mod.strengthened ? '#cc99ff' : undefined }]"
                  ink-aligned
                /></button
            ></template>
            <div class="variant-mod-edit">
              <ImmersiveText :text="mod.id + ' · ' + categoryLabel(mod.category) + (mod.strengthened ? ' · S 强化效果' : '')" block />
              <n-select
                :virtual-scroll="false"
                v-if="mod.category !== 'builtin'"
                :value="mod.category"
                :options="categories"
                @update:value="$emit('mod', mod.id, $event)"
              />
            </div>
          </n-popover>
          <ImmersiveText
            v-if="mod.category === 'normal'"
            :text="formatVariantNumber(mod.cost)"
            :runs="[{ text: formatVariantNumber(mod.cost), color: VARIANT_COLORS.value }]"
            font="ship-title"
          />
          <button
            v-if="mod.category !== 'builtin'"
            class="variant-step ui-button ui-control-center ui-control-pointer ui-control-reset ui-content-surface-muted"
            :disabled="!variant.editable"
            :aria-label="'卸下 ' + mod.name"
            @click="$emit('mod', mod.id, null)"
          >
            <ImmersiveText text="−" font="refit-button" />
          </button>
          <span class="variant-mod-icon"
            ><ImmersiveHullmodIcon
              :session-id="vm.joint.currentTarget.value!.sessionId"
              :resource="mod.icon"
              :active="media.mediaVisible(mod.id)"
              :label="mod.name"
              :size="34"
          /></span>
        </div>
      </div>
      <button
        ref="pickerButton"
        class="variant-add-mod ui-button ui-layout-inline ui-layout-center ui-control-pointer ui-content-surface-muted ui-control-reset"
        :disabled="!variant.editable"
        @click="togglePicker"
      >
        <ImmersiveText :text="dialog ? '返回' : '添加'" font="picker-title" ink-aligned />
      </button>
    </section>
  </aside>
  <Teleport :to="dialog ?? 'body'">
    <div
      v-if="selected && catalog"
      :ref="(element) => (hover.surface.value = element as HTMLElement | null)"
      class="variant-hullmod-tooltip"
      role="tooltip"
      :style="hover.position.value"
      @mouseenter="hover.keep"
      @mouseleave="hover.leave"
      @keydown.esc.stop.prevent="hover.close(true)"
    >
      <VariantHullmodDetails :entry="selected" :reference="catalog" :images="detailImages" />
    </div>
  </Teleport>
</template>
<script setup lang="ts">
import { computed, inject, ref, onMounted, onScopeDispose, watch } from 'vue';
import { immersiveBlockedKey } from '../immersive-render-context';
import type { VariantPanelEntry } from '@/domain/immersive/variant/variant-panel';
import { formatVariantNumber, variantOpSegments } from '@/domain/immersive/variant/variant-panel';
import { useFontMeasurement } from '@/app/composables/use-original-fonts';
import { immersiveFontIds } from '@/domain/immersive/font-roles';
import { VARIANT_COLORS } from '@/domain/immersive/appearance';
import type { HullmodCategory } from '@/domain/immersive/variant/variant-actions';
import type { useImmersiveVariantEditor } from '@/app/composables/immersive-editor/variant/use-immersive-variant-editor';
import { useVisibleResourceMedia } from '@/app/composables/use-visible-resource-media';
import ImmersiveText from '../ImmersiveText.vue';
import ImmersivePanelRow from '../ImmersivePanelRow.vue';
import type { ImmersiveRenderContext } from '../immersive-render-context';
import VariantShipInfo from './VariantShipInfo.vue';
import ImmersiveHullmodIcon from './ImmersiveHullmodIcon.vue';
import VariantHullmodDetails from './VariantHullmodDetails.vue';
import { useImmersiveHover } from '@/app/composables/use-immersive-hover';
import type { DeepReadonly, JointVariantCatalogRead } from '@/shared/types';
import { useResourceMediaRegistry } from '@/app/composables/use-resource-media-registry';
import { useAppFeedback } from '@/app/composables/use-app-feedback';
const props = defineProps<{
  variant: VariantPanelEntry;
  render: ImmersiveRenderContext;
  vm: ReturnType<typeof useImmersiveVariantEditor>;
  catalog: DeepReadonly<JointVariantCatalogRead> | null;
  dialog?: HTMLElement | null;
  onStep: (field: string, delta: number) => Promise<boolean>;
}>();
// Keep normal refit cells at game size. Only values wider than a stat column need room for additional lines.
const measureStat = useFontMeasurement(immersiveFontIds['ship-title']);
const wideStats = computed(
  () =>
    new Set(props.variant.stats.filter((stat) => measureStat(stat.displayRuns ?? [{ text: stat.display }]) > 93).map((stat) => stat.id)),
);
const pickerButton = ref<HTMLButtonElement | null>(null);
const blocked = inject(immersiveBlockedKey, ref(false));
let activeStepPress: { pointerId: number; field: string; delta: number } | null = null,
  repeatTimer: ReturnType<typeof setTimeout> | null = null,
  finishRepeatDelay: (() => void) | null = null;
const shiftHeld = ref(false);
function keyState(event: KeyboardEvent) {
  if (event.key === 'Shift') shiftHeld.value = event.type === 'keydown';
}
function finishStepRepeat(event?: PointerEvent) {
  if (event && activeStepPress?.pointerId !== event.pointerId) return;
  activeStepPress = null;
  if (repeatTimer) clearTimeout(repeatTimer);
  repeatTimer = null;
  finishRepeatDelay?.();
  finishRepeatDelay = null;
  window.removeEventListener('pointerup', finishStepRepeat);
  window.removeEventListener('pointercancel', finishStepRepeat);
  window.removeEventListener('blur', cancelStepRepeat);
}
function cancelStepRepeat() {
  finishStepRepeat();
}
function repeatDelay(milliseconds: number) {
  return new Promise<boolean>((resolve) => {
    finishRepeatDelay = () => {
      finishRepeatDelay = null;
      resolve(false);
    };
    repeatTimer = setTimeout(() => {
      repeatTimer = null;
      finishRepeatDelay = null;
      resolve(true);
    }, milliseconds);
  });
}
async function repeatStep(press: NonNullable<typeof activeStepPress>) {
  const applied = await props.onStep(press.field, press.delta);
  if (activeStepPress !== press) return;
  if (!applied) {
    finishStepRepeat();
    return;
  }
  let interval = 500,
    repeats = 0;
  while (activeStepPress === press && (await repeatDelay(interval)) && activeStepPress === press) {
    const continued = await props.onStep(press.field, press.delta);
    if (activeStepPress !== press) return;
    if (!continued) break;
    interval = (repeats++ === 0 ? 250 : 125) * (shiftHeld.value ? 0.1 : 1);
  }
  if (activeStepPress === press) finishStepRepeat();
}
function startStepRepeat(field: string, delta: number, event: PointerEvent) {
  if (event.button !== 0 || blocked.value || !props.variant.editable) return;
  finishStepRepeat();
  event.preventDefault();
  (event.currentTarget as HTMLButtonElement).focus({ preventScroll: true });
  activeStepPress = { pointerId: event.pointerId, field, delta };
  shiftHeld.value = event.shiftKey;
  window.addEventListener('pointerup', finishStepRepeat);
  window.addEventListener('pointercancel', finishStepRepeat);
  window.addEventListener('blur', cancelStepRepeat);
  void repeatStep(activeStepPress);
}
function clickStep(field: string, delta: number, event: MouseEvent) {
  if (event.detail === 0 && !blocked.value) void props.onStep(field, delta);
}
onScopeDispose(() => finishStepRepeat());
watch([() => props.variant.key, () => props.vm.joint.currentTarget.value, () => props.dialog, blocked], cancelStepRepeat);
const surface = ref<HTMLElement | null>(null);
const hover = useImmersiveHover<string>(
  () => 393,
  () => 'left',
);
const selected = computed(() =>
  hover.selected.value ? props.catalog?.catalog.entries.find((entry) => entry.id === hover.selected.value) : undefined,
);
const feedback = useAppFeedback();
const detailsMedia = useResourceMediaRegistry({
  onError: (error, context) => feedback.error(error, undefined, context),
  onFailures: () => undefined,
});
const detailResources = computed(() =>
  selected.value && props.catalog
    ? ['e', 'e_bot', 'e_top', 'w', 'w_bot', 'w_top'].flatMap((edge) => {
        const resource = props.catalog!.referenceSettings.resources['ui_border1b_' + edge];
        return resource ? [resource] : [];
      })
    : [],
);
watch(
  [() => props.vm.joint.currentTarget.value!.sessionId, detailResources],
  ([session, resources]) => {
    void detailsMedia.replaceCollection(session, 'installed-hullmod-details', resources);
  },
  { immediate: true },
);
const detailImages = computed(() =>
  Object.fromEntries(
    detailResources.value.map((resource) => [
      resource.key,
      detailsMedia.dataUrl(props.vm.joint.currentTarget.value!.sessionId, resource) ?? '',
    ]),
  ),
);
watch([() => props.variant.key, () => props.vm.joint.currentTarget.value, () => props.dialog], () => hover.close());
watch(
  () => props.variant.mods,
  (mods) => {
    if (!mods.some((mod) => mod.id === hover.selected.value)) hover.close();
  },
);
function showDetails(id: string, event: MouseEvent | FocusEvent) {
  hover.show(id, event.currentTarget as HTMLElement, event.type === 'focus' ? 'focus' : 'hover');
}
let panelScroll = 0;
function togglePicker() {
  // Moving the stats into a stacked dialog expands the scroller and resets its native offset.
  if (!props.dialog) panelScroll = surface.value!.scrollTop;
  emit('picker');
}
function focusPicker() {
  surface.value!.scrollTop = panelScroll;
  pickerButton.value!.focus({ preventScroll: true });
  pickerButton.value!.scrollIntoView({ block: 'nearest' });
}
defineExpose({ focusPicker });
const opSegments = computed(() => variantOpSegments(props.variant.opUsed, props.variant.opTotal));
const emit = defineEmits<{ picker: []; mod: [id: string, category: HullmodCategory | null] }>();
const media = useVisibleResourceMedia({
  thumbnailSize: 34,
  sessionId: () => props.vm.joint.currentTarget.value?.sessionId,
  surface: '装配插件',
  failureLabel: '装配插件图标读取失败',
  onFailures: () => undefined,
});
onMounted(() => media.setMediaRoot(surface.value));
const categories = [
  { label: '普通', value: 'normal' },
  { label: '永久', value: 'permanent' },
  { label: 'S 插件', value: 's' },
];
const categoryLabel = (category: string) =>
  ({ normal: '普通', permanent: '永久', s: 'S 插件', builtin: '内置' })[category as HullmodCategory | 'builtin'];
</script>
