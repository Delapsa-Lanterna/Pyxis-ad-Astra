import { createFieldInputs, provideFieldInputs } from '@/shared/runtime/field-inputs';
import { deepClone } from '@/shared/lib/starsector';
import { createPinia, setActivePinia } from 'pinia';
import { mount, flushPromises } from '@vue/test-utils';
import { defineComponent, h, nextTick, ref, shallowRef, type Ref } from 'vue';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { useCanvasEditor } from './use-canvas-editor';
import { createCanvasRuntime } from './use-canvas-runtime';
import { useEditorDocument } from '@/app/composables/editors/use-editor-document';
import { useCanvasViewport } from './use-canvas-viewport';
import { beginEditorCollapseLeave, finishEditorCollapseLeave } from '@/app/components/editors/common/editor-collapse';
import type { EditContext, RowData } from '@/shared/types';
import { installCanvas2DStub } from '@/test/unit/canvas-stub';
import { initializeSettingsStore } from '@/stores/settings.store';
import { createSettingsFixture } from '@/test/fixtures/settings';

vi.mock('@/app/composables/use-app-feedback', () => ({ useAppFeedback: () => ({ error: vi.fn() }) }));

function mountCanvas(withInspector = false) {
  setActivePinia(createPinia());
  initializeSettingsStore(createSettingsFixture());
  installCanvas2DStub();
  let value!: Ref<RowData>;
  const source = ref<RowData>({ x: 0 }),
    context = ref<EditContext | null>({ targetKey: 'one', baselineGeneration: 1, handoff: 'load' });
  const inputs = createFieldInputs(ref('one')),
    state = createCanvasRuntime<null>();
  const viewport = useCanvasViewport(shallowRef(null), 1, 10);
  const windowRef = shallowRef<HTMLElement | null>(null),
    expandedSections = ref<string[]>([]);
  let editor!: ReturnType<typeof useCanvasEditor<null>>;
  let document!: ReturnType<typeof useEditorDocument>;
  const onDraftMutated = vi.fn((draft: RowData) => {
    source.value = deepClone(draft);
  });
  const target = { kind: 'slot', i: 0, distance: 0 };
  const hooks: Parameters<typeof useCanvasEditor<null>>[0]['hooks'] = {
    targets: () => [target],
    radius: () => 5,
    deleteSelected: () => {},
    shortcuts: {},
    moveTarget: () => {
      const x = Number(value.value.x);
      return (dx) => {
        value.value.x = x + dx;
      };
    },
    inspector: () => null,
    previewTakesOver: () => false,
    preview: () => null,
    draw: vi.fn(),
    begin: () => ({
      kind: 'slot',
      update: (input) => {
        value.value.x = input.point.x;
        if (state.mirrorMode.value) value.value.y = -input.point.x;
      },
    }),
  };
  const surface = defineComponent({
    setup() {
      document = useEditorDocument({
        source: () => source.value,
        normalize: (next) => next,
        context,
        publish: onDraftMutated,
        historyLimit: ref(250),
        draw: hooks.draw,
        reset: () => editor.reset(),
      });
      value = document.value;
      editor = useCanvasEditor({
        document,
        stageRef: shallowRef(null),
        windowRef,
        expandedSections,
        viewport,
        state,
        hooks,
      });
      return () =>
        h('section', { ref: withInspector ? windowRef : undefined, tabindex: 0 }, [
          h(
            'div',
            { class: 'editor-scroll' },
            expandedSections.value.map((name) => h('div', { 'data-edit': name })),
          ),
          h('input', {
            value: value.value.x,
            onFocusin: document.beginField,
            onFocusout: document.fieldBlur,
            onKeyup: document.fieldKey,
            onInput: (event: Event) =>
              document.change((draft) => {
                draft.x = Number((event.target as HTMLInputElement).value);
              }),
          }),
          h('canvas', { onMousedown: editor.onDown, onMousemove: editor.onMove, onMouseup: editor.onUp, onMouseleave: editor.onLeave }),
        ]);
    },
  });
  const wrapper = mount(
    {
      setup() {
        provideFieldInputs(inputs);
        return () => h(surface);
      },
    },
    { attachTo: window.document.body },
  );
  return { wrapper, onDraftMutated, value, source, context, inputs, state, editor, document, hooks, viewport, expandedSections };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('explicit inspector locking', () => {
  function openInspector() {
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
      queueMicrotask(() => callback(0));
      return 1;
    });
    const fixture = mountCanvas(true);
    fixture.hooks.inspector = () => ({
      section: `slot-${fixture.state.selected.value}`,
      selector: `[data-edit="slot-${fixture.state.selected.value}"]`,
      lock: fixture.state.target.value,
    });
    const scroll = fixture.wrapper.get('.editor-scroll').element;
    const scrollTo = vi.fn();
    const group = window.document.createElement('div');
    group.className = 'editor-collapse';
    const content = window.document.createElement('div');
    content.className = 'n-collapse-item__content-wrapper';
    group.append(content);
    scroll.append(group);
    Object.assign(scroll, { scrollTo });
    return { ...fixture, content, scrollTo, query: vi.spyOn(scroll, 'querySelector') };
  }

  it.each([
    ['visible', 80, 160, 100],
    ['below', 250, 310, 180],
    ['above', -10, 50, 36],
    ['top edge', 54, 130, 100],
    ['bottom edge', 140, 230, 100],
    ['tall covering', 20, 270, 100],
    ['tall below', 100, 420, 146],
    ['tall above', -200, 120, -10],
    ['fills viewport', 54, 230, 100],
  ] as const)('locks with T at the nearest %s position, preserves focus and repeats the reveal', async (_case, top, bottom, expected) => {
    const { wrapper, state, expandedSections, scrollTo, query } = openInspector();
    const scroll = wrapper.get<HTMLElement>('.editor-scroll').element;
    Object.defineProperties(scroll, { clientTop: { value: 2 }, clientHeight: { value: 200 } });
    scroll.scrollTop = 100;
    vi.spyOn(scroll, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 40, 300, 204));
    const target = window.document.createElement('div');
    vi.spyOn(target, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, top, 100, bottom - top));
    query.mockReturnValue(target);
    await flushPromises();
    await wrapper.get('canvas').trigger('mousemove', { clientX: 0 });
    expect(scrollTo).not.toHaveBeenCalled();
    const focused = window.document.activeElement;
    await wrapper.get('section').trigger('keydown', { key: 't' });
    await flushPromises();
    expect(state.inspectorLock.value).toEqual({ kind: 'slot', i: 0 });
    expect(expandedSections.value).toEqual(['slot-0']);
    expect(query).toHaveBeenCalledWith('[data-edit="slot-0"]');
    expect(scrollTo).toHaveBeenLastCalledWith({ left: 0, top: expected, behavior: 'smooth' });
    expect(window.document.activeElement).toBe(focused);
    await wrapper.get('section').trigger('keydown', { key: 't' });
    await flushPromises();
    expect(scrollTo).toHaveBeenCalledTimes(2);
    wrapper.unmount();
  });

  it('retains invalid input and its target until a lock can commit', async () => {
    const { wrapper, editor, inputs, state, scrollTo } = openInspector();
    state.select({ kind: 'slot', i: 0 }, true);
    const dirty = ref(true),
      select = vi.fn(() => state.select({ kind: 'slot', i: 1 }, true));
    inputs.register({ key: 'raw', label: 'Raw', dirty, commit: () => 'Incomplete', cancel: vi.fn(), focus: vi.fn() });
    await editor.revealInspector(select);
    await flushPromises();
    expect(select).not.toHaveBeenCalled();
    expect(dirty.value).toBe(true);
    expect(state.inspectorLock.value).toEqual({ kind: 'slot', i: 0 });
    expect(scrollTo).not.toHaveBeenCalled();
    dirty.value = false;
    await editor.revealInspector(select);
    await flushPromises();
    expect(state.inspectorLock.value).toEqual({ kind: 'slot', i: 1 });
    expect(scrollTo).toHaveBeenCalledOnce();
    wrapper.unmount();
  });

  it('accepts only the newest lock while input finalization is pending', async () => {
    const { wrapper, editor, inputs, state, scrollTo } = openInspector();
    let finish!: () => void;
    const pending = new Promise<void>((resolve) => {
      finish = resolve;
    });
    inputs.registerFinalizer(() => pending);
    const first = vi.fn(() => state.select({ kind: 'slot', i: 0 }, true));
    const initial = editor.revealInspector(first);
    const latest = editor.revealInspector(() => state.select({ kind: 'slot', i: 1 }, true));
    finish();
    await Promise.all([initial, latest]);
    await flushPromises();
    expect(first).not.toHaveBeenCalled();
    expect(state.inspectorLock.value).toEqual({ kind: 'slot', i: 1 });
    expect(scrollTo).toHaveBeenCalledOnce();
    wrapper.unmount();
  });

  it.each(['mode', 'unmount'])('ends cancelled reveal startup on %s before scheduling another frame', async (boundary) => {
    const { wrapper, editor, state, scrollTo } = openInspector();
    let frame!: FrameRequestCallback;
    const schedule = vi.fn((callback: FrameRequestCallback) => {
      frame = callback;
      return 1;
    });
    vi.stubGlobal('requestAnimationFrame', schedule);
    await editor.revealInspector(() => state.select({ kind: 'slot', i: 0 }, true));
    await flushPromises();
    if (boundary === 'mode') editor.cancelInspectorReveal();
    else wrapper.unmount();
    frame(0);
    await flushPromises();
    expect(schedule).toHaveBeenCalledOnce();
    expect(scrollTo).not.toHaveBeenCalled();
    if (boundary !== 'unmount') wrapper.unmount();
  });

  it.each(['latest', 'mode', 'reset', 'baseline', 'unmount'])(
    'waits for collapse completion and revokes pending work on %s',
    async (boundary) => {
      const { wrapper, editor, state, context, content, scrollTo, query } = openInspector();
      beginEditorCollapseLeave(content);
      await editor.revealInspector(() => state.select({ kind: 'slot', i: 0 }, true));
      await flushPromises();
      expect(scrollTo).not.toHaveBeenCalled();
      if (boundary === 'latest') await editor.revealInspector(() => state.select({ kind: 'slot', i: 1 }, true));
      if (boundary === 'mode') editor.cancelInspectorReveal();
      if (boundary === 'reset') editor.reset();
      if (boundary === 'baseline') context.value = { targetKey: 'one', baselineGeneration: 2, handoff: 'external' };
      if (boundary === 'unmount') wrapper.unmount();
      await flushPromises();
      finishEditorCollapseLeave(content);
      await flushPromises();
      if (boundary === 'latest') {
        expect(query).toHaveBeenCalledExactlyOnceWith('[data-edit="slot-1"]');
        expect(scrollTo).toHaveBeenCalledOnce();
      } else expect(scrollTo).not.toHaveBeenCalled();
      if (boundary !== 'unmount') wrapper.unmount();
    },
  );
});

describe('keyboard movement', () => {
  it.each(['release', 'blur', 'save'] as const)('commits repeated deltas in one history step at %s', async (boundary) => {
    const { wrapper, state, document, value, inputs, onDraftMutated } = mountCanvas();
    onTestFinished(() => wrapper.unmount());
    state.select({ kind: 'slot', i: 0 });
    const canvas = wrapper.get('canvas');
    await canvas.trigger('keydown', { key: 'ArrowRight' });
    await flushPromises();
    expect(value.value.x).toBe(0.5);
    await canvas.trigger('keydown', { key: 'ArrowRight', repeat: true });
    await canvas.trigger('keydown', { key: 'ArrowRight', repeat: true, shiftKey: true });
    expect(value.value.x).toBe(6);
    expect(onDraftMutated).not.toHaveBeenCalled();
    if (boundary === 'blur') window.dispatchEvent(new Event('blur'));
    else if (boundary === 'save') await inputs.commit();
    else await canvas.trigger('keyup', { key: 'ArrowRight' });
    await canvas.trigger('keyup', { key: 'ArrowRight' });
    await flushPromises();
    expect(onDraftMutated).toHaveBeenCalledOnce();
    expect(value.value.x).toBe(6);
    await document.undo();
    expect(value.value.x).toBe(0);
    await document.redo();
    expect(value.value.x).toBe(6);
  });
  it('leaves an input alone and retains a short key tap until the action can start', async () => {
    const { wrapper, state, onDraftMutated, value } = mountCanvas();
    onTestFinished(() => wrapper.unmount());
    state.select({ kind: 'slot', i: 0 });
    await wrapper.get('input').trigger('keydown', { key: 'ArrowRight' });
    expect(value.value.x).toBe(0);
    const canvas = wrapper.get('canvas');
    canvas.element.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }));
    canvas.element.dispatchEvent(new KeyboardEvent('keyup', { key: 'ArrowLeft', bubbles: true }));
    await flushPromises();
    expect(onDraftMutated).toHaveBeenCalledOnce();
    expect(value.value.x).toBe(-0.5);
  });
  it('returns to hover and selection after pending input cancels an action', async () => {
    const { wrapper, state, inputs, onDraftMutated, hooks } = mountCanvas();
    onTestFinished(() => wrapper.unmount());
    const preview = vi.spyOn(hooks, 'preview');
    const release = inputs.registerFinalizer(() => false);
    const canvas = wrapper.get('canvas');
    await canvas.trigger('mousedown', { button: 0, clientX: 7 });
    await flushPromises();
    release();
    await canvas.trigger('mousemove', { clientX: 4 });
    expect(preview).toHaveBeenCalledOnce();
    expect(state.selected.value).toBe(0);
    expect(onDraftMutated).not.toHaveBeenCalled();
  });
});
describe('canvas pointer completion', () => {
  it('anchors Spec wheel navigation at the pointer without publishing a draft', () => {
    const { wrapper, editor, viewport, onDraftMutated } = mountCanvas();
    viewport.panBy(20, -10);
    const point = viewport.fromCanvas('ship', 80, 100);
    editor.onWheel(new WheelEvent('wheel', { deltaY: -1, clientX: 80, clientY: 100 }));
    const projected = viewport.toCanvas('ship', point.x, point.y);
    expect(projected.x).toBeCloseTo(80);
    expect(projected.y).toBeCloseTo(100);
    expect(onDraftMutated).not.toHaveBeenCalled();
    wrapper.unmount();
  });
  it.each(['mouseup', 'mouseleave'])('commits a drag once on %s', async (boundary) => {
    const { wrapper, onDraftMutated } = mountCanvas();
    const canvas = wrapper.find('canvas');
    await canvas.trigger('mousedown', { button: 0, offsetX: 0, offsetY: 0 });
    await canvas.trigger('mousemove', { clientX: 10, clientY: 0 });
    expect(onDraftMutated).not.toHaveBeenCalled();
    await canvas.trigger(boundary);
    expect(onDraftMutated).toHaveBeenCalledExactlyOnceWith({ x: 10 });
    await canvas.trigger('mouseup');
    await canvas.trigger('mouseleave');
    expect(onDraftMutated).toHaveBeenCalledTimes(1);
    wrapper.unmount();
  });

  it.each(['blur', 'pointercancel'])('resumes pointer previews after %s without publishing a draft', async (boundary) => {
    const { wrapper, viewport, hooks, onDraftMutated } = mountCanvas();
    onTestFinished(() => wrapper.unmount());
    const preview = vi.spyOn(hooks, 'preview');
    const canvas = wrapper.get('canvas');
    await canvas.trigger('mousedown', { button: 2, clientX: 10, clientY: 20 });
    await canvas.trigger('mousemove', { buttons: 2, clientX: 15, clientY: 25 });
    expect(viewport.pan.value).toEqual({ x: 5, y: 5 });
    window.dispatchEvent(new Event(boundary));
    await canvas.trigger('mousemove', { buttons: 0, clientX: 30, clientY: 40 });
    expect(viewport.pan.value).toEqual({ x: 5, y: 5 });
    preview.mockClear();
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Shift', shiftKey: true }));
    expect(preview).toHaveBeenCalledOnce();
    expect(onDraftMutated).not.toHaveBeenCalled();
  });

  it('releases active navigation listeners when its canvas unmounts', async () => {
    const { wrapper } = mountCanvas();
    onTestFinished(() => wrapper.unmount());
    const remove = vi.spyOn(window, 'removeEventListener');
    onTestFinished(() => remove.mockRestore());
    await wrapper.get('canvas').trigger('mousedown', { button: 2 });
    wrapper.unmount();
    expect(remove.mock.calls.filter(([type]) => type === 'blur' || type === 'pointercancel')).toHaveLength(2);
  });

  it('replaces a pending left-button action with right-button navigation', async () => {
    const { wrapper, inputs, editor, hooks } = mountCanvas();
    onTestFinished(() => wrapper.unmount());
    let finish!: () => void;
    const pending = new Promise<void>((resolve) => {
      finish = resolve;
    });
    onTestFinished(async () => {
      finish();
      await flushPromises();
    });
    inputs.registerFinalizer(() => pending);
    const begin = vi.spyOn(hooks, 'begin');
    editor.onDown(new MouseEvent('mousedown', { button: 0 }));
    editor.onDown(new MouseEvent('mousedown', { button: 2 }));
    finish();
    await flushPromises();
    expect(begin).not.toHaveBeenCalled();
    editor.onUp();
  });

  it('keeps view-only panning outside the draft history', async () => {
    const { wrapper, onDraftMutated } = mountCanvas();
    const canvas = wrapper.find('canvas');
    await canvas.trigger('mousedown', { button: 2 });
    await canvas.trigger('mousemove', { offsetX: 10, offsetY: 0 });
    await canvas.trigger('mouseleave');
    expect(onDraftMutated).not.toHaveBeenCalled();
    wrapper.unmount();
  });
});

describe('canvas action and history lifecycle', () => {
  it('keeps pending input attached to its selection while the pointer moves', async () => {
    const { wrapper, inputs, state } = mountCanvas();
    const pending = ref(true);
    inputs.register({ key: 'number', label: 'Number', dirty: pending, commit: () => 'Incomplete', cancel: () => {}, focus: () => {} });
    state.select({ kind: 'slot', i: 1 });
    await wrapper.get('canvas').trigger('mousemove', { clientX: 5 });
    expect(state.selected.value).toBe(1);
    pending.value = false;
    await wrapper.get('canvas').trigger('mousemove', { clientX: 5 });
    expect(state.selected.value).toBe(0);
    wrapper.unmount();
  });
  it('preserves asynchronous action acceptance across saving and revokes it on baseline handoff and release', async () => {
    const { wrapper, document, context } = mountCanvas();
    const accepts = document.captureActionContext();
    context.value = { targetKey: 'renamed', baselineGeneration: 2, handoff: 'save' };
    await nextTick();
    expect(accepts()).toBe(true);
    context.value = { targetKey: 'renamed', baselineGeneration: 3, handoff: 'external' };
    await nextTick();
    expect(accepts()).toBe(false);
    const current = document.captureActionContext();
    wrapper.unmount();
    expect(current()).toBe(false);
  });
  it('groups continuous inspector typing, alternates with pointer history and retains history after local save', async () => {
    const { wrapper, document, value, context } = mountCanvas();
    const input = wrapper.get('input');
    input.element.focus();
    await input.setValue('1');
    await input.setValue('2');
    await input.trigger('keyup', { key: 'Enter' });
    expect(value.value.x).toBe(2);
    input.element.blur();
    const canvas = wrapper.get('canvas');
    await canvas.trigger('mousedown', { button: 0, clientX: 3 });
    await canvas.trigger('mouseup');
    await nextTick();
    expect(value.value.x).toBe(3);
    context.value = { targetKey: 'one', baselineGeneration: 2, handoff: 'save' };
    await nextTick();
    await document.undo();
    expect(value.value.x).toBe(2);
    await document.undo();
    expect(value.value.x).toBe(0);
    await document.redo();
    expect(value.value.x).toBe(2);
    wrapper.unmount();
  });
  it('finishes dragging at save capture and records mirror mutation once', async () => {
    const { wrapper, editor, document, value, inputs, state } = mountCanvas();
    state.toggleMirror();
    const canvas = wrapper.get('canvas');
    await canvas.trigger('mousedown', { button: 0, clientX: 5 });
    await nextTick();
    expect(editor.dragKind.value).toBe('slot');
    await inputs.commit();
    const submitted = deepClone(value.value);
    expect(submitted.x).toBe(5);
    expect(submitted.y).toBe(-5);
    expect(editor.dragKind.value).toBeNull();
    await canvas.trigger('mousemove', { offsetX: 8 });
    await canvas.trigger('mouseup');
    await document.undo();
    expect(value.value.x).toBe(0);
    await document.redo();
    expect(value.value.x).toBe(5);
    wrapper.unmount();
  });
  it('validates pending raw input before an action finalizer records history', async () => {
    const { wrapper, document, value, inputs } = mountCanvas();
    const input = wrapper.get('input');
    input.element.focus();
    await input.setValue('2');
    const pending = ref(true);
    const release = inputs.register({
      key: 'raw',
      label: 'Raw',
      dirty: pending,
      commit: () => 'Incomplete',
      cancel: () => {},
      focus: () => {},
    });
    await expect(inputs.commit()).rejects.toMatchObject({ action: 'commit-field-inputs' });
    release();
    await inputs.commit();
    await document.undo();
    expect(value.value.x).toBe(0);
    wrapper.unmount();
  });
  it('clears selection, preview and both history stacks on an external baseline', async () => {
    const { wrapper, editor, document, value, source, context, state } = mountCanvas();
    await document.command((draft) => {
      draft.x = 5;
    });
    state.select({ kind: 'slot', i: 0 });
    source.value = { x: 90 };
    context.value = { targetKey: 'one', baselineGeneration: 2, handoff: 'external' };
    await nextTick();
    expect(value.value.x).toBe(90);
    expect(state.selected.value).toBeNull();
    expect(editor.dragKind.value).toBeNull();
    await document.undo();
    await document.redo();
    expect(value.value.x).toBe(90);
    wrapper.unmount();
  });
  it('completes a short pointer action released while inputs are committing', async () => {
    const { wrapper, value, inputs, document, onDraftMutated } = mountCanvas();
    const raw = ref(true);
    inputs.register({
      key: 'raw',
      label: 'Raw',
      dirty: raw,
      commit: () => {
        raw.value = false;
        return null;
      },
      cancel: () => {},
      focus: () => {},
    });
    const canvas = wrapper.get('canvas');
    canvas.element.dispatchEvent(new MouseEvent('mousedown', { button: 0, clientX: 4 }));
    canvas.element.dispatchEvent(new MouseEvent('mouseup', { button: 0 }));
    await nextTick();
    await nextTick();
    await nextTick();
    expect(value.value.x).toBe(4);
    expect(onDraftMutated).toHaveBeenCalledOnce();
    await document.undo();
    expect(value.value.x).toBe(0);
    wrapper.unmount();
  });
});
