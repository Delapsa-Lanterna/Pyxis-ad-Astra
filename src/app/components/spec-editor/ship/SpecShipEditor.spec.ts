import { NModal } from 'naive-ui/es/modal';
import { NInput } from 'naive-ui/es/input';
import SchemaReferenceInput from '@/app/components/field-editor/SchemaReferenceInput.vue';
import { mount, flushPromises } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { describe, it, expect, vi, beforeEach, afterEach, onTestFinished } from 'vitest';
import { initializeSettingsStore } from '@/stores/settings.store';
import { createSettingsFixture } from '@/test/fixtures/settings';
import { installCanvas2DStub } from '@/test/unit/canvas-stub';
import { editorUiStubs, nSelect } from '@/test/unit/ui-stubs';
import { h, ref } from 'vue';
import { createFieldInputs, provideFieldInputs, type FieldInputs } from '@/shared/runtime/field-inputs';
import type { SpecShipEditorProps } from '@/app/composables/spec-editor/ship/use-spec-ship-editor-view-model';
import type { RowData } from '@/shared/types/index';
import SpecShipEditor from './SpecShipEditor.vue';
import EditorCollapse from '@/app/components/editors/common/EditorCollapse.vue';
import * as canvasScene from '@/app/renderers/editors/canvas-scene';
vi.mock('@/services/engine-assets.service', () => ({
  queryEngineRenderAssets: async () => ({ styles: { fixture_engine: {} }, versions: [], resources: {} }),
  hasEngineAssetsInvalidation: () => false,
}));
vi.mock('@/app/composables/use-core-assets', () => ({ useCoreGraphics: () => ({ graphicsPaths: ref([]), loadGraphics: vi.fn() }) }));
vi.mock('@/app/composables/use-app-feedback', () => ({ useAppFeedback: () => ({ warning: vi.fn(), error: vi.fn() }) }));
vi.mock('@/shared/runtime/dialog.runtime', () => ({ pickImageFileDialog: vi.fn(async () => null) }));
vi.mock('@/services/spec-editor.service', () => ({
  querySpecShipWeaponSources: vi.fn(async () => ({ baseVersions: [], hints: [], weapons: {}, diagnostic: '' })),
}));
let wrapper: ReturnType<typeof mount> | null = null;
beforeEach(() => {
  setActivePinia(createPinia());
  initializeSettingsStore(createSettingsFixture());
  installCanvas2DStub();
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({
    x: 0,
    y: 0,
    left: 0,
    top: 0,
    right: 500,
    bottom: 500,
    width: 500,
    height: 500,
    toJSON: () => ({}),
  });
});
afterEach(() => {
  wrapper?.unmount();
  wrapper = null;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
function openShip(overrides: Partial<SpecShipEditorProps> = {}, inputs?: FieldInputs, find = false) {
  const props: SpecShipEditorProps = {
    modRoot: 'M:/mod',
    sessionId: 's1',
    hullId: 'ship',
    ship: { hullId: 'ship', center: [0, 0], shieldCenter: [0, 0], weaponSlots: [], engineSlots: [], bounds: [], custom: { keep: true } },
    editContext: { targetKey: 'ship', baselineGeneration: 1, handoff: 'load' },
    dirty: false,
    canSave: true,
    saving: false,
    externalUpdateNotice: '',
    ...overrides,
  };
  const options = {
    global: { stubs: find ? { ...editorUiStubs, 'n-input': NInput } : editorUiStubs, components: { NModal } },
    attachTo: document.body,
  };
  if (inputs) {
    const mounted = mount(
      {
        setup() {
          provideFieldInputs(inputs);
          return () => h(SpecShipEditor, props);
        },
      },
      options,
    );
    wrapper = mounted;
    return mounted.getComponent(SpecShipEditor);
  }
  const mounted = mount(SpecShipEditor, { props, ...options });
  wrapper = mounted;
  return mounted;
}
const shortcut = async (editor: Pick<ReturnType<typeof mount>, 'get'>, key: string, ctrl = false) => {
  editor.get('.editor-window').element.dispatchEvent(new KeyboardEvent('keydown', { key, ctrlKey: ctrl, bubbles: true }));
  await flushPromises();
};
function observeReveal(editor: Pick<ReturnType<typeof mount>, 'get'>) {
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
    queueMicrotask(() => callback(0));
    return 1;
  });
  const scroll = editor.get('.editor-scroll').element;
  Object.assign(scroll, { getAnimations: () => [], scrollTo: vi.fn() });
  return vi.spyOn(scroll, 'querySelector');
}
describe('ship pointer and inspector actions', () => {
  it.each([
    ['engineSlots[0].width', 'engines'],
    ['weaponSlots[1].id', 'weapons'],
    ['weaponSlots[0].locations[3]', 'launchBays'],
    ['bounds[1]', 'bounds'],
  ])('finds the precise field %s without an edit', async (path, section) => {
    const editor = openShip(
      {
        ship: {
          hullId: 'ship',
          bounds: [1, 2, 3, 4],
          weaponSlots: [
            { id: 'B1', type: 'LAUNCH_BAY', locations: [1, 2, 3, 4] },
            { id: 'W1', type: 'ENERGY' },
          ],
          engineSlots: [{ angle: 0, width: 3, length: 1, location: [0, 0] }],
        },
      },
      undefined,
      true,
    );
    observeReveal(editor);
    const previous = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollIntoView');
    Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', { value: vi.fn(), configurable: true });
    onTestFinished(() => {
      if (previous) Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', previous);
      else Reflect.deleteProperty(HTMLElement.prototype, 'scrollIntoView');
    });
    await shortcut(editor, 'f', true);
    const input = document.querySelector<HTMLInputElement>('input[aria-label="查找规格字段"]')!;
    input.value = path;
    input.dispatchEvent(new Event('input', { bubbles: true }));
    await flushPromises();
    const results = document.querySelectorAll('.app-dialog [role="option"]');
    expect(results).toHaveLength(1);
    expect(results[0]!.textContent).toContain(path);
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    await flushPromises();
    expect(editor.getComponent(EditorCollapse).props('expandedNames')).toEqual([section]);
    expect(editor.find('[data-field-path="' + path + '"]').exists()).toBe(true);
    expect(editor.emitted('draft-changed')).toBeUndefined();
  });
  it('locates a resource warning containing brackets', async () => {
    const message = 'Image graphics/missing[asset.png';
    const editor = openShip({ spriteError: message });
    const query = observeReveal(editor);
    await editor.findAll('.editor-problem-list li').at(-1)!.trigger('click');
    await flushPromises();
    expect(editor.getComponent(EditorCollapse).props('expandedNames')).toEqual(['sprite']);
    expect(query).toHaveBeenCalledWith(expect.stringContaining(CSS.escape(message)));
  });
  it.each(['weaponSlots[1].id', 'engineSlots[0].width', 'width'])('locates the problem element %s', async (path) => {
    const editor = openShip({
      ship: {
        hullId: 'ship',
        width: 'bad',
        weaponSlots: [{ id: 'same' }, { id: 'same' }],
        engineSlots: [{ width: 'bad', length: 10, angle: 0, location: [0, 0] }],
      },
    });
    const query = observeReveal(editor);
    await editor
      .findAll('.editor-problem-list li')
      .find((item) => item.text().includes(path === 'weaponSlots[1].id' ? '已被使用' : path))!
      .trigger('click');
    await flushPromises();
    expect(editor.find('[data-field-path="' + path + '"]').exists()).toBe(true);
    expect(query).toHaveBeenCalledWith('[data-field-path="' + CSS.escape(path) + '"]');
    expect(editor.emitted('draft-changed')).toBeUndefined();
  });
  it.each([
    ['shiftKey', [5, -11.5, 0, 10, 20, 10, 20, -10, 0, -10, 5, 11.5]],
    ['ctrlKey', [0, 10, 5, 11.5, 20, 10, 20, -10, 5, -11.5, 0, -10]],
  ] as const)('previews and commits the same snapped bounds using %s', async (key, expected) => {
    const editor = openShip({ ship: { center: [0, 0], bounds: [0, 10, 20, 10, 20, -10, 0, -10] } });
    await shortcut(editor, 'b');
    await shortcut(editor, ' ');
    const draw = vi.spyOn(canvasScene, 'renderCanvasBounds'),
      canvas = editor.get('canvas'),
      pointer = { [key]: true, clientX: 255.2, clientY: 238.3 };
    await canvas.trigger('mousemove', pointer);
    const preview = draw.mock.calls.at(-1)![2];
    expect(preview).toEqual(
      Array.from({ length: expected.length / 2 }, (_, i) => ({ x: 250 + expected[i * 2]!, y: 250 - expected[i * 2 + 1]! })),
    );
    await canvas.trigger('mousedown', { button: 0, ...pointer });
    await canvas.trigger('mouseup');
    await flushPromises();
    expect(editor.emitted('draft-changed')!.at(-1)![0]).toHaveProperty('bounds', expected);
  });
  it.each([
    [21, [0, 18, 35, 21, 32, 18, 32, -18, 35, -21, 0, -18]],
    [-21, [0, 18, 35, 21, 32, 18, 32, -18, 35, -21, 0, -18]],
  ] as const)('previews and commits symmetric corner bounds from side %s', async (side, expected) => {
    const editor = openShip({ ship: { center: [0, 0], bounds: [0, 18, 32, 18, 32, -18, 0, -18] } });
    await shortcut(editor, 'b');
    await shortcut(editor, ' ');
    const draw = vi.spyOn(canvasScene, 'renderCanvasBounds'),
      canvas = editor.get('canvas'),
      pointer = { ctrlKey: true, clientX: 285, clientY: 250 - side };
    await canvas.trigger('mousemove', pointer);
    expect(draw.mock.calls.at(-1)![2]).toEqual(
      Array.from({ length: 6 }, (_, i) => ({ x: 250 + expected[i * 2]!, y: 250 - expected[i * 2 + 1]! })),
    );
    await canvas.trigger('mousedown', { button: 0, ...pointer });
    await canvas.trigger('mouseup');
    await flushPromises();
    expect(editor.emitted('draft-changed')!.at(-1)![0]).toHaveProperty('bounds', expected);
  });
  it.each(['BUILT_IN', 'DECORATIVE'])('derives fixed weapon inputs from %s slots and preserves unrelated records', async (type) => {
    const editor = openShip({
      ship: {
        hullId: 'fixture',
        weaponSlots: [
          { id: 'last', type: 'BUILT_IN' },
          { id: 'ordinary', type: 'BALLISTIC' },
          { id: 'first.with.dot', type },
          { id: 'bay', type: 'LAUNCH_BAY' },
        ],
        builtInWeapons: { last: 'weapon', ordinary: 'kept', orphan: 'retained' },
      },
    });
    const group = editor.get('[data-name="builtins"] [data-field-path="builtInWeapons"]');
    expect(
      group
        .findAll('.field-label-key')
        .slice(1)
        .map((label) => label.text()),
    ).toEqual(['last', 'first.with.dot']);
    expect(
      editor
        .findAllComponents(nSelect)
        .filter((select) => group.element.contains(select.get('select').element))
        .map((select: { props: () => Record<string, unknown> }) => select.props().value),
    ).toEqual(['weapon', '']);
    expect(group.findAll('button, input.field-map-key-editor')).toHaveLength(0);
    expect(editor.emitted('draft-changed')).toBeUndefined();
    await flushPromises();
    const retained = editor.findAllComponents(nSelect).filter((select) => group.element.contains(select.get('select').element))[1]!;
    retained.get('select').element.focus();
    retained.vm.$emit('update:value', 'second-weapon');
    await flushPromises();
    expect(editor.findAllComponents(nSelect).filter((select) => group.element.contains(select.get('select').element))[1]!.element).toBe(
      retained.get('select').element,
    );
    expect(document.activeElement).toBe(retained.get('select').element);
    expect(editor.emitted('draft-changed')!.at(-1)![0]).toHaveProperty('builtInWeapons', {
      last: 'weapon',
      ordinary: 'kept',
      orphan: 'retained',
      'first.with.dot': 'second-weapon',
    });
    editor
      .findAllComponents(nSelect)
      .filter((select) => group.element.contains(select.get('select').element))[0]!
      .vm.$emit('update:value', '');
    await flushPromises();
    expect(editor.emitted('draft-changed')!.at(-1)![0]).toHaveProperty('builtInWeapons', {
      ordinary: 'kept',
      orphan: 'retained',
      'first.with.dot': 'second-weapon',
    });
    expect(editor.findAllComponents(nSelect).filter((select) => group.element.contains(select.get('select').element))).toHaveLength(2);
  });

  it.each(['BUILT_IN', 'DECORATIVE'])('follows %s slot type changes, deletion and external acceptance', async (type) => {
    const editor = openShip({
      ship: {
        hullId: 'fixture',
        weaponSlots: [
          { id: 'A', type: 'BALLISTIC' },
          { id: 'B', type: 'BUILT_IN' },
        ],
        builtInWeapons: { B: 'retained', untouched: 'gun' },
      },
    });
    const labels = () => editor.findAll('[data-name="builtins"] .schema-field .field-label-key').map((label) => label.text());
    expect(labels()).toContain('B');
    await editor.get('[data-name="weapons"] .item-list-button').trigger('click');
    await flushPromises();
    const typeOptions = editor.get('[data-field-path="weaponSlots[0].type"]').getComponent(nSelect).props('options');
    expect(typeOptions).toHaveLength(11);
    expect(typeOptions!.map((option) => option.value)).not.toContain('LAUNCH_BAY');
    await editor.get('[data-field-path="weaponSlots[0].type"] select').setValue(JSON.stringify(type));
    expect(labels().filter((label) => label === 'A' || label === 'B')).toEqual(['A', 'B']);
    await editor.get('[data-field-path="weaponSlots[0].type"] select').setValue(JSON.stringify('ENERGY'));
    expect(labels()).not.toContain('A');
    await editor.findAll('[data-name="weapons"] .item-list-button')[1]!.trigger('click');
    await flushPromises();
    await editor
      .findAll('[data-name="weapons"] .action-group button')
      .find((button) => button.text() === '删除')!
      .trigger('click');
    await flushPromises();
    expect(labels()).not.toContain('B');
    const mappings = () => (editor.emitted('draft-changed')!.at(-1)![0] as { builtInWeapons: unknown }).builtInWeapons;
    expect(mappings()).toEqual({ untouched: 'gun' });
    await shortcut(editor, 'z', true);
    expect(mappings()).toEqual({ B: 'retained', untouched: 'gun' });
    expect(labels()).toContain('B');
    editor
      .get('.editor-window')
      .element.dispatchEvent(new KeyboardEvent('keydown', { key: 'z', ctrlKey: true, shiftKey: true, bubbles: true }));
    await flushPromises();
    expect(labels()).not.toContain('B');
    expect(mappings()).toEqual({ untouched: 'gun' });
    await editor.setProps({
      ship: { hullId: 'fixture', weaponSlots: [{ id: 'external', type }], builtInWeapons: { external: 'loaded' } },
      editContext: { targetKey: 'ship', baselineGeneration: 2, handoff: 'external' },
    });
    expect(labels()).toContain('external');
    expect(editor.get('[data-name="builtins"] [data-field-path="builtInWeapons"]').getComponent(nSelect).props('value')).toBe('loaded');
  });

  it.each(['BUILT_IN', 'DECORATIVE'])('commits pending weapon input and replays a %s slot rename', async (type) => {
    const inputs = createFieldInputs();
    const editor = openShip({ ship: { hullId: 'fixture', weaponSlots: [{ id: 'A', type }], builtInWeapons: {} } }, inputs);
    const weapon = editor.get('[data-name="builtins"] [data-field-path="builtInWeapons"]').getComponent(nSelect);
    weapon.vm.$emit('search', 'laser');
    expect(inputs.dirty.value).toBe(true);
    expect(editor.emitted('draft-changed')).toBeUndefined();
    await inputs.commit();
    expect(editor.emitted('draft-changed')!.at(-1)![0]).toHaveProperty('builtInWeapons.A', 'laser');
    await editor.get('[data-name="weapons"] .item-list-button').trigger('click');
    await flushPromises();
    const name = editor.get('[data-field-path="weaponSlots[0].id"] input');
    await name.setValue('renamed');
    await inputs.commit();
    expect(editor.emitted('draft-changed')!.at(-1)![0]).toMatchObject({
      weaponSlots: [{ id: 'renamed' }],
      builtInWeapons: { renamed: 'laser' },
    });
    await shortcut(editor, 'z', true);
    expect(editor.emitted('draft-changed')!.at(-1)![0]).toMatchObject({ weaponSlots: [{ id: 'A' }], builtInWeapons: { A: 'laser' } });
    editor
      .get('.editor-window')
      .element.dispatchEvent(new KeyboardEvent('keydown', { key: 'z', ctrlKey: true, shiftKey: true, bubbles: true }));
    await flushPromises();
    expect(editor.emitted('draft-changed')!.at(-1)![0]).toMatchObject({
      weaponSlots: [{ id: 'renamed' }],
      builtInWeapons: { renamed: 'laser' },
    });
  });

  it.each(['BALLISTIC', 'BUILT_IN'])('checks duplicate slot IDs for %s slots without built-in weapon records', async (type) => {
    const inputs = createFieldInputs();
    const editor = openShip(
      {
        ship: {
          hullId: 'fixture',
          weaponSlots: [
            { id: 'A', type },
            { id: 'B', type: 'BALLISTIC' },
          ],
          builtInWeapons: {},
        },
      },
      inputs,
    );
    await editor.get('[data-name="weapons"] .item-list-button').trigger('click');
    await flushPromises();
    const name = editor.get('[data-field-path="weaponSlots[0].id"] input');
    await name.setValue('B');
    await expect(inputs.commit()).rejects.toMatchObject({ action: 'commit-field-inputs' });
    expect(document.activeElement).toBe(name.element);
    expect((name.element as HTMLInputElement).value).toBe('B');
    expect(editor.emitted('draft-changed')).toBeUndefined();
    await name.trigger('keydown', { key: 'Escape' });
    expect((name.element as HTMLInputElement).value).toBe('A');
  });

  it('preserves both weapon records if a rename collides with an unassigned mapping', async () => {
    const inputs = createFieldInputs();
    const editor = openShip(
      {
        ship: { hullId: 'fixture', weaponSlots: [{ id: 'A', type: 'BUILT_IN' }], builtInWeapons: { A: 'laser', destination: 'previous' } },
      },
      inputs,
    );
    await editor.get('[data-name="weapons"] .item-list-button').trigger('click');
    await flushPromises();
    const name = editor.get('[data-field-path="weaponSlots[0].id"] input');
    await name.setValue('destination');
    await expect(inputs.commit()).rejects.toMatchObject({ action: 'commit-field-inputs' });
    expect(document.activeElement).toBe(name.element);
    expect(editor.emitted('draft-changed')).toBeUndefined();
    await name.setValue('available');
    await inputs.commit();
    expect(editor.emitted('draft-changed')!.at(-1)![0]).toMatchObject({
      weaponSlots: [{ id: 'available' }],
      builtInWeapons: { available: 'laser', destination: 'previous' },
    });
  });

  it('lets a previously unarmed slot adopt an unassigned record', async () => {
    const inputs = createFieldInputs();
    const editor = openShip(
      {
        ship: { hullId: 'fixture', weaponSlots: [{ id: 'A', type: 'BUILT_IN' }], builtInWeapons: { destination: 'previous' } },
      },
      inputs,
    );
    await editor.get('[data-name="weapons"] .item-list-button').trigger('click');
    await flushPromises();
    await editor.get('[data-field-path="weaponSlots[0].id"] input').setValue('destination');
    await inputs.commit();
    expect(editor.emitted('draft-changed')!.at(-1)![0]).toMatchObject({
      weaponSlots: [{ id: 'destination' }],
      builtInWeapons: { destination: 'previous' },
    });
  });

  it('edits a slot while preserving ignored root and slot fields', async () => {
    const editor = openShip({
      ship: {
        hullId: 'fixture',
        ignoredRoot: { keep: true },
        weaponSlots: [{ id: 'A', angle: 0, locations: [1, 2], ignoredSlot: { keep: true } }],
      },
    });
    await editor.get('[data-name="weapons"] .item-list-button').trigger('click');
    await flushPromises();
    expect(editor.text()).not.toContain('槽位扩展字段');
    expect(editor.text()).not.toContain('ignoredSlot');
    expect(editor.find('[data-name="extra"]').exists()).toBe(false);
    await editor.get('[data-field-path="weaponSlots[0].angle"] input').setValue('30');
    expect(editor.emitted('draft-changed')!.at(-1)![0]).toMatchObject({
      ignoredRoot: { keep: true },
      weaponSlots: [{ angle: 30, ignoredSlot: { keep: true } }],
    });
  });
  it('uses the formal engine catalogue and keeps deletion within the selected group', async () => {
    const editor = openShip({
      ship: {
        hullId: 'fixture',
        weaponSlots: [{ id: 'slot', locations: [0, 0] }],
        engineSlots: [{ style: 'fixture_engine', location: [0, 0] }],
      },
    });
    await editor.get('[data-name="engines"] .item-list-button').trigger('click');
    await flushPromises();
    expect(editor.get('[data-field-path="engineSlots[0].style"] select').text()).toContain('fixture_engine');
    expect(editor.get('[data-field-path="engineSlots[0].style"] select').text()).not.toContain('MISSILE_HIGH_TECH');
    expect(editor.get('[data-name="engines"] .field-description').text()).toContain('CUSTOM 优先使用 styleId');
    const remove = editor.findAll('[data-name="weapons"] button').find((button) => button.text() === '删除')!;
    expect(remove.attributes('disabled')).toBeDefined();
    await remove.trigger('click');
    expect(editor.emitted('draft-changed')).toBeUndefined();
  });
  it.each([
    ['weapons', 'weapon-0', 'id'],
    ['launchBays', 'launchBay-1', 'id'],
    ['engines', 'engine-0', 'angle'],
  ])('locks %s at the selected field editor', async (section, target, firstKey) => {
    const editor = openShip({
      ship: {
        hullId: 'ship',
        weaponSlots: [
          { id: 'A', locations: [1, 2] },
          { id: 'B', type: 'LAUNCH_BAY', locations: [3, 4, 5, 6] },
        ],
        engineSlots: [{ angle: 30, location: [7, 8] }],
      },
    });
    const query = observeReveal(editor),
      item = editor.get(`[data-name="${section}"] .item-list-button`);
    await item.trigger('click');
    await flushPromises();
    expect(query).toHaveBeenLastCalledWith(`[data-inspector-target="${target}"]`);
    expect(item.classes()).toContain('selected');
    expect(editor.get(`[data-inspector-target="${target}"] .field-label-key`).text()).toBe(firstKey);
    if (section === 'launchBays') {
      const port = editor.get('[data-inspector-target="launchBay-1-port-1"]');
      await port.trigger('click');
      await flushPromises();
      expect(query).toHaveBeenLastCalledWith('[data-inspector-target="launchBay-1-port-1"]');
      expect(port.classes()).toContain('selected');
    }
  });

  it.each([
    ['c', 250, 250, 'center[0]'],
    ['c', 270, 260, 'shieldCenter[0]'],
    ['b', 251, 248, 'bound-0'],
  ])('locks the hovered %s target at its own input row', async (mode, clientX, clientY, target) => {
    const editor = openShip({ ship: { hullId: 'ship', center: [0, 0], shieldCenter: [20, -10], bounds: [1, 2] } });
    const query = observeReveal(editor);
    await shortcut(editor, mode);
    await editor.get('canvas').trigger('mousemove', { clientX, clientY });
    await shortcut(editor, 't');
    expect(editor.find(`[data-field-path="${target}"], [data-inspector-target="${target}"]`).exists()).toBe(true);
    expect(query).toHaveBeenLastCalledWith(`[data-${mode === 'b' ? 'inspector-target' : 'field-path'}="${target}"]`);
  });

  it('groups sprite actions and places the cover color in advanced properties', () => {
    const editor = openShip();
    const buttons = editor.findAll('[data-name="sprite"] .action-group button');
    expect(editor.get('[data-name="advanced"] [data-field-path="coversColor"]').classes()).not.toContain('field-group');
    expect(editor.findAll('[data-name="bounds"] .action-group button').map((button) => button.text())).toEqual(['添加', '删除']);
    const description = editor.get('[data-name="sprite"] .field-description').text();
    expect(description).toMatch(/直接填写中心坐标.*武器槽.*碰撞边界.*随中心移动/);
    expect(description).toMatch(/拖动中心.*在图片上的位置不变/);
    expect(editor.find('[data-name="engines"] .field-description').exists()).toBe(false);
    expect(buttons.map((button) => button.text())).toEqual(['中心设为图片中心', '按图片更新宽高']);
    expect(buttons.every((button) => button.attributes('disabled') !== undefined)).toBe(true);
  });
  it.each([true, false])('syncs dimensions on user loading, centers only when initially empty: %s', async (empty) => {
    const loaded: Array<{ width: number; height: number; onload: (() => void) | null; onerror: (() => void) | null; src: string }> = [];
    vi.stubGlobal(
      'Image',
      class {
        width = 101;
        height = 203;
        onload = null;
        onerror = null;
        src = '';
        constructor() {
          loaded.push(this);
        }
      },
    );
    const source = {
      hullId: 'ship',
      spriteName: empty ? '' : 'old.png',
      width: 100,
      height: 150,
      center: [5, 6],
      shieldCenter: [2, 3],
      weaponSlots: [{ id: 'A', locations: [10, 20] }],
      engineSlots: [],
      bounds: [1, 2, 3, 4],
    };
    const editor = openShip({ ship: source, spriteData: empty ? '' : 'old', spriteSourcePath: source.spriteName });
    if (!empty) {
      loaded.at(-1)!.onload?.();
      await flushPromises();
    }
    editor.get('[data-field-path="spriteName"]').getComponent(SchemaReferenceInput).vm.$emit('update', { kind: 'set', value: 'new.png' });
    await editor.vm.$nextTick();
    await editor.setProps({ spriteData: 'new', spriteSourcePath: 'new.png' });
    loaded.at(-1)!.onload?.();
    await flushPromises();
    const draft = editor.emitted('draft-changed')!.at(-1)![0] as RowData;
    expect(draft).toMatchObject({ width: 101, height: 203, center: empty ? [50.5, 101.5] : [5, 6] });
    expect(draft.weaponSlots).toEqual(source.weaponSlots);
    expect(draft.bounds).toEqual(source.bounds);
    expect(draft.shieldCenter).toEqual(source.shieldCenter);
    await shortcut(editor, 'z', true);
    expect(editor.emitted('draft-changed')!.at(-1)![0]).toMatchObject({ width: 100, height: 150, center: [5, 6], spriteName: 'new.png' });
    await editor
      .findAll('button')
      .find((b) => b.text() === '中心设为图片中心')!
      .trigger('click');
    await flushPromises();
    expect(editor.emitted('draft-changed')!.at(-1)![0]).toMatchObject({ center: [50.5, 101.5] });
  });
  it('uses passive loading for display and user reload for geometry', async () => {
    const loaded: Array<{ width: number; height: number; onload: (() => void) | null; onerror: (() => void) | null; src: string }> = [];
    vi.stubGlobal(
      'Image',
      class {
        width = 64;
        height = 32;
        onload = null;
        onerror = null;
        src = '';
        constructor() {
          loaded.push(this);
        }
      },
    );
    const editor = openShip({
      ship: { hullId: 'ship', spriteName: 'old.png', width: 100, height: 150, center: [5, 6] },
      spriteData: 'old',
      spriteSourcePath: 'old.png',
    });
    loaded.at(-1)!.onload?.();
    await flushPromises();
    expect(editor.emitted('draft-changed')).toBeUndefined();
    editor.get('[data-field-path="spriteName"]').getComponent(SchemaReferenceInput).vm.$emit('update', { kind: 'set', value: 'old.png' });
    await editor.vm.$nextTick();
    loaded.at(-1)!.onload?.();
    await flushPromises();
    expect(editor.emitted('draft-changed')!.at(-1)![0]).toMatchObject({ width: 64, height: 32, center: [5, 6] });
    await editor.setProps({ spriteData: 'background' });
    loaded.at(-1)!.onload?.();
    await flushPromises();
    expect(editor.emitted('draft-changed')!.at(-1)![0]).toMatchObject({ width: 64, height: 32, center: [5, 6] });
  });
  it('creates and moves a mirrored slot pair through the real canvas, then undoes and redoes the whole gesture', async () => {
    const editor = openShip();
    await flushPromises();
    await shortcut(editor, 'w');
    await shortcut(editor, ' ');
    const canvas = editor.get('canvas');
    await canvas.trigger('mousedown', { button: 0, shiftKey: true, clientX: 300, clientY: 220 });
    await canvas.trigger('mousemove', { shiftKey: true, clientX: 310, clientY: 215 });
    expect(editor.emitted('draft-changed')).toBeUndefined();
    await canvas.trigger('mouseup');
    await flushPromises();
    const draft = editor.emitted('draft-changed')!.at(-1)![0] as RowData;
    expect((draft.weaponSlots as RowData[]).map((x) => x.locations)).toEqual([
      [60, 35],
      [60, -35],
    ]);
    expect((draft.weaponSlots as RowData[]).map((x) => x.id)).toEqual(['WS0001', 'WS0002']);
    expect(draft.custom).toEqual({ keep: true });
    await shortcut(editor, 'z', true);
    expect((editor.emitted('draft-changed')!.at(-1)![0] as RowData).weaponSlots).toEqual([]);
    editor
      .get('.editor-window')
      .element.dispatchEvent(new KeyboardEvent('keydown', { key: 'z', ctrlKey: true, shiftKey: true, bubbles: true }));
    await flushPromises();
    expect(((editor.emitted('draft-changed')!.at(-1)![0] as RowData).weaponSlots as RowData[]).map((x) => x.locations)).toEqual([
      [60, 35],
      [60, -35],
    ]);
  });
  it('completes invalid-context release without applying a late pointer action', async () => {
    const editor = openShip();
    await flushPromises();
    await shortcut(editor, 'w');
    await editor.setProps({
      ship: { hullId: 'ship', center: [0, 0], shieldCenter: [0, 0], weaponSlots: [], custom: { external: true } },
      editContext: { targetKey: 'ship', baselineGeneration: 2, handoff: 'external' },
    });
    await flushPromises();
    await editor.get('canvas').trigger('mouseup');
    expect(editor.emitted('draft-changed')).toBeUndefined();
  });
});
