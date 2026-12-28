import { mount, flushPromises } from '@vue/test-utils';
import { defineComponent, h, ref } from 'vue';
import { createPinia, setActivePinia } from 'pinia';
import { beforeEach, afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import ContextMenu from './ContextMenu.vue';
import TitleBar from '@/app/TitleBar.vue';
import { initializeSettingsStore } from '@/stores/settings.store';
import { createSettingsFixture } from '@/test/fixtures/settings';
import { NDropdown } from 'naive-ui/es/dropdown';
import { NConfigProvider } from 'naive-ui/es/config-provider';
import { createThemeColors } from '@/domain/settings/theme';
import { IMMERSIVE_COLORS } from '@/domain/immersive/appearance';
import { buildThemeOverrides } from '@/app/theme-overrides';
import { useContextMenuScope, type ContextMenuHost } from '@/app/composables/use-context-menu';
import { useWindowShortcuts } from '@/app/composables/use-window-shortcuts';
import ModTabsBar from './ModTabsBar.vue';
import { useWorkspaceStore } from '@/stores/workspace.store';
import { useProjectStore } from '@/stores/project.store';
import { useCoreAssetsStore } from '@/stores/core-assets.store';
import { useSaveCommandStore } from '@/stores/save-command.store';
import { sessionUpdateFixture } from '@/test/fixtures/write-result';
import { EditorState, EditorSelection, StateEffect } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { history, undo } from '@codemirror/commands';
import { registerTextEditorMenu } from '@/shared/runtime/text-editor-menu';
const closeState = ref(false);
vi.mock('@/app/composables/use-window-close-state', () => ({ useWindowCloseState: () => closeState }));
const mocks = vi.hoisted(() => ({
  read: vi.fn(async () => 'paste'),
  write: vi.fn(async () => {}),
  invoke: vi.fn(async () => 'M:/app/pyxis-ad-astra.exe'),
  success: vi.fn(),
  settings: vi.fn(),
  about: vi.fn(),
  minimize: vi.fn(async () => {}),
  exit: vi.fn(async () => {}),
  drag: vi.fn(async () => {}),
  error: vi.fn(),
  refreshWorkspace: vi.fn(),
  refreshModOverview: vi.fn(),
  refreshTabInfo: vi.fn(),
  refreshCore: vi.fn(),
}));
vi.mock('@/shared/runtime/clipboard.runtime', () => ({ readClipboardText: mocks.read, writeClipboardText: mocks.write }));
vi.mock('@tauri-apps/api/core', () => ({ invoke: mocks.invoke }));
vi.mock('@/windows/current.window', () => ({
  closeCurrentWindow: mocks.exit,
  minimizeCurrentWindow: mocks.minimize,
  startCurrentWindowDrag: mocks.drag,
  isCurrentWindowMaximized: vi.fn(async () => false),
  toggleMaximizeCurrentWindow: vi.fn(async () => {}),
}));
vi.mock('@/app/composables/use-workspace-navigation-actions', () => ({
  useWorkspaceNavigationActions: () => ({
    showSettings: mocks.settings,
    showAbout: mocks.about,
    coreModRoot: ref('M:/game/starsector-core'),
  }),
}));
vi.mock('@/app/composables/use-app-feedback', () => ({ useAppFeedback: () => ({ error: mocks.error, success: mocks.success }) }));
function createMenuHost(): ContextMenuHost {
  return {
    closing: closeState,
    feedback: { error: mocks.error },
    waitForSaves: () => useSaveCommandStore().waitForSaves(),
    bindPriorityKeys: (priority) => useWindowShortcuts({ priority }),
  };
}

let wrapper: ReturnType<typeof mount>;
function setup(readOnly = false) {
  const identity = ref('A'),
    refresh = vi.fn();
  wrapper = mount(ContextMenu, {
    props: { host: createMenuHost() },
    attachTo: document.body,
    slots: {
      default: defineComponent({
        setup() {
          useContextMenuScope({ identity: () => identity.value, refresh });
          return () =>
            h('main', [
              h('textarea', { value: 'hello', readOnly }),
              h('canvas', { onContextmenu: (event: Event) => event.preventDefault() }),
            ]);
        },
      }),
    },
  });
  return { identity, refresh };
}
function dropdown() {
  return wrapper.findComponent(NDropdown);
}
async function open(target: Element) {
  target.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 10, clientY: 20 }));
  await flushPromises();
}
async function select(key: string) {
  dropdown().vm.$emit('select', key);
  await flushPromises();
}
beforeEach(() => {
  setActivePinia(createPinia());
  initializeSettingsStore(createSettingsFixture());
  vi.clearAllMocks();
  closeState.value = false;
});
afterEach(() => {
  wrapper?.unmount();
  vi.restoreAllMocks();
});
function setupTabs() {
  const workspace = useWorkspaceStore();
  for (const name of ['alpha', 'beta']) {
    workspace.registerMod({ modRoot: `M:/${name}`, displayName: name, version: '', status: 'ready' });
    useProjectStore().registerProjectManifest(sessionUpdateFixture(name, `M:/${name}`).content.manifest);
  }
  workspace.activateModOverview('M:/alpha');
  useCoreAssetsStore().reset('M:/game');
  const parentRefresh = vi.fn();
  wrapper = mount(ContextMenu, {
    global: { stubs: { 'n-modal': { template: '<section role="dialog"><slot/></section>' }, 'n-button': true } },
    props: { host: createMenuHost() },
    attachTo: document.body,
    slots: {
      default: defineComponent({
        setup() {
          useContextMenuScope({ identity: () => workspace.currentView, refresh: parentRefresh });
          return () => h('main', [h(ModTabsBar, { refreshActions: mocks })]);
        },
      }),
    },
  });
  return { workspace, parentRefresh };
}
function setupDependentTabs() {
  const { workspace } = setupTabs();
  const project = useProjectStore();
  for (const id of ['alpha', 'beta']) {
    const manifest = project.getManifest(`M:/${id}`)!;
    project.replaceProjectManifest({
      ...manifest,
      coreAvailable: true,
      modInfo: { id, dependencies: id === 'alpha' ? [{ id: 'beta' }, { id: 'beta' }] : [] },
    });
  }
  return workspace;
}
describe('window context menu', () => {
  it.each([false, true])('uses CodeMirror selections, permissions and native history (readonly: %s)', async (readOnly) => {
    const own = setup();
    vi.spyOn(window, 'requestAnimationFrame').mockReturnValue(0);
    const view = new EditorView({
      parent: wrapper.get('main').element,
      state: EditorState.create({
        doc: 'hello',
        extensions: [history(), EditorState.readOnly.of(readOnly)],
        selection: EditorSelection.single(1, 4),
      }),
    });
    onTestFinished(() => view.destroy());
    onTestFinished(registerTextEditorMenu(view));
    await open(view.contentDOM);
    expect((dropdown().props('options')! as { key: string }[]).map((item) => item.key)).toEqual([
      ...(readOnly ? ['复制', '全选'] : ['复制', '粘贴', '剪切', 'separator', '清空', '全选']),
      'refresh-separator',
      '刷新',
    ]);
    await select('复制');
    expect(mocks.write).toHaveBeenCalledWith('ell');
    if (!readOnly) {
      await open(view.contentDOM);
      await select('粘贴');
      expect(view.state.doc.toString()).toBe('hpasteo');
      expect(undo(view)).toBe(true);
      expect(view.state.doc.toString()).toBe('hello');
    }
    await open(view.contentDOM);
    await select('全选');
    expect(view.state.selection.main).toMatchObject({ from: 0, to: 5 });
    await open(view.contentDOM);
    await select('刷新');
    expect(own.refresh).toHaveBeenCalledOnce();
  });

  it.each(['edit', 'selection', 'permission', 'closing', 'destroy'])('discards a pending CodeMirror paste after %s', async (change) => {
    setup();
    vi.spyOn(window, 'requestAnimationFrame').mockReturnValue(0);
    const view = new EditorView({ parent: wrapper.get('main').element, doc: 'hello' });
    onTestFinished(() => view.destroy());
    onTestFinished(registerTextEditorMenu(view));
    let finish!: (value: string) => void;
    mocks.read.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    await open(view.contentDOM);
    await select('粘贴');
    if (change === 'edit') view.dispatch({ changes: { from: 0, insert: 'new' } });
    if (change === 'selection') view.dispatch({ selection: { anchor: 2 } });
    if (change === 'permission') view.dispatch({ effects: StateEffect.reconfigure.of(EditorState.readOnly.of(true)) });
    if (change === 'closing') closeState.value = true;
    if (change === 'destroy') view.destroy();
    const before = view.state.doc;
    finish('late');
    await flushPromises();
    expect(view.state.doc).toBe(before);
    expect(mocks.error).not.toHaveBeenCalled();
  });
  it('keeps CodeMirror menu actions through decoration replacement', async () => {
    setup();
    vi.spyOn(window, 'requestAnimationFrame').mockReturnValue(0);
    const view = new EditorView({ parent: wrapper.get('main').element, doc: 'hello' });
    onTestFinished(() => view.destroy());
    onTestFinished(registerTextEditorMenu(view));
    const token = document.createElement('span');
    view.contentDOM.append(token);
    await open(token);
    token.remove();
    await select('全选');
    expect(view.state.selection.main).toMatchObject({ from: 0, to: 5 });
  });
  it('toggles references on the clicked tab independently of the selected project', async () => {
    const { workspace } = setupTabs();
    const tab = wrapper.get('[data-mod-root="M:/beta"]');
    await open(tab.element);
    expect((dropdown().props('options')! as { key: string }[]).map((item) => item.key)).toEqual([
      '设为可引用',
      '查看引用信息',
      'separator',
      '刷新',
    ]);
    await select('设为可引用');
    expect(workspace.mods.get('M:/beta')?.referenceable).toBe(true);
    expect(tab.classes()).toContain('referenceable');
    expect(workspace.activeModRoot).toBe('M:/alpha');
    await open(tab.element);
    await select('取消可引用');
    expect(workspace.mods.get('M:/beta')?.referenceable).toBe(false);
    expect(workspace.mods.get('M:/alpha')?.referenceable).toBeUndefined();
  });

  it('inspects the clicked Mod without selecting it or changing reference settings', async () => {
    const workspace = setupDependentTabs();
    workspace.activateModTable('M:/alpha');
    workspace.setModReferenceable('M:/beta', false);
    const before = workspace.toPersistedState();
    await open(wrapper.get('[data-mod-root="M:/beta"] .mod-tab-name').element);
    await select('查看引用信息');
    const dialog = wrapper.get('[role="dialog"]');
    expect(dialog.findAll('p').map((item) => item.text())).toEqual([
      expect.stringMatching(/哪些 Mod 依赖它\s*alpha$/),
      expect.stringMatching(/字段查找顺序.*beta → 原版$/),
      expect.stringMatching(/JSON 合并顺序.*原版 → beta$/),
    ]);
    expect(dialog.find('select, button').exists()).toBe(false);
    expect(workspace.toPersistedState()).toEqual(before);
    expect([workspace.currentView, workspace.activeModRoot]).toEqual(['table', 'M:/alpha']);
    workspace.removeLoadedModEntry('M:/beta');
    workspace.registerMod({ modRoot: 'M:/beta', displayName: 'Replacement', version: '', status: 'ready' });
    await flushPromises();
    expect(wrapper.find('[role="dialog"]').exists()).toBe(false);
  });

  it('shows automatic references and restores them through the clicked tab menu', async () => {
    const workspace = setupDependentTabs();
    await flushPromises();
    const tab = wrapper.get('[data-mod-root="M:/beta"]');
    expect(tab.classes()).toContain('referenceable');
    await open(tab.element);
    expect(dropdown().props('options')).toContainEqual(expect.objectContaining({ key: '取消可引用' }));
    await select('取消可引用');
    expect(tab.classes()).not.toContain('referenceable');
    expect(workspace.toPersistedState().mods[1]?.referenceable).toBe(false);
    await open(tab.element);
    expect((dropdown().props('options')! as { key: string }[]).map((item) => item.key)).toEqual([
      '设为可引用',
      '恢复自动引用',
      '查看引用信息',
      'separator',
      '刷新',
    ]);
    await select('恢复自动引用');
    expect(tab.classes()).toContain('referenceable');
    expect(workspace.toPersistedState().mods[1]).not.toHaveProperty('referenceable');
  });

  it.each([
    ['[data-mod-root="M:/beta"]', 'refreshModOverview', ['M:/beta']],
    ['[data-refresh="workspace"]', 'refreshWorkspace', []],
    ['[data-refresh="core"]', 'refreshCore', ['M:/game']],
    ['.mod-tabs-list', 'refreshTabInfo', [['M:/alpha', 'M:/beta']]],
  ] as const)('refreshes the captured target for %s', async (selector, method, args) => {
    const { workspace, parentRefresh } = setupTabs();
    await open(wrapper.get(selector).element);
    if (method !== 'refreshModOverview')
      expect(dropdown().props('options')).not.toContainEqual(expect.objectContaining({ key: '查看引用信息' }));
    await select('刷新');
    expect(mocks[method]).toHaveBeenCalledExactlyOnceWith(...args);
    expect(parentRefresh).not.toHaveBeenCalled();
    expect(workspace.activeModRoot).toBe('M:/alpha');
  });
  it.each(['ready', 'closed', 'reopened', 'unmounted', 'detached'])('checks the captured target after save waiting: %s', async (state) => {
    const { workspace } = setupTabs();
    let finish!: () => void;
    vi.spyOn(useSaveCommandStore(), 'waitForSaves').mockReturnValue(
      new Promise<boolean>((resolve) => {
        finish = () => resolve(true);
      }),
    );
    await open(wrapper.get('[data-mod-root="M:/beta"]').element);
    await select('刷新');
    workspace.showSettings();
    if (state === 'closed' || state === 'reopened') workspace.removeLoadedModEntry('M:/beta');
    if (state === 'reopened') workspace.registerMod({ modRoot: 'M:/beta', displayName: 'Beta', version: '', status: 'ready' });
    if (state === 'unmounted') wrapper.unmount();
    if (state === 'detached') wrapper.get('[data-mod-root="M:/beta"]').element.remove();
    finish();
    await flushPromises();
    expect(mocks.refreshModOverview.mock.calls).toEqual(state === 'ready' ? [['M:/beta']] : []);
  });
  it.each(['loading', 'error'] as const)('keeps a %s tab refresh disabled and skips it by keyboard', async (status) => {
    const { workspace } = setupTabs();
    workspace.updateModStatus('M:/beta', status);
    await flushPromises();
    await open(wrapper.get('[data-mod-root="M:/beta"]').element);
    expect(dropdown().props('options')).toContainEqual(expect.objectContaining({ key: '查看引用信息', disabled: true }));
    expect(dropdown().props('options')).toContainEqual(expect.objectContaining({ key: '刷新', disabled: true }));
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', cancelable: true }));
    await flushPromises();
    expect(dropdown().props('value')).toBeUndefined();
  });

  it('closes an open menu and pauses new menus while its window is closing', async () => {
    const own = setup();
    await open(wrapper.get('main').element);
    expect(dropdown().exists()).toBe(true);
    closeState.value = true;
    await flushPromises();
    expect(dropdown().exists()).toBe(false);
    await open(wrapper.get('main').element);
    expect(dropdown().exists()).toBe(false);
    expect(own.refresh).not.toHaveBeenCalled();
    closeState.value = false;
    await open(wrapper.get('main').element);
    expect(dropdown().exists()).toBe(true);
  });
  it.each(['设置', '关于', '复制 MCP 提示词', '最小化', '退出'] as const)(
    'dispatches titlebar %s through its existing action',
    async (key) => {
      wrapper = mount(ContextMenu, {
        props: { host: createMenuHost() },
        attachTo: document.body,
        slots: { default: () => h(TitleBar, { onShowSettings: mocks.settings, onShowAbout: mocks.about }) },
        global: { stubs: { NPopover: { template: '<div><slot name="trigger" /><slot /></div>' } } },
      });
      wrapper.get('header').element.dispatchEvent(new MouseEvent('pointerdown', { button: 2, detail: 1, bubbles: true }));
      await open(wrapper.get('header').element);
      expect((dropdown().props('options')! as { key: string }[]).map((option) => option.key)).toEqual([
        '设置',
        '关于',
        '复制 MCP 提示词',
        'separator',
        '最小化',
        '退出',
      ]);
      expect(document.querySelector('.context-menu-danger')?.textContent).toBe('退出');
      if (key === '复制 MCP 提示词') {
        for (const name of ['ArrowDown', 'ArrowDown', 'ArrowDown', 'Enter'])
          window.dispatchEvent(new KeyboardEvent('keydown', { key: name, cancelable: true }));
        await flushPromises();
        expect(mocks.write).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('M:/app/pyxis-ad-astra.exe'));
        expect(mocks.success).toHaveBeenCalledOnce();
        expect(mocks.error).not.toHaveBeenCalled();
        expect(dropdown().exists()).toBe(false);
      } else {
        await select(key);
        expect({ 设置: mocks.settings, 关于: mocks.about, 最小化: mocks.minimize, 退出: mocks.exit }[key]).toHaveBeenCalledOnce();
      }
      expect(mocks.drag).not.toHaveBeenCalled();
      const outside = document.createElement('p');
      document.body.append(outside);
      try {
        await open(outside);
        expect((dropdown().props('options')! as { key: string }[]).map((option) => option.key)).toEqual(['刷新']);
      } finally {
        outside.remove();
      }
    },
  );
  it('separates selected-text copying from refresh and skips the divider by keyboard', async () => {
    const own = setup();
    const paragraph = document.createElement('p');
    paragraph.textContent = 'selected';
    wrapper.get('main').element.append(paragraph);
    const range = document.createRange();
    range.selectNodeContents(paragraph);
    window.getSelection()!.removeAllRanges();
    window.getSelection()!.addRange(range);
    await open(paragraph);
    expect((dropdown().props('options')! as { key: string }[]).map((option) => option.key)).toEqual(['复制', 'separator', '刷新']);
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', cancelable: true }));
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', cancelable: true }));
    await flushPromises();
    expect(dropdown().props('value')).toBe('刷新');
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', cancelable: true }));
    await flushPromises();
    expect(own.refresh).toHaveBeenCalledOnce();
    window.getSelection()!.removeAllRanges();
  });
  it('marks clear as danger and skips the text divider', async () => {
    setup();
    const input = wrapper.get('textarea').element;
    input.focus();
    input.setSelectionRange(0, 5);
    await open(input);
    expect(document.querySelector('.context-menu-danger')?.textContent).toBe('清空');
    for (let i = 0; i < 4; i++) window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', cancelable: true }));
    await flushPromises();
    expect(dropdown().props('value')).toBe('清空');
  });
  it.each(['ArrowDown', 'ArrowUp'])('opens unselected and starts keyboard navigation with %s', async (key) => {
    const own = setup();
    await open(wrapper.get('main').element);
    expect(dropdown().props('value')).toBeUndefined();
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', cancelable: true }));
    await flushPromises();
    expect(dropdown().exists()).toBe(true);
    window.dispatchEvent(new KeyboardEvent('keydown', { key, cancelable: true }));
    await flushPromises();
    expect(dropdown().props('value')).toBe('刷新');
    if (key === 'ArrowDown') {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', cancelable: true }));
      await flushPromises();
      expect(own.refresh).toHaveBeenCalledOnce();
      await open(wrapper.get('main').element);
      expect(dropdown().props('value')).toBeUndefined();
    }
  });
  it('keeps a scrolling menu usable and dismisses it on an outside scroll', async () => {
    setup();
    await open(wrapper.get('textarea').element);
    document.querySelector('.window-context-menu')!.dispatchEvent(new Event('scroll'));
    await flushPromises();
    expect(dropdown().exists()).toBe(true);
    wrapper.get('main').element.dispatchEvent(new Event('scroll'));
    await flushPromises();
    expect(dropdown().exists()).toBe(false);
  });
  it('skips disabled actions during keyboard navigation', async () => {
    setup();
    await open(wrapper.get('textarea').element);
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', cancelable: true }));
    await flushPromises();
    expect(dropdown().props('value')).toBe('粘贴');
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', cancelable: true }));
    await flushPromises();
    expect(dropdown().props('value')).toBe('全选');
  });
  it.each([createThemeColors('#2563eb', 'light'), createThemeColors('#2563eb', 'dark'), IMMERSIVE_COLORS])(
    'uses its window neutral colors and a flat compact menu',
    async (colors) => {
      wrapper = mount(
        defineComponent({
          setup: () => () =>
            h(
              NConfigProvider,
              { themeOverrides: buildThemeOverrides(colors, 'sans-serif') },
              {
                default: () => h(ContextMenu, { host: createMenuHost() }, { default: () => h('main') }),
              },
            ),
        }),
        { attachTo: document.body },
      );
      await open(wrapper.get('main').element);
      expect(dropdown().props('themeOverrides')).toMatchObject({
        optionColorActive: colors.surfaceHover,
        optionTextColorActive: colors.textSoft,
        peers: { Popover: { boxShadow: 'none' } },
      });
      expect(dropdown().props('size')).toBe('small');
      expect(document.querySelector('.window-context-menu')).not.toBeNull();
    },
  );
  it('refreshes through the registered root and keeps canvas panning exempt', async () => {
    const own = setup();
    await open(wrapper.get('canvas').element);
    expect(dropdown().exists()).toBe(false);
    await open(wrapper.get('main').element);
    expect((dropdown().props('options')! as { key: string }[]).map((option) => option.key)).toEqual(['刷新']);
    await select('刷新');
    expect(own.refresh).toHaveBeenCalledOnce();
  });
  it.each([false, true])('copies only the selection and offers read-only actions: %s', async (readOnly) => {
    setup(readOnly);
    const input = wrapper.get('textarea').element;
    input.focus();
    input.setSelectionRange(1, 4);
    await open(input);
    expect((dropdown().props('options')! as { key: string }[]).map((option) => option.key)).toEqual(
      readOnly ? ['复制', '全选'] : ['复制', '粘贴', '剪切', 'separator', '清空', '全选'],
    );
    await select('复制');
    expect(mocks.write).toHaveBeenCalledWith('ell');
    expect(input.value).toBe('hello');
    expect(document.activeElement).toBe(input);
    await open(input);
    await select('全选');
    expect([input.selectionStart, input.selectionEnd]).toEqual([0, 5]);
  });
  it('keeps the active menu when another panel changes identity or unmounts', async () => {
    const panelId = ref('one'),
      visible = ref(true);
    const panel = defineComponent({
      setup() {
        useContextMenuScope({ identity: () => panelId.value });
        return () => h('aside');
      },
    });
    const editor = defineComponent({
      setup() {
        useContextMenuScope({ identity: () => 'editor' });
        return () => h('textarea');
      },
    });
    wrapper = mount(ContextMenu, {
      props: { host: createMenuHost() },
      attachTo: document.body,
      slots: { default: () => [h(editor), visible.value ? h(panel) : null] },
    });
    await open(wrapper.get('textarea').element);
    panelId.value = 'two';
    await flushPromises();
    expect(dropdown().exists()).toBe(true);
    visible.value = false;
    await flushPromises();
    expect(dropdown().exists()).toBe(true);
  });
  it('closes on identity handoff and Escape while keeping the editor open', async () => {
    const own = setup();
    await open(wrapper.get('main').element);
    own.identity.value = 'B';
    await flushPromises();
    expect(dropdown().exists()).toBe(false);
    await open(wrapper.get('main').element);
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', cancelable: true }));
    await flushPromises();
    expect(dropdown().exists()).toBe(false);
    expect(mocks.exit).not.toHaveBeenCalled();
  });
  it('rejects a clipboard result after its target changes', async () => {
    const own = setup();
    let finish!: (text: string) => void;
    mocks.read.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const input = wrapper.get('textarea').element;
    input.focus();
    input.setSelectionRange(1, 4);
    await open(input);
    dropdown().vm.$emit('select', '粘贴');
    await flushPromises();
    own.identity.value = 'B';
    own.identity.value = 'A';
    finish('late');
    await flushPromises();
    expect(input.value).toBe('hello');
    expect(mocks.error).not.toHaveBeenCalled();
  });
  it('reports a failed cut without changing the editable value', async () => {
    setup();
    const input = wrapper.get('textarea').element;
    input.focus();
    input.setSelectionRange(1, 4);
    mocks.write.mockRejectedValueOnce(new Error('clipboard busy'));
    await open(input);
    await select('剪切');
    expect(input.value).toBe('hello');
    expect(mocks.error).toHaveBeenCalledWith(expect.any(Error), '右键操作失败');
  });
  it('reports an executed refresh failure after the registered page changes', async () => {
    const own = setup();
    let fail!: (error: Error) => void;
    own.refresh.mockImplementationOnce(
      () =>
        new Promise((_, reject) => {
          fail = reject;
        }),
    );
    await open(wrapper.get('main').element);
    await select('刷新');
    own.identity.value = 'B';
    fail(new Error('source refresh failed'));
    await flushPromises();
    expect(mocks.error).toHaveBeenCalledExactlyOnceWith(expect.any(Error), '右键操作失败');
  });

  it.each(['closing', 'cancelled-close', 'unmounted'] as const)('ends captured refresh after %s', async (state) => {
    const own = setup();
    let finish!: (value: boolean) => void;
    const waiting = new Promise<boolean>((resolve) => {
      finish = resolve;
    });
    onTestFinished(async () => {
      finish(true);
      await flushPromises();
    });
    const wait = vi.spyOn(useSaveCommandStore(), 'waitForSaves').mockReturnValueOnce(waiting);
    await open(wrapper.get('main').element);
    await select('刷新');
    expect(wait).toHaveBeenCalledOnce();
    expect(own.refresh).toHaveBeenCalledTimes(0);
    if (state === 'unmounted') wrapper.unmount();
    else {
      closeState.value = true;
      if (state === 'cancelled-close') closeState.value = false;
    }
    finish(true);
    await flushPromises();
    expect(own.refresh).toHaveBeenCalledTimes(0);
    if (state === 'cancelled-close') {
      await open(wrapper.get('main').element);
      await select('刷新');
      expect(wait).toHaveBeenCalledTimes(2);
      expect(own.refresh).toHaveBeenCalledOnce();
    }
  });
  it.each([
    ['粘贴', false],
    ['粘贴', true],
    ['剪切', false],
    ['剪切', true],
  ] as const)('ends pending %s input across window close (resume: %s)', async (key, resume) => {
    setup();
    const input = wrapper.get('textarea').element;
    const edit = vi.fn(() => true);
    Object.defineProperty(document, 'execCommand', { configurable: true, value: edit });
    onTestFinished(() => {
      Reflect.deleteProperty(document, 'execCommand');
    });
    let finish!: (text: string) => void;
    const waiting = new Promise<string>((resolve) => {
      finish = resolve;
    });
    onTestFinished(async () => {
      finish('late');
      await flushPromises();
    });
    if (key === '粘贴') mocks.read.mockReturnValueOnce(waiting);
    else
      mocks.write.mockImplementationOnce(async () => {
        await waiting;
      });
    input.focus();
    input.setSelectionRange(1, 4);
    await open(input);
    await select(key);
    expect(key === '粘贴' ? mocks.read : mocks.write).toHaveBeenCalledOnce();
    closeState.value = true;
    if (resume) closeState.value = false;
    finish('late');
    await flushPromises();
    expect(edit).toHaveBeenCalledTimes(0);
    expect(input.value).toBe('hello');
    expect([input.selectionStart, input.selectionEnd]).toEqual([1, 4]);
    closeState.value = false;
    await open(input);
    await select(key);
    expect(key === '粘贴' ? mocks.read : mocks.write).toHaveBeenCalledTimes(2);
    expect(edit).toHaveBeenCalledExactlyOnceWith(key === '粘贴' ? 'insertText' : 'delete', false, key === '粘贴' ? 'paste' : '');
    expect(mocks.error).toHaveBeenCalledTimes(0);
  });
  it('explains when a cut reaches the clipboard but the browser rejects the deletion', async () => {
    setup();
    const input = wrapper.get('textarea').element;
    const edit = vi.fn(() => false);
    Object.defineProperty(document, 'execCommand', { configurable: true, value: edit });
    onTestFinished(() => {
      Reflect.deleteProperty(document, 'execCommand');
    });
    input.focus();
    input.setSelectionRange(1, 4);
    await open(input);
    await select('剪切');
    expect(mocks.write).toHaveBeenCalledExactlyOnceWith('ell');
    expect(edit).toHaveBeenCalledExactlyOnceWith('delete', false, '');
    expect(input.value).toBe('hello');
    expect(mocks.error).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ message: expect.stringMatching(/已复制.*删除/) }),
      '右键操作失败',
    );
  });
  it('ends a started refresh callback when its window closes and resumes', async () => {
    const own = setup();
    const accept = vi.fn();
    let finish!: () => void;
    const waiting = new Promise<void>((resolve) => {
      finish = resolve;
    });
    onTestFinished(async () => {
      finish();
      await flushPromises();
    });
    own.refresh.mockImplementationOnce(async (current: () => boolean) => {
      await waiting;
      if (current()) accept();
    });
    await open(wrapper.get('main').element);
    await select('刷新');
    expect(own.refresh).toHaveBeenCalledOnce();
    closeState.value = true;
    closeState.value = false;
    finish();
    await flushPromises();
    expect(accept).toHaveBeenCalledTimes(0);
  });
});
