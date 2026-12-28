import { mount, flushPromises, type VueWrapper } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { defineComponent, h, nextTick, ref } from 'vue';
import { NConfigProvider } from 'naive-ui/es/config-provider';
import { NMessageProvider } from 'naive-ui/es/message';
import { NDialogProvider } from 'naive-ui/es/dialog';
import { NPopover } from 'naive-ui/es/popover';
import { NButton } from 'naive-ui/es/button';
import { NModal } from 'naive-ui/es/modal';
import { useWriteRecoveryStore } from '@/stores/write-recovery.store';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import WindowShell from './WindowShell.vue';
import ContextMenu from './components/ContextMenu.vue';
import { useWindowMenuHost } from './composables/use-app-lifecycle-assembly';
import { useSaveCommandStore } from '@/stores/save-command.store';
import TitleBar from './TitleBar.vue';
import { createWindowFeedback } from './app-feedback-assembly';
import { useAppFeedback } from './composables/use-app-feedback';
import { initializeSettingsStore } from '@/stores/settings.store';
import { createSettingsFixture } from '@/test/fixtures/settings';
import type { AppFeedback } from '@/shared/types';
import { useWindowCloseState } from './composables/use-window-close-state';
import type { Ref } from 'vue';
import { nPopover } from '@/test/unit/ui-stubs';
import { useEditTargetHandoff } from './composables/use-edit-target-handoff';
import type * as AppFeedbackAssemblyModule from './app-feedback-assembly';
import type * as UseEditTargetHandoffModule from './composables/use-edit-target-handoff';
import type * as UseAppLifecycleAssemblyModule from '@/app/composables/use-app-lifecycle-assembly';

const mocks = vi.hoisted(() => ({ stop: vi.fn(), listen: vi.fn(), register: vi.fn(async () => {}), log: vi.fn() }));
const recovery = vi.hoisted(() => ({ status: vi.fn(), acknowledge: vi.fn(), release: vi.fn() }));
vi.mock('@/services/write-recovery.service', () => ({
  readWriteRecovery: recovery.status,
  acknowledgeWriteRecovery: recovery.acknowledge,
  listenWriteRecoveryAcknowledged: async () => recovery.release,
}));
vi.mock('./app-feedback-assembly', async (original) => {
  const module = await original<typeof AppFeedbackAssemblyModule>();
  return { ...module, createWindowFeedback: vi.fn(module.createWindowFeedback) };
});
vi.mock('@/orchestrators/project-sync.orchestrator', () => ({ startProjectSync: mocks.listen, pauseProjectDisplay: vi.fn() }));
vi.mock('@/services/window.service', () => ({ updateEditTargetRegistration: mocks.register }));
vi.mock('@/orchestrators/mod-save.orchestrator', () => ({
  createModSaveCoordinator: () => ({ ready: Promise.resolve(1), saveCurrentMod: vi.fn(), dispose: vi.fn() }),
}));
vi.mock('@/services/app-log.service', () => ({ recordLogBestEffort: mocks.log }));
vi.mock('@/app/composables/use-core-assets', () => ({
  useCoreAssetsLifecycle: vi.fn(() => ({ root: ref(null), whenRootReady: async () => null })),
}));
vi.mock('@/app/composables/use-window-image-runtime', () => ({ useWindowImageRuntimeLifetime: vi.fn() }));
vi.mock('@/app/composables/use-app-lifecycle-assembly', async (original) => {
  const module = await original<typeof UseAppLifecycleAssemblyModule>();
  return { ...module, useAppSettings: vi.fn(), useWindowMenuHost: vi.fn(module.useWindowMenuHost) };
});
vi.mock('@/app/composables/settings/use-theme-dom-effect', () => ({ useThemeDomEffect: vi.fn() }));
vi.mock('./composables/use-edit-target-handoff', async (original) => {
  const module = await original<typeof UseEditTargetHandoffModule>();
  return { ...module, useEditTargetHandoff: vi.fn(module.useEditTargetHandoff) };
});

const wrappers: VueWrapper[] = [];
const consumers: AppFeedback[] = [];
const closingStates: Ref<boolean>[] = [];
const Probe = defineComponent({
  setup() {
    consumers.push(useAppFeedback());
    closingStates.push(useWindowCloseState()!);
    return () => h('span', 'page');
  },
});
function windowHarness(mode: 'main' | 'child' = 'main', title?: string) {
  const page = ref(0);
  const wrapper = mount(WindowShell, {
    attachTo: document.body,
    props: { mode, title },
    global: {
      components: { NConfigProvider, NMessageProvider, NDialogProvider, NButton, NModal },
      stubs: { TitleBar: true, NPopover: nPopover },
    },
    slots: { default: () => [h(Probe, { key: page.value }), h(Probe, { key: 'peer' })] },
  });
  wrappers.push(wrapper);
  return { wrapper, page };
}
beforeEach(() => {
  vi.clearAllMocks();
  consumers.length = 0;
  closingStates.length = 0;
  setActivePinia(createPinia());
  initializeSettingsStore(createSettingsFixture());
  mocks.listen.mockResolvedValue(mocks.stop);
});
afterEach(async () => {
  for (const wrapper of wrappers.splice(0)) wrapper.unmount();
  await flushPromises();
  vi.restoreAllMocks();
});

describe('window-owned feedback', () => {
  it.each(['main', 'child'] as const)(
    'uses the %s window feedback action to inspect an interrupted root without a session',
    async (mode) => {
      const root = 'M:/nested';
      const { wrapper } = windowHarness(mode);
      let ready!: () => void;
      const requested = new Promise<void>((resolve) => {
        ready = resolve;
      });
      recovery.status.mockImplementationOnce(async () => {
        ready();
        return {
          pending: true,
          reviewId: 'current',
          operation: 'damaged',
          transactionId: null,
          startedAtMs: null,
          summary: { total: 0, before: 0, after: 0, unchanged: 0, changed: 0, intermediate: 0, unknown: 0 },
          offset: 0,
          nextOffset: null,
          files: [],
        };
      });
      consumers[0]!.error({ code: 'recovery.pending', message: 'blocked', location: { path: root, line: null, column: null } });
      await flushPromises();
      const action = [...document.querySelectorAll<HTMLButtonElement>('.n-message button')].find(
        (button) => button.textContent?.trim() === '核对中断写入',
      );
      expect(action).toBeDefined();
      action!.click();
      expect(useWriteRecoveryStore().selectedRoot).toBe(root);
      await requested;
      await flushPromises();
      expect(recovery.status).toHaveBeenCalledExactlyOnceWith(root);
      expect(document.body.textContent).toContain('无法列出');
      const cancel = [...document.querySelectorAll<HTMLButtonElement>('.n-dialog button')].find(
        (button) => button.textContent?.trim() === '暂不处理',
      );
      cancel!.click();
      await flushPromises();
      expect(wrapper.findComponent(NModal).exists()).toBe(false);
      expect(recovery.acknowledge).not.toHaveBeenCalled();
    },
  );
  it('binds each menu to its own close state, feedback and captured save store', async () => {
    const first = windowHarness();
    const firstWait = vi.spyOn(useSaveCommandStore(), 'waitForSaves').mockResolvedValue(true);
    const firstHost = first.wrapper.getComponent(ContextMenu).props('host');
    setActivePinia(createPinia());
    initializeSettingsStore(createSettingsFixture());
    const second = windowHarness('child');
    const secondWait = vi.spyOn(useSaveCommandStore(), 'waitForSaves').mockResolvedValue(false);
    const secondHost = second.wrapper.getComponent(ContextMenu).props('host');
    expect(first.wrapper.findAllComponents(ContextMenu)).toHaveLength(1);
    expect(second.wrapper.findAllComponents(ContextMenu)).toHaveLength(1);
    expect(firstHost).not.toBe(secondHost);
    expect(firstHost.closing).toBe(closingStates[0]);
    expect(secondHost.closing).toBe(closingStates[2]);
    expect(firstHost.feedback).toBe(consumers[0]);
    expect(secondHost.feedback).toBe(consumers[2]);
    expect(useWindowMenuHost).toHaveBeenCalledTimes(2);
    await expect(firstHost.waitForSaves()).resolves.toBe(true);
    await expect(secondHost.waitForSaves()).resolves.toBe(false);
    expect(firstWait).toHaveBeenCalledExactlyOnceWith();
    expect(secondWait).toHaveBeenCalledExactlyOnceWith();
  });
  it('installs and releases exactly one menu priority listener per window', async () => {
    const add = vi.spyOn(window, 'addEventListener');
    const remove = vi.spyOn(window, 'removeEventListener');
    const { wrapper, page } = windowHarness();
    const priorityCalls = () => add.mock.calls.filter(([type, , capture]) => type === 'keydown' && capture === true);
    expect(priorityCalls()).toHaveLength(1);
    const [, handler, capture] = priorityCalls()[0]!;
    page.value++;
    closingStates[0]!.value = true;
    await nextTick();
    closingStates[0]!.value = false;
    await nextTick();
    expect(priorityCalls()).toHaveLength(1);
    expect(remove.mock.calls.filter(([type, listener]) => type === 'keydown' && listener === handler)).toHaveLength(0);
    wrapper.unmount();
    expect(
      remove.mock.calls.filter(([type, listener, phase]) => type === 'keydown' && listener === handler && phase === capture),
    ).toHaveLength(1);
  });
  it.each(['沉浸式编辑器', '文本编辑器', 'Spec 编辑器', '开火预览'])(
    'assembles the shared %s titlebar inside the owning close boundary',
    async (title) => {
      const { wrapper } = windowHarness('child', title);
      expect(wrapper.findComponent(TitleBar).props('title')).toBe(title);
      closingStates[0]!.value = true;
      await nextTick();
      expect(wrapper.get('.window-runtime').attributes('inert')).toBeDefined();
      expect(createWindowFeedback).toHaveBeenCalledOnce();
      expect(consumers[0]).toBe(consumers[1]);
    },
  );
  it('locks existing and late content overlays while preserving feedback controls', async () => {
    const show = ref(true);
    const Host = defineComponent({
      setup() {
        closingStates.push(useWindowCloseState()!);
        consumers.push(useAppFeedback());
        return () =>
          show.value
            ? h(NPopover, { show: true, trigger: 'manual' }, { trigger: () => h('button', 'Open'), default: () => h('button', 'Overlay') })
            : null;
      },
    });
    const wrapper = mount(WindowShell, {
      attachTo: document.body,
      global: { components: { NConfigProvider, NMessageProvider, NDialogProvider, NPopover } },
      slots: { default: () => h(Host) },
    });
    wrappers.push(wrapper);
    await flushPromises();
    const overlay = () => [...document.querySelectorAll('button')].find((button) => button.textContent === 'Overlay')!;
    expect(overlay().closest('.window-runtime-overlays')).toBeNull();
    closingStates[0]!.value = true;
    await nextTick();
    expect(overlay().closest('.window-runtime-overlays')).not.toBeNull();
    show.value = false;
    await nextTick();
    show.value = true;
    await flushPromises();
    expect(overlay().closest('.window-runtime-overlays')).not.toBeNull();
    consumers[0]!.info('窗口反馈');
    await flushPromises();
    expect(document.querySelector('.n-message')?.closest('[inert]')).toBeNull();
    closingStates[0]!.value = false;
    await nextTick();
    expect(overlay().closest('.window-runtime-overlays')).toBeNull();
  });
  it('shares the close lock within its window and keeps other window contents interactive', async () => {
    const first = windowHarness();
    const second = windowHarness('child');
    expect(closingStates[0]).toBe(closingStates[1]);
    expect(closingStates[0]).not.toBe(closingStates[2]);
    closingStates[0]!.value = true;
    await nextTick();
    expect(first.wrapper.get('.window-runtime').attributes('inert')).toBeDefined();
    expect(second.wrapper.get('.window-runtime').attributes('inert')).toBeUndefined();
    consumers[0]!.info('关闭结果');
    await flushPromises();
    expect(document.body.textContent).toContain('关闭结果');
    closingStates[0]!.value = false;
    await nextTick();
    expect(first.wrapper.get('.window-runtime').attributes('inert')).toBeUndefined();
  });
  it.each(['main', 'child'] as const)('creates one shared instance before %s contents and target handoff', async (mode) => {
    windowHarness(mode);
    await flushPromises();
    expect(createWindowFeedback).toHaveBeenCalledOnce();
    expect(consumers).toHaveLength(2);
    expect(consumers[0]).toBe(consumers[1]);
    expect(mocks.listen).toHaveBeenCalledOnce();
    expect(mocks.listen).toHaveBeenCalledWith(consumers[0]);
    expect(useEditTargetHandoff).toHaveBeenCalledExactlyOnceWith(consumers[0]);
    expect(mocks.register).toHaveBeenCalledWith([]);
  });
  it('keeps the instance and its feedback after replacing the source page', async () => {
    const { page } = windowHarness();
    const feedback = consumers[0]!;
    const host = wrappers[0]!.getComponent(ContextMenu).props('host');
    page.value++;
    await nextTick();
    expect(consumers.at(-1)).toBe(feedback);
    expect(wrappers[0]!.getComponent(ContextMenu).props('host')).toBe(host);
    expect(useWindowMenuHost).toHaveBeenCalledOnce();
    expect(createWindowFeedback).toHaveBeenCalledOnce();
    feedback.info('操作已完成');
    await flushPromises();
    expect(document.body.textContent).toContain('操作已完成');
  });
  it('isolates feedback between window roots and releases the matching listener', async () => {
    const first = windowHarness();
    windowHarness('child');
    await flushPromises();
    expect(consumers[0]).not.toBe(consumers[2]);
    expect(mocks.listen.mock.calls.map(([feedback]) => feedback)).toEqual([consumers[0], consumers[2]]);
    first.wrapper.unmount();
    await flushPromises();
    expect(mocks.stop).toHaveBeenCalledOnce();
    consumers[2]!.info('另一个窗口');
    await flushPromises();
    expect(document.body.textContent).toContain('另一个窗口');
  });
  it('releases a listener that arrives after its window unmounts', async () => {
    let complete!: (stop: () => void) => void;
    mocks.listen.mockImplementationOnce(
      () =>
        new Promise<() => void>((resolve) => {
          complete = resolve;
        }),
    );
    const { wrapper } = windowHarness();
    wrapper.unmount();
    complete(mocks.stop);
    await flushPromises();
    expect(mocks.stop).toHaveBeenCalledOnce();
    expect(mocks.register.mock.lastCall).toEqual([[]]);
  });
});
