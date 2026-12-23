import { computed, onMounted, onUnmounted, reactive, ref, shallowRef, watch, type ShallowRef } from 'vue';
import type { DeepReadonly, RowData, WeaponFirePreviewData, WeaponFirePreviewSource } from '@/shared/types';
import { arr, str } from '@/shared/lib/starsector';
import { stableDeepEqual } from '@/shared/lib/stable-compare';
import { WEAPON_SPRITE_DRAW_ORDER, type WeaponViewMode } from '@/shared/lib/starsector/weapon-sprite-fields';
import { createWeaponFirePreviewDefinition, type WeaponFirePreviewDefinition } from '@/domain/weapon-fire-preview/preview-definition';
import {
  createWeaponFirePreviewState,
  cloneWeaponFirePreviewState,
  type WeaponFirePreviewState,
  startWeaponFirePreview,
  startWeaponFireTrial,
  trialRandom,
  stopWeaponFirePreview,
  advanceWeaponFirePreview,
  weaponGlowLevel,
} from '@/domain/weapon-fire-preview/simulation';
import { useWindowShortcuts } from '@/app/composables/use-window-shortcuts';
import { watchCanvasPixelRatio } from '@/app/composables/canvas/use-canvas-surface';
import { useCanvasViewport } from '@/app/composables/canvas/use-canvas-viewport';
import { useCanvasNavigation } from '@/app/composables/canvas/use-canvas-navigation';
import { weaponCanvasPoint, weaponPointFromCanvas } from '@/domain/editors/lib/geometry';
import { useCanvasPalette } from '@/app/composables/canvas/use-canvas-palette';
import { useProjectileRendering } from '../editors/use-projectile-rendering';
import { useEngineRendering } from '../editors/use-engine-rendering';
import { useEditorFrameLoop } from '../editors/use-editor-frame-loop';
import { renderWeaponFirePreviewScene } from '@/app/renderers/weapon-fire-preview/scene';

export interface WeaponFirePreviewProps {
  sessionId: string;
  weaponId: string;
  sourceKind: WeaponFirePreviewSource['kind'];
  weaponCsvRow: DeepReadonly<RowData>;
  weaponSpec: DeepReadonly<RowData>;
  projectile: DeepReadonly<RowData> | null;
  resources: WeaponFirePreviewData['resources'];
}
export type WeaponFirePreviewEvents = { close: [] };
export function useWeaponFirePreviewViewModel(
  props: Readonly<WeaponFirePreviewProps>,
  elements: { canvasRef: Readonly<ShallowRef<HTMLCanvasElement | null>>; previewStageRef: Readonly<ShallowRef<HTMLElement | null>> },
) {
  const { canvasRef, previewStageRef } = elements,
    viewport = useCanvasViewport(canvasRef, 1, 20);
  const state = shallowRef(createWeaponFirePreviewState()),
    viewMode = computed(() => state.value.mode);
  const history: { state: WeaponFirePreviewState; sources: WeaponFirePreviewDefinition[] }[] = [],
    position = ref(0);
  const definition = computed<WeaponFirePreviewDefinition>((previous) => {
    const next = createWeaponFirePreviewDefinition(
      props.weaponCsvRow,
      props.weaponSpec,
      props.projectile ?? {},
      viewMode.value,
      props.resources,
    );
    // Revalidating identical sources must keep the trial clock, rewind history and the definitions held by live projectiles.
    return previous && stableDeepEqual(previous, next) ? previous : next;
  });
  const sources = shallowRef<WeaponFirePreviewDefinition[]>([definition.value]);
  function stateSources(value: WeaponFirePreviewState) {
    const used = new Set<WeaponFirePreviewDefinition>();
    for (const item of value.projectiles) used.add(item.definition);
    for (const item of value.effects) used.add(item.definition);
    if (value.beam.definition) used.add(value.beam.definition);
    return [...used];
  }
  function synchronize() {
    // The current frame is in history. Revisit older media only while definitions overlap.
    if (sources.value.length === 1 && sources.value[0] === definition.value) return;
    const used = new Set([definition.value]);
    for (const frame of history) for (const source of frame.sources) used.add(source);
    const next = [...used];
    if (next.length !== sources.value.length || next.some((item, i) => item !== sources.value[i])) sources.value = next;
  }
  const resources = computed(() =>
    sources.value.flatMap((item) => [...Object.values(item.weaponResources), ...Object.values(item.resources)]),
  );
  const images = useProjectileRendering(
    () => props.sessionId,
    () => resources.value,
    draw,
  );
  const engines = useEngineRendering(
    () => props.sessionId,
    draw,
    () => sources.value.flatMap((item) => item.appearance.engines),
  );
  const hasWeaponSpec = computed(() => Object.keys(props.weaponSpec).length > 0),
    palette = useCanvasPalette(draw, 'additive'),
    frames = useEditorFrameLoop(frame);
  const navigation = useCanvasNavigation(viewport, redraw, 'pointer');
  let inside = false,
    fitScale = 1,
    last = 0,
    trialSteps = 0,
    stopDpi: (() => void) | null = null;
  function redraw() {
    if (!state.value.running) draw();
  }
  function fitView() {
    fitScale = (viewport.size().width - 140) / Math.max(definition.value.range, 100);
    viewport.fit(1);
    viewport.pan.value.x = 80 - viewport.size().width / 2;
    draw();
  }
  function refreshView() {
    if (viewport.fitted.value) fitView();
    else draw();
  }
  function restart() {
    history.splice(position.value + 1);
    synchronize();
    frames.stop();
    last = 0;
    trialSteps = 0;
    frames.start();
  }
  function reset() {
    state.value = createWeaponFirePreviewState(state.value.mode, state.value.speed);
    resetHistory();
    restart();
    draw();
  }
  function runTrial() {
    state.value = startWeaponFireTrial(state.value.mode, state.value.speed);
    resetHistory();
    restart();
    draw();
  }
  const playback = shallowRef({ time: 0, fired: 0, phase: 'idle', spread: 0 });
  function showPlayback() {
    const { time, firingState, beam } = state.value;
    playback.value = {
      time,
      fired: firingState.fired,
      phase: definition.value.beam ? beam.phase : firingState.phase,
      spread: firingState.spread,
    };
  }
  function toggle() {
    state.value = { ...state.value, running: !state.value.running };
    if (state.value.running) restart();
    else {
      frames.stop();
      showPlayback();
    }
  }
  function setView(mode: WeaponViewMode) {
    if (hasWeaponSpec.value) {
      state.value = { ...state.value, mode, trial: null, firingState: { ...state.value.firingState, barrel: 0 } };
      resetHistory();
      draw();
    }
  }
  function startFiring() {
    const paused = !state.value.running;
    startWeaponFirePreview(state.value);
    state.value = { ...state.value };
    resetHistory();
    if (paused) restart();
  }
  function stopFiring() {
    stopWeaponFirePreview(state.value);
    state.value = { ...state.value };
    resetHistory();
  }
  function record(replace = false) {
    if (replace) history.pop();
    history.push({ state: cloneWeaponFirePreviewState(state.value), sources: stateSources(state.value) });
    if (history.length > 120) history.shift();
    position.value = history.length - 1;
    synchronize();
  }
  function resetHistory() {
    history.length = 0;
    record();
    showPlayback();
  }
  function advance(dt: number) {
    const trial = state.value.trial;
    advanceWeaponFirePreview(state.value, definition.value, dt, trial ? () => trialRandom(trial) : Math.random, engines.style);
    if (trial && ++trial.tick === 300) {
      stopWeaponFirePreview(state.value);
      state.value = { ...state.value, running: false, time: 5 };
      frames.stop();
      showPlayback();
    }
    record(dt === 0);
  }
  function step(direction: -1 | 1) {
    frames.stop();
    const next = position.value + direction;
    if (next === history.length) {
      state.value = { ...state.value, running: true };
      advance(1 / 60);
    } else {
      position.value = next;
      state.value = { ...cloneWeaponFirePreviewState(history[next]!.state), speed: state.value.speed };
    }
    state.value = { ...state.value, running: false };
    showPlayback();
    synchronize();
    draw();
  }
  function frame(time: number) {
    if (!last) last = time;
    const dt = ((time - last) / 1000) * state.value.speed;
    last = time;
    if (state.value.trial) {
      // Keep display rate and playback speed independent from the 300 simulated updates.
      trialSteps += dt * 60;
      if (trialSteps < 1) return;
      while (trialSteps >= 1 && state.value.trial) {
        trialSteps--;
        advance(1 / 60);
      }
    } else advance(dt);
    if (state.value.time - playback.value.time >= 0.1) showPlayback();
    draw();
  }
  function draw() {
    const c = canvasRef.value;
    if (!c) return;
    const origin = viewport.center(),
      scale = fitScale * viewport.scale.value,
      point = weaponPointFromCanvas(navigation.last, origin, scale),
      coord = { x: Math.round(point.x * 2) / 2, y: Math.round(point.y * 2) / 2 };
    images.paint((providers) =>
      engines.paint((engineImages) => {
        const color = arr(props.weaponSpec.glowColor, [255, 255, 255, 255]),
          weaponImages = new Map<string, HTMLImageElement>();
        color[3] = color[3]! * weaponGlowLevel(state.value, definition.value);
        const { mode, weaponFrame } = state.value,
          { frames, rate } = definition.value.animation,
          frame = rate > 0 ? Math.floor(weaponFrame % frames) : 0,
          body = mode === 'turret' ? 'turretSprite' : 'hardpointSprite',
          glowKey = mode === 'turret' ? 'turretGlowSprite' : 'hardpointGlowSprite',
          refs = props.resources.weapon;
        for (const key of WEAPON_SPRITE_DRAW_ORDER[mode]) {
          const resource = refs[key === body && frame > 0 && refs[`${body}[1]`] ? `${body}[${frame}]` : key];
          const image = resource && images.image(resource);
          if (image) weaponImages.set(key, image);
        }
        renderWeaponFirePreviewScene(c.getContext('2d')!, {
          base: {
            ...viewport.size(),
            center: origin,
            scale,
            palette: palette.value,
            mirrorY: null,
            cursor: inside
              ? { point: weaponCanvasPoint(coord, origin, scale), label: coord.x.toFixed(1) + ', ' + coord.y.toFixed(1) }
              : null,
          },
          definition: definition.value,
          hasWeaponSpec: hasWeaponSpec.value,
          assets: {
            images: weaponImages,
            weapon: props.weaponSpec,
            mode: state.value.mode,
            scale,
            center: origin,
            glowColor: color,
            glowTint: color[3]! > 0 ? (providers(props.resources.weapon).image(glowKey, color) as HTMLCanvasElement | null) : null,
          },
          projectiles: state.value.projectiles,
          beam: state.value.beam,
          effects: state.value.effects,
          images: providers,
          engineImages,
        });
      }),
    );
  }
  function resize() {
    const rect = previewStageRef.value?.getBoundingClientRect();
    viewport.resize(rect?.width, rect?.height);
    refreshView();
  }
  useWindowShortcuts({ keys: { u: () => setView('turret'), h: () => setView('hardpoint') } });
  onMounted(() => {
    stopDpi = watchCanvasPixelRatio(resize);
    resize();
    fitView();
    window.addEventListener('resize', resize);
    reset();
  });
  onUnmounted(() => {
    history.length = 0;
    navigation.finish();
    stopDpi?.();
    window.removeEventListener('resize', resize);
  });
  watch(
    () => [props.sessionId, props.weaponId],
    () => {
      state.value = createWeaponFirePreviewState(state.value.mode, state.value.speed);
      resetHistory();
      refreshView();
    },
  );
  watch(
    definition,
    () => {
      if (state.value.trial) state.value = { ...state.value, trial: null };
      resetHistory();
      refreshView();
    },
    { flush: 'post' },
  );
  watch(() => [props.weaponSpec.glowColor, props.weaponSpec.renderHints], draw, { flush: 'post' });
  return {
    view: reactive({
      running: computed(() => state.value.running),
      firing: computed(() => state.value.firing),
      trial: computed(() => Boolean(state.value.trial)),
      phaseLabel: computed(() => {
        const labels: Record<string, string> = {
          idle: '待机',
          chargeup: '充能',
          active: '发射',
          burst: '持续发射',
          chargedown: '收束',
          cooldown: '冷却',
        };
        const phase = labels[playback.value.phase];
        return definition.value.beam ? phase : phase + ' · 散布 ' + playback.value.spread.toFixed(2) + '°';
      }),
      speed: computed(() => state.value.speed),
      viewMode,
      canStepBack: computed(() => position.value > 0),
      fitted: viewport.fitted,
      hasWeaponSpec,
      mediaReady: images.ready,
      previewSubtitle: computed(
        () => '武器 ' + props.weaponId + (definition.value.beam ? ' · 光束' : ' · 弹体 ' + str(props.weaponSpec.projectileSpecId)),
      ),
      speedLabel: computed(() => state.value.speed.toFixed(1) + 'x'),
      sourceLabel: computed(() => (props.sourceKind === 'draft' ? '武器规格草稿' : '已保存的武器规格')),
      playbackLabel: computed(
        () => playback.value.time.toFixed(2) + ' 秒' + (definition.value.beam ? '' : ' · 已发射 ' + playback.value.fired + ' 枚'),
      ),
    }),
    actions: {
      runTrial,
      step,
      fitView,
      onDown: navigation.start,
      onUp: navigation.finish,
      onWheel: navigation.wheel,
      onMove: (event: MouseEvent) => {
        inside = true;
        if (!navigation.move(event)) redraw();
      },
      onLeave: () => {
        inside = false;
        navigation.finish();
        redraw();
      },
      reset,
      toggle,
      setView,
      startFiring,
      stopFiring,
      setSpeed: (speed: number) => {
        state.value = { ...state.value, speed };
      },
    },
  };
}
