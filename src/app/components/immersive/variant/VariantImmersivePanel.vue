<template>
  <div
    v-if="current"
    class="variant-immersive-panel ui-layout-clip ui-layout-stretch"
    @mousedown.capture="startRightDrag"
    @mousedown="sceneGap"
    @mousemove="sceneGap"
    @mouseout="sceneGap"
    @contextmenu="sceneGap"
    @wheel="sceneGap"
    @mouseup.capture="finishPointerGesture"
    @keydown.capture="finishPointerGesture"
    @contextmenu.capture="finishRightClick"
  >
    <ImmersiveHullScene
      ref="scene"
      :variant="current"
      :session-id="vm.joint.currentTarget.value!.sessionId"
      refit-slots
      :show-system-slots="editSystemSlots"
      @slot="openWeaponPicker"
      @module="openModulePicker"
      @blank="candidatePicker?.cancel()"
      @remove="removeEquipment(current.weapons[$event]!.slot.type === 'STATION_MODULE' ? 'variants' : 'weapons', $event)"
    />
    <header class="variant-refit-header">
      <ImmersivePanelRow :stat="current.fields[0]!" :render="render" />
      <div class="variant-refit-tools ui-layout-row ui-layout-stack">
        <slot name="meta" />
        <div class="ui-control-row action-group">
          <n-button size="small" title="滚轮缩放 · 右键平移 · 点击槽位装配" @click="scene!.fit()">居中</n-button>
          <n-popover trigger="click" placement="bottom-start" :show-arrow="false">
            <template #trigger><n-button size="small">杂项</n-button></template>
            <div ref="miscOptions" class="ui-content-column" role="group" aria-label="装配杂项">
              <n-checkbox
                :checked="editSystemSlots"
                :disabled="blocked || vm.variantActionPending.value"
                @update:checked="setSystemSlotEditing"
              >
                允许编辑 SYSTEM 槽位
              </n-checkbox>
              <n-checkbox v-model:checked="showSystemWeapons" :disabled="blocked">显示 SYSTEM 武器</n-checkbox>
              <span>候选来源</span>
              <n-select
                multiple
                :to="miscOptions ?? undefined"
                :virtual-scroll="false"
                :max-tag-count="1"
                :value="selectedSources"
                :options="sourceOptions"
                :disabled="blocked"
                placeholder="未选择"
                aria-label="候选来源"
                @update:value="selectSources"
              />
            </div>
          </n-popover>
        </div>
        <n-select
          :virtual-scroll="false"
          v-if="panel.variants.length > 1"
          :value="current.key"
          :options="moduleOptions"
          @update:value="selectModule"
        />
      </div>
    </header>
    <div class="variant-refit-actions ui-layout-row">
      <button
        ref="groupsButton"
        class="variant-cut-button ui-button variant-refit-actions-button ui-layout-inline ui-layout-center ui-control-pointer ui-content-surface-muted ui-control-reset"
        :disabled="!current.editable || vm.joint.saving.value || vm.referenceChanging.value"
        @click="openGroups()"
      >
        <ImmersiveText text="调整武器组" font="picker-title" ink-aligned />
      </button>
      <button
        class="variant-cut-button ui-button variant-refit-actions-button ui-layout-inline ui-layout-center ui-control-pointer ui-content-surface-muted ui-control-reset"
        :disabled="vm.joint.saving.value || vm.referenceChanging.value || vm.variantActionPending.value"
        @click="clearVariant"
      >
        <ImmersiveText text="清空装配" font="picker-title" ink-aligned />
      </button>
    </div>
    <aside v-if="lastWeapon || lastWing" class="variant-placement-hints" aria-live="polite">
      <div v-if="lastWeapon" class="variant-placement-hint">
        <ImmersiveText text="Shift + 左键：继续安装武器" font="heading" />
        <ImmersiveText :text="lastWeapon.label" font="heading" />
      </div>
      <div v-if="lastWing" class="variant-placement-hint">
        <ImmersiveText text="Shift + 左键：继续安装战机" font="heading" />
        <ImmersiveText :text="lastWing.label" font="heading" />
      </div>
    </aside>
    <VariantWingBays
      v-if="current.bayCount"
      :key="current.key"
      :variant="current"
      :root="vm.joint.currentTarget.value!"
      :deck-icon="deckIcon"
      @pick="openWingPicker"
      @remove="removeEquipment('wings', $event)"
    />
    <Teleport :to="hullmodPicker?.surface ?? 'body'" :disabled="!hullmodPicker?.surface">
      <VariantRefitStats
        :catalog="catalogs.hullmods.snapshot.value"
        ref="refitStats"
        :variant="current"
        :vm="vm"
        :render="render"
        :dialog="hullmodPicker?.surface"
        :on-step="step"
        @mod="changeMod"
        @picker="toggleHullmods"
    /></Teleport>
    <Teleport to="body"
      ><VariantPicker
        v-if="picker && picker.kind !== 'hullmods'"
        ref="candidatePicker"
        :key="picker.kind"
        :catalog="picker.kind === 'variants' ? undefined : catalogs[picker.kind]"
        :suspended="blocked"
        :root="vm.joint.currentTarget.value!"
        :kind="picker.kind"
        :weapon-slot="picker.kind === 'weapons' ? current.weapons[picker.index]!.slot : undefined"
        :show-system-weapons="showSystemWeapons"
        :source-filter="sourceFilter"
        :current-id="currentId"
        :anchor="picker.anchor"
        :commit-manual="(id) => applySelection(id, 'normal', true)"
        :module-context="picker.kind === 'variants' ? moduleContext : undefined"
        @edit-module="editModule"
        @select="applySelection"
        @close="closePicker"
    /></Teleport>
    <n-modal
      v-if="picker?.kind === 'hullmods'"
      :show="true"
      :mask-closable="false"
      :mask-props="{ class: 'variant-modal-mask' }"
      :auto-focus="false"
      :close-on-esc="false"
      @update:show="closePicker"
    >
      <VariantHullmodPicker
        ref="hullmodPicker"
        :catalog="catalogs.hullmods"
        :root="vm.joint.currentTarget.value!"
        :variant="current"
        :source-filter="sourceFilter"
        @select="applySelection"
        @manual-commit="applyManualSelection"
        @close="closeHullmods"
      />
    </n-modal>
    <n-modal v-if="inspectedWeapon" :show="true" @update:show="!$event && (inspectedWeapon = '')">
      <div role="dialog" aria-modal="true" aria-label="内置武器详情" tabindex="-1">
        <VariantCandidateDetails :root="vm.joint.currentTarget.value!" kind="weapons" :id="inspectedWeapon" />
      </div>
    </n-modal>
    <n-modal
      v-if="groupsOpen"
      :show="true"
      :mask-closable="false"
      :mask-props="{ class: 'variant-modal-mask' }"
      :auto-focus="false"
      :close-on-esc="false"
      class="variant-groups-modal"
      @update:show="!$event && (groupsOpen = false)"
    >
      <VariantWeaponGroups
        :edit-system-slots="editSystemSlots"
        :problem-path="groupsOpen.problemPath"
        :record-key="current.key"
        :variant="current"
        :vm="vm"
        :render="render"
        @close="closeGroups"
      />
    </n-modal>
  </div>
  <div v-else class="immersive-status">
    <ImmersiveText text="找不到这份装配使用的船体。请在主窗口打开装配，检查船体或皮肤 ID。" block />
  </div>
</template>
<script setup lang="ts">
import { computed, inject, ref, shallowRef, watch, nextTick, onScopeDispose, useTemplateRef } from 'vue';
import { immersiveBlockedKey } from '../immersive-render-context';
import type { VariantPanel } from '@/domain/immersive/variant/variant-panel';
import { variantWingAt } from '@/domain/immersive/variant/variant-panel';
import {
  equipVariantWing,
  repeatCostProblem,
  setVariantHullmod,
  weaponEquipIncompatibility,
  type HullmodCategory,
} from '@/domain/immersive/variant/variant-actions';
import type { JointVariantCatalogKind, ReadonlyVariantEntry } from '@/shared/types';
import { normalizeFsPath } from '@/shared/lib/paths';
import { variantSourceOptions } from '@/domain/immersive/variant/variant-picker';
import { isRowData } from '@/shared/lib/row-data';
import { jointObject } from '@/domain/joint-edit';
import { variantModuleEntries } from '@/shared/lib/starsector/variant-modules';
import { variantOrder } from '@/domain/joint-variant';
import type { useImmersiveVariantEditor } from '@/app/composables/immersive-editor/variant/use-immersive-variant-editor';
import { schemaStringValue } from '@/domain/schema/schema-values';
import ImmersiveText from '../ImmersiveText.vue';
import ImmersivePanelRow from '../ImmersivePanelRow.vue';
import ImmersiveHullScene from '../ImmersiveHullScene.vue';
import VariantPicker from './VariantPicker.vue';
import VariantCandidateDetails from './VariantCandidateDetails.vue';
import VariantHullmodPicker from './VariantHullmodPicker.vue';
import VariantWeaponGroups from './VariantWeaponGroups.vue';
import VariantRefitStats from './VariantRefitStats.vue';
import VariantWingBays from './VariantWingBays.vue';
import { useVariantCatalog } from '@/app/composables/immersive-editor/variant/use-variant-catalog';
import type { ImmersiveRenderContext } from '../immersive-render-context';
import { useResourceMediaRegistry } from '@/app/composables/use-resource-media-registry';
import { useAppFeedback } from '@/app/composables/use-app-feedback';
const props = defineProps<{ panel: VariantPanel; render: ImmersiveRenderContext; vm: ReturnType<typeof useImmersiveVariantEditor> }>();
const blocked = inject(immersiveBlockedKey, ref(false));
const miscOptions = ref<HTMLElement | null>(null);
const catalogRoot = () => props.vm.joint.currentTarget.value!,
  catalogEnabled = () => Boolean(props.vm.joint.currentTarget.value);
const catalogs = {
  weapons: useVariantCatalog(catalogRoot, () => 'weapons', catalogEnabled),
  wings: useVariantCatalog(catalogRoot, () => 'wings', catalogEnabled),
  hullmods: useVariantCatalog(catalogRoot, () => 'hullmods', catalogEnabled),
};
const hullmodPicker = useTemplateRef<InstanceType<typeof VariantHullmodPicker>>('hullmodPicker');
const excludedSources = shallowRef(new Set<string>());
const sourceOptions = computed(() => variantSourceOptions(catalogs.weapons.snapshot.value?.referenceMods ?? []));
const coreRoot = computed(() => {
  const root = catalogs.weapons.snapshot.value?.coreRoot;
  return root ? normalizeFsPath(root) : null;
});
const selectedSources = computed(() =>
  sourceOptions.value.filter(({ value }) => !excludedSources.value.has(value)).map(({ value }) => value),
);
function selectSources(selected: string[]) {
  const next = new Set(excludedSources.value);
  const checked = new Set(selected);
  for (const { value } of sourceOptions.value) {
    if (checked.has(value)) next.delete(value);
    else next.add(value);
  }
  excludedSources.value = next;
}
const sourceFilter = computed(() => ({ coreRoot: coreRoot.value, excluded: excludedSources.value }));
const lastWeapon = ref<{ id: string; label: string } | null>(null),
  lastWing = ref<{ id: string; label: string } | null>(null);
let pointerGesture: { button: number; shiftKey: boolean } | null = null;
const editSystemSlots = ref(false);
const showSystemWeapons = ref(false);
const selectedKey = ref(''),
  groupsButton = ref<HTMLButtonElement | null>(null),
  refitStats = ref<{ focusPicker: () => void } | null>(null),
  scene = ref<InstanceType<typeof ImmersiveHullScene> | null>(null),
  candidatePicker = ref<InstanceType<typeof VariantPicker> | null>(null),
  picker = ref<{ kind: JointVariantCatalogKind; index: number; key: string; anchor: { x: number; y: number } } | null>(null),
  inspectedWeapon = ref(''),
  groupsOpen = ref<false | { problemPath?: string[] }>(false);
const current = computed(
  () => props.panel.variants.find((variant) => variant.key === selectedKey.value) ?? props.panel.variants[0] ?? null,
);
const feedback = useAppFeedback();
let fluxLimitAuthorized = false,
  fluxLimitPromptPending = false;
const deckMedia = useResourceMediaRegistry({
  onError: (error, context) => feedback.error(error, undefined, context),
  onFailures: () => undefined,
});
const deckRef = computed(() => props.vm.displaySnapshot.value?.referenceSettings.resources.fighterButtonBlank);
const deckIcon = computed(() =>
  deckRef.value ? (deckMedia.dataUrl(props.vm.joint.currentTarget.value!.sessionId, deckRef.value) ?? '') : '',
);
watch(
  [
    () => props.vm.joint.currentTarget.value!.sessionId,
    () => {
      const variant = current.value;
      return variant && (variant.bayCount > variant.wings.length || variant.wings.some((wing) => !wing.id)) ? deckRef.value : undefined;
    },
  ],
  ([session, resource]) => {
    void deckMedia.replaceCollection(session, 'empty-decks', resource ? [resource] : []);
  },
  { immediate: true },
);
const moduleOptions = computed(() =>
  props.panel.variants.map((variant, index) => ({ label: (index ? '模块 · ' : '主舰 · ') + variant.name, value: variant.key })),
);
const categoryLabel = (category: string) =>
  (({ normal: '普通', permanent: '永久', s: 'S 插件', builtin: '内置' }) as Record<string, string>)[category]!;
const installed = (id: string) => {
  const mod = current.value?.mods.find((item) => item.id === id);
  return mod ? categoryLabel(mod.category) : '';
};
const activeModules = computed(() => {
  const key = current.value!.key;
  const modules = jointObject(props.vm.displayValues.value[key]).modules;
  const record = props.vm.displaySnapshot.value!.records.find((r) => r.key === key);
  return variantModuleEntries(modules, variantOrder(record, 'modules', modules));
});
const currentId = computed(() =>
  !picker.value || !current.value
    ? ''
    : picker.value.kind === 'weapons'
      ? current.value.weapons[picker.value.index]!.id
      : picker.value.kind === 'variants'
        ? (activeModules.value.find(([slot]) => slot === current.value!.weapons[picker.value!.index]!.slot.id)?.[1] ?? '')
        : picker.value.kind === 'wings'
          ? variantWingAt(current.value, picker.value.index).id
          : '',
);
const moduleContext = computed(() => {
  const snapshot = props.vm.displaySnapshot.value!,
    values = props.vm.displayValues.value;
  const variant = current.value?.modules.find((module) => module.slot.id === current.value!.weapons[picker.value!.index]!.slot.id)?.variant;
  const record = snapshot.records.find(
    (record) => record.target.kind === 'spec' && record.target.target.kind === 'variant' && record.target.target.id === currentId.value,
  );
  const entry: ReadonlyVariantEntry | undefined =
    record && record.target.kind === 'spec'
      ? {
          id: currentId.value,
          label: schemaStringValue(jointObject(values[record.key] ?? record.value).displayName) || currentId.value,
          data: jointObject(values[record.key] ?? record.value),
          source: record.source ?? record.target.target.write,
          sourceVersion: record.sourceVersion!,
          resourceRefs: variant?.hull.sprite ? { icon: variant.hull.sprite } : {},
          moduleHull: variant
            ? {
                id: schemaStringValue(variant.spec.hullId),
                name: variant.name || schemaStringValue(variant.spec.hullName || variant.spec.hullId),
                hints: variant.hull.hints,
              }
            : null,
          spec: null,
          specSource: null,
          specVersion: null,
          preview: null,
          projectile: null,
          primaryRole: null,
        }
      : undefined;
  return { variant, entry, snapshot, values, render: { ...props.render, mode: 'readonly' as const } };
});
function openModulePicker(index: number, anchor: { x: number; y: number }) {
  void openPicker('variants', index, anchor);
}
async function editModule() {
  const request = picker.value;
  if (!(await props.vm.commitVariantInputs()) || picker.value !== request) return;
  if (moduleContext.value.variant) await selectModule(moduleContext.value.variant.key);
}
async function openPicker(kind: JointVariantCatalogKind, index: number, anchor = { x: 7, y: 207 }) {
  if (await prepareEquipment(kind, index)) picker.value = { kind, index, key: current.value!.key, anchor };
}
async function prepareEquipment(kind: JointVariantCatalogKind, index: number) {
  if (!current.value || !(await props.vm.commitVariantInputs()) || blocked.value) return false;
  if (kind === 'wings' && (index >= current.value.bayCount || variantWingAt(current.value, index).builtin)) return false;
  if (kind === 'weapons' || kind === 'variants') {
    const weapon = current.value.weapons[index]!;
    if (
      weapon.builtin ||
      (kind === 'weapons' &&
        (['DECORATIVE', 'LAUNCH_BAY', 'STATION_MODULE'].includes(schemaStringValue(weapon.slot.type)) ||
          (weapon.slot.type === 'SYSTEM' && !editSystemSlots.value)))
    )
      return false;
  }
  if (!current.value.editable) {
    await props.vm.createOverrides([current.value.key]);
    return false;
  }
  return true;
}
let rightOrigin = { clientX: 0, clientY: 0 },
  rightDragged = false;
// Only the empty layout boxes share the scene. Descendants (including disabled controls),
// native scrollbar gutters and the contents of dialogs retain their own input.
function sceneGap(event: MouseEvent) {
  const target = event.target;
  if (
    !(target instanceof HTMLElement) ||
    !target.matches(
      '.variant-refit-header, .variant-refit-tools, .immersive-actions, .immersive-buttons, .action-group, .immersive-stat-row, ' +
        '.variant-refit-actions, .variant-wing-list, .variant-wing-viewport, .variant-wing-columns, .variant-wing-bays, ' +
        '.variant-refit-stats, .variant-op-display, .variant-stat-stack, .variant-base-stats, .variant-defense-stats, ' +
        '.variant-flux-row, .variant-flux-controls, .variant-mod-widget, .variant-mod-list, .variant-mod-row',
    )
  )
    return;
  if (event.type === 'mouseout') return scene.value!.leave();
  if (target.matches('.variant-wing-viewport, .variant-mod-list, .variant-refit-stats')) {
    const bounds = target.getBoundingClientRect();
    if (event.clientX - bounds.left >= target.clientWidth || event.clientY - bounds.top >= target.clientHeight) return;
  }
  if (event instanceof WheelEvent) {
    for (const area of event.composedPath()) {
      if (area === event.currentTarget) break;
      if (
        area instanceof HTMLElement &&
        area.matches('.variant-wing-viewport, .variant-mod-list, .variant-refit-stats') &&
        (area.scrollHeight > area.clientHeight || area.scrollWidth > area.clientWidth)
      )
        return;
    }
    event.preventDefault();
    scene.value!.wheel(event);
  } else scene.value!.pointer(event);
}
function startRightDrag(event: MouseEvent) {
  pointerGesture = { button: event.button, shiftKey: event.shiftKey };
  if (event.button !== 2) return;
  event.preventDefault();
  event.stopPropagation();
  rightOrigin = event;
  rightDragged = false;
  window.addEventListener('mousemove', trackRightDrag, true);
  window.addEventListener('mouseup', endRightDrag, true);
  window.addEventListener('blur', endRightDrag);
  window.addEventListener('pointercancel', endRightDrag);
}
function finishPointerGesture() {
  pointerGesture = null;
}
function trackRightDrag(event: MouseEvent) {
  event.stopPropagation();
  const dx = event.clientX - rightOrigin.clientX,
    dy = event.clientY - rightOrigin.clientY;
  rightDragged ||= dx !== 0 || dy !== 0;
  scene.value!.pan(dx, dy);
  rightOrigin = event;
}
function endRightDrag() {
  window.removeEventListener('mousemove', trackRightDrag, true);
  window.removeEventListener('mouseup', endRightDrag, true);
  window.removeEventListener('blur', endRightDrag);
  window.removeEventListener('pointercancel', endRightDrag);
}
onScopeDispose(endRightDrag);
function finishRightClick(event: MouseEvent) {
  if (rightDragged) {
    event.preventDefault();
    event.stopPropagation();
  }
}
async function removeEquipment(kind: JointVariantCatalogKind, index: number) {
  if (await prepareEquipment(kind, index)) await selectEquipment({ kind, index, key: current.value!.key }, '', 'normal');
}
async function openWeaponPicker(index: number, anchor: { x: number; y: number }) {
  const variant = current.value!;
  const weapon = variant.weapons[index]!;
  if (weapon.slot.type === 'SYSTEM' && !editSystemSlots.value) return;
  if (weapon.builtin) {
    if ((await props.vm.commitVariantInputs()) && !blocked.value && current.value?.key === variant.key) {
      closePicker();
      inspectedWeapon.value = weapon.id;
    }
    return;
  }
  if (pointerGesture?.button === 0 && pointerGesture.shiftKey && lastWeapon.value) {
    void repeatWeapon(index);
    return;
  }
  void openPicker('weapons', index, anchor);
}
function openWingPicker(index: number, event: MouseEvent) {
  const bounds = (event.currentTarget as HTMLElement).getBoundingClientRect();
  if (event.shiftKey && lastWing.value) {
    void repeatWing(index);
    return;
  }
  void openPicker('wings', index, { x: bounds.right, y: bounds.top + bounds.height / 2 });
}
function closePicker() {
  props.vm.cancelVariantAction();
  const wasHullmod = picker.value?.kind === 'hullmods';
  picker.value = null;
  inspectedWeapon.value = '';
  if (wasHullmod) void nextTick(() => refitStats.value?.focusPicker());
}
function setSystemSlotEditing(checked: boolean) {
  editSystemSlots.value = checked;
  const request = picker.value;
  if (!checked && request?.kind === 'weapons' && current.value!.weapons[request.index]!.slot.type === 'SYSTEM') {
    candidatePicker.value?.cancel();
    if (picker.value === request) closePicker();
  }
}
function toggleHullmods() {
  if (hullmodPicker.value) hullmodPicker.value.cancel();
  else if (picker.value) closePicker();
  else void openPicker('hullmods', 0);
}
async function closeHullmods() {
  if (!(await props.vm.commitVariantInputs())) return false;
  props.vm.dismissStat();
  closePicker();
  return true;
}
async function applySelection(id: string, category: HullmodCategory, inputCommitted = false) {
  const request = picker.value!;
  if (id && request.kind === 'weapons') {
    const entry = catalogs.weapons.entries.value.find((candidate) => candidate.id === id);
    lastWeapon.value = { id, label: entry?.label ?? id };
  }
  if (id && request.kind === 'wings') {
    const entry = catalogs.wings.entries.value.find((candidate) => candidate.id === id);
    lastWing.value = { id, label: entry?.label ?? id };
  }
  const accepted = await selectEquipment(request, id, category, inputCommitted);
  if (accepted && request.kind !== 'hullmods' && picker.value === request) closePicker();
  return accepted;
}
async function repeatWeapon(index: number) {
  const key = current.value!.key,
    weapon = lastWeapon.value!;
  if (!(await prepareEquipment('weapons', index)) || current.value?.key !== key) return;
  const variant = current.value!,
    target = variant.weapons[index]!;
  const entry = catalogs.weapons.entries.value.find((candidate) => candidate.id === weapon.id);
  if (!entry) {
    feedback.info('找不到上次选择的武器。松开 Shift，点击槽位重新选择。');
    return;
  }
  const spec = isRowData(entry.spec) ? entry.spec : {};
  const csv = isRowData(entry.data) ? entry.data : {};
  const reason = weaponEquipIncompatibility(target.slot, csv, spec) || repeatCostProblem('weapons', csv, variant, target.cost);
  if (reason) {
    feedback.info('无法重复安装：' + reason + '。松开 Shift，点击槽位可重新选择武器。');
    return;
  }
  await props.vm.installVariantWeapon(key, schemaStringValue(target.slot.id), weapon.id);
}
async function repeatWing(index: number) {
  const key = current.value!.key,
    wing = lastWing.value!;
  if (!(await prepareEquipment('wings', index)) || current.value?.key !== key) return;
  const variant = current.value!,
    target = variantWingAt(variant, index);
  const entry = catalogs.wings.entries.value.find((candidate) => candidate.id === wing.id);
  if (!entry) {
    feedback.info('找不到上次选择的联队。松开 Shift，点击战机甲板重新选择。');
    return;
  }
  const reason = repeatCostProblem('wings', isRowData(entry.data) ? entry.data : {}, variant, target.cost);
  if (reason) {
    feedback.info('无法重复安装：' + reason + '。松开 Shift，点击战机甲板可重新选择联队。');
    return;
  }
  await props.vm.updateVariant(key, (data) => equipVariantWing(data, index, wing.id));
}
async function selectEquipment(
  request: Pick<NonNullable<typeof picker.value>, 'kind' | 'index' | 'key'>,
  id: string,
  category: HullmodCategory,
  inputCommitted = false,
) {
  const variant = props.panel.variants.find((item) => item.key === request.key)!;
  return request.kind === 'variants'
    ? await props.vm.installVariantModule(request.key, schemaStringValue(variant.weapons[request.index]!.slot.id), id, inputCommitted)
    : request.kind === 'weapons'
      ? await props.vm.installVariantWeapon(request.key, schemaStringValue(variant.weapons[request.index]!.slot.id), id, inputCommitted)
      : await props.vm.updateVariant(request.key, (data) =>
          request.kind === 'wings'
            ? equipVariantWing(data, request.index, id)
            : setVariantHullmod(data, id, installed(id) ? null : category),
        );
}
function applyManualSelection(id: string, category: HullmodCategory) {
  const request = picker.value!;
  props.vm.applyVariantAction(request.key, (data) => setVariantHullmod(data, id, category));
  if (request.kind !== 'hullmods') closePicker();
}
function changeMod(id: string, category: HullmodCategory | null) {
  const key = current.value!.key;
  void props.vm.updateVariant(key, (data) => setVariantHullmod(data, id, category));
}
async function step(field: string, delta: number): Promise<boolean> {
  const variant = current.value,
    target = props.vm.joint.currentTarget.value;
  if (!variant || blocked.value || !variant.editable) return false;
  if (
    !(await props.vm.commitVariantInputs()) ||
    blocked.value ||
    current.value?.key !== variant.key ||
    props.vm.joint.currentTarget.value !== target
  )
    return false;
  const key = variant.key,
    currentValue = Number(jointObject(props.vm.displayValues.value[key])[field] ?? 0);
  if (delta < 0 && currentValue <= 0) return false;
  if (!Number.isSafeInteger(currentValue) || !Number.isSafeInteger(currentValue + delta)) {
    feedback.info('当前数值无法加减。请点击数值，输入有效整数。');
    return false;
  }
  if (delta > 0 && currentValue + delta > variant.fluxLimit && !fluxLimitAuthorized) {
    if (fluxLimitPromptPending) return false;
    fluxLimitPromptPending = true;
    let choice: string | null;
    try {
      choice = await feedback.choose({
        type: 'warning',
        title: '允许超过幅能分配上限？',
        content: `该舰级的幅能寄存器和耗散通道最多各有 ${variant.fluxLimit} 个。确认后，这个窗口内的两项数值都能超过上限。`,
        choices: [{ label: '允许超出上限', value: 'allow', type: 'warning' }],
        cancelText: '保持当前上限',
      });
    } catch (error) {
      feedback.error(error, '确认幅能分配失败');
      return false;
    } finally {
      fluxLimitPromptPending = false;
    }
    if (
      choice !== 'allow' ||
      !props.vm.isActive() ||
      blocked.value ||
      current.value?.key !== key ||
      props.vm.joint.currentTarget.value !== target ||
      Number(jointObject(props.vm.displayValues.value[key])[field] ?? 0) !== currentValue
    )
      return false;
    fluxLimitAuthorized = true;
  }
  return props.vm.updateVariant(key, (data) => ({ ...data, [field]: Number(data[field] ?? 0) + delta }));
}
async function selectModule(key: string) {
  if (!(await props.vm.commitVariantInputs())) return false;
  props.vm.dismissStat();
  closePicker();
  groupsOpen.value = false;
  selectedKey.value = key;
  return true;
}
defineExpose({
  cancelPicker() {
    if (!candidatePicker.value || blocked.value) return false;
    candidatePicker.value.cancel();
    return true;
  },
  async locate(recordKey: string, path: string[], accepts: () => boolean) {
    if (!props.panel.variants.some((variant) => variant.key === recordKey)) return false;
    if (!(await selectModule(recordKey))) return true;
    await nextTick();
    if (!accepts()) return true;
    if (path[0] !== 'weaponGroups') return false;
    groupsOpen.value = { problemPath: path.slice(1) };
    return true;
  },
});
async function openGroups(problemPath?: string[]) {
  if (await props.vm.commitVariantInputs()) {
    props.vm.dismissStat();
    groupsOpen.value = { problemPath };
  }
}
function closeGroups() {
  groupsOpen.value = false;
  void nextTick(() => groupsButton.value!.focus({ preventScroll: true }));
}
function clearVariant() {
  const key = current.value!.key;
  void props.vm.stripVariantBranch(key, editSystemSlots.value);
}
watch(
  blocked,
  (value) => {
    if (value) {
      endRightDrag();
      // The selector owns the pending reference input until its save review is settled.
      if (!(picker.value?.kind === 'variants' && props.vm.variantActionPending.value && props.vm.referenceChanging.value))
        picker.value = null;
      inspectedWeapon.value = '';
      groupsOpen.value = false;
    }
  },
  { flush: 'sync' },
);
watch(
  () => current.value?.bayCount,
  (count) => {
    if (picker.value?.kind === 'wings' && picker.value.index >= (count ?? 0)) closePicker();
  },
);
watch(
  () => current.value?.key,
  () => {
    props.vm.cancelVariantAction();
    picker.value = null;
    inspectedWeapon.value = '';
    groupsOpen.value = false;
  },
);
watch(
  () => props.panel.variants,
  (next, previous) => {
    const role = previous?.find((variant) => variant.key === selectedKey.value)?.role;
    if (role) selectedKey.value = next.find((variant) => variant.role === role)?.key ?? '';
  },
  { flush: 'sync' },
);
watch(
  () => props.vm.joint.currentTarget.value,
  (target) => {
    if (!target) {
      closePicker();
      groupsOpen.value = false;
    }
  },
);
</script>
