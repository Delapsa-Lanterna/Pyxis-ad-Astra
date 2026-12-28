import { afterEach, beforeEach, describe, it, expect, onTestFinished, vi } from 'vitest';
import { mount, flushPromises } from '@vue/test-utils';
import { computed, h, provide, ref, shallowRef, shallowReactive } from 'vue';
import { immersiveBlockedKey } from '../immersive-render-context';
import { NInput, NSelect, NButton, NModal, NCheckbox, NPopover } from 'naive-ui';
import { createFieldInputs, provideFieldInputs } from '@/shared/runtime/field-inputs';
import type { JointVariantCatalogRead, JointVariantEntry, ResourceSource } from '@/shared/types';
import VariantPicker from './VariantPicker.vue';
import VariantImmersivePanel from './VariantImmersivePanel.vue';
import { variantJointFixture } from '@/test/fixtures/joint-edit/variant-joint-edit';
import { projectVariantPanel } from '@/domain/immersive/variant/variant-panel';
import type { useImmersiveVariantEditor } from '@/app/composables/immersive-editor/variant/use-immersive-variant-editor';
import { jointObject } from '@/domain/joint-edit';
const deckMedia = vi.hoisted(() => ({ replaceCollection: vi.fn(), releaseCollection: vi.fn(), dataUrl: vi.fn(() => '') }));
const appFeedback = vi.hoisted(() => ({ error: vi.fn(), info: vi.fn(), choose: vi.fn() }));
vi.mock('@/app/composables/use-resource-media-registry', () => ({ useResourceMediaRegistry: () => deckMedia }));
const mocks = vi.hoisted(() => ({
  entries: [] as JointVariantEntry[],
  catalog: vi.fn(),
  referenceMods: [] as JointVariantCatalogRead['referenceMods'],
}));
vi.mock('@/app/composables/use-thumbnail-preload', () => ({ useThumbnailPreload: () => ({ prepare: vi.fn(), url: () => '' }) }));
beforeEach(() => {
  mocks.referenceMods = shallowReactive([
    { modRoot: 'M:/ref-a', name: 'Reference' },
    { modRoot: 'M:/ref-b', name: 'Reference' },
    { modRoot: 'M:/empty', name: 'Empty reference' },
  ]);
  mocks.catalog.mockClear();
  appFeedback.error.mockClear();
  appFeedback.info.mockClear();
  appFeedback.choose.mockReset();
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(234);
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
    queueMicrotask(() => callback(performance.now()));
    return 1;
  });
  vi.stubGlobal('cancelAnimationFrame', vi.fn());
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
vi.mock('@/app/composables/immersive-editor/variant/use-variant-catalog', () => ({
  useVariantCatalog: (
    _root: unknown,
    kind: () => string,
    enabled: () => boolean = () => true,
    scope?: () => ResourceSource | undefined,
  ) => {
    mocks.catalog(kind(), scope?.());
    return {
      entries: computed(() =>
        enabled() ? mocks.entries.filter((entry) => !scope?.() || (scope() === 'core') === (entry.source.source === 'core')) : [],
      ),
      snapshot: shallowRef({
        coreRoot: 'M:/game/starsector-core',
        referenceMods: mocks.referenceMods,
        referenceSettings: { values: {}, resources: {}, versions: [] },
      }),
      loading: ref(false),
      errorText: ref(''),
      load: vi.fn(),
    };
  },
}));
vi.mock('@/app/composables/use-original-fonts', () => ({ useFontMeasurement: () => () => 60 }));
vi.mock('@/app/composables/use-visible-resource-media', () => ({
  useVisibleResourceMedia: () => ({ setMediaRoot: () => {}, mediaRef: () => () => {}, mediaSrc: () => '' }),
}));
vi.mock('@/app/composables/use-app-feedback', () => ({ useAppFeedback: () => appFeedback }));
function harness(
  kind: 'weapons' | 'wings' | 'variants' = 'weapons',
  count = 2,
  systemHints = false,
  costs: (number | string | null)[] = [],
  currentId = 'compatible',
  inPanel: boolean | 'teleport' = false,
  emptyDeck = false,
  bayCount = 1,
  withModule = false,
) {
  const source = { source: 'mod' as const, root: 'M:/mod', path: 'M:/mod/table.csv', relPath: 'table.csv' };
  mocks.entries = [
    {
      id: 'compatible',
      label: '能量炮',
      data: {
        id: 'compatible',
        name: '能量炮',
        OPs: '10',
        'op cost': '10',
        cost_cruiser: '15',
        'tech/manufacturer': 'High Tech',
        uiTags: 'Weapons',
      },
      spec: { size: 'SMALL', type: 'ENERGY' },
      specSource: null,
      specVersion: null,
      source,
      sourceVersion: { path: source.path, fingerprint: 'v' },
      resourceRefs: {},
      preview: null,
      projectile: null,
      primaryRole: null,
    },
    {
      id: 'incompatible',
      label: '实弹炮',
      data: { id: 'incompatible', name: '实弹炮', OPs: '5', 'op cost': '5' },
      spec: { size: 'SMALL', type: 'BALLISTIC' },
      specSource: null,
      specVersion: null,
      source,
      sourceVersion: { path: source.path, fingerprint: 'v' },
      resourceRefs: {},
      preview: null,
      projectile: null,
      primaryRole: null,
    },
  ];
  if (count > 2)
    mocks.entries = Array.from({ length: count }, (_, index) => ({ ...mocks.entries[0]!, id: 'entry_' + index, label: '候选 ' + index }));
  if (costs.length)
    mocks.entries = costs.map((cost, index) => ({
      ...mocks.entries[0]!,
      id: 'entry_' + index,
      label: '候选 ' + index,
      data: { OPs: cost, 'op cost': cost, cost_cruiser: cost, cost_frigate: index },
    }));
  if (systemHints)
    mocks.entries.push(
      {
        ...mocks.entries[0]!,
        id: 'system',
        label: '系统武器',
        data: { id: 'system', hints: ' PD, SYSTEM , ANTI_FTR ' },
        spec: { type: 'ENERGY', size: 'SMALL' },
      },
      {
        ...mocks.entries[0]!,
        id: 'system-decoration',
        label: '系统装饰武器',
        data: { id: 'system-decoration' },
        spec: { type: 'DECORATIVE', size: 'SMALL', aiHints: ['SYSTEM'] },
      },
    );
  mocks.entries.push({ ...mocks.entries[0]!, id: '', label: '', data: {} });
  if (kind === 'variants')
    mocks.entries = mocks.entries.map((entry, index) => ({
      ...entry,
      label: index === 0 ? 'Refit B' : 'Refit A',
      source: { ...entry.source, source: index === 1 ? 'core' : 'mod' },
      moduleHull: { id: 'hull_' + index, name: 'Hull ' + index, hints: ['MODULE'] },
    }));
  mocks.entries = shallowReactive(mocks.entries);
  const inputs = createFieldInputs(ref('variant'));
  const blocked = ref(false);
  const current = ref(currentId);
  const commitManual = vi.fn(async () => true);
  const snapshot = variantJointFixture();
  const values = Object.fromEntries(snapshot.records.map((record) => [record.key, record.value]));
  if (emptyDeck) values.variant = { state: 'present', value: { ...jointObject(values.variant), wings: [''] } };
  values.csv = { state: 'present', value: { ...jointObject(values.csv), 'fighter bays': String(bayCount) } };
  const panel = projectVariantPanel(snapshot, values);
  if (withModule) panel.variants.push({ ...panel.variants[0]!, key: 'module', role: 'variant/module', name: 'Module' });
  const displaySnapshot = shallowRef(snapshot);
  const displayValues = shallowRef(values);
  const cancelVariantAction = vi.fn();
  const pan = vi.fn();
  const pointer = vi.fn(),
    leave = vi.fn(),
    wheel = vi.fn();
  const vm = {
    snapshot: displaySnapshot,
    displaySnapshot,
    displayValues,
    joint: { currentTarget: ref(snapshot.root), saving: ref(false), draftValue: displayValues },
    referenceChanging: ref(false),
    variantActionPending: ref(false),
    dismissStat: vi.fn(),
    isActive: () => true,
    commitVariantInputs: vi.fn(async () => true),
    cancelVariantAction,
    installVariantWeapon: vi.fn(async () => true),
    stripVariantBranch: vi.fn(async () => true),
    installVariantModule: vi.fn(async () => true),
    updateVariant: vi.fn(async () => true),
    applyVariantAction: vi.fn(),
  } as unknown as ReturnType<typeof useImmersiveVariantEditor>;
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  const wrapper = mount(
    {
      setup() {
        provideFieldInputs(inputs);
        provide(immersiveBlockedKey, blocked);
        return () =>
          inPanel
            ? h(VariantImmersivePanel, {
                panel,
                vm,
                render: { mode: 'readonly', root: snapshot.root, records: snapshot.records, mediaUrl: () => '' },
              })
            : h(VariantPicker, {
                root: { sessionId: 's', modRoot: 'M:/mod', kind: 'variant', id: 'variant' },
                kind,
                weaponSlot: { type: 'ENERGY', size: 'MEDIUM' },
                currentId: current.value,
                commitManual,
                anchor: { x: 400, y: 300 },
              });
      },
    },
    {
      attachTo: document.body,
      global: {
        components: { NInput, NSelect, NButton, NModal, NCheckbox, NPopover },
        stubs: {
          teleport: inPanel !== 'teleport',
          ImmersiveText: { props: ['text'], template: '<span>{{text}}</span>' },
          ImmersivePanelRow: true,
          VariantWingIcon: true,
          VariantRefitStats: {
            name: 'VariantRefitStats',
            props: ['onStep', 'catalog', 'dialog'],
            emits: ['picker', 'mod'],
            setup() {
              const picker = ref<HTMLButtonElement | null>(null);
              return { picker, focusPicker: () => picker.value!.focus() };
            },
            template:
              '<div class="test-refit-stats"><button ref="picker" class="test-hullmods" @click="$emit(\'picker\')">插件</button><button class="test-capacitor-step" @click="onStep(\'fluxCapacitors\', 1)">+</button><button class="test-vent-step" @click="onStep(\'fluxVents\', 1)">+</button></div>',
          },
          ImmersiveHullScene: {
            methods: { pan, pointer, leave, wheel },
            emits: ['slot', 'module', 'blank', 'remove'],
            template:
              '<div><button class="test-module" @click="$emit(\'module\', 1, {x: 400, y: 300})">模块槽</button><button class="test-slot" @click="$emit(\'slot\', 1, {x: 400, y: 300})" @keydown.enter="$emit(\'slot\', 1, {x: 400, y: 300})" @contextmenu.prevent="$emit(\'remove\', 1)">槽位</button><button class="test-blank" @click="$emit(\'blank\')">空白网格</button></div>',
          },
          VariantCandidateDetails: { props: ['id'], template: '<aside>{{id}}</aside>' },
          VariantCandidateCard: {
            props: ['entry'],
            emits: ['select', 'hover', 'leave'],
            template:
              '<button class="variant-candidate-card" @click="$emit(\'select\')" @mouseenter="$emit(\'hover\', $event)" @mouseleave="$emit(\'leave\', $event)" @focus="$emit(\'hover\', $event)" @blur="$emit(\'leave\', $event)">{{entry.label}}</button>',
          },
        },
      },
    },
  );
  return {
    wrapper,
    inputs,
    current,
    blocked,
    commitManual,
    cancelVariantAction,
    displaySnapshot,
    displayValues,
    vm,
    pan,
    pointer,
    leave,
    wheel,
    picker: wrapper.findComponent(VariantPicker),
  };
}
describe('variant candidate picker', () => {
  it.each(['autofire', 'weapons'])('selects the requested module and reveals its existing weapon group control: %s', async (field) => {
    const previous = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollIntoView');
    Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', { configurable: true, value: vi.fn() });
    const own = harness('weapons', 2, false, [], '', true, false, 1, true);
    try {
      const panel = own.wrapper.findComponent(VariantImmersivePanel);
      const before = JSON.stringify(own.displayValues.value);
      expect(await panel.vm.locate('module', ['weaponGroups', '2', field], () => true)).toBe(true);
      await flushPromises();
      const target = own.wrapper.get(field === 'autofire' ? '[data-group-autofire="2"]' : '[data-group-index="2"]');
      expect(document.activeElement).toBe(target.element);
      expect(own.vm.commitVariantInputs).toHaveBeenCalledOnce();
      expect(JSON.stringify(own.displayValues.value)).toBe(before);
      expect(own.inputs.dirty.value).toBe(false);
      expect(appFeedback.error).not.toHaveBeenCalled();
    } finally {
      own.wrapper.unmount();
      if (previous) Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', previous);
      else Reflect.deleteProperty(HTMLElement.prototype, 'scrollIntoView');
    }
  });
  it('repeats the chosen weapon across modules while Enter still opens its picker', async () => {
    const own = harness('weapons', 2, false, [], '', true, false, 1, true);
    await own.wrapper.get('.test-slot').trigger('click');
    await flushPromises();
    await own.wrapper.get('[data-entry-id="incompatible"]').trigger('click');
    await flushPromises();
    expect(own.wrapper.find('.variant-placement-hints').text()).toContain('实弹炮');

    own.wrapper
      .findAllComponents(NSelect)
      .find((select) => !select.props('multiple'))!
      .vm.$emit('update:value', 'module');
    await flushPromises();
    await own.wrapper.get('.test-slot').trigger('mousedown', { button: 0, shiftKey: true });
    await own.wrapper.get('.test-slot').trigger('click');
    await flushPromises();
    expect(own.vm.installVariantWeapon).toHaveBeenLastCalledWith('module', 'WS2', 'incompatible');
    expect(own.wrapper.find('.variant-picker').exists()).toBe(false);

    await own.wrapper.get('.test-slot').trigger('keydown.enter');
    await flushPromises();
    expect(own.wrapper.find('.variant-picker').exists()).toBe(true);
    own.wrapper.unmount();
  });
  it('mounts nearby bays and edits the original index after expanding the empty tail', async () => {
    const own = harness('wings', 2, false, [], '', true, false, 2147483647, true);
    onTestFinished(() => own.wrapper.unmount());
    const tiles = () => own.wrapper.findAll('.variant-wing-tile');
    const slot = (index: number) => own.wrapper.find('[data-bay-index="' + index + '"]');
    const next = own.wrapper.get<HTMLElement>('.variant-wing-viewport');
    const original = JSON.stringify(own.displayValues.value);
    expect(tiles().length).toBeLessThanOrEqual(24);
    expect(slot(0).exists()).toBe(true);
    expect(slot(65).exists()).toBe(false);
    next.element.scrollLeft = 14 * 74;
    await next.trigger('scroll');
    expect(slot(0).exists()).toBe(false);
    expect(slot(64).attributes('aria-label')).toBe('空置战机甲板 · 战机甲板 65');
    expect(slot(65).exists()).toBe(false);
    await next.get('[title="已展开 65 / 2147483647 个战机甲板"]').trigger('click');
    await flushPromises();
    expect(document.activeElement).toBe(slot(65).element);
    expect(own.vm.updateVariant).not.toHaveBeenCalled();
    expect(JSON.stringify(own.displayValues.value)).toBe(original);
    await slot(65).trigger('click');
    await flushPromises();
    expect(own.wrapper.getComponent(VariantPicker).props('currentId')).toBe('');
    await own.wrapper.get('[data-entry-id="compatible"]').trigger('click');
    await flushPromises();
    await slot(66).trigger('click', { shiftKey: true });
    await flushPromises();
    await slot(65).trigger('contextmenu');
    await flushPromises();
    const update = vi.mocked(own.vm.updateVariant);
    expect(update).toHaveBeenCalledTimes(3);
    const data = jointObject(own.displayValues.value.variant);
    const first = update.mock.calls[0]![1](data);
    expect(first.wings).toEqual(['sarissa_wing', ...Array(64).fill(''), 'compatible']);
    const repeated = update.mock.calls[1]![1](first);
    expect(repeated.wings).toEqual(['sarissa_wing', ...Array(64).fill(''), 'compatible', 'compatible']);
    expect(update.mock.calls[2]![1](repeated).wings).toEqual(['sarissa_wing', ...Array(65).fill(''), 'compatible']);
    own.wrapper
      .findAllComponents(NSelect)
      .find((select) => !select.props('multiple'))!
      .vm.$emit('update:value', 'module');
    await flushPromises();
    expect(slot(0).exists()).toBe(true);
    expect(slot(65).exists()).toBe(false);
    expect(tiles().length).toBeLessThanOrEqual(24);
  });
  it('repeats the chosen fighter on Shift-click and shows both placement hints', async () => {
    const own = harness('wings', 2, false, [], '', true, false, 2);
    await own.wrapper.get('.variant-wing-tile').trigger('click');
    await flushPromises();
    await own.wrapper.get('[data-entry-id="compatible"]').trigger('click');
    await flushPromises();
    expect(own.wrapper.find('.variant-placement-hints').text()).toContain('能量炮');

    await own.wrapper.get('.test-slot').trigger('click');
    await flushPromises();
    await own.wrapper.get('[data-entry-id="incompatible"]').trigger('click');
    await flushPromises();
    expect(own.wrapper.find('.variant-placement-hints').text()).toContain('实弹炮');

    await own.wrapper.findAll('.variant-wing-tile')[1]!.trigger('click', { shiftKey: true });
    await flushPromises();
    expect(own.vm.updateVariant).toHaveBeenCalledTimes(2);
    expect(own.wrapper.find('.variant-placement-hints').text()).toContain('Shift + 左键：继续安装战机');
    expect(own.wrapper.find('.variant-placement-hints').text()).toContain('Shift + 左键：继续安装武器');
    expect(own.wrapper.find('.variant-picker').exists()).toBe(false);
    const variant = own.wrapper.findComponent(VariantImmersivePanel).props('panel').variants[0]!;
    variant.opUsed = 38;
    variant.opTotal = 40;
    await own.wrapper.findAll('.variant-wing-tile')[1]!.trigger('click', { shiftKey: true });
    await flushPromises();
    expect(own.vm.updateVariant).toHaveBeenCalledTimes(2);
    expect(appFeedback.info).toHaveBeenCalledWith(expect.stringContaining('装配点数不足'));
    own.wrapper.unmount();
  });
  it('keeps a remembered weapon and leaves the picker closed when a repeat fails', async () => {
    const own = harness('weapons', 2, false, [], '', true);
    await own.wrapper.get('.test-slot').trigger('click');
    await flushPromises();
    await own.wrapper.get('[data-entry-id="incompatible"]').trigger('click');
    await flushPromises();
    const variant = own.wrapper.findComponent(VariantImmersivePanel).props('panel').variants[0]!;
    variant.weapons[1]!.slot.type = 'ENERGY';
    await own.wrapper.get('.test-slot').trigger('mousedown', { button: 0, shiftKey: true });
    await own.wrapper.get('.test-slot').trigger('click');
    await flushPromises();
    expect(own.vm.installVariantWeapon).toHaveBeenCalledTimes(1);
    expect(appFeedback.info).toHaveBeenCalledWith(expect.stringMatching(/挂载类型不兼容.*松开 Shift.*点击槽位/));
    expect(own.wrapper.find('.variant-placement-hints').text()).toContain('实弹炮');
    expect(own.wrapper.find('.variant-picker').exists()).toBe(false);
    own.wrapper.unmount();
  });
  it('opens the picker for a Shift-click when no candidate has been remembered', async () => {
    const own = harness('weapons', 2, false, [], '', true);
    await own.wrapper.get('.test-slot').trigger('mousedown', { button: 0, shiftKey: true });
    await own.wrapper.get('.test-slot').trigger('click');
    await flushPromises();
    expect(own.wrapper.find('.variant-picker').exists()).toBe(true);
    own.wrapper.unmount();
  });
  it('rejects a remembered weapon when the replacement would exceed the budget', async () => {
    const own = harness('weapons', 2, false, [], '', true);
    await own.wrapper.get('.test-slot').trigger('click');
    await flushPromises();
    await own.wrapper.get('[data-entry-id="incompatible"]').trigger('click');
    await flushPromises();
    const variant = own.wrapper.findComponent(VariantImmersivePanel).props('panel').variants[0]!;
    variant.opUsed = 38;
    variant.opTotal = 40;
    variant.weapons[1]!.cost = 0;
    await own.wrapper.get('.test-slot').trigger('mousedown', { button: 0, shiftKey: true });
    await own.wrapper.get('.test-slot').trigger('click');
    await flushPromises();
    expect(own.vm.installVariantWeapon).toHaveBeenCalledTimes(1);
    expect(appFeedback.info).toHaveBeenCalledWith(expect.stringContaining('装配点数不足'));
    expect(own.wrapper.find('.variant-picker').exists()).toBe(false);
    own.wrapper.unmount();
  });
  it.each([
    [null, 0, 2, null],
    ['1.5', 0, 1, '武器装配点数 (OPs) 数值无效'],
    ['1.5', 1, 2, null],
  ] as const)('uses the weapon OP rule for Shift placement with %s and %s available', async (raw, available, calls, problem) => {
    const own = harness('weapons', 2, false, [raw], '', true);
    onTestFinished(() => own.wrapper.unmount());
    const variant = own.wrapper.findComponent(VariantImmersivePanel).props('panel').variants[0]!;
    variant.weapons[1]!.slot.type = 'ENERGY';
    variant.weapons[1]!.cost = 0;
    variant.opUsed = variant.opTotal - available;
    const slot = own.wrapper.get('.test-slot');
    await slot.trigger('click');
    await flushPromises();
    await own.wrapper.get('[data-entry-id="entry_0"]').trigger('click');
    await flushPromises();
    await slot.trigger('mousedown', { button: 0, shiftKey: true });
    await slot.trigger('click');
    await flushPromises();
    expect(own.vm.installVariantWeapon).toHaveBeenCalledTimes(calls);
    if (problem) expect(appFeedback.info).toHaveBeenCalledWith(expect.stringContaining(problem));
    else expect(appFeedback.info).not.toHaveBeenCalled();
  });
  it.each([Number.MAX_SAFE_INTEGER, Number('9223372036854775807')])('stops an unsafe allocation step from %s', async (fluxVents) => {
    const own = harness('weapons', 2, false, [], '', true);
    onTestFinished(() => own.wrapper.unmount());
    own.displayValues.value = {
      ...own.displayValues.value,
      variant: { state: 'present', value: { ...jointObject(own.displayValues.value.variant), fluxVents } },
    };
    appFeedback.choose.mockResolvedValueOnce('allow');
    await own.wrapper.get('.test-vent-step').trigger('click');
    await flushPromises();
    expect(own.vm.updateVariant).not.toHaveBeenCalled();
    expect(appFeedback.choose).not.toHaveBeenCalled();
    expect(appFeedback.info).toHaveBeenCalledWith(expect.stringContaining('整数'));
  });
  it('confirms the first allocation above the hull limit once per editor window', async () => {
    const own = harness('weapons', 2, false, [], '', true);
    const variant = own.wrapper.findComponent(VariantImmersivePanel).props('panel').variants[0]!;
    variant.capacitors = 29;
    variant.vents = 30;
    const value = jointObject(own.vm.displayValues.value.variant);
    own.displayValues.value = {
      ...own.vm.displayValues.value,
      variant: { state: 'present', value: { ...value, fluxCapacitors: 29, fluxVents: 30 } },
    };
    appFeedback.choose.mockResolvedValueOnce('allow');

    await own.wrapper.get('.test-capacitor-step').trigger('click');
    await flushPromises();
    expect(appFeedback.choose).not.toHaveBeenCalled();
    expect(own.vm.updateVariant).toHaveBeenCalledTimes(1);
    variant.capacitors = 30;
    const overLimitValue = jointObject(own.vm.displayValues.value.variant);
    own.displayValues.value = {
      ...own.vm.displayValues.value,
      variant: { state: 'present', value: { ...overLimitValue, fluxCapacitors: 30 } },
    };
    await own.wrapper.get('.test-capacitor-step').trigger('click');
    await flushPromises();
    expect(appFeedback.choose).toHaveBeenCalledOnce();
    expect(own.vm.updateVariant).toHaveBeenCalledTimes(2);
    await own.wrapper.get('.test-vent-step').trigger('click');
    await flushPromises();
    expect(appFeedback.choose).toHaveBeenCalledOnce();
    expect(own.vm.updateVariant).toHaveBeenCalledTimes(3);
    own.wrapper.unmount();

    const next = harness('weapons', 2, false, [], '', true);
    const nextVariant = next.wrapper.findComponent(VariantImmersivePanel).props('panel').variants[0]!;
    nextVariant.capacitors = 30;
    const nextValue = jointObject(next.vm.displayValues.value.variant);
    next.displayValues.value = {
      ...next.vm.displayValues.value,
      variant: { state: 'present', value: { ...nextValue, fluxCapacitors: 30 } },
    };
    appFeedback.choose.mockResolvedValueOnce(null).mockResolvedValueOnce('allow');
    await next.wrapper.get('.test-capacitor-step').trigger('click');
    await flushPromises();
    expect(appFeedback.choose).toHaveBeenCalledTimes(2);
    expect(next.vm.updateVariant).not.toHaveBeenCalled();
    await next.wrapper.get('.test-capacitor-step').trigger('click');
    await flushPromises();
    expect(appFeedback.choose).toHaveBeenCalledTimes(3);
    expect(next.vm.updateVariant).toHaveBeenCalledOnce();
    next.wrapper.unmount();
  });
  it.each(['.test-slot', '.test-module', '.variant-wing-tile'])('keeps Escape within the picker opened from %s', async (selector) => {
    const own = harness('weapons', 2, false, [], '', 'teleport');
    onTestFinished(() => own.wrapper.unmount());
    const trigger = own.wrapper.get<HTMLButtonElement>(selector);
    const panel = own.wrapper.getComponent(VariantImmersivePanel);
    for (let n = 0; n < 2; n++) {
      trigger.element.focus();
      await trigger.trigger('click');
      await flushPromises();
      const picker = own.wrapper.getComponent(VariantPicker);
      expect(document.activeElement).toBe(picker.get('.variant-picker').element);
    }
    const surface = own.wrapper.getComponent(VariantPicker).get('.variant-picker');
    await surface.trigger('keydown', { key: 'Escape' });
    await flushPromises();
    expect(own.wrapper.findComponent(VariantPicker).exists()).toBe(false);
    expect(document.activeElement).toBe(trigger.element);
    await trigger.trigger('click');
    await flushPromises();
    trigger.element.focus();
    expect(panel.vm.cancelPicker()).toBe(true);
    await flushPromises();
    expect(panel.vm.cancelPicker()).toBe(false);
    expect(document.activeElement).toBe(trigger.element);
  });
  it('shares empty refit gaps with the scene and keeps controls and drags separate', async () => {
    const own = harness('wings', 2, false, [], '', true);
    onTestFinished(() => own.wrapper.unmount());
    for (const gap of ['.variant-refit-tools', '.variant-refit-actions', '.variant-wing-bays']) {
      const box = own.wrapper.get(gap);
      own.pointer.mockClear();
      for (const event of ['mousemove', 'mousedown', 'contextmenu', 'mouseout']) await box.trigger(event);
      expect(own.pointer.mock.calls.map(([event]) => event.type)).toEqual(['mousemove', 'mousedown', 'contextmenu']);
    }
    expect(own.leave).toHaveBeenCalledTimes(3);
    own.pointer.mockClear();
    for (const control of ['.variant-wing-tile', '.variant-cut-button', '.test-hullmods']) {
      await own.wrapper.get(control).trigger('mousedown');
      await own.wrapper.get(control).trigger('mousemove');
    }
    const gap = own.wrapper.get('.variant-wing-bays');
    await gap.trigger('mousedown', { button: 2, clientX: 40, clientY: 50 });
    await gap.trigger('mousemove', { buttons: 2, clientX: 60, clientY: 50 });
    await gap.trigger('mouseup', { button: 2 });
    await gap.trigger('contextmenu');
    expect(own.pointer).not.toHaveBeenCalled();
    expect(own.pan).toHaveBeenCalledWith(20, 0);
    await gap.trigger('wheel', { deltaY: -1 });
    expect(own.wheel).toHaveBeenCalledOnce();
  });
  it.each(['blur', 'pointercancel'])('pans across overlays and ends on %s', async (boundary) => {
    const own = harness('weapons', 2, false, [], '', true);
    onTestFinished(() => own.wrapper.unmount());
    const information = own.wrapper.findComponent({ name: 'VariantRefitStats' });
    await information.trigger('mousedown', { button: 2, clientX: 600, clientY: 100 });
    await own.wrapper.get('.test-slot').trigger('mousemove', { buttons: 2, clientX: 580, clientY: 120 });
    await information.trigger('mousemove', { buttons: 2, clientX: 590, clientY: 140 });
    expect(own.pan.mock.calls).toEqual([
      [-20, 20],
      [10, 20],
    ]);
    window.dispatchEvent(new MouseEvent('mouseup', { button: 2 }));
    await information.trigger('mousemove', { clientX: 600, clientY: 150 });
    expect(own.pan).toHaveBeenCalledTimes(2);
    await information.trigger('contextmenu');
    expect(own.vm.installVariantWeapon).not.toHaveBeenCalled();
    await information.trigger('mousedown', { button: 2, clientX: 600, clientY: 100 });
    window.dispatchEvent(new Event(boundary));
    await information.trigger('mousemove', { buttons: 0, clientX: 620, clientY: 100 });
    expect(own.pan).toHaveBeenCalledTimes(2);
    await information.trigger('mousedown', { button: 2, clientX: 620, clientY: 100 });
    await information.trigger('mousemove', { buttons: 2, clientX: 630, clientY: 110 });
    expect(own.pan).toHaveBeenLastCalledWith(10, 10);
    expect(own.pan).toHaveBeenCalledTimes(3);
    own.wrapper.unmount();
    window.dispatchEvent(new MouseEvent('mousemove', { buttons: 0, clientX: 640, clientY: 120 }));
    expect(own.pan).toHaveBeenCalledTimes(3);
  });
  it.each(['weapons', 'wings'] as const)('keeps built-in %s on a right click', async (kind) => {
    const own = harness(kind, 2, false, [], '', true);
    const variant = own.wrapper.findComponent(VariantImmersivePanel).props('panel').variants[0]!;
    if (kind === 'wings') variant.wings[0]!.builtin = true;
    else variant.weapons[1]!.builtin = true;
    await own.wrapper.get(kind === 'wings' ? '.variant-wing-tile' : '.test-slot').trigger('contextmenu');
    await flushPromises();
    expect(own.vm.installVariantWeapon).not.toHaveBeenCalled();
    expect(own.vm.updateVariant).not.toHaveBeenCalled();
    own.wrapper.unmount();
  });
  it.each(['weapons', 'wings', 'variants'] as const)('uses formal %s removal only for a stationary right click', async (kind) => {
    const own = harness(kind, 2, false, [], '', true);
    if (kind === 'variants')
      own.wrapper.findComponent(VariantImmersivePanel).props('panel').variants[0]!.weapons[1]!.slot.type = 'STATION_MODULE';
    const target = own.wrapper.get(kind === 'wings' ? '.variant-wing-tile' : '.test-slot');
    await target.trigger('mousedown', { button: 2, clientX: 20, clientY: 20 });
    await target.trigger('mousemove', { buttons: 2, clientX: 24, clientY: 20 });
    await target.trigger('mousemove', { buttons: 2, clientX: 20, clientY: 20 });
    await target.trigger('contextmenu');
    await flushPromises();
    expect(own.vm.installVariantWeapon).not.toHaveBeenCalled();
    expect(own.vm.installVariantModule).not.toHaveBeenCalled();
    expect(own.vm.updateVariant).not.toHaveBeenCalled();
    await target.trigger('mousedown', { button: 2, clientX: 20, clientY: 20 });
    await target.trigger('contextmenu');
    await flushPromises();
    if (kind === 'wings') {
      expect(own.vm.updateVariant).toHaveBeenCalledWith('variant', expect.any(Function));
      const update = vi.mocked(own.vm.updateVariant).mock.calls[0]![1];
      expect(update({ wings: ['sample', 'retained'] })).toMatchObject({ wings: ['', 'retained'] });
    } else
      expect(kind === 'variants' ? own.vm.installVariantModule : own.vm.installVariantWeapon).toHaveBeenCalledWith(
        'variant',
        'WS2',
        '',
        false,
      );
    expect(own.wrapper.find('.variant-picker').exists()).toBe(false);
    own.wrapper.unmount();
  });
  it.each(['weapons', 'wings', 'variants'] as const)('closes the %s picker and details when preparation begins', async (kind) => {
    const own = harness(kind, 2, false, [], '', true);
    await own.wrapper.get(kind === 'variants' ? '.test-module' : kind === 'weapons' ? '.test-slot' : '.variant-wing-tile').trigger('click');
    await flushPromises();
    await own.wrapper.get('.variant-picker-list .variant-candidate-card').trigger('mouseenter');
    expect(own.wrapper.find('.variant-picker-tooltip').exists()).toBe(true);
    own.cancelVariantAction.mockClear();
    own.blocked.value = true;
    await flushPromises();
    expect(own.wrapper.find('.variant-picker').exists()).toBe(false);
    expect(own.wrapper.find('.variant-picker-tooltip').exists()).toBe(false);
    expect(own.cancelVariantAction).not.toHaveBeenCalled();
    own.blocked.value = false;
    await flushPromises();
    expect(own.wrapper.find('.variant-picker').exists()).toBe(false);
    own.wrapper.unmount();
  });
  it.each(['weapons', 'wings'] as const)('reuses the panel catalog across repeated %s picker slots', async (kind) => {
    const own = harness(kind, 2, false, [], '', 'teleport');
    onTestFinished(() => own.wrapper.unmount());
    const trigger = own.wrapper.get(kind === 'weapons' ? '.test-slot' : '.variant-wing-tile');
    for (let n = 0; n < 2; n++) {
      await trigger.trigger('click');
      await flushPromises();
      const picker = own.wrapper.getComponent(VariantPicker);
      expect(picker.get('.variant-picker-list .variant-candidate-card').text()).toBe(kind === 'weapons' ? '实弹炮' : '能量炮');
      picker.vm.cancel();
      await flushPromises();
      expect(own.wrapper.findComponent(VariantPicker).exists()).toBe(false);
    }
    expect(mocks.catalog.mock.calls).toEqual([
      ['weapons', undefined],
      ['wings', undefined],
      ['hullmods', undefined],
    ]);
  });
  it('moves the existing refit controls into the dialog and restores the same focus target on return', async () => {
    const own = harness('weapons', 2, false, [], '', 'teleport');
    onTestFinished(() => own.wrapper.unmount());
    const button = own.wrapper.get('.test-hullmods');
    for (const action of ['return', 'escape']) {
      await button.trigger('click');
      await flushPromises();
      const dialog = document.querySelector<HTMLElement>('.variant-hullmod-dialog')!;
      expect(dialog.querySelector('.test-hullmods')).toBe(button.element);
      expect(dialog.querySelectorAll('.variant-hullmod-row').length).toBeGreaterThan(0);
      const input = dialog.querySelector<HTMLInputElement>('details input')!;
      input.value = 'cancelled';
      input.dispatchEvent(new Event('input', { bubbles: true }));
      await flushPromises();
      expect(own.inputs.dirty.value).toBe(true);
      if (action === 'return') await button.trigger('click');
      else input.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'Escape' }));
      await flushPromises();
      expect(own.inputs.dirty.value).toBe(false);
      expect(own.vm.applyVariantAction).not.toHaveBeenCalled();
      expect(own.wrapper.get('.test-hullmods').element).toBe(button.element);
      expect(document.activeElement).toBe(button.element);
      expect(dialog.isConnected).toBe(false);
    }
    expect(mocks.catalog.mock.calls).toEqual([
      ['weapons', undefined],
      ['wings', undefined],
      ['hullmods', undefined],
    ]);
  });
  it.each([true, false])('retains the selector and manual input until its own module save settles: %s', async (accepted) => {
    // A stub Teleport is recreated on parent rerenders. The real one must retain the registered input.
    const own = harness('variants', 2, false, [], '', 'teleport');
    let complete!: (accepted: boolean) => void;
    const pending = new Promise<boolean>((resolve) => (complete = resolve));
    try {
      vi.mocked(own.vm.installVariantModule).mockImplementationOnce(async () => {
        own.vm.variantActionPending.value = true;
        own.vm.referenceChanging.value = true;
        own.blocked.value = true;
        const result = await pending;
        own.vm.referenceChanging.value = false;
        own.blocked.value = false;
        own.vm.variantActionPending.value = false;
        return result;
      });
      await own.wrapper.get('.test-module').trigger('click');
      await flushPromises();
      const owner = own.wrapper.getComponent(VariantPicker);
      const picker = owner.get('.variant-picker').element;
      await owner.get('.variant-picker-heading input').setValue('Hull');
      const input = owner.get<HTMLInputElement>('footer input');
      await input.setValue('pending_module');
      await input.trigger('keydown', { key: 'Enter' });
      await flushPromises();
      expect(own.vm.installVariantModule).toHaveBeenCalledExactlyOnceWith('variant', 'WS2', 'pending_module', true);
      expect(owner.get('.variant-picker').isVisible()).toBe(false);
      expect(input.element.isConnected).toBe(true);
      complete(accepted);
      await flushPromises();
      expect(own.inputs.dirty.value).toBe(!accepted);
      if (accepted) {
        expect(own.wrapper.findComponent(VariantPicker).exists()).toBe(false);
        expect(picker.isConnected).toBe(false);
      } else {
        expect(owner.get('.variant-picker').element).toBe(picker);
        expect(owner.get('.variant-picker').isVisible()).toBe(true);
        expect(owner.get<HTMLInputElement>('.variant-picker-heading input').element.value).toBe('Hull');
        expect(input.element.value).toBe('pending_module');
        expect(document.activeElement).toBe(input.element);
      }
    } finally {
      complete(false);
      await flushPromises();
      own.wrapper.unmount();
    }
  });
  it('opens the module picker for a scene module event and preserves its parent target', async () => {
    const own = harness('variants', 2, false, [], '', true);
    await flushPromises();
    await own.wrapper.get('.test-module').trigger('click');
    await flushPromises();
    expect(own.wrapper.findComponent(VariantPicker).props('kind')).toBe('variants');
    expect(own.wrapper.findComponent(VariantPicker).props('moduleContext')?.snapshot.root.id).toBe('aurora_refit');
    await own.wrapper.get('.variant-refit-tools button:last-child').trigger('click');
    const sourceSelect = own.wrapper.getComponent(NSelect);
    sourceSelect.vm.$emit('update:value', ['core']);
    await own.wrapper.get('.test-blank').trigger('click');
    await flushPromises();
    expect(own.wrapper.find('.variant-picker').exists()).toBe(false);
    await own.wrapper.get('.test-module').trigger('click');
    await flushPromises();
    expect(sourceSelect.props('value')).toEqual(['core']);
    expect(own.wrapper.findAll('.variant-picker [data-entry-id]').map((card) => card.attributes('data-entry-id'))).toEqual([
      'incompatible',
    ]);
    own.wrapper.unmount();
  });
  it('shows effective modules, searches hull names and keeps the installed module available for unloading', async () => {
    const own = harness('variants');
    await flushPromises();
    expect(
      own.picker
        .findAll('[data-entry-id]')
        .filter((card) => card.isVisible())
        .map((card) => card.attributes('data-entry-id')),
    ).toEqual(['compatible', 'incompatible']);
    expect(own.picker.get('.variant-current-title').text()).toBe('当前模块');
    await own.wrapper.find('input').setValue('Hull 1');
    await flushPromises();
    expect(own.picker.get('[data-entry-id=incompatible]').isVisible()).toBe(true);
    expect(own.picker.find('[data-entry-id=compatible]').exists()).toBe(false);
    await own.picker.findAll('.variant-candidate-card')[0]!.trigger('click');
    expect(own.picker.emitted('select')?.at(-1)).toEqual(['', 'normal']);
    expect(own.picker.get('.variant-module-edit').attributes('disabled')).toBeDefined();
    own.wrapper.unmount();
  });
  it.each(['weapons', 'wings', 'variants'] as const)('filters %s through the window source selection', async (kind) => {
    const own = harness(kind, 2, false, [], '', true);
    onTestFinished(() => own.wrapper.unmount());
    const base = mocks.entries[0]!;
    for (const [id, source, root] of [
      ['core-candidate', 'core', 'M:/game/starsector-core'],
      ['ref-a-candidate', 'reference', 'M:/ref-a'],
      ['ref-b-candidate', 'reference', 'M:/ref-b'],
    ] as const) {
      mocks.entries.push({ ...base, id, source: { ...base.source, source, root }, spec: { type: 'BALLISTIC', size: 'SMALL' } });
    }
    await own.wrapper.get(kind === 'variants' ? '.test-module' : kind === 'weapons' ? '.test-slot' : '.variant-wing-tile').trigger('click');
    await flushPromises();
    await own.wrapper.get('.variant-refit-tools button:last-child').trigger('click');
    const select = own.wrapper.getComponent(NSelect);
    expect(select.props('options')?.map((option) => option.label)).toEqual([
      '原版 (Core)',
      '本 MOD',
      'Reference (ref-a)',
      'Reference (ref-b)',
      'Empty reference',
    ]);
    const keys = select.props('options')!.map((option) => String(option.value));
    expect(select.props('value')).toEqual(keys);
    const visible = () =>
      own.wrapper
        .get('.variant-picker-list')
        .findAll('[data-entry-id]')
        .filter((card) => card.isVisible())
        .map((card) => card.attributes('data-entry-id'));
    const candidates = ['core-candidate', 'ref-a-candidate', 'ref-b-candidate'];
    expect(visible()).toEqual(expect.arrayContaining(candidates));
    const search = own.wrapper.get<HTMLInputElement>('.variant-picker-heading input');
    await search.setValue('candidate');
    await flushPromises();
    select.vm.$emit('update:value', [keys[3]!]);
    await flushPromises();
    expect(select.props('value')).toEqual([keys[3]]);
    expect(visible()).toEqual(['ref-b-candidate']);
    select.vm.$emit('update:value', []);
    await flushPromises();
    expect(visible()).toEqual([]);
    expect(search.element.value).toBe('candidate');
    mocks.referenceMods.push({ modRoot: 'M:/new-ref', name: 'New reference' });
    await flushPromises();
    expect(select.props('value')).toEqual([select.props('options')!.at(-1)!.value]);
    select.vm.$emit('update:value', [keys[0]!, keys[2]!]);
    await flushPromises();
    expect(
      visible()
        .filter((id) => id?.endsWith('-candidate'))
        .sort(),
    ).toEqual(['core-candidate', 'ref-a-candidate']);
  });
  it('releases filtered candidate nodes and recreates them when they match again', async () => {
    const own = harness();
    await flushPromises();
    await own.wrapper.find('[aria-label=实弹]').trigger('click');
    await flushPromises();
    const card = own.wrapper.get('[data-entry-id=incompatible]');
    await own.wrapper.find('input').setValue('能量');
    await flushPromises();
    expect(own.wrapper.find('[data-entry-id=incompatible]').exists()).toBe(false);
    await own.wrapper.find('input').setValue('');
    await flushPromises();
    expect(own.wrapper.get('[data-entry-id=incompatible]').element).not.toBe(card.element);
    own.wrapper.unmount();
  });
  it('replaces the empty deck graphic with its source while retaining the slot button', async () => {
    const own = harness('wings', 2, false, [], '', true, true);
    await flushPromises();
    const slot = own.wrapper.find('.variant-wing-tile');
    expect(slot.find('img[alt="空置战机甲板"]').exists()).toBe(true);
    const resource = {
      source: 'core' as const,
      ownerKind: 'ship' as const,
      ownerId: 'refit-ui',
      key: 'fighterButtonBlank',
      relPath: 'deck.png',
    };
    const snapshot = own.displaySnapshot.value;
    deckMedia.dataUrl.mockReturnValue('deck.png');
    own.displaySnapshot.value = {
      ...snapshot,
      referenceSettings: { ...snapshot.referenceSettings, resources: { fighterButtonBlank: resource } },
    };
    await flushPromises();
    expect(deckMedia.replaceCollection).toHaveBeenLastCalledWith('s', 'empty-decks', [resource]);
    expect(slot.find('img').attributes('src')).toBe('deck.png');
    own.displaySnapshot.value = snapshot;
    await flushPromises();
    expect(own.wrapper.find('.variant-wing-tile').element).toBe(slot.element);
    expect(slot.find('img[alt="空置战机甲板"]').exists()).toBe(true);
    own.wrapper.unmount();
    deckMedia.dataUrl.mockReturnValue('');
  });
  it.each(['weapons', 'wings'] as const)('closes the %s panel from an empty scene hit and cancels its pending action', async (kind) => {
    const own = harness(kind, 2, false, [], '', true);
    await flushPromises();
    await own.wrapper.find(kind === 'weapons' ? '.test-slot' : '.variant-wing-tile').trigger('click');
    await flushPromises();
    expect(own.wrapper.find('.variant-picker').exists()).toBe(true);
    await own.wrapper.find('footer input').setValue('unfinished');
    expect(own.inputs.dirty.value).toBe(true);
    await own.wrapper.find('.test-blank').trigger('click');
    await flushPromises();
    expect(own.wrapper.find('.variant-picker').exists()).toBe(false);
    expect(own.inputs.dirty.value).toBe(false);
    expect(own.cancelVariantAction).toHaveBeenCalled();
    own.wrapper.unmount();
  });
  it('shows the six defaults and lets a manually enabled large size expand the result', async () => {
    const own = harness();
    mocks.entries.push({ ...mocks.entries[0]!, id: 'large', label: '大型能量', spec: { type: 'ENERGY', size: 'LARGE' } });
    await flushPromises();
    expect(own.wrapper.findAll('[role=checkbox]')).toHaveLength(6);
    expect(own.wrapper.findAll('[role=checkbox][aria-checked=true]').map((box) => box.attributes('aria-label'))).toEqual([
      '能量',
      '小型',
      '中型',
    ]);
    expect(own.wrapper.find('[data-entry-id=large]').exists()).toBe(false);
    await own.wrapper.find('[aria-label=大型]').trigger('click');
    await flushPromises();
    expect(own.wrapper.find('[data-entry-id=large]').exists()).toBe(true);
    await own.wrapper.find('[aria-label=能量]').trigger('click');
    expect(own.wrapper.findAll('.variant-picker-list .variant-candidate-card').filter((row) => row.isVisible())).toHaveLength(0);
    own.wrapper.unmount();
  });
  it('awaits manual confirmation and keeps rejected raw ID registered for save', async () => {
    const own = harness();
    await flushPromises();
    own.commitManual.mockResolvedValue(false);
    await own.wrapper.find('footer input').setValue('missing');
    expect(await own.inputs.commit()).toBe(false);
    expect(own.inputs.dirty.value).toBe(true);
    expect((own.wrapper.find('footer input').element as HTMLInputElement).value).toBe('missing');
    own.wrapper.unmount();
  });
  it.each(['weapons', 'wings'] as const)('shows only named candidates when the %s slot is empty', async (kind) => {
    const own = harness(kind);
    await flushPromises();
    expect(own.wrapper.find('.variant-current-title').text()).toContain('当前装备');
    own.current.value = '';
    await flushPromises();
    expect(own.wrapper.find('.variant-current-title').exists()).toBe(false);
    expect(own.wrapper.find('.variant-picker-tooltip').exists()).toBe(false);
    const cards = own.wrapper.findAll('.variant-picker-list [data-entry-id]').filter((row) => row.isVisible());
    expect(cards.map((card) => card.attributes('data-entry-id'))).toEqual(
      kind === 'weapons' ? ['compatible'] : ['compatible', 'incompatible'],
    );
    await cards[0]!.trigger('mouseenter');
    expect(own.wrapper.find('.variant-picker-tooltip aside').text()).toBe('compatible');
    await cards[0]!.trigger('click');
    expect(own.picker.emitted('select')).toEqual([['compatible', 'normal']]);
    own.wrapper.unmount();
  });
  it.each(['weapons', 'wings'] as const)('orders %s by descending OP through search, filtering and scrolling', async (kind) => {
    const own = harness(kind, 2, false, [5, 20, 10, 20, null, 0]);
    await flushPromises();
    const list = own.wrapper.find('.variant-picker-list');
    Object.defineProperty(list.element, 'clientHeight', { value: 468, configurable: true });
    await list.trigger('scroll');
    const ids = () =>
      own.wrapper
        .findAll('.variant-picker-list [data-entry-id]')
        .filter((row) => row.isVisible())
        .map((row) => row.attributes('data-entry-id'));
    const descending = ['entry_1', 'entry_3', 'entry_2', 'entry_0', 'entry_4', 'entry_5'];
    expect(ids()).toEqual(descending);
    await own.wrapper.find('input').setValue('候选');
    expect(ids()).toEqual(descending);
    if (kind === 'weapons') {
      await own.wrapper.find('[aria-label=大型]').trigger('click');
      expect(ids()).toEqual(descending);
    }
    await own.wrapper.find('input').setValue('entry_0');
    expect(ids()).toEqual(['entry_0']);
    await own.wrapper.find('input').setValue('');
    await flushPromises();
    expect(ids()).toEqual(descending);
    list.element.scrollTop = 234;
    await list.trigger('scroll');
    list.element.scrollTop = 0;
    await list.trigger('scroll');
    expect(ids()).toEqual(descending);
    own.wrapper.unmount();
  });
  it('selects a marked weapon for a SYSTEM slot and sends removal through the same equipment action', async () => {
    const own = harness('weapons', 2, true, [], '', true);
    onTestFinished(() => own.wrapper.unmount());
    const slot = own.wrapper.findComponent(VariantImmersivePanel).props('panel').variants[0]!.weapons[1]!.slot;
    slot.type = 'SYSTEM';
    await own.wrapper.get('.variant-refit-tools button:last-child').trigger('click');
    const [checkbox, showWeapons] = own.wrapper.findAll('[role="checkbox"]');
    const slotTarget = own.wrapper.get('.test-slot');
    const clear = own.wrapper.get('button.variant-refit-actions-button:last-child');
    expect(checkbox!.attributes('aria-checked')).toBe('false');
    await clear.trigger('click');
    expect(own.vm.stripVariantBranch).toHaveBeenLastCalledWith('variant', false);
    await slotTarget.trigger('click');
    await slotTarget.trigger('contextmenu');
    await flushPromises();
    expect(own.wrapper.findComponent(VariantPicker).exists()).toBe(false);
    expect(own.vm.installVariantWeapon).not.toHaveBeenCalled();
    await checkbox!.trigger('click');
    expect(checkbox!.attributes('aria-checked')).toBe('true');
    await clear.trigger('click');
    expect(own.vm.stripVariantBranch).toHaveBeenLastCalledWith('variant', true);
    await slotTarget.trigger('click');
    await flushPromises();
    const manual = own.wrapper.get('footer input');
    await manual.setValue('fixture_pending');
    expect(own.inputs.dirty.value).toBe(true);
    await checkbox!.trigger('click');
    expect(own.wrapper.findComponent(VariantPicker).exists()).toBe(false);
    expect(own.inputs.dirty.value).toBe(false);
    await checkbox!.trigger('click');
    await showWeapons!.trigger('click');
    await slotTarget.trigger('click');
    await flushPromises();
    await own.wrapper.get('[data-entry-id="system"]').trigger('click');
    await flushPromises();
    expect(own.vm.installVariantWeapon).toHaveBeenCalledExactlyOnceWith('variant', 'WS2', 'system', false);
    await own.wrapper.get('.test-slot').trigger('contextmenu');
    await flushPromises();
    expect(own.vm.installVariantWeapon).toHaveBeenLastCalledWith('variant', 'WS2', '', false);
  });
  it('opens the actual built-in weapon details without enabling any slot edit', async () => {
    const own = harness('weapons', 2, true, [], '', true);
    onTestFinished(() => own.wrapper.unmount());
    const weapon = own.wrapper.findComponent(VariantImmersivePanel).props('panel').variants[0]!.weapons[1]!;
    weapon.builtin = true;
    weapon.slot.type = 'SYSTEM';
    await own.wrapper.get('.variant-refit-tools button:last-child').trigger('click');
    await own.wrapper.findAll('[role="checkbox"]')[0]!.trigger('click');
    await own.wrapper.get('.test-slot').trigger('contextmenu');
    await flushPromises();
    expect(own.vm.installVariantWeapon).not.toHaveBeenCalled();
    await own.wrapper.get('.test-slot').trigger('keydown', { key: 'Enter' });
    await flushPromises();
    expect(document.body.querySelector('[role="dialog"] aside')?.textContent).toBe(weapon.id);
    expect(own.wrapper.findComponent(VariantPicker).exists()).toBe(false);
  });
  it('checks the installed card even when marked candidates are hidden', async () => {
    const own = harness('weapons', 2, true, [], 'system');
    onTestFinished(() => own.wrapper.unmount());
    await flushPromises();
    expect(own.wrapper.get('.variant-current-title + .variant-candidate-card').attributes('diagnostic')).toContain(
      '这件武器带有 SYSTEM 标记。',
    );
  });
  it.each([
    ['ENERGY', true, false, true],
    ['ENERGY', false, true, true],
    ['ENERGY', true, true, true],
    ['ENERGY', false, false, false],
    ['SYSTEM', true, false, false],
  ] as const)('shows the %s slot warning for CSV=%s and spec=%s', async (type, csv, spec, expected) => {
    const own = harness('weapons', 2, true, [], '', true);
    onTestFinished(() => own.wrapper.unmount());
    const weapon = own.wrapper.findComponent(VariantImmersivePanel).props('panel').variants[0]!.weapons[1]!;
    weapon.slot.type = type;
    const index = mocks.entries.findIndex((entry) => entry.id === 'system');
    mocks.entries[index] = {
      ...mocks.entries[index]!,
      data: { id: 'system', OPs: '3', hints: csv ? 'SYSTEM' : '' },
      spec: { size: 'SMALL', type: 'ENERGY', aiHints: spec ? ['SYSTEM'] : [] },
    };
    await own.wrapper.get('.variant-refit-tools button:last-child').trigger('click');
    const [editSlots, showWeapons] = own.wrapper.get('[aria-label="装配杂项"]').findAll('[role="checkbox"]');
    if (type === 'SYSTEM') await editSlots!.trigger('click');
    await showWeapons!.trigger('click');
    await own.wrapper.get('.test-slot').trigger('click');
    await flushPromises();
    const diagnostic = own.wrapper.get('.variant-picker-list [data-entry-id="system"]').attributes('diagnostic');
    expect(diagnostic?.includes('这件武器带有 SYSTEM 标记。')).toBe(expected);
  });
  it.each(['ENERGY', 'SYSTEM'])('toggles marked candidates for a %s slot while preserving the current search', async (type) => {
    const own = harness('weapons', 2, true, [], '', true);
    onTestFinished(() => own.wrapper.unmount());
    const weapon = own.wrapper.findComponent(VariantImmersivePanel).props('panel').variants[0]!.weapons[1]!;
    weapon.slot.type = type;
    const misc = own.wrapper.get('.variant-refit-tools button:last-child');
    expect(misc.text()).toBe('杂项');
    expect(own.wrapper.find('[aria-label="装配杂项"]').exists()).toBe(false);
    await misc.trigger('click');
    const [editSlots, showWeapons] = own.wrapper.get('[aria-label="装配杂项"]').findAll('[role="checkbox"]');
    expect(showWeapons!.text()).toBe('显示 SYSTEM 武器');
    expect(showWeapons!.attributes('aria-checked')).toBe('false');
    if (type === 'SYSTEM') await editSlots!.trigger('click');
    await own.wrapper.get('.test-slot').trigger('click');
    await flushPromises();

    const markedIds = () =>
      own.wrapper
        .findAll('.variant-picker-list [data-entry-id^="system"]')
        .filter((item) => item.isVisible())
        .map((item) => item.attributes('data-entry-id'));
    expect(markedIds()).toEqual([]);
    await showWeapons!.trigger('click');
    await flushPromises();
    expect(markedIds()).toEqual(['system', 'system-decoration']);
    const search = own.wrapper.get<HTMLInputElement>('.variant-picker-heading input');
    await search.setValue('system-decoration');
    await flushPromises();
    expect(markedIds()).toEqual(['system-decoration']);
    await showWeapons!.trigger('click');
    await flushPromises();
    expect(markedIds()).toEqual([]);
    expect(search.element.value).toBe('system-decoration');
  });
  it('applies system hints when showing all weapons and searching', async () => {
    const own = harness('weapons', 2, true);
    await flushPromises();
    expect(own.wrapper.findAll('.variant-picker-list .variant-candidate-card').filter((row) => row.isVisible())).toHaveLength(1);
    await own.wrapper.find('[aria-label=实弹]').trigger('click');
    await flushPromises();
    expect(own.wrapper.findAll('.variant-picker-list .variant-candidate-card').filter((row) => row.isVisible()).length).toBeLessThan(20);
    await own.wrapper.find('input').setValue('system');
    await flushPromises();
    expect(own.wrapper.findAll('.variant-picker-list .variant-candidate-card').filter((row) => row.isVisible())).toHaveLength(0);
    own.wrapper.unmount();
  });
  it('mounts only the list window and focuses the last candidate through keyboard navigation', async () => {
    const own = harness('weapons', 200);
    await flushPromises();
    expect(own.wrapper.findAll('.variant-picker-list .variant-candidate-card').filter((row) => row.isVisible()).length).toBeLessThan(20);
    const list = own.wrapper.find('.variant-picker-list');
    Object.defineProperty(list.element, 'clientHeight', { value: 234, configurable: true });
    await list.trigger('scroll');
    await flushPromises();
    expect(own.wrapper.findAll('.variant-picker-list .variant-candidate-card').filter((row) => row.isVisible()).length).toBeLessThan(20);
    await own.wrapper.find('.variant-picker-list .variant-candidate-card').trigger('keydown', { key: 'End' });
    await flushPromises();
    expect(
      own.wrapper
        .findAll('.variant-picker-list .variant-candidate-card')
        .filter((row) => row.isVisible())
        .at(-1)!
        .text(),
    ).toBe('候选 199');
    own.wrapper.unmount();
  });
  it('defaults to compatible entries and searches formal ID and Chinese names', async () => {
    const own = harness();
    await flushPromises();
    expect(own.wrapper.findAll('.variant-picker-list .variant-candidate-card').filter((row) => row.isVisible())).toHaveLength(1);
    await own.wrapper.find('[aria-label=实弹]').trigger('click');
    await flushPromises();
    expect(own.wrapper.findAll('.variant-picker-list .variant-candidate-card').filter((row) => row.isVisible()).length).toBeLessThan(20);
    await own.wrapper.find('input').setValue('  INCOMPATIBLE  ');
    await flushPromises();
    expect(own.wrapper.findAll('.variant-picker-list .variant-candidate-card').filter((row) => row.isVisible())).toHaveLength(1);
    expect(own.wrapper.find('.variant-picker-list .variant-candidate-card').text()).toContain('实弹炮');
    await own.wrapper.find('input').setValue('能量');
    await flushPromises();
    expect(own.wrapper.find('.variant-picker-list .variant-candidate-card').text()).toContain('能量炮');
    own.wrapper.unmount();
  });
  it('leaves composing Enter and Escape with the IME before committing one manual ID', async () => {
    const own = harness();
    onTestFinished(() => own.wrapper.unmount());
    await flushPromises();
    const input = own.wrapper.get('input[placeholder="手动填写 ID"]');
    await input.setValue('pending_id');
    for (const key of ['Enter', 'Escape']) {
      const event = new KeyboardEvent('keydown', { key, isComposing: true, bubbles: true, cancelable: true });
      input.element.dispatchEvent(event);
      await flushPromises();
      expect(event.defaultPrevented).toBe(false);
      expect(own.inputs.dirty.value).toBe(true);
      expect(own.picker.emitted('close')).toBeUndefined();
      expect(own.commitManual).not.toHaveBeenCalled();
    }
    await input.setValue('confirmed_id');
    await input.trigger('keydown', { key: 'Enter' });
    await flushPromises();
    expect(own.commitManual).toHaveBeenCalledExactlyOnceWith('confirmed_id');
    expect(own.inputs.dirty.value).toBe(false);
  });
  it('registers unfinished manual input and cancels it through the owner', async () => {
    const own = harness();
    await flushPromises();
    const manual = own.wrapper.find('footer input');
    await manual.setValue('missing_id');
    expect(own.inputs.dirty.value).toBe(true);
    await own.inputs.commit();
    expect(own.commitManual).toHaveBeenCalledWith('missing_id');
    expect(own.inputs.dirty.value).toBe(false);
    await manual.setValue('cancelled');
    own.picker.vm.cancel();
    expect(own.inputs.dirty.value).toBe(false);
    expect(own.commitManual).toHaveBeenCalledTimes(1);
    own.wrapper.unmount();
  });
  it.each(['weapons', 'wings'] as const)('cancels the %s selector and unfinished ID through its blank-area entry', async (kind) => {
    const own = harness(kind);
    await flushPromises();
    expect(own.wrapper.find('header button.variant-cut-button').exists()).toBe(false);
    await own.wrapper.find('footer input').setValue('cancelled');
    await own.wrapper.find('input').trigger('click');
    await own.wrapper.find('.variant-picker-filters').trigger('click');
    await own.wrapper.find('.variant-picker-list .variant-candidate-card').trigger('mouseenter');
    await own.wrapper.find('.variant-picker-tooltip').trigger('click');
    expect(own.picker.emitted('close')).toBeUndefined();
    own.picker.vm.cancel();
    expect(own.picker.emitted('close')).toEqual([[]]);
    expect(own.inputs.dirty.value).toBe(false);
    expect(own.commitManual).not.toHaveBeenCalled();
    own.wrapper.unmount();
    expect(own.inputs.dirty.value).toBe(false);
  });
  it('keeps the hovered weapon under the pointer when toggling comparison', async () => {
    vi.stubGlobal('innerWidth', 1366);
    const own = harness();
    onTestFinished(() => own.wrapper.unmount());
    await own.wrapper.get('[aria-label=实弹]').trigger('click');
    await flushPromises();
    const card = own.wrapper.get('[data-entry-id="incompatible"]');
    await card.trigger('mouseenter');
    const picker = own.wrapper.get('.variant-picker');
    const position = picker.attributes('style');
    await picker.trigger('keydown', { key: 'Control', ctrlKey: true });
    await flushPromises();
    expect(picker.attributes('style')).toBe(position);
    expect(own.wrapper.findAll('.variant-picker-tooltip aside')).toHaveLength(2);
    await picker.trigger('keyup', { key: 'Control', ctrlKey: false });
    expect(picker.attributes('style')).toBe(position);
  });
  it('stacks both comparisons in narrow windows and keeps composing input with the search', async () => {
    vi.stubGlobal('innerWidth', 800);
    const own = harness('wings');
    try {
      await flushPromises();
      const card = own.wrapper.get('[data-entry-id="incompatible"]');
      await card.trigger('focus');
      const picker = own.wrapper.get('.variant-picker');
      await picker.trigger('keydown', { key: 'Control', ctrlKey: true, isComposing: true });
      expect(own.wrapper.findAll('.variant-picker-tooltip aside')).toHaveLength(1);
      await picker.trigger('keydown', { key: 'Control', ctrlKey: true });
      await flushPromises();
      expect(own.wrapper.findAll('.variant-picker-tooltip aside')).toHaveLength(2);
      expect(own.wrapper.get('.variant-picker-tooltip').classes()).toContain('ui-layout-stack');
      vi.stubGlobal('innerWidth', 1366);
      window.dispatchEvent(new Event('resize'));
      await flushPromises();
      expect(own.wrapper.get('.variant-picker-tooltip').classes()).not.toContain('ui-layout-stack');
      await picker.trigger('keyup', { key: 'Control', ctrlKey: false });
      expect(own.wrapper.findAll('.variant-picker-tooltip aside')).toHaveLength(1);
    } finally {
      own.wrapper.unmount();
    }
  });
  it('commits clicked candidates and keeps Ctrl comparison within the picker', async () => {
    const own = harness();
    await flushPromises();
    await own.wrapper.find('.variant-picker-list .variant-candidate-card').trigger('click');
    expect(own.picker.emitted('select')).toEqual([['compatible', 'normal']]);
    await own.wrapper.find('[aria-label=实弹]').trigger('click');
    await flushPromises();
    await own.wrapper
      .findAll('.variant-picker-list .variant-candidate-card')
      .filter((row) => row.isVisible())[1]!
      .trigger('mouseenter');
    await own.wrapper.find('.variant-picker').trigger('keydown', { key: 'Control', ctrlKey: true });
    await flushPromises();
    expect(own.wrapper.findAll('.variant-picker-tooltip aside')).toHaveLength(2);
    await own.wrapper.find('input').setValue('能量');
    await flushPromises();
    expect(own.wrapper.findAll('.variant-picker-tooltip aside')).toHaveLength(0);
    own.wrapper.unmount();
  });
});
