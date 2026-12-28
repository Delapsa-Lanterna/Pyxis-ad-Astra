<template>
  <div
    ref="stage"
    class="variant-scene ui-layout-clip"
    :class="{ 'immersive-scene-grid': !iconSize }"
    :tabindex="iconSize ? undefined : 0"
    @keydown.enter.prevent="activateSelected"
    @keydown="navigate"
  >
    <canvas
      class="variant-scene-canvas ui-canvas-image"
      ref="canvas"
      role="img"
      :aria-label="variant.name + ' 舰船与槽位预览'"
      @mousedown="pointer"
      @mousemove="pointer"
      @mouseup="navigation.finish"
      @mouseleave="leave"
      @wheel.prevent="navigation.wheel"
      @contextmenu="pointer"
    />
    <div
      v-if="!iconSize && hoverWeapon"
      class="variant-slot-label ui-text-normal"
      :style="{ left: point(hoverWeapon.slot).x + 'px', top: point(hoverWeapon.slot).y + 34 * viewport.scale.value + 'px' }"
    >
      <ImmersiveText :runs="hoverLabel" font="slot-name" outlined />
    </div>
  </div>
</template>
<script setup lang="ts">
import { computed, ref, shallowRef, watch, onMounted, onScopeDispose } from 'vue';
import type { ImmersiveHullScene } from '@/domain/immersive/hull-scene';
import { schemaStringValue } from '@/domain/schema/schema-values';
import { isRowData } from '@/shared/lib/row-data';
import { useCanvasViewport } from '@/app/composables/canvas/use-canvas-viewport';
import { clearCanvas, drawPixelImage } from '@/app/renderers/editors/canvas-drawing';
import { useCanvasNavigation } from '@/app/composables/canvas/use-canvas-navigation';
import { useCanvasSelection } from '@/app/composables/canvas/use-canvas-selection';
import { createCanvasRuntime } from '@/app/composables/canvas/use-canvas-runtime';
import { watchCanvasPixelRatio } from '@/app/composables/canvas/use-canvas-surface';
import { useLayoutFrame } from '@/shared/runtime/use-layout-frame';
import { drawWeaponSlotVisual, weaponSlotStyle, weaponSlotTarget } from '@/app/renderers/editors/weapon-slot-renderer';
import { paintImmersiveHull } from '@/app/renderers/immersive/hull-scene';
import { immersiveHullPoint, type ImmersiveWingLayout } from '@/domain/immersive/hull-scene';
import { IMMERSIVE_COLORS } from '@/domain/immersive/appearance';
import { useResourceImages } from '@/app/composables/use-resource-images';
import { windowImageRuntime } from '@/app/composables/use-window-image-runtime';
import { useAppFeedback } from '@/app/composables/use-app-feedback';
import { useResourceMediaRegistry } from '@/app/composables/use-resource-media-registry';
import { warningNotice } from '@/shared/lib/errors';
import ImmersiveText from './ImmersiveText.vue';
import { useEngineRendering } from '@/app/composables/editors/use-engine-rendering';
import { drawEngineVisual, type EngineImages } from '@/app/renderers/editors/engine-renderer';
import type { ResourceRef, DeepReadonly, RowData } from '@/shared/types';
import type { TextRun } from '@/domain/fonts/font.types';

const props = defineProps<{
  variant: ImmersiveHullScene;
  sessionId: string;
  iconSize?: number;
  wingLayout?: ImmersiveWingLayout;
  refitSlots?: boolean;
  showSystemSlots?: boolean;
  resourceUrl?: (resource: ResourceRef) => string;
}>();
const emit = defineEmits<{
  slot: [index: number, anchor: { x: number; y: number }];
  module: [index: number, anchor: { x: number; y: number }];
  blank: [];
  remove: [index: number];
}>();
const canvas = shallowRef<HTMLCanvasElement | null>(null),
  stage = ref<HTMLElement | null>(null);
const viewport = useCanvasViewport(canvas, 1, 4),
  feedback = useAppFeedback();
const state = createCanvasRuntime<null>();
const hoverWeapon = computed(() => (state.hovered.value ? props.variant.weapons[state.hovered.value.i] : null));
const SLOT_LABELS: Record<string, string> = {
  SMALL: '小型',
  MEDIUM: '中型',
  LARGE: '大型',
  BALLISTIC: '实弹',
  ENERGY: '能量',
  MISSILE: '导弹',
  HYBRID: '混合',
  SYNERGY: '协同',
  COMPOSITE: '复合',
  UNIVERSAL: '通用',
  STATION_MODULE: '模块',
  BUILT_IN: '内置',
  DECORATIVE: '装饰',
  SYSTEM: '系统',
  LAUNCH_BAY: '机库',
  HARDPOINT: '固定',
  TURRET: '炮塔',
  HIDDEN: '隐藏',
};
const hoverLabel = computed<TextRun[]>(() => {
  const weapon = hoverWeapon.value;
  if (!weapon) return [];
  const moduleSlot = weapon.slot.type === 'STATION_MODULE' && !(props.refitSlots && weapon.builtin);
  if (moduleSlot) {
    const module = props.variant.modules.find((module) => module.slot.id === weapon.slot.id)?.variant;
    if (module)
      return [{ text: module.name || schemaStringValue(module.spec.hullName || module.spec.hullId), color: IMMERSIVE_COLORS.text }];
  }
  let name = weapon.name || weapon.id,
    highlight: string,
    suffix = ')';
  if (!weapon.id || moduleSlot) {
    name = [weapon.slot.size, weapon.slot.type, weapon.slot.mount]
      .map((value) => SLOT_LABELS[schemaStringValue(value)] ?? schemaStringValue(value))
      .join(' ');
    highlight = '空槽';
  } else if (weapon.builtin) highlight = '内置';
  else {
    const cost = weapon.cost;
    if (cost !== undefined && Number.isFinite(cost)) {
      highlight = String(Math.round(cost));
      suffix = ' OP)';
    } else highlight = cost === undefined ? 'OP 未知' : 'OP 无效';
  }
  return [
    { text: name + ' (', color: IMMERSIVE_COLORS.text },
    { text: highlight, color: IMMERSIVE_COLORS.warning },
    { text: suffix, color: IMMERSIVE_COLORS.text },
  ];
});
const navigation = useCanvasNavigation(
  {
    ...viewport,
    zoom: (delta) => {
      const maximum = ({ FIGHTER: 2, FRIGATE: 2, DESTROYER: 2, CRUISER: 1.75, CAPITAL_SHIP: 1.5 } as Record<string, number>)[
        String(props.variant.spec.hullSize)
      ]!;
      const minimum = Math.min(1, 500 / Number(props.variant.spec.width), 500 / Number(props.variant.spec.height));
      viewport.scale.value = Math.max(minimum, Math.min(maximum, viewport.scale.value + (delta < 0 ? 0.25 : -0.25)));
    },
  },
  paint,
);
const media = props.resourceUrl
  ? null
  : useResourceMediaRegistry({
      onError: (error, context) => feedback.error(error, undefined, context),
      onFailures: (resources, context) => {
        const missing = resources.filter((resource) => !resource.key.startsWith('engine'));
        if (missing.length)
          feedback.warning(
            warningNotice(
              '装配贴图读取失败：' + missing.map((resource) => resource.relPath).join('、'),
              'resource.not_found',
              JSON.stringify(missing),
            ),
            context,
          );
      },
    });
function sceneVariants(root: ImmersiveHullScene, visited = new Set<string>()): ImmersiveHullScene[] {
  if (visited.has(root.key)) return [];
  visited.add(root.key);
  return [root, ...root.modules.flatMap((module) => sceneVariants(module.variant, visited))];
}
const resources = () =>
  sceneVariants(props.variant).flatMap((variant) => [
    ...(variant.hull.sprite ? [variant.hull.sprite] : []),
    ...variant.weapons.flatMap((weapon) => [
      ...weapon.layers.map((layer) => layer.resource),
      ...(weapon.loadedMissile ? [weapon.loadedMissile.resource] : []),
    ]),
  ]);
watch(
  resources,
  (items) => {
    if (media) void media.replaceCollection(props.sessionId, 'scene', items);
  },
  { immediate: true },
);
const url = (resource: ResourceRef) =>
  props.resourceUrl ? props.resourceUrl(resource) : (media!.dataUrl(props.sessionId, resource) ?? '');
const decoded = useResourceImages(
  () => props.sessionId,
  () => resources().map((resource) => ({ resource, url: url(resource) })),
  paint,
  (error, context) => feedback.error(error, '读取装配预览失败', context),
);
const imageCache = windowImageRuntime();
let releaseThumbnail: (() => void) | null = null;
const engines = useEngineRendering(
  () => props.sessionId,
  paint,
  () =>
    props.iconSize
      ? []
      : sceneVariants(props.variant).flatMap((variant) =>
          Array.isArray(variant.spec.engineSlots) ? variant.spec.engineSlots.filter(isRowData) : [],
        ),
  props.resourceUrl,
);
const sceneSignature = computed(() =>
  JSON.stringify([
    'scene',
    props.sessionId,
    props.iconSize,
    props.wingLayout,
    sceneVariants(props.variant).map((variant) => [
      variant.spec.center,
      variant.hull.sprite,
      variant.weapons.map((weapon) => [
        weapon.slot.locations,
        weapon.slot.angle,
        weapon.slot.type,
        weapon.renderOrder,
        weapon.additive,
        weapon.layers.map((layer) => [imageCache.key(props.sessionId, layer.resource), layer.origin, layer.phase]),
        weapon.loadedMissile,
      ]),
      variant.modules.map((module) => [module.slot.locations, module.slot.angle, module.variant.spec.moduleAnchor]),
    ]),
    resources().map((resource) => imageCache.revision(props.sessionId, resource)),
  ]),
);
function thumbnailKey() {
  return sceneSignature.value + '/' + window.devicePixelRatio;
}
const point = (slot: DeepReadonly<RowData>) => {
  const location = Array.isArray(slot.locations) ? slot.locations : [0, 0];
  return viewport.toCanvas('ship', -Number(location[1]), Number(location[0]));
};
const interactiveSlots = computed(() =>
  props.variant.weapons
    .map((weapon, index) => ({ weapon, index }))
    .filter(({ weapon }) => {
      const type = schemaStringValue(weapon.slot.type);
      if (type === 'SYSTEM') return Boolean(props.showSystemSlots);
      if (props.refitSlots && weapon.builtin) return true;
      return type !== 'DECORATIVE' && type !== 'LAUNCH_BAY';
    }),
);
function refitMount(index: number) {
  const weapon = props.variant.weapons[index]!;
  if (weapon.slot.type === 'STATION_MODULE') return undefined;
  return { scale: viewport.scale.value, highlighted: state.selected.value === index, builtin: weapon.builtin };
}
const selection = useCanvasSelection(
  state,
  (x, y) =>
    interactiveSlots.value.map(({ weapon, index }) => {
      const p = point(weapon.slot);
      const target = weaponSlotTarget(
        x - p.x,
        y - p.y,
        schemaStringValue(weapon.slot.type),
        schemaStringValue(weapon.slot.size),
        refitMount(index),
      );
      return { kind: 'slot', i: index, ...target };
    }),
  // Retain the original minimum target for small or zoomed-out mounts.
  (target) => Math.max(24, target.radius),
  false,
);
function paint() {
  if (canvas.value) engines.paint(paintScene);
}
function paintScene(engineImages: EngineImages) {
  const surface = canvas.value;
  if (!surface) return;
  const ctx = surface.getContext('2d')!,
    size = viewport.size(),
    center = viewport.center(),
    scale = viewport.scale.value;
  if (props.iconSize) clearCanvas(ctx, size.width, size.height, IMMERSIVE_COLORS.background);
  else ctx.clearRect(0, 0, size.width, size.height);
  const cached = props.iconSize ? imageCache.thumbnail(thumbnailKey()) : null;
  const nextRelease = cached ? imageCache.retainThumbnail(thumbnailKey()) : null;
  releaseThumbnail?.();
  releaseThumbnail = null;
  if (cached) {
    releaseThumbnail = nextRelease;
    drawPixelImage(ctx, cached, 0, 0, size.width, size.height);
    return;
  }
  ctx.save();
  ctx.translate(center.x, center.y);
  if (props.wingLayout) {
    const image = props.variant.hull.sprite ? decoded.image(props.variant.hull.sprite) : null;
    const origin = Array.isArray(props.variant.spec.center) ? props.variant.spec.center : [0, 0];
    const fighterScale = props.wingLayout.spriteHeight / (image?.height ?? Number(props.variant.spec.height));
    for (const point of props.wingLayout.points) {
      ctx.save();
      ctx.translate(point.x, point.y);
      ctx.scale(fighterScale, fighterScale);
      if (image) ctx.translate(Number(origin[0]) - image.width / 2, image.height / 2 - Number(origin[1]));
      drawVariant(ctx, props.variant, new Set(), engineImages);
      ctx.restore();
    }
  } else {
    ctx.scale(scale, scale);
    drawVariant(ctx, props.variant, new Set(), engineImages);
  }
  ctx.restore();
  if (!props.iconSize) drawSlots(ctx);
  if (props.iconSize && decoded.ready() && resources().length) {
    const finished = document.createElement('canvas');
    finished.width = surface.width;
    finished.height = surface.height;
    finished.getContext('2d')!.drawImage(surface, 0, 0);
    const key = thumbnailKey();
    releaseThumbnail = imageCache.storeThumbnail(key, props.sessionId, resources(), finished);
  }
}
function drawVariant(ctx: CanvasRenderingContext2D, variant: ImmersiveHullScene, parents: Set<string>, engineImages: EngineImages) {
  paintImmersiveHull(
    ctx,
    variant,
    decoded.image,
    {
      beforeHull: (ctx, variant) => {
        if (!props.iconSize && variant.hull.hints.includes('RENDER_ENGINES_BELOW_HULL')) drawEngines(ctx, variant, engineImages);
      },
      afterHull: (ctx, variant) => {
        if (!props.iconSize && !variant.hull.hints.includes('RENDER_ENGINES_BELOW_HULL')) drawEngines(ctx, variant, engineImages);
      },
    },
    parents,
  );
}
function drawSlots(ctx: CanvasRenderingContext2D) {
  for (const { weapon, index } of interactiveSlots.value) {
    const slot = weapon.slot;
    drawWeaponSlotVisual(ctx, {
      showArc: state.hovered.value?.i === index,
      point: point(slot),
      angle: Number(slot.angle ?? 0) + 90,
      arc: Number(slot.arc ?? 0),
      mount: schemaStringValue(slot.mount),
      type: schemaStringValue(slot.type),
      size: schemaStringValue(slot.size),
      refit: refitMount(index),
      style: {
        ...weaponSlotStyle(schemaStringValue(slot.type), state.selected.value === index ? 1 : 0.6),
        centerRadius: 0,
      },
    });
  }
}
function drawEngines(ctx: CanvasRenderingContext2D, variant: ImmersiveHullScene, engineImages: EngineImages) {
  const slots = Array.isArray(variant.spec.engineSlots) ? variant.spec.engineSlots.filter(isRowData) : [];
  for (const engine of slots) {
    drawEngineVisual(
      ctx,
      {
        ...engine,
        point: immersiveHullPoint(engine.location as number[]),
        rotation: ((-Number(engine.angle) - 90) * Math.PI) / 180,
        width: Number(engine.width),
        length: Number(engine.length),
        scale: 1,
        alpha: 1,
        preset: 'refit',
        kind: variant.spec.hullSize === 'FIGHTER' ? 'fighter' : 'ship',
      },
      engineImages,
    );
  }
}
function activateSelected() {
  const index = state.selected.value;
  if (index === null) return;
  const weapon = props.variant.weapons[index]!;
  const position = point(weapon.slot),
    bounds = canvas.value!.getBoundingClientRect();
  const anchor = { x: bounds.left + position.x, y: bounds.top + position.y };
  if (weapon.slot.type === 'STATION_MODULE' && !(props.refitSlots && weapon.builtin)) {
    emit('module', index, anchor);
  } else {
    emit('slot', index, anchor);
  }
}
function contextMenu(event: MouseEvent, x: number, y: number) {
  const target = selection.byPointer(x, y);
  if (target) {
    event.preventDefault();
    if (!(props.refitSlots && props.variant.weapons[target.i]!.builtin)) emit('remove', target.i);
    paint();
  }
}
function navigate(event: KeyboardEvent) {
  const direction = { ArrowLeft: -1, ArrowUp: -1, ArrowRight: 1, ArrowDown: 1 }[event.key];
  if (!direction) return;
  event.preventDefault();
  event.stopPropagation();
  const items = interactiveSlots.value;
  const current = items.findIndex(({ index }) => index === state.selected.value);
  const next = items[(current + direction + items.length) % items.length];
  if (next) {
    selection.byIdentity({ kind: 'slot', i: next.index }, 0, 0);
    paint();
  }
}
function pointer(event: MouseEvent) {
  // Overlay gaps have their own offset origin. All mounts use the canvas viewport in CSS pixels.
  const bounds = event.target === canvas.value ? null : canvas.value!.getBoundingClientRect();
  const x = bounds ? event.clientX - bounds.left : event.offsetX,
    y = bounds ? event.clientY - bounds.top : event.offsetY;
  if (event.type === 'contextmenu') return contextMenu(event, x, y);
  if (event.type === 'mousedown') {
    if (navigation.start(event) || event.button !== 0) return;
    // A native mousedown focus change would reclaim focus after the picker mounts.
    event.preventDefault();
    stage.value!.focus({ preventScroll: true });
    if (selection.byPointer(x, y)) activateSelected();
    else emit('blank');
  } else {
    if (navigation.move(event)) return;
    selection.byPointer(x, y);
  }
  paint();
}
function leave() {
  navigation.finish();
  state.leave();
  paint();
}
function resize() {
  const bounds = stage.value!.getBoundingClientRect();
  viewport.resize(bounds.width, bounds.height);
  paint();
}
function fit() {
  const width = Number(props.variant.spec.width ?? 200),
    height = Number(props.variant.spec.height ?? 200);
  const size = viewport.size();
  viewport.scale.value = props.iconSize
    ? 1
    : Math.min(1, 500 / width, 500 / height, (size.width - 400) / width, (size.height - 70) / height);
  viewport.pan.value = { x: 0, y: 0 };
  state.reset();
  paint();
}
watch(() => props.variant.key, fit);
watch(() => [props.variant, props.wingLayout, props.showSystemSlots], paint, { flush: 'post' });
watch(
  () => props.showSystemSlots,
  (shown) => {
    const selected = state.selected.value;
    if (!shown && selected !== null && props.variant.weapons[selected]?.slot.type === 'SYSTEM') state.clear();
  },
  { flush: 'sync' },
);
let observer: ResizeObserver, stopRatio: () => void;
const scheduleResize = useLayoutFrame(resize);
onMounted(() => {
  observer = new ResizeObserver(scheduleResize);
  observer.observe(stage.value!);
  stopRatio = watchCanvasPixelRatio(resize);
  resize();
  fit();
});
onScopeDispose(() => {
  releaseThumbnail?.();
  observer?.disconnect();
  stopRatio?.();
  navigation.finish();
});
function pan(dx: number, dy: number) {
  viewport.panBy(dx, dy);
  paint();
}
defineExpose({ fit, pan, pointer, leave, wheel: navigation.wheel });
</script>
