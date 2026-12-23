import { computed, nextTick, onMounted, onUnmounted, shallowRef, ref, type Ref, type ShallowRef } from 'vue';
import type { EditorTarget, CanvasTarget, CanvasInput } from '@/domain/editors/editor-types';
import type { CanvasRuntime } from './use-canvas-runtime';
import type { CanvasViewport } from './use-canvas-viewport';
import type { useEditorDocument } from '@/app/composables/editors/use-editor-document';
import { useAppFeedback } from '@/app/composables/use-app-feedback';
import { useFieldInputs } from '@/shared/runtime/field-inputs';
import { useWindowShortcuts } from '@/app/composables/use-window-shortcuts';
import { watchCanvasPixelRatio } from './use-canvas-surface';
import { useCanvasSelection } from './use-canvas-selection';
import { useCanvasNavigation } from './use-canvas-navigation';
import { scrollEditorTarget } from '@/app/components/editors/common/editor-collapse';

export interface CanvasPick {
  byIdentity(identity: EditorTarget | null): CanvasTarget | null;
  byPointer(x: number, y: number): CanvasTarget | null;
}
export interface CanvasInspectorReveal {
  section: string;
  selector: string;
  lock: EditorTarget | null;
}
export interface CanvasGesture {
  kind: string;
  update(input: CanvasInput): void;
}
type KeyMove = {
  kind: 'keys';
  key: string;
  distance: number;
  ended: boolean;
  move: ((dx: number, dy: number) => void) | null;
};
type CanvasPhase =
  | KeyMove
  | { kind: 'idle' }
  | { kind: 'waiting'; input: CanvasInput; latest: CanvasInput; ended: boolean }
  | { kind: 'gesture'; gesture: CanvasGesture };
export function useCanvasEditor<TPreview>(options: {
  document: ReturnType<typeof useEditorDocument>;
  stageRef: Readonly<ShallowRef<HTMLElement | null>>;
  windowRef: Readonly<ShallowRef<HTMLElement | null>>;
  expandedSections: Ref<(string | number)[]>;
  viewport: CanvasViewport;
  state: CanvasRuntime<TPreview>;
  hooks: {
    targets(x: number, y: number): CanvasTarget[];
    radius(target: CanvasTarget): number;
    begin(input: CanvasInput, pick: CanvasPick): CanvasGesture | null;
    preview(input: CanvasInput): TPreview | null;
    previewTakesOver(input: CanvasInput): boolean;
    deleteSelected(): void;
    moveTarget(target: EditorTarget): ((dx: number, dy: number) => void) | null;
    shortcuts: Record<string, () => void>;
    inspector(): CanvasInspectorReveal | null;
    draw(): void;
  };
}) {
  const { document, state, hooks, viewport, stageRef, windowRef, expandedSections } = options;
  const inputs = useFieldInputs();
  const feedback = useAppFeedback();
  const phase = shallowRef<CanvasPhase>({ kind: 'idle' });
  const inside = ref(false);
  let revealRevision = 0;
  const navigation = useCanvasNavigation(viewport, hooks.draw, 'pointer');
  const selection = useCanvasSelection(state, hooks.targets, hooks.radius);
  const pointerInput = (event: MouseEvent): CanvasInput => ({
    point: { x: event.offsetX, y: event.offsetY },
    shiftKey: event.shiftKey,
    ctrlKey: event.ctrlKey,
    altKey: event.altKey,
  });
  const pick: CanvasPick = {
    byIdentity: (identity) => selection.byIdentity(identity, navigation.last.x, navigation.last.y),
    byPointer: selection.byPointer,
  };
  function idle() {
    if (phase.value.kind === 'keys') window.removeEventListener('blur', finishKeys);
    phase.value = { kind: 'idle' };
    state.setPreview(null);
    navigation.finish();
  }
  function start(input: CanvasInput) {
    document.beginGesture(idle);
    const gesture = hooks.begin(input, pick);
    state.setPreview(null);
    if (gesture) {
      phase.value = { kind: 'gesture', gesture };
      gesture.update(input);
    } else document.finish(false);
    hooks.draw();
    return gesture;
  }
  function onDown(event: MouseEvent) {
    finishKeys();
    if (phase.value.kind === 'keys') idle();
    if (event.button === 2 && phase.value.kind === 'gesture') document.finish();
    if (navigation.start(event)) {
      phase.value = { kind: 'idle' };
      return;
    }
    if (event.button !== 0) return;
    const input = pointerInput(event);
    const request: Extract<CanvasPhase, { kind: 'waiting' }> = { kind: 'waiting', input, latest: input, ended: false };
    const pending = inputs?.commit();
    if (!pending) {
      start(input);
      return;
    }
    phase.value = request;
    void pending
      .then((accepted) => {
        if (phase.value !== request) return;
        if (!accepted) {
          idle();
          return;
        }
        const gesture = start(request.input);
        if (request.latest !== request.input) gesture?.update(request.latest);
        if (request.ended) document.finish();
        hooks.draw();
      })
      .catch((error: unknown) => {
        if (phase.value !== request) return;
        idle();
        feedback.error(error);
      });
  }
  function onMove(event: MouseEvent) {
    const input = pointerInput(event);
    if (phase.value.kind === 'waiting') {
      phase.value.latest = input;
      return;
    }
    inside.value = true;
    if (navigation.move(event) || phase.value.kind === 'keys') return;
    if (phase.value.kind === 'gesture') phase.value.gesture.update(input);
    else {
      state.setPreview(hooks.preview(input));
      if (!hooks.previewTakesOver(input) && !document.editingField.value) {
        const target = selection.nearest(input.point.x, input.point.y);
        if (target) selection.select(target);
        else selection.clear();
      }
    }
    hooks.draw();
  }
  function finishPointer() {
    if (phase.value.kind === 'waiting') phase.value.ended = true;
    else if (phase.value.kind === 'gesture') document.finish();
    navigation.finish();
    state.setPreview(null);
  }
  function onUp() {
    finishPointer();
    hooks.draw();
  }
  function onLeave() {
    finishPointer();
    inside.value = false;
    state.leave();
    hooks.draw();
  }
  function finishKeys() {
    const current = phase.value;
    if (current.kind !== 'keys') return;
    current.ended = true;
    if (current.move) document.finish();
  }
  function nudge(event: KeyboardEvent) {
    // Use model units independent of canvas zoom. A held key is a single document gesture.
    const key = event.key;
    const step = event.shiftKey ? 5 : 0.5;
    const current = phase.value;
    const update = (request: KeyMove) => {
      const { distance } = request;
      request.move!(
        key === 'ArrowLeft' ? -distance : key === 'ArrowRight' ? distance : 0,
        key === 'ArrowDown' ? -distance : key === 'ArrowUp' ? distance : 0,
      );
      if (request.ended) document.finish();
      else hooks.draw();
    };
    if (current.kind === 'keys' && current.key === key && event.repeat) {
      current.distance += step;
      if (current.move) update(current);
      return;
    }
    if (event.repeat) return;
    finishKeys();
    if (phase.value.kind === 'keys') idle();
    const target = state.target.value!;
    const request: KeyMove = { kind: 'keys', key, distance: step, ended: false, move: null };
    phase.value = request;
    window.addEventListener('blur', finishKeys);
    const accepts = document.captureActionContext();
    const start = () => {
      if (phase.value !== request) return;
      if (!accepts() || state.target.value !== target) {
        idle();
        return;
      }
      request.move = hooks.moveTarget(target);
      if (!request.move) {
        idle();
        return;
      }
      document.beginGesture(idle);
      state.setPreview(null);
      update(request);
    };
    const pending = inputs?.commit();
    if (!pending) start();
    else
      void pending
        .then((accepted) => {
          if (phase.value !== request) return;
          if (accepted) start();
          else idle();
        })
        .catch((error: unknown) => {
          if (phase.value !== request) return;
          idle();
          feedback.error(error);
        });
  }
  function modifiers(event: KeyboardEvent) {
    if (event.type === 'keyup' && phase.value.kind === 'keys' && phase.value.key === event.key) finishKeys();
    if (!['Shift', 'Control', 'Alt'].includes(event.key) || !inside.value || phase.value.kind !== 'idle' || navigation.panning.value)
      return;
    state.setPreview(
      hooks.preview({ point: { ...navigation.last }, shiftKey: event.shiftKey, ctrlKey: event.ctrlKey, altKey: event.altKey }),
    );
    hooks.draw();
  }
  function resize() {
    const rect = stageRef.value?.getBoundingClientRect();
    if (viewport.resize(rect?.width, rect?.height)) hooks.draw();
  }
  function cancelInspectorReveal() {
    revealRevision++;
  }
  function revealInspector(select?: () => void) {
    const revision = ++revealRevision;
    const accepts = document.captureActionContext();
    return document.run(() => {
      if (revision !== revealRevision || !accepts()) return;
      select?.();
      const reveal = hooks.inspector();
      if (!reveal) return;
      if (reveal.lock) state.select(reveal.lock, true);
      expandedSections.value = [reveal.section];
      void scrollEditorTarget(windowRef.value!, [reveal.selector], () => revision === revealRevision && accepts()).catch((error: unknown) =>
        feedback.error(error),
      );
    });
  }
  function reset() {
    cancelInspectorReveal();
    idle();
    state.reset();
  }

  useWindowShortcuts({
    commands: { undo: () => void document.undo(), redo: () => void document.redo() },
    keyScope: (event) =>
      !event.key.startsWith('Arrow') ||
      Boolean(
        state.target.value &&
        !navigation.panning.value &&
        (phase.value.kind === 'idle' || phase.value.kind === 'keys') &&
        !(event.target instanceof HTMLElement && event.target.closest('[role=combobox],[role=listbox],[role=slider]')),
      ),
    keys: {
      arrowright: nudge,
      arrowleft: nudge,
      arrowup: nudge,
      arrowdown: nudge,
      ' ': () =>
        void document.run(() => {
          state.toggleMirror();
          hooks.draw();
        }),
      backspace: hooks.deleteSelected,
      t: () => void revealInspector(),
      ...hooks.shortcuts,
    },
  });
  let stopDpi: () => void;
  onMounted(() => {
    stopDpi = watchCanvasPixelRatio(resize);
    window.addEventListener('resize', resize);
    window.addEventListener('keydown', modifiers);
    window.addEventListener('keyup', modifiers);
    void nextTick(() => {
      windowRef.value?.focus({ preventScroll: true });
      resize();
    });
  });
  onUnmounted(() => {
    reset();
    stopDpi?.();
    window.removeEventListener('resize', resize);
    window.removeEventListener('keydown', modifiers);
    window.removeEventListener('keyup', modifiers);
  });
  return {
    onDown,
    onMove,
    onUp,
    onLeave,
    onWheel: navigation.wheel,
    onExpandedSectionsUpdate: () => {
      cancelInspectorReveal();
      state.lock(null);
    },
    revealInspector,
    cancelInspectorReveal,
    reset,
    pointerState: (): Readonly<{ inside: boolean; x: number; y: number }> => ({ inside: inside.value, ...navigation.last }),
    dragKind: computed(() => (phase.value.kind === 'gesture' ? phase.value.gesture.kind : null)),
  };
}
