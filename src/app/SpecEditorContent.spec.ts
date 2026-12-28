import { SPEC_EDITOR_KINDS } from '@/shared/types';
import { installCanvas2DStub } from '@/test/unit/canvas-stub';
import { mount, flushPromises } from '@vue/test-utils';
import { computed, defineComponent, h, ref } from 'vue';
import { NDropdown } from 'naive-ui/es/dropdown';
import ContextMenu from './components/ContextMenu.vue';
import { useWindowShortcuts } from './composables/use-window-shortcuts';
import { closeCurrentWindow } from '@/windows/current.window';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { createFieldInputs, provideFieldInputs } from '@/shared/runtime/field-inputs';
import { initializeSettingsStore } from '@/stores/settings.store';
import { createSettingsFixture } from '@/test/fixtures/settings';
import { editorUiStubs } from '@/test/unit/ui-stubs';
import { createCanvasRecorder } from '@/test/unit/canvas-recorder';
import { normalizeShipSpec } from '@/domain/spec-editor/ship/spec-ship-editing';

import { entityTargetFixture } from '@/test/fixtures/entity-target';
const fileTarget = entityTargetFixture('ship', 'XY');
import type { RowData, SpecEditorKind } from '@/shared/types/index';
import SpecEditorContent from './SpecEditorContent.vue';
import { createSpecProblems } from '@/app/composables/spec-editor/use-spec-problems';

const mocks = vi.hoisted(() => ({
  prepare: vi.fn(),
  openCode: vi.fn(),
  createWindow: vi.fn(),
  requests: vi.fn(),
  kind: 'ship' as SpecEditorKind,
}));
vi.mock('@/app/composables/code-editor/code-save', () => ({ prepareCodeSave: mocks.prepare }));
vi.mock('@/services/code-editor.service', () => ({ openCodeEditor: mocks.openCode }));
vi.mock('@/app/composables/spec-editor/use-spec-editor-window-view-model', () => ({
  useSpecEditorWindowViewModel: () => mocks.createWindow(),
}));
vi.mock('@/app/composables/use-window-close-state', () => ({
  useWindowCloseState: () => null,
  useWindowCloseParticipant: () => ({ install: vi.fn(async () => {}), dispose: vi.fn() }),
}));
vi.mock('@/app/composables/use-app-feedback', () => ({ useAppFeedback: () => ({ error: vi.fn(), warning: vi.fn() }) }));
vi.mock('@/app/composables/spec-editor/use-spec-editor-draft-images', () => ({
  useSpecEditorDraftImages: () => ({ value: ref(null), loading: ref(false), errorText: ref(''), dispose: vi.fn() }),
}));
vi.mock('@/services/spec-ship-editor.service', () => ({ querySpecShipEditorImages: vi.fn(), querySpecShipEditorData: vi.fn() }));
vi.mock('@/services/spec-system-editor.service', () => ({ querySpecSystemEditorData: vi.fn() }));
vi.mock('@/windows/current.window', () => ({ closeCurrentWindow: vi.fn(async () => {}) }));
vi.mock('@/windows/spec-editor.window', () => ({
  openSpecProjectileEditorWindow: vi.fn(async () => {}),
}));
vi.mock('@/windows/window-context.window', () => ({
  useWindowContext: () =>
    computed(() => ({ identity: { sessionId: 's1', modRoot: 'M:/mod', id: 'XY', kind: mocks.kind }, input: { starsectorRoot: null } })),
}));
vi.mock('@/app/composables/use-managed-window-requests', () => ({ useManagedWindowRequests: mocks.requests }));
let wrapper: ReturnType<typeof mount> | null = null;
beforeEach(() => {
  vi.clearAllMocks();
  mocks.kind = 'ship';
  installCanvas2DStub();
  setActivePinia(createPinia());
  initializeSettingsStore(createSettingsFixture());
});
afterEach(() => {
  wrapper?.unmount();
  wrapper = null;
  vi.restoreAllMocks();
});
function setupWindow(initial = true, withMenu = false, realSections = false) {
  const source = normalizeShipSpec({ hullId: 'XY', hullName: 'Initial', center: [0, 0], shieldCenter: [0, 0] });
  const data = ref<{ kind: 'ship'; spec: RowData; target: typeof fileTarget } | null>(
      initial ? { kind: 'ship', target: fileTarget, spec: source } : null,
    ),
    dirty = ref(false),
    loading = ref(!initial);
  const context = ref({ targetKey: 'ship', baselineGeneration: 1, handoff: 'load' as 'load' | 'external' });
  const inputs = createFieldInputs(ref('ship'));
  const vm = {
    problems: createSpecProblems(inputs),
    currentTarget: ref({ id: 'XY', kind: 'ship', sessionId: 's1', modRoot: 'M:/mod' }),
    editorData: data,
    loading,
    contentReady: computed(() => data.value !== null),
    errorText: ref(''),
    weaponForEditor: ref({}),
    draftValue: computed(() => data.value?.spec ?? {}),
    shipSpriteForEditor: ref(''),
    draftDirty: dirty,
    editContext: context,
    draftSaving: ref(false),
    handoffLocked: ref(false),
    canSaveSpec: dirty,
    externalUpdateNotice: ref(''),
    missingEditorText: ref(''),
    initializeEditorWindow: vi.fn(async () => {}),
    waitForSave: vi.fn(async () => true),
    disposeEditorWindow: vi.fn(),
    saveEditorData: vi.fn(),
    resetDraft: vi.fn(),
    loadPendingExternalSpec: vi.fn(),
    updateEditorDraft: (value: RowData) => {
      data.value = { kind: 'ship', target: fileTarget, spec: value };
      dirty.value = true;
    },
  };
  mocks.createWindow.mockImplementation(() => {
    provideFieldInputs(inputs);
    return vm;
  });
  const recording = createCanvasRecorder();
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(recording.ctx);
  const content = withMenu
    ? defineComponent({
        setup() {
          const host = {
            closing: ref(false),
            waitForSaves: () => undefined,
            bindPriorityKeys: (priority: (event: KeyboardEvent) => boolean) => useWindowShortcuts({ priority }),
            feedback: { error: vi.fn() },
          };
          return () => h(ContextMenu, { host }, { default: () => h(SpecEditorContent) });
        },
      })
    : SpecEditorContent;
  wrapper = mount(content, {
    global: {
      stubs: realSections
        ? Object.fromEntries(Object.entries(editorUiStubs).filter(([key]) => !key.toLowerCase().includes('collapse')))
        : editorUiStubs,
    },
    attachTo: document.body,
  });
  return { vm, inputs, recording, source, wrapper };
}
describe('editor window refresh lifetime', () => {
  it('returns the focused hull field to physical source after save preparation', async () => {
    const { wrapper } = setupWindow(true, false, true);
    await flushPromises();
    mocks.prepare.mockResolvedValueOnce(true);
    wrapper.get<HTMLInputElement>('[data-field-path="hullName"] input').element.focus();
    await wrapper.get('[aria-label="在代码编辑器中打开"]').trigger('click');
    await flushPromises();
    const owner = { sessionId: 's1', modRoot: 'M:/mod' };
    expect(mocks.prepare).toHaveBeenCalledExactlyOnceWith(owner, { purpose: 'navigate', paths: [fileTarget.write.path] });
    expect(mocks.openCode).toHaveBeenCalledExactlyOnceWith({
      ...owner,
      files: [],
      configuration: { field: ['hullName'], path: fileTarget.write.path, readOnly: false },
    });
  });
  it('reveals a requested field repeatedly, preserves input and rejects unavailable paths', async () => {
    const { wrapper, vm } = setupWindow(true, false, true);
    await flushPromises();
    for (const scroll of wrapper.findAll('.editor-scroll')) Object.assign(scroll.element, { scrollTo: vi.fn() });
    const reveal = (field: string) => mocks.requests.mock.calls[0]![0]({ kind: 'editor', input: { field } });
    expect(wrapper.find('.n-collapse-item-stub').exists()).toBe(false);
    expect(wrapper.find('.n-collapse-item--active').exists()).toBe(true);
    await reveal('hullName');
    const input = wrapper.get<HTMLInputElement>('[data-field-path="hullName"] input');
    expect(document.activeElement).toBe(input.element);
    await input.setValue('Changed');
    await reveal('width');
    expect(vm.draftDirty.value).toBe(true);
    expect(vm.editorData.value?.spec.hullName).toBe('Changed');
    expect(document.activeElement?.closest('[data-field-path]')?.getAttribute('data-field-path')).toBe('width');
    await reveal('hullName');
    expect(document.activeElement).toBe(wrapper.get('[data-field-path="hullName"] input').element);
    await reveal('hullId');
    expect(document.activeElement?.closest('[data-field-path]')?.getAttribute('data-field-path')).toBe('hullId');
    await expect(reveal('notAField')).rejects.toThrow(/notAField/);
    vm.waitForSave.mockResolvedValueOnce(false);
    await expect(reveal('width')).rejects.toThrow('当前文件尚未保存成功');
  });
  it('keeps the same editor, focus, viewport and working document while refreshing and after external acceptance', async () => {
    const { vm, inputs, recording, wrapper } = setupWindow();
    await flushPromises();
    const canvas = wrapper.get('canvas'),
      originalCanvas = canvas.element;
    await canvas.trigger('mousedown', { button: 2, clientX: 0, clientY: 0 });
    await canvas.trigger('mousemove', { clientX: 20, clientY: 15 });
    await canvas.trigger('mouseup');
    const input = wrapper.findAll('input').find((x) => (x.element as HTMLInputElement).value === 'Initial')!;
    input.element.focus();
    await input.setValue('Edited');
    const originalInput = input.element;
    await flushPromises();
    const latestDraw = recording.ops.findLastIndex((op) => op.op === 'clearRect');
    const markerPosition = recording.ops.slice(latestDraw).find((op) => op.op === 'moveTo')!.args;
    vm.loading.value = true;
    await flushPromises();
    expect(wrapper.get('canvas').element).toBe(originalCanvas);
    expect(wrapper.findAll('input').find((x) => x.element === originalInput)!.element).toBe(document.activeElement);
    expect((originalInput as HTMLInputElement).value).toBe('Edited');
    expect(wrapper.find('.editor-window-status').exists()).toBe(false);
    vm.loading.value = false;
    recording.ops.length = 0;
    inputs.cancel();
    vm.editorData.value = {
      kind: 'ship',
      target: fileTarget,
      spec: normalizeShipSpec({ ...vm.editorData.value!.spec, hullName: 'External' }),
    };
    vm.editContext.value = { targetKey: 'ship', baselineGeneration: 2, handoff: 'external' };
    await flushPromises();
    expect(wrapper.get('canvas').element).toBe(originalCanvas);
    expect(wrapper.findAll('input').some((x) => (x.element as HTMLInputElement).value === 'External')).toBe(true);
    expect(recording.calls('moveTo')[0]!.args).toEqual([7.5, 15.5]);
    expect(markerPosition).toEqual([7.5, 15.5]);
  });
  it('shows loading for the initial read and mounts the editor once content exists', async () => {
    const { vm, source, wrapper } = setupWindow(false);
    expect(wrapper.find('.editor-window-status').text()).toContain('正在加载');
    expect(wrapper.find('canvas').exists()).toBe(false);
    vm.editorData.value = { kind: 'ship', target: fileTarget, spec: source };
    await flushPromises();
    expect(wrapper.find('canvas').exists()).toBe(true);
    const canvas = wrapper.get('canvas').element;
    vm.loading.value = false;
    await flushPromises();
    expect(wrapper.get('canvas').element).toBe(canvas);
  });
});

describe('Spec window Escape', () => {
  it.each(SPEC_EDITOR_KINDS)('closes a %s window through its existing close action', async (kind) => {
    mocks.kind = kind;
    const { wrapper } = setupWindow(false);
    await flushPromises();
    await wrapper.get('.editor-window-app').trigger('keydown', { key: 'Escape' });
    expect(closeCurrentWindow).toHaveBeenCalledOnce();
  });

  it('cancels the active field before allowing Escape to close the window', async () => {
    const { wrapper } = setupWindow();
    await flushPromises();
    const input = wrapper.findAll('input').find((field) => field.element.value === 'Initial')!;
    input.element.focus();
    input.element.value = 'Pending';
    await input.trigger('input');
    await input.trigger('keydown', { key: 'Escape' });
    expect(input.element.value).toBe('Initial');
    expect(closeCurrentWindow).not.toHaveBeenCalled();
    await wrapper.get('canvas').trigger('keydown', { key: 'Escape', isComposing: true });
    expect(closeCurrentWindow).not.toHaveBeenCalled();
    await wrapper.get('canvas').trigger('keydown', { key: 'Escape' });
    expect(closeCurrentWindow).toHaveBeenCalledOnce();
  });

  it('dismisses the window menu before closing the Spec window', async () => {
    const { wrapper } = setupWindow(true, true);
    await flushPromises();
    const surface = wrapper.get('.editor-window-app');
    await surface.trigger('contextmenu', { button: 2 });
    await flushPromises();
    expect(wrapper.findComponent(NDropdown).exists()).toBe(true);
    await surface.trigger('keydown', { key: 'Escape' });
    await flushPromises();
    expect(wrapper.findComponent(NDropdown).exists()).toBe(false);
    expect(closeCurrentWindow).not.toHaveBeenCalled();
    await surface.trigger('keydown', { key: 'Escape' });
    expect(closeCurrentWindow).toHaveBeenCalledOnce();
  });
});
