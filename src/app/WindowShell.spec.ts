import { mount, flushPromises, type VueWrapper } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { h, nextTick } from 'vue';
import { NConfigProvider } from 'naive-ui/es/config-provider';
import { NEmpty } from 'naive-ui/es/empty';
import { NInput } from 'naive-ui/es/input';
import { NSelect } from 'naive-ui/es/select';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import WindowShell from './WindowShell.vue';
import WindowRuntime from './WindowRuntime.vue';
import { createWindowFeedback } from './app-feedback-assembly';
import WindowTooltip from '@/app/components/WindowTooltip.vue';
import { initializeSettingsStore, useSettingsStore } from '@/stores/settings.store';
import { useWorkspaceStore } from '@/stores/workspace.store';
import { useProjectStore } from '@/stores/project.store';
import { useCoreAssetsStore } from '@/stores/core-assets.store';
import { createSettingsFixture } from '@/test/fixtures/settings';
import { sessionUpdateFixture } from '@/test/fixtures/write-result';
import { nPopover } from '@/test/unit/ui-stubs';
import type * as UseAppLifecycleAssemblyModule from '@/app/composables/use-app-lifecycle-assembly';

const mocks = vi.hoisted(() => ({ root: vi.fn(), fields: vi.fn(), graphics: vi.fn(), log: vi.fn() }));
vi.mock('@/services/core-assets.service', () => ({
  queryCoreRoot: mocks.root,
  queryCoreFields: mocks.fields,
  queryCoreGraphics: mocks.graphics,
  setWindowCoreSubscription: vi.fn(async () => {}),
}));
vi.mock('@/services/app-log.service', () => ({ recordLogBestEffort: mocks.log }));
vi.mock('./WindowRuntime.vue', () => ({ default: { props: ['whenRootReady'], template: '<div><slot /></div>' } }));
vi.mock('@/app/components/ContextMenu.vue', () => ({ default: { template: '<div><slot /></div>' } }));
vi.mock('@/app/composables/use-window-image-runtime', () => ({ useWindowImageRuntimeLifetime: vi.fn() }));
vi.mock('@/app/composables/use-app-lifecycle-assembly', async (original) => ({
  ...(await original<typeof UseAppLifecycleAssemblyModule>()),
  useAppSettings: vi.fn(),
}));
vi.mock('@/app/composables/settings/use-theme-dom-effect', () => ({ useThemeDomEffect: vi.fn() }));

let wrapper: VueWrapper;
beforeEach(() => {
  setActivePinia(createPinia());
  initializeSettingsStore(createSettingsFixture({ starsectorRoot: null }));
  vi.clearAllMocks();
  mocks.fields.mockResolvedValue({});
  mocks.graphics.mockResolvedValue([]);
  mocks.root.mockImplementation(async ({ sessionId, starsectorRoot }) =>
    sessionId
      ? ([...useProjectStore().manifests.values()].find((manifest) => manifest.sessionId === sessionId)?.starsectorRoot ?? null)
      : (useSettingsStore().savedStarsectorRoot ?? starsectorRoot),
  );
});
afterEach(() => wrapper?.unmount());

function register(sessionId: string, modRoot: string, starsectorRoot: string) {
  const update = sessionUpdateFixture(sessionId, modRoot);
  useProjectStore().registerProjectManifest({ ...update.content.manifest, starsectorRoot });
  useWorkspaceStore().registerMod({ modRoot, displayName: sessionId, version: '', status: 'ready' });
}
const provider = { template: '<div><slot /></div>' };
function mountWindow(mode: 'main' | 'child') {
  wrapper = mount(WindowShell, {
    props: { mode },
    global: { stubs: { NConfigProvider: provider, NMessageProvider: provider, NDialogProvider: provider, NPopover: nPopover } },
  });
}

it.each(['main', 'child'] as const)('localizes default controls in a %s window and keeps explicit hints and data', (mode) => {
  wrapper = mount(WindowShell, {
    props: { mode },
    global: { components: { NConfigProvider }, stubs: { NMessageProvider: provider, NDialogProvider: provider, NPopover: nPopover } },
    slots: {
      default: () => [h(NInput), h(NInput, { placeholder: '搜索 ID/名称', defaultValue: 'Assault' }), h(NSelect), h(NEmpty)],
    },
  });
  expect(
    wrapper.findAllComponents(NInput).map((control) => {
      const input = control.get('input').element;
      return [input.placeholder, input.value];
    }),
  ).toEqual([
    ['请输入', ''],
    ['搜索 ID/名称', 'Assault'],
  ]);
  expect(wrapper.getComponent(NSelect).text()).toBe('请选择');
  expect(wrapper.getComponent(NEmpty).text()).toBe('无数据');
});

describe('window Core root assembly', () => {
  it.each(['main', 'child'] as const)('shares the initial %s source with assets and three warning toasts', async (mode) => {
    const settings = useSettingsStore();
    settings.setShowCoreFeedback('warning', false);
    register('fixture-session', 'M:/fixture-mod', 'G:/inferred-game');
    useWorkspaceStore().activateModOverview('M:/fixture-mod');
    let finish!: (root: string | null) => void;
    mocks.root.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    onTestFinished(() => finish(null));
    mountWindow(mode);
    const messages = { warning: vi.fn(), error: vi.fn(), success: vi.fn(), info: vi.fn() };
    const feedback = createWindowFeedback(
      messages as unknown as Parameters<typeof createWindowFeedback>[0],
      {} as Parameters<typeof createWindowFeedback>[1],
      () => settings.toastDurations,
      () => settings.showCoreFeedback,
      wrapper.getComponent(WindowRuntime).props('whenRootReady'),
    );
    for (let index = 0; index < 3; index++)
      feedback.warning({
        userMessage: 'fixture',
        diagnostic: {
          code: 'scan.warning',
          message: 'fixture ' + index,
          location: { path: 'G:/inferred-game/starsector-core/data/variants/sample.variant', line: null, column: null },
        },
      });
    await flushPromises();
    expect(settings.savedStarsectorRoot).toBeNull();
    expect(mocks.root).toHaveBeenCalledExactlyOnceWith({ sessionId: 'fixture-session', starsectorRoot: null });
    expect(mocks.log).toHaveBeenCalledTimes(3);
    expect(messages.warning).not.toHaveBeenCalled();
    finish('G:/inferred-game');
    await flushPromises();
    expect(messages.warning).not.toHaveBeenCalled();
    expect(mocks.fields.mock.calls).toEqual(mode === 'main' ? [['G:/inferred-game']] : []);
    expect(mocks.graphics.mock.calls).toEqual(mode === 'main' ? [['G:/inferred-game']] : []);
    expect(mocks.root).toHaveBeenCalledOnce();
  });
  it('retains its popover for leaving and restores the previous anchor before opening the next', async () => {
    vi.useFakeTimers();
    mountWindow('main');
    const first = document.createElement('button'),
      second = document.createElement('button');
    first.title = 'First tooltip';
    second.title = 'Second tooltip';
    document.body.append(first, second);
    try {
      first.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
      await vi.advanceTimersByTimeAsync(400);
      const popover = wrapper.getComponent(WindowTooltip).getComponent(nPopover);
      first.dispatchEvent(new MouseEvent('mouseout', { bubbles: true, relatedTarget: document.body }));
      await nextTick();
      expect(first.title).toBe('First tooltip');
      expect(wrapper.getComponent(WindowTooltip).getComponent(nPopover).vm.$.uid).toBe(popover.vm.$.uid);
      expect(popover.props('show')).toBe(false);
      second.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
      await vi.advanceTimersByTimeAsync(400);
      expect(wrapper.get('[role="tooltip"]').text()).toBe('Second tooltip');
      expect(wrapper.getComponent(WindowTooltip).getComponent(nPopover).vm.$.uid).toBe(popover.vm.$.uid);
      wrapper.unmount();
      expect(second.title).toBe('Second tooltip');
    } finally {
      first.remove();
      second.remove();
      vi.useRealTimers();
    }
  });
  it('shares one title tooltip, accepts updated content and restores attributes on release', async () => {
    vi.useFakeTimers();
    mountWindow('main');
    const target = document.createElement('button');
    target.title = 'field\nDescription';
    document.body.append(target);
    try {
      target.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
      expect(target.title).toBe('');
      await vi.advanceTimersByTimeAsync(400);
      expect(wrapper.findAll('[role="tooltip"]')).toHaveLength(1);
      expect(wrapper.get('[role="tooltip"]').text()).toBe('field\nDescription');
      target.title = 'Updated';
      await vi.advanceTimersByTimeAsync(0);
      expect(wrapper.get('[role="tooltip"]').text()).toBe('Updated');
      document.dispatchEvent(new Event('scroll'));
      await nextTick();
      expect(wrapper.find('[role="tooltip"]').exists()).toBe(false);
      wrapper.unmount();
      expect(target.title).toBe('Updated');
    } finally {
      target.remove();
      vi.useRealTimers();
    }
  });
  it.each(['main', 'child'] as const)('uses published session sources in a %s window', async (mode) => {
    register('alpha', 'M:/alpha', 'D:/game-alpha');
    register('beta', 'M:/beta', 'D:/game-beta');
    const workspace = useWorkspaceStore();
    const settings = useSettingsStore();
    workspace.activateModOverview('M:/alpha');
    mountWindow(mode);
    const core = useCoreAssetsStore();
    await flushPromises();
    expect(core.root).toBe('D:/game-alpha');
    expect(mocks.fields.mock.calls).toEqual(mode === 'main' ? [['D:/game-alpha']] : []);
    settings.setStarsectorRoot('D:/settings');
    await flushPromises();
    expect(core.root).toBe('D:/game-alpha');
    register('alpha-next', 'M:/alpha', 'D:/settings');
    register('beta-next', 'M:/beta', 'D:/settings');
    settings.confirmSavedSettings(settings.settingsSnapshot());
    await flushPromises();
    expect(core.root).toBe('D:/settings');
    workspace.activateModOverview('M:/beta');
    await flushPromises();
    expect(core.root).toBe('D:/settings');
    settings.setStarsectorRoot(null);
    register('beta-clear', 'M:/beta', 'D:/game-beta');
    settings.confirmSavedSettings(settings.settingsSnapshot());
    await flushPromises();
    expect(core.root).toBe('D:/game-beta');
    const queries = mode === 'main' ? [['D:/game-alpha'], ['D:/settings'], ['D:/game-beta']] : [];
    expect(mocks.fields.mock.calls).toEqual(queries);
    expect(mocks.graphics.mock.calls).toEqual(queries);
    useProjectStore().removeProjectManifest('M:/beta');
    await flushPromises();
    expect(core.root).toBeNull();
    expect(core.fields.status).toBe('idle');
    wrapper.unmount();
    workspace.activateModOverview('M:/alpha');
    settings.setStarsectorRoot('D:/released');
    await nextTick();
    expect(core.root).toBeNull();
  });

  it('uses the restored game overview root before an active Mod exists', async () => {
    mountWindow('main');
    useWorkspaceStore().setGameOverview({
      starsectorRoot: 'D:/restored-game',
      coreAvailable: true,
      modsDir: 'D:/restored-game/mods',
      mods: [],
      warnings: [],
    });
    await flushPromises();
    expect(useCoreAssetsStore().root).toBe('D:/restored-game');
    expect(mocks.fields).toHaveBeenCalledWith('D:/restored-game');
    expect(mocks.graphics).toHaveBeenCalledWith('D:/restored-game');
  });
});
